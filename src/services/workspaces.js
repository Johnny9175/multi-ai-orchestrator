import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';

const SAFE_NAME_RE = /^[A-Za-z0-9._ -]{1,100}$/;

const BLOCKED_PREFIXES_WIN = [
  'c:\\windows',
  'c:\\program files',
  'c:\\program files (x86)',
  'c:\\programdata',
];

function isBlockedSystemPath(absPath) {
  const norm = path.resolve(absPath);
  const parsed = path.parse(norm);
  // Never register an entire drive root (e.g. C:\ or E:\) as a single workspace
  if (norm === parsed.root) return true;
  const lower = norm.toLowerCase();
  if (BLOCKED_PREFIXES_WIN.some((p) => lower === p || lower.startsWith(`${p}\\`))) return true;
  if (lower.includes('\\.ssh') || lower.endsWith('\\.gemini') || lower.endsWith('\\.claude')) return true;
  return false;
}

function sanitizeWorkspaceName(raw) {
  const clean = String(raw ?? '').trim();
  if (!clean || !SAFE_NAME_RE.test(clean) || clean === '.' || clean === '..') {
    throw new Error('Tên Workspace chỉ gồm chữ, số, khoảng trắng, gạch ngang/dưới (1–100 ký tự).');
  }
  return clean;
}

export async function listAllWorkspaces({ workspaceRoot, inboxFilename = 'AI_TASKS.md', store }) {
  const byName = new Map();

  if (workspaceRoot) {
    try {
      const entries = await fs.readdir(workspaceRoot, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
        const full = path.join(workspaceRoot, entry.name);
        byName.set(entry.name, {
          name: entry.name,
          path: full,
          source: 'root',
          exists: true,
          isGit: fsSync.existsSync(path.join(full, '.git')),
          hasInbox: fsSync.existsSync(path.join(full, inboxFilename)),
        });
      }
    } catch {
      // ignore unreadable root
    }
  }

  if (store) {
    for (const custom of store.listCustomWorkspaces()) {
      const exists = fsSync.existsSync(custom.absPath);
      byName.set(custom.name, {
        name: custom.name,
        path: custom.absPath,
        source: 'custom',
        exists,
        isGit: exists && fsSync.existsSync(path.join(custom.absPath, '.git')),
        hasInbox: exists && fsSync.existsSync(path.join(custom.absPath, inboxFilename)),
      });
    }
  }

  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export async function registerWorkspace({
  workspaceRoot,
  store,
  name,
  targetPath,
  createIfMissing = false,
  scanSubfolders = false,
}) {
  const rawPath = String(targetPath ?? '').trim();

  // Case 1: Scan all child folders of an external root directory (e.g., E:\Projects)
  if (scanSubfolders) {
    if (!rawPath || !path.isAbsolute(rawPath)) {
      throw new Error('Đường dẫn thư mục cha để quét phải là đường dẫn tuyệt đối (VD: E:\\Projects).');
    }
    const parentReal = await fs.realpath(rawPath).catch(() => {
      throw new Error(`Thư mục "${rawPath}" không tồn tại.`);
    });
    if (isBlockedSystemPath(parentReal) && path.parse(parentReal).root !== parentReal) {
      throw new Error('Không được phép quét thư mục hệ thống.');
    }
    const entries = await fs.readdir(parentReal, { withFileTypes: true });
    const added = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.') || entry.name.startsWith('$')) continue;
      if (!SAFE_NAME_RE.test(entry.name)) continue;
      const childAbs = path.join(parentReal, entry.name);
      if (isBlockedSystemPath(childAbs)) continue;
      store.upsertWorkspace({ name: entry.name, absPath: childAbs });
      added.push({ name: entry.name, path: childAbs });
    }
    return { mode: 'scan', count: added.length, added };
  }

  // Case 2: Create a brand-new folder inside WORKSPACE_ROOT when only `name` is provided
  if (!rawPath) {
    if (!workspaceRoot) throw new Error('Chưa cấu hình WORKSPACE_ROOT.');
    const cleanName = sanitizeWorkspaceName(name);
    const full = path.resolve(workspaceRoot, cleanName);
    const rel = path.relative(workspaceRoot, full);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new Error('Tên thư mục không hợp lệ.');
    }
    await fs.mkdir(full, { recursive: true });
    return { mode: 'created_in_root', workspace: { name: cleanName, path: full } };
  }

  // Case 3: Register a specific folder path (absolute, or relative to WORKSPACE_ROOT)
  const resolved = path.isAbsolute(rawPath)
    ? path.resolve(rawPath)
    : workspaceRoot
      ? path.resolve(workspaceRoot, rawPath)
      : null;

  if (!resolved) throw new Error('Đường dẫn không hợp lệ.');
  if (isBlockedSystemPath(resolved)) {
    throw new Error('Đường dẫn này thuộc vùng hệ thống bị chặn để đảm bảo an toàn.');
  }

  if (createIfMissing) {
    await fs.mkdir(resolved, { recursive: true });
  }

  let real;
  try {
    real = await fs.realpath(resolved);
  } catch {
    throw new Error(`Thư mục "${resolved}" chưa tồn tại (tích chọn "Tự tạo thư mục nếu chưa có" để tạo mới).`);
  }
  const st = await fs.stat(real);
  if (!st.isDirectory()) throw new Error(`"${real}" không phải là thư mục.`);

  const finalName = sanitizeWorkspaceName(name || path.basename(real));
  store.upsertWorkspace({ name: finalName, absPath: real });
  return { mode: 'registered', workspace: { name: finalName, path: real } };
}

export async function resolveWorkspaceDir({ workspaceRoot, store, workspace }) {
  const wsName = String(workspace ?? '').trim();
  if (!wsName || wsName.length > 260 || wsName.includes('\0')) {
    throw new Error('Tên workspace không hợp lệ.');
  }

  // 1. Check custom registered workspace in SQLite first
  const custom = store?.getCustomWorkspace(wsName);
  if (custom) {
    let real;
    try {
      real = await fs.realpath(custom.absPath);
    } catch {
      throw new Error(`Thư mục của workspace "${wsName}" (${custom.absPath}) không còn tồn tại.`);
    }
    if (isBlockedSystemPath(real)) throw new Error('Workspace path is blocked.');
    const stat = await fs.stat(real);
    if (!stat.isDirectory()) throw new Error('Workspace is not a directory.');
    return real;
  }

  // 2. Fallback to subfolder of WORKSPACE_ROOT
  if (!workspaceRoot) throw new Error(`Workspace "${wsName}" không tìm thấy.`);
  if (path.isAbsolute(wsName)) {
    throw new Error('Để dùng đường dẫn tuyệt đối ngoài WORKSPACE_ROOT, hãy bấm "+ Thêm Workspace" trước.');
  }
  const rootReal = await fs.realpath(workspaceRoot);
  const target = path.resolve(rootReal, wsName);
  let real;
  try {
    real = await fs.realpath(target);
  } catch {
    throw new Error(`Workspace "${wsName}" chưa tồn tại. Bấm "+ Thêm Workspace" để tạo hoặc gắn thư mục.`);
  }
  const rel = path.relative(rootReal, real);
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error('Workspace phải nằm trong WORKSPACE_ROOT hoặc được đăng ký trước.');
  }
  const stat = await fs.stat(real);
  if (!stat.isDirectory()) throw new Error('Workspace không phải là thư mục.');
  return real;
}
