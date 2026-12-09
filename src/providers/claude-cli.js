// Runs Claude Code in headless mode (`claude -p`) using the user's Claude subscription login.
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { killTree, sanitizedEnv } from '../tools/exec-tool.js';
import { redact } from '../logger.js';

// Claude Code's own login token (from `claude setup-token`) may pass through.
// ANTHROPIC_API_KEY is deliberately stripped so Claude Code uses the subscription, not API billing.
const ENV_PASSTHROUGH = ['CLAUDE_CODE_OAUTH_TOKEN'];
const MAX_STDERR_CHARS = 8000;

/** Event-safe summary of a Claude Code tool call: never forwards file contents. */
function summarizeToolInput(name, input = {}) {
  if (name === 'Bash') return { command: String(input.command ?? '').slice(0, 300) };
  if (input.file_path) return { path: input.file_path };
  if (input.path) return { path: input.path };
  if (input.pattern) return { pattern: String(input.pattern).slice(0, 200) };
  return {};
}

function childEnv() {
  return sanitizedEnv(ENV_PASSTHROUGH);
}

/** Fails fast with a clear message if the Claude Code CLI is missing. */
export function checkClaudeCli(bin) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, ['--version'], { shell: false, windowsHide: true, env: childEnv() });
    let out = '';
    child.stdout.on('data', (c) => (out += c));
    child.on('error', (err) =>
      reject(
        new Error(
          `Cannot run Claude Code ("${bin}"): ${err.message}. Install it, run "claude" once to log in, or set CLAUDE_BIN.`,
        ),
      ),
    );
    child.on('close', (code) =>
      code === 0 ? resolve(out.trim()) : reject(new Error(`"${bin} --version" exited with code ${code}`)),
    );
  });
}

/**
 * Pure argv builder (exported for tests). `tools: []` disables every built-in tool (`--tools ""`);
 * the other optional flags harden a tool-less, stateless Q&A call.
 */
export function buildClaudeArgs({
  systemPrompt,
  model,
  effort,
  allowedTools,
  maxTurns,
  tools,
  noSessionPersistence,
  disableSlashCommands,
  strictMcp,
  safeMode,
}) {
  const args = [
    '-p',
    '--output-format',
    'stream-json',
    '--verbose',
    '--permission-prompts',
    'none',
  ];
  // --tools is variadic: it is followed by another flag, so the empty value cannot swallow anything.
  if (Array.isArray(tools)) args.push('--tools', tools.join(','));
  if (noSessionPersistence) args.push('--no-session-persistence');
  if (disableSlashCommands) args.push('--disable-slash-commands');
  if (strictMcp) args.push('--strict-mcp-config');
  if (safeMode) args.push('--safe-mode');
  args.push('--model', model, '--max-turns', String(maxTurns));
  if (effort && ['low', 'medium', 'high', 'xhigh', 'max'].includes(String(effort).toLowerCase())) {
    args.push('--effort', String(effort).toLowerCase());
  }
  if (systemPrompt) args.push('--append-system-prompt', systemPrompt);
  // Variadic flag: MUST stay last. The prompt goes through stdin.
  if (allowedTools?.length) args.push('--allowedTools', ...allowedTools);
  return args;
}

/**
 * Runs one Claude Code task in cwd.
 * Returns { text, usage: { inputTokens, outputTokens }, turns }.
 */
export function runClaude({
  bin,
  prompt,
  systemPrompt,
  model,
  effort,
  cwd,
  allowedTools,
  maxTurns,
  timeoutMs,
  stallTimeoutMs = 300000,
  signal,
  onEvent,
  tools,
  noSessionPersistence,
  disableSlashCommands,
  strictMcp,
  safeMode,
}) {
  const args = buildClaudeArgs({
    systemPrompt,
    model,
    effort,
    allowedTools,
    maxTurns,
    tools,
    noSessionPersistence,
    disableSlashCommands,
    strictMcp,
    safeMode,
  });

  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error('Run cancelled'));

    const child = spawn(bin, args, {
      cwd,
      env: childEnv(),
      shell: false,
      windowsHide: true,
      detached: process.platform !== 'win32',
    });

    let result = null;
    let stderr = '';
    let timedOut = false;
    let stalled = false;
    let settled = false;
    let stallTimer = null;

    const resetStallTimer = () => {
      if (stallTimer) clearTimeout(stallTimer);
      if (stallTimeoutMs && stallTimeoutMs > 0) {
        stallTimer = setTimeout(() => {
          stalled = true;
          killTree(child);
        }, stallTimeoutMs);
      }
    };
    resetStallTimer();

    const finish = (fn) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (stallTimer) clearTimeout(stallTimer);
      signal?.removeEventListener('abort', onAbort);
      fn();
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
    }, timeoutMs);
    const onAbort = () => killTree(child);
    signal?.addEventListener('abort', onAbort, { once: true });

    child.stdout.on('data', resetStallTimer);
    const lines = createInterface({ input: child.stdout });
    lines.on('line', (line) => {
      if (!line.trim()) return;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        return; // non-JSON noise
      }
      if (msg.type === 'assistant' && Array.isArray(msg.message?.content)) {
        for (const block of msg.message.content) {
          if (block.type === 'text' && block.text?.trim()) onEvent?.({ kind: 'text', text: block.text.trim() });
          if (block.type === 'tool_use') {
            onEvent?.({ kind: 'tool_call', name: block.name, input: summarizeToolInput(block.name, block.input) });
          }
        }
      } else if (msg.type === 'user' && Array.isArray(msg.message?.content)) {
        for (const block of msg.message.content) {
          if (block.type === 'tool_result' && block.is_error) onEvent?.({ kind: 'tool_result', isError: true, name: 'tool' });
        }
      } else if (msg.type === 'result') {
        result = msg;
      }
    });

    child.stderr.on('data', (c) => {
      resetStallTimer();
      stderr += c.toString('utf8');
      if (stderr.length > MAX_STDERR_CHARS) stderr = stderr.slice(-MAX_STDERR_CHARS);
    });

    child.on('error', (err) =>
      finish(() => reject(new Error(`Cannot start Claude Code ("${bin}"): ${err.message}`))),
    );

    child.on('close', (code) =>
      finish(() => {
        if (signal?.aborted) return reject(new Error('Run cancelled'));
        if (stalled) {
          return reject(
            Object.assign(new Error(`Claude Code stream stalled after ${stallTimeoutMs} ms without output`), {
              code: 'AGENT_STALLED',
            }),
          );
        }
        if (timedOut) return reject(new Error(`Claude Code timed out after ${timeoutMs} ms`));
        if (!result) {
          return reject(new Error(`Claude Code exited (code ${code}) without a result. ${redact(stderr.trim())}`));
        }
        if (result.subtype === 'error_max_turns') {
          return reject(new Error(`Claude Code hit --max-turns (${maxTurns}). Raise MAX_AGENT_TURNS.`));
        }
        if (result.is_error || result.subtype !== 'success') {
          return reject(new Error(`Claude Code error: ${redact(String(result.result ?? result.subtype ?? 'unknown'))}`));
        }
        const u = result.usage ?? {};
        resolve({
          text: String(result.result ?? '').trim(),
          usage: {
            inputTokens:
              (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0),
            outputTokens: u.output_tokens ?? 0,
          },
          turns: result.num_turns ?? null,
        });
      }),
    );

    child.stdin.on('error', () => {}); // child may exit before reading stdin; close handler reports it
    child.stdin.end(prompt, 'utf8');
  });
}
