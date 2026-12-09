import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import { sanitizedEnv } from './exec-tool.js';

function execGit(args, cwd, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    const child = spawn('git', args, {
      cwd,
      env: sanitizedEnv(),
      shell: false,
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`git ${args[0]} timed out`));
    }, timeoutMs);

    child.stdout.on('data', (c) => (stdout += c.toString('utf8')));
    child.stderr.on('data', (c) => (stderr += c.toString('utf8')));
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout: stdout.trim(), stderr: stderr.trim() });
    });
  });
}

export async function isGitRepo(cwd) {
  try {
    const res = await execGit(['rev-parse', '--is-inside-work-tree'], cwd);
    return res.code === 0 && res.stdout === 'true';
  } catch {
    return false;
  }
}

export async function hasHeadCommit(cwd) {
  try {
    const res = await execGit(['rev-parse', '--verify', 'HEAD'], cwd);
    return res.code === 0 && Boolean(res.stdout);
  } catch {
    return false;
  }
}

export function buildTaskBranchName(runId, taskTitle) {
  const slug =
    String(taskTitle ?? 'task')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 28) || 'task';
  const shortId = String(runId).slice(0, 8);
  return `ai/${slug}-${shortId}`;
}

export async function createTaskBranch(cwd, runId, taskTitle) {
  if (!(await isGitRepo(cwd))) return null;
  const branch = buildTaskBranchName(runId, taskTitle);
  const res = await execGit(['checkout', '-b', branch], cwd);
  if (res.code !== 0) {
    throw new Error(`Cannot create git branch "${branch}": ${res.stderr || res.stdout}`);
  }
  return branch;
}

/**
 * Safely unlinks a `node_modules` symlink/junction inside a temporary worktree
 * WITHOUT touching the target `node_modules` directory in the main workspace.
 */
export async function unlinkWorktreeNodeModules(worktreeDir) {
  const nmPath = path.join(worktreeDir, 'node_modules');
  try {
    const st = await fs.lstat(nmPath);
    if (st.isSymbolicLink()) {
      await fs.unlink(nmPath);
    }
  } catch {
    // does not exist
  }
}

/**
 * Creates an isolated `git worktree` under `worktreesRoot/<shortRunId>` so AI runs never
 * switch branches or dirty files inside the user's open editor working copy.
 * Automatically links `node_modules` via a Windows-safe directory junction if present.
 */
export async function createIsolatedWorktree(repoDir, worktreesRoot, runId, taskTitle, baseBranch = null) {
  if (!(await isGitRepo(repoDir)) || !(await hasHeadCommit(repoDir))) {
    return null;
  }

  await fs.mkdir(worktreesRoot, { recursive: true });
  const wtId = `${String(runId).slice(0, 12)}-${Date.now().toString(36)}`;
  const worktreeDir = path.resolve(worktreesRoot, wtId);

  let branchName = baseBranch ? String(baseBranch).trim() : buildTaskBranchName(runId, taskTitle);
  let branchExists = false;
  if (baseBranch) {
    const check = await execGit(['show-ref', '--verify', '--quiet', `refs/heads/${branchName}`], repoDir);
    branchExists = check.code === 0;
  }

  let addRes;
  if (branchExists) {
    addRes = await execGit(['worktree', 'add', worktreeDir, branchName], repoDir, 45000);
    // If baseBranch is currently checked out in main repo, branch off from it instead
    if (addRes.code !== 0) {
      const childBranch = buildTaskBranchName(runId, taskTitle);
      addRes = await execGit(['worktree', 'add', '-b', childBranch, worktreeDir, branchName], repoDir, 45000);
      branchName = childBranch;
    }
  } else {
    addRes = await execGit(['worktree', 'add', '-b', branchName, worktreeDir, 'HEAD'], repoDir, 45000);
  }

  if (addRes.code !== 0) {
    throw new Error(`Cannot create git worktree "${branchName}": ${addRes.stderr || addRes.stdout}`);
  }

  // Link parent `node_modules` via directory junction so tests/builds run immediately inside the worktree
  const srcNm = path.join(repoDir, 'node_modules');
  const dstNm = path.join(worktreeDir, 'node_modules');
  if (fsSync.existsSync(srcNm) && !fsSync.existsSync(dstNm)) {
    await fs.symlink(srcNm, dstNm, 'junction').catch(() => {});
  }

  return { branchName, worktreeDir, reusedBranch: branchExists };
}

/**
 * Removes a temporary `git worktree` safely after unlinking any `node_modules` junction.
 */
export async function removeWorktree(repoDir, worktreeDir) {
  if (!worktreeDir) return;
  await unlinkWorktreeNodeModules(worktreeDir);
  await execGit(['worktree', 'remove', '--force', worktreeDir], repoDir, 30000).catch(() => {});
  await execGit(['worktree', 'prune'], repoDir, 15000).catch(() => {});
  await fs.rm(worktreeDir, { recursive: true, force: true }).catch(() => {});
}

export async function commitAllAndOptionallyPush(cwd, message, { push = false, branchName = null, isWorktree = false } = {}) {
  if (!(await isGitRepo(cwd))) return { committed: false, pushed: false };
  if (isWorktree) {
    await unlinkWorktreeNodeModules(cwd);
  }
  await execGit(['add', '-A'], cwd);
  const status = await execGit(['status', '--porcelain'], cwd);
  if (!status.stdout) return { committed: false, pushed: false, branch: branchName };

  const commitRes = await execGit(['commit', '-m', message], cwd);
  if (commitRes.code !== 0) {
    throw new Error(`git commit failed: ${commitRes.stderr || commitRes.stdout}`);
  }

  const targetBranch = branchName || (await execGit(['rev-parse', '--abbrev-ref', 'HEAD'], cwd)).stdout;
  if (!push) return { committed: true, pushed: false, branch: targetBranch };

  const pushRes = await execGit(['push', '-u', 'origin', targetBranch], cwd, 60000);
  if (pushRes.code !== 0) {
    throw new Error(`git push failed: ${pushRes.stderr || pushRes.stdout}`);
  }
  return { committed: true, pushed: true, branch: targetBranch };
}

/**
 * Merges an isolated `ai/*` branch cleanly into the repository's primary branch (`main` / `master` / current HEAD).
 * Aborts cleanly on conflict so the main working tree is never left broken.
 */
export async function mergeBranchIntoMain(repoDir, branchName, { deleteAfterMerge = false } = {}) {
  if (!branchName) throw new Error('Run này không có nhánh Git cô lập để merge.');
  if (!(await isGitRepo(repoDir))) throw new Error('Workspace không phải là kho lưu trữ Git.');

  const dirty = await execGit(['status', '--porcelain'], repoDir);
  if (dirty.stdout) {
    throw new Error('Thư mục gốc đang có file sửa dở chưa commit — hãy commit hoặc stash trước khi merge.');
  }

  const cur = (await execGit(['rev-parse', '--abbrev-ref', 'HEAD'], repoDir)).stdout;
  let targetBranch = cur;

  if (!targetBranch || targetBranch === 'HEAD' || targetBranch === branchName) {
    const hasMain = (await execGit(['show-ref', '--verify', '--quiet', 'refs/heads/main'], repoDir)).code === 0;
    const hasMaster = (await execGit(['show-ref', '--verify', '--quiet', 'refs/heads/master'], repoDir)).code === 0;
    targetBranch = hasMain ? 'main' : hasMaster ? 'master' : null;
    if (!targetBranch) throw new Error('Không tìm thấy nhánh đích (main/master) để merge.');
    const co = await execGit(['checkout', targetBranch], repoDir);
    if (co.code !== 0) {
      throw new Error(`Không thể chuyển về nhánh ${targetBranch}: ${co.stderr || co.stdout}`);
    }
  }

  const mergeRes = await execGit(
    ['merge', '--no-ff', branchName, '-m', `Merge ${branchName} via AI Control Plane`],
    repoDir,
    45000,
  );
  if (mergeRes.code !== 0) {
    await execGit(['merge', '--abort'], repoDir).catch(() => {});
    throw new Error(`Xung đột code (merge conflict) khi gộp ${branchName} vào ${targetBranch} — đã tự hủy để giữ sạch nhánh chính.`);
  }

  if (deleteAfterMerge && branchName !== targetBranch) {
    await execGit(['branch', '-d', branchName], repoDir).catch(() => {});
  }

  return { merged: true, targetBranch, branchName };
}

/**
 * Deletes an unmerged `ai/*` task branch safely.
 */
export async function deleteBranch(repoDir, branchName) {
  if (!branchName || !(await isGitRepo(repoDir))) return { deleted: false };
  const cur = (await execGit(['rev-parse', '--abbrev-ref', 'HEAD'], repoDir)).stdout;
  if (cur === branchName) {
    const hasMain = (await execGit(['show-ref', '--verify', '--quiet', 'refs/heads/main'], repoDir)).code === 0;
    const fallback = hasMain ? 'main' : 'master';
    const co = await execGit(['checkout', fallback], repoDir);
    if (co.code !== 0) {
      throw new Error(`Đang đứng ở nhánh ${branchName} và không chuyển về ${fallback} được.`);
    }
  }
  const del = await execGit(['branch', '-D', branchName], repoDir);
  if (del.code !== 0) {
    throw new Error(`Không thể xóa nhánh ${branchName}: ${del.stderr || del.stdout}`);
  }
  return { deleted: true, branchName };
}
