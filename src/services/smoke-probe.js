// Runtime Smoke Probe: optionally boots a local server / app command and probes a loopback HTTP URL
// before handing off to Reviewer, catching startup crashes & runtime import errors early.
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { killTree, sanitizedEnv } from '../tools/exec-tool.js';
import { classifyExtraCommand } from './smart-gate.js';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost']);

function resolveProgram(program, args) {
  if (program === 'node') {
    return { program: process.execPath, args };
  }
  if (program === 'npm' && process.platform === 'win32') {
    const guess = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
    if (existsSync(guess)) return { program: process.execPath, args: [guess, ...args] };
  }
  return { program, args };
}

export async function runSmokeProbe(smokeConfig, { workspaceDir, timeoutMs = 15000, signal } = {}) {
  const urlStr = String(smokeConfig?.url ?? '').trim();
  const display = `smoke ${urlStr}`;
  let parsedUrl;
  try {
    parsedUrl = new URL(urlStr);
  } catch {
    return { command: display, passed: false, exitCode: 1, timedOut: false, output: `Invalid smokeUrl: ${urlStr}` };
  }

  // Strict SSRF guard: only probe 127.0.0.1 / localhost over http
  if (parsedUrl.protocol !== 'http:' || !LOOPBACK_HOSTS.has(parsedUrl.hostname)) {
    return {
      command: display,
      passed: false,
      exitCode: 1,
      timedOut: false,
      output: 'Smoke probe only allows http://127.0.0.1 or http://localhost targets.',
    };
  }

  let child = null;
  let logs = '';
  let childExited = null;

  try {
    if (smokeConfig.command) {
      const classified = classifyExtraCommand(smokeConfig.command);
      if (classified.policy === 'block') {
        return {
          command: display,
          passed: false,
          exitCode: 1,
          timedOut: false,
          output: `Smoke command blocked: ${classified.reason}`,
        };
      }
      const resolved = resolveProgram(classified.program, classified.args);
      child = spawn(resolved.program, resolved.args, {
        cwd: workspaceDir,
        env: sanitizedEnv(),
        shell: false,
        windowsHide: true,
      });
      const append = (c) => {
        logs += c.toString('utf8');
        if (logs.length > 16000) logs = logs.slice(-16000);
      };
      child.stdout.on('data', append);
      child.stderr.on('data', append);
      child.on('close', (code) => {
        childExited = code ?? 1;
      });
    }

    const deadline = Date.now() + Math.max(1500, Math.min(60000, Number(smokeConfig.timeoutMs || timeoutMs)));
    let lastErr = '';

    while (Date.now() < deadline) {
      if (signal?.aborted) throw new Error('Run cancelled');
      if (child && childExited !== null) {
        return {
          command: display,
          passed: false,
          exitCode: childExited || 1,
          timedOut: false,
          output: `Smoke server exited early (code ${childExited}).\n${logs}`.trim(),
        };
      }

      try {
        const res = await fetch(parsedUrl.href, { signal: AbortSignal.timeout(1500) });
        if (res.status >= 200 && res.status < 400) {
          return {
            command: display,
            passed: true,
            exitCode: 0,
            timedOut: false,
            output: `HTTP ${res.status} OK from ${parsedUrl.href}`,
          };
        }
        lastErr = `HTTP ${res.status}`;
      } catch (err) {
        lastErr = err.message;
      }

      await new Promise((r) => setTimeout(r, 350));
    }

    return {
      command: display,
      passed: false,
      exitCode: 1,
      timedOut: true,
      output: `Smoke probe timed out waiting for ${parsedUrl.href} (${lastErr}).\n${logs}`.trim(),
    };
  } finally {
    if (child) killTree(child);
  }
}
