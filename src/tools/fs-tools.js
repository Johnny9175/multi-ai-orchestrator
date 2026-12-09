import fs from 'node:fs/promises';
import path from 'node:path';

const BLOCKED_DIRS = new Set(['.git', 'node_modules']);
// Build/test output is not reviewed as a change.
const UNTRACKED_DIRS = new Set(['dist', 'build', '.next', 'coverage']);
const MAX_TRACKED_FILE_BYTES = 512 * 1024;
const MAX_TRACKED_FILES = 5000;
const MAX_LIST_ENTRIES = 500;
const MAX_LIST_DEPTH = 4;
const MAX_PATCH_CHARS = 120 * 1024;

function isSecretFile(name) {
  const lower = name.toLowerCase();
  if (lower === '.npmrc') return true;
  return /^\.env(\..+)?$/.test(lower) && !lower.endsWith('.example');
}

function toPosix(rel) {
  return rel.split(path.sep).join('/');
}

async function exists(p) {
  try {
    await fs.lstat(p);
    return true;
  } catch {
    return false;
  }
}

/** Real path of the deepest existing ancestor, with the missing tail re-attached. */
async function realpathOfExistingPrefix(abs) {
  let current = abs;
  const tail = [];
  while (!(await exists(current))) {
    const parent = path.dirname(current);
    if (parent === current) break;
    tail.unshift(path.basename(current));
    current = parent;
  }
  const real = await fs.realpath(current);
  return path.join(real, ...tail);
}

function isInside(root, target) {
  const rel = path.relative(root, target);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * Generates a compact unified diff snapshot from `{ path, status, before, after }` entries.
 * Works identically on Git and non-Git workspaces.
 */
export function buildUnifiedPatch(changes = []) {
  if (!Array.isArray(changes) || changes.length === 0) return '';
  const blocks = [];
  let totalLen = 0;

  for (const ch of changes) {
    if (totalLen >= MAX_PATCH_CHARS) {
      blocks.push('\n# ...[patch truncated due to size limit]');
      break;
    }
    const beforeLines = ch.before ? String(ch.before).replace(/\r\n/g, '\n').split('\n') : [];
    const afterLines = ch.after ? String(ch.after).replace(/\r\n/g, '\n').split('\n') : [];
    const header = [
      `diff --git a/${ch.path} b/${ch.path}`,
      `--- ${ch.before === null ? '/dev/null' : `a/${ch.path}`}`,
      `+++ ${ch.after === null ? '/dev/null' : `b/${ch.path}`}`,
    ];

    const body = [];
    if (ch.status === 'created') {
      body.push(`@@ -0,0 +1,${afterLines.length} @@`);
      for (const l of afterLines.slice(0, 400)) body.push(`+${l}`);
      if (afterLines.length > 400) body.push(`+... (${afterLines.length - 400} more lines)`);
    } else if (ch.status === 'deleted') {
      body.push(`@@ -1,${beforeLines.length} +0,0 @@`);
      for (const l of beforeLines.slice(0, 200)) body.push(`-${l}`);
      if (beforeLines.length > 200) body.push(`-... (${beforeLines.length - 200} more lines)`);
    } else {
      // Compact prefix/suffix diff for modified files
      let pre = 0;
      const minLen = Math.min(beforeLines.length, afterLines.length);
      while (pre < minLen && beforeLines[pre] === afterLines[pre]) pre++;

      let suf = 0;
      while (
        suf < minLen - pre &&
        beforeLines[beforeLines.length - 1 - suf] === afterLines[afterLines.length - 1 - suf]
      ) {
        suf++;
      }

      const ctxStart = Math.max(0, pre - 3);
      const bEnd = Math.min(beforeLines.length, beforeLines.length - suf + 3);
      const aEnd = Math.min(afterLines.length, afterLines.length - suf + 3);
      body.push(`@@ -${ctxStart + 1},${Math.max(0, bEnd - ctxStart)} +${ctxStart + 1},${Math.max(0, aEnd - ctxStart)} @@`);

      for (let i = ctxStart; i < pre; i++) body.push(` ${beforeLines[i]}`);
      for (let i = pre; i < beforeLines.length - suf; i++) {
        if (body.length > 500) break;
        body.push(`-${beforeLines[i]}`);
      }
      for (let i = pre; i < afterLines.length - suf; i++) {
        if (body.length > 900) break;
        body.push(`+${afterLines[i]}`);
      }
      const tailEnd = Math.min(afterLines.length, afterLines.length - suf + 3);
      for (let i = afterLines.length - suf; i < tailEnd; i++) {
        if (i >= pre) body.push(` ${afterLines[i]}`);
      }
    }

    const block = `${header.join('\n')}\n${body.join('\n')}`;
    blocks.push(block);
    totalLen += block.length;
  }

  const combined = blocks.join('\n\n');
  return combined.length > MAX_PATCH_CHARS ? `${combined.slice(0, MAX_PATCH_CHARS)}\n# ...[truncated]` : combined;
}

/**
 * Workspace helper. Agents edit files directly, so changes are detected by
 * comparing a baseline snapshot taken at creation with the workspace at review/completion time.
 * Also supports 100% deterministic `rollback()` back to baseline on failure/rejection.
 */
export async function createWorkspaceFs(workspaceDir) {
  const root = await fs.realpath(workspaceDir);
  const stat = await fs.stat(root);
  if (!stat.isDirectory()) throw new Error(`Workspace is not a directory: ${root}`);

  async function resolveSafe(relPath) {
    if (typeof relPath !== 'string' || relPath.includes('\0')) {
      throw new Error('Invalid path');
    }
    const candidate = path.resolve(root, relPath);
    if (!isInside(root, candidate)) {
      throw new Error(`Path escapes workspace: ${relPath}`);
    }
    const resolved = await realpathOfExistingPrefix(candidate);
    if (!isInside(root, resolved)) {
      throw new Error(`Symlink escapes workspace: ${relPath}`);
    }
    const rel = toPosix(path.relative(root, resolved));
    for (const part of rel.split('/')) {
      if (BLOCKED_DIRS.has(part)) throw new Error(`Access denied: ${relPath}`);
    }
    if (isSecretFile(path.basename(resolved))) {
      throw new Error(`Refusing to access secret file: ${relPath}`);
    }
    return { abs: resolved, rel: rel || '.' };
  }

  async function listDir(relPath = '.', recursive = true) {
    const { abs } = await resolveSafe(relPath);
    const lines = [];

    async function walk(dir, depth) {
      if (lines.length >= MAX_LIST_ENTRIES) return;
      const entries = await fs.readdir(dir, { withFileTypes: true });
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        if (lines.length >= MAX_LIST_ENTRIES) break;
        if (BLOCKED_DIRS.has(entry.name) || UNTRACKED_DIRS.has(entry.name) || isSecretFile(entry.name)) continue;
        const full = path.join(dir, entry.name);
        const rel = toPosix(path.relative(root, full));
        if (entry.isDirectory()) {
          lines.push(`${rel}/`);
          if (recursive && depth < MAX_LIST_DEPTH) await walk(full, depth + 1);
        } else if (entry.isFile()) {
          lines.push(rel);
        }
      }
    }

    await walk(abs, 1);
    if (lines.length >= MAX_LIST_ENTRIES) lines.push(`... truncated at ${MAX_LIST_ENTRIES} entries`);
    return lines.length ? lines.join('\n') : '(empty)';
  }

  /** Map of posix rel path -> UTF-8 content for tracked text files. */
  async function readTrackedFiles() {
    const files = new Map();
    async function walk(dir) {
      const entries = await fs.readdir(dir, { withFileTypes: true });
      for (const entry of entries) {
        if (files.size >= MAX_TRACKED_FILES) return;
        if (BLOCKED_DIRS.has(entry.name) || UNTRACKED_DIRS.has(entry.name) || isSecretFile(entry.name)) continue;
        const full = path.join(dir, entry.name);
        if (entry.isSymbolicLink()) continue;
        if (entry.isDirectory()) {
          await walk(full);
        } else if (entry.isFile()) {
          const { size } = await fs.stat(full);
          if (size > MAX_TRACKED_FILE_BYTES) continue;
          const buf = await fs.readFile(full);
          if (buf.includes(0)) continue; // binary
          files.set(toPosix(path.relative(root, full)), buf.toString('utf8'));
        }
      }
    }
    await walk(root);
    return files;
  }

  const baseline = await readTrackedFiles();

  /** Text files created, modified or deleted since this helper was created. */
  async function getChanges() {
    const current = await readTrackedFiles();
    const changes = [];
    for (const [rel, after] of current) {
      const before = baseline.has(rel) ? baseline.get(rel) : null;
      if (before === after) continue;
      changes.push({ path: rel, status: before === null ? 'created' : 'modified', before, after });
    }
    for (const [rel, before] of baseline) {
      if (!current.has(rel)) changes.push({ path: rel, status: 'deleted', before, after: null });
    }
    changes.sort((a, b) => a.path.localeCompare(b.path));
    return changes;
  }

  /** Restores all modified/deleted files back to `baseline` and deletes newly created files. */
  async function rollback() {
    const changes = await getChanges();
    let restoredCount = 0;
    let removedCount = 0;

    for (const ch of changes) {
      const full = path.resolve(root, ch.path);
      if (!isInside(root, full)) continue;
      if (ch.status === 'created') {
        await fs.unlink(full).catch(() => {});
        removedCount += 1;
      } else if (ch.before !== null) {
        await fs.mkdir(path.dirname(full), { recursive: true });
        await fs.writeFile(full, ch.before, 'utf8');
        restoredCount += 1;
      }
    }
    return { restoredCount, removedCount };
  }

  return { root, resolveSafe, listDir, getChanges, rollback };
}
