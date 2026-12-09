import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { redact } from '../logger.js';

const NPM_COMMANDS = new Map([
  ['npm test', ['test']],
  ['npm run build', ['run', 'build']],
  ['npm run lint', ['run', 'lint']],
]);
const NODE_FILE_PATTERN = /^[\w./-]+\.(?:c|m)?js$/;
const MAX_OUTPUT_CHARS = 64 * 1024;
const SECRET_ENV_PATTERN = /(KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL)/i;

export const ALLOWED_COMMANDS_TEXT =
  'npm test | npm run build | npm run lint | node <file.js inside workspace> | read-only checks: grep [-nilrRHhcEFwsvIq] <pattern> <relative path>, ls [-lahRt1dF] <path>, test [!] -e|-f|-d|-s <path>, sha256sum <path>, ffprobe -v error -show_entries <v> -of <v> <path> (no pipes, redirects, chaining, node -e, or paths outside the workspace)';

function npmInvocation() {
  if (process.env.NPM_CLI_JS) return { program: process.execPath, prefix: [process.env.NPM_CLI_JS] };
  const execPath = process.env.npm_execpath;
  if (execPath && /npm-cli\.js$/.test(execPath)) return { program: process.execPath, prefix: [execPath] };
  if (process.platform === 'win32') {
    const guess = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
    if (existsSync(guess)) return { program: process.execPath, prefix: [guess] };
    throw new Error('Cannot locate npm-cli.js. Set NPM_CLI_JS in .env.');
  }
  return { program: 'npm', prefix: [] };
}

/**
 * Child processes never receive API keys or other secrets from this app's environment.
 * passthrough: names that are allowed through anyway (e.g. Claude Code's own OAuth token).
 */
export function sanitizedEnv(passthrough = []) {
  const keep = new Set(passthrough);
  const env = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (keep.has(name) || !SECRET_ENV_PATTERN.test(name)) env[name] = value;
  }
  env.CI = 'true'; // keeps test runners out of watch mode
  return env;
}

/**
 * Validates a command string against the base allowlist + optional stack-unlocked specs.
 * Returns { program, args, display } or throws.
 */
export async function parseCommand(command, workspaceFs, unlockedSpecs = null) {
  if (typeof command !== 'string') throw new Error('Command must be a string');
  const normalized = command.trim().replace(/\s+/g, ' ');

  if (NPM_COMMANDS.has(normalized)) {
    const npm = npmInvocation();
    return { program: npm.program, args: [...npm.prefix, ...NPM_COMMANDS.get(normalized)], display: normalized };
  }

  if (unlockedSpecs instanceof Map && unlockedSpecs.has(normalized)) {
    const spec = unlockedSpecs.get(normalized);
    if (spec.program === 'npm') {
      const npm = npmInvocation();
      return { program: npm.program, args: [...npm.prefix, ...spec.args], display: spec.display };
    }
    if (spec.program === 'npx' && process.platform === 'win32') {
      const npxCli = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npx-cli.js');
      if (existsSync(npxCli)) {
        return { program: process.execPath, args: [npxCli, ...spec.args], display: spec.display };
      }
    }
    return { program: spec.program, args: [...spec.args], display: spec.display };
  }

  const parts = normalized.split(' ');
  if (parts.length === 2 && parts[0] === 'node' && NODE_FILE_PATTERN.test(parts[1])) {
    const { abs, rel } = await workspaceFs.resolveSafe(parts[1]);
    return { program: process.execPath, args: [abs], display: `node ${rel}` };
  }

  throw new Error(`Command not allowed. Allowed: ${ALLOWED_COMMANDS_TEXT}`);
}

export function killTree(child) {
  if (!child.pid || child.exitCode !== null) return;
  if (process.platform === 'win32') {
    spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
  } else {
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch {
      child.kill('SIGKILL');
    }
  }
}

/** Runs an allowlisted command in the workspace. Never uses a shell. */
export async function runCommand(command, { workspaceFs, unlockedSpecs = null, timeoutMs, signal }) {
  const { program, args, display } = await parseCommand(command, workspaceFs, unlockedSpecs);
  return spawnChecked({ program, args, display, workspaceFs, timeoutMs, signal });
}

/**
 * Runs a Smart-Gate-approved command specification ({ program, args, display }) without a shell.
 */
export async function runApprovedCommand(spec, { workspaceFs, timeoutMs, signal }) {
  let program = spec.program;
  let args = [...(spec.args ?? [])];
  if (program === 'npm') {
    const npm = npmInvocation();
    program = npm.program;
    args = [...npm.prefix, ...args];
  } else if (program === 'npx' && process.platform === 'win32') {
    const npxCli = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npx-cli.js');
    if (existsSync(npxCli)) {
      program = process.execPath;
      args = [npxCli, ...args];
    }
  }
  if (spec.readOnly && process.platform === 'win32' && GIT_USR_BIN_TOOLS.has(program)) {
    const gitTool = path.join('C:/Program Files/Git/usr/bin', `${program}.exe`);
    if (existsSync(gitTool)) program = gitTool;
  }
  const res = await spawnChecked({ program, args, display: spec.display, workspaceFs, timeoutMs, signal });
  return spec.readOnly ? { ...res, output: redact(res.output) } : res;
}

const GIT_USR_BIN_TOOLS = new Set(['grep', 'ls', 'test', 'sha256sum', 'md5sum']);

function spawnChecked({ program, args, display, workspaceFs, timeoutMs, signal }) {
  if (signal?.aborted) return Promise.reject(new Error('Run cancelled'));

  return new Promise((resolve, reject) => {
    const child = spawn(program, args, {
      cwd: workspaceFs.root,
      env: sanitizedEnv(),
      shell: false,
      windowsHide: true,
      detached: process.platform !== 'win32',
    });

    let output = '';
    let timedOut = false;
    const append = (chunk) => {
      output += chunk.toString('utf8');
      if (output.length > MAX_OUTPUT_CHARS * 2) output = output.slice(-MAX_OUTPUT_CHARS);
    };
    child.stdout.on('data', append);
    child.stderr.on('data', append);

    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
    }, timeoutMs);
    const onAbort = () => killTree(child);
    signal?.addEventListener('abort', onAbort, { once: true });

    child.on('error', (err) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      reject(new Error(`Failed to start "${display}": ${err.message}`));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (signal?.aborted) return reject(new Error('Run cancelled'));
      const tail = output.length > MAX_OUTPUT_CHARS ? `...[truncated]\n${output.slice(-MAX_OUTPUT_CHARS)}` : output;
      resolve({ command: display, exitCode: code, timedOut, passed: code === 0 && !timedOut, output: tail });
    });
  });
}
