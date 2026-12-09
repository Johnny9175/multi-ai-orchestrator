// Runs Google Antigravity CLI (`agy`) in non-interactive headless mode (`--print= --input-format stream-json --output-format stream-json`).
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { killTree, sanitizedEnv } from '../tools/exec-tool.js';
import { redact } from '../logger.js';

const ENV_PASSTHROUGH = [
  'ANTIGRAVITY_LS_ADDRESS',
  'ANTIGRAVITY_CSRF_TOKEN',
  'GOOGLE_APPLICATION_CREDENTIALS',
];
const MAX_STDERR_CHARS = 8000;

function childEnv() {
  return sanitizedEnv(ENV_PASSTHROUGH);
}

function summarizeToolInput(name, input = {}) {
  if (!input || typeof input !== 'object') return {};
  if (input.CommandLine) return { command: String(input.CommandLine).slice(0, 300) };
  if (input.command) return { command: String(input.command).slice(0, 300) };
  if (input.Path) return { path: input.Path };
  if (input.file_path) return { path: input.file_path };
  if (input.path) return { path: input.path };
  return {};
}

/**
 * Verifies that `agy` binary is reachable without spinning up a full language server session.
 */
export function checkAgyCli(bin = 'agy') {
  return new Promise((resolve) => {
    const child = spawn(bin, ['--help'], { shell: false, windowsHide: true, env: childEnv() });
    let out = '';
    child.stdout.on('data', (c) => (out += c.toString('utf8')));
    child.stderr.on('data', (c) => (out += c.toString('utf8')));
    child.on('error', (err) => resolve({ available: false, error: err.message }));
    child.on('close', (code) => {
      if (code === 0 || out.includes('Usage of agy')) {
        resolve({ available: true, bin });
      } else {
        resolve({ available: false, error: `agy --help exited with code ${code}` });
      }
    });
  });
}

/**
 * Pure check: does `agy --help` output advertise the stream-json stdin protocol we rely on?
 */
export function parseAgyHelpCompat(text) {
  const t = String(text ?? '');
  return t.includes('--input-format') && t.includes('stream-json');
}

const PROBE_AGY_MIN_INTERVAL_MS = 15_000;
const probeAgyCache = new Map(); // bin -> { inflight, lastAt, lastResult }

function runProbeAgyOnce(bin = 'agy', timeoutMs = 12000) {
  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    const finish = (res) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(res);
    };

    let child;
    try {
      child = spawn(bin, ['--help'], { shell: false, windowsHide: true, env: childEnv() });
    } catch (err) {
      finish({ ok: false, permanent: false, detail: redact(err.message) });
      return;
    }
    let out = '';
    timer = setTimeout(() => {
      killTree(child);
      finish({ ok: false, permanent: false, detail: 'agy --help timed out' });
    }, timeoutMs);
    child.stdout.on('data', (c) => (out += c.toString('utf8')));
    child.stderr.on('data', (c) => (out += c.toString('utf8')));
    child.on('error', (err) => {
      finish({ ok: false, permanent: false, detail: redact(err.message) });
    });
    child.on('close', async (code) => {
      if (settled) return;
      if (timer) clearTimeout(timer);
      if (!out.trim()) {
        finish({ ok: false, permanent: false, detail: `agy --help exited with code ${code ?? 'unknown'}` });
        return;
      }
      if (!parseAgyHelpCompat(out)) {
        finish({
          ok: false,
          permanent: true,
          detail: 'agy không hỗ trợ --input-format stream-json (phiên bản không tương thích)',
        });
        return;
      }
      const usage = await fetchAgyUsage(bin, timeoutMs);
      if (!usage.available) {
        finish({ ok: false, permanent: false, detail: redact(String(usage.error ?? 'agy usage failed')).slice(0, 200) });
        return;
      }
      finish({ ok: true, permanent: false, detail: 'agy sẵn sàng' });
    });
  });
}

/**
 * Health probe that never sends a model prompt: checks `--help` compatibility, then `agy usage`
 * (no model tokens) to confirm the account is logged in. Returns { ok, detail, permanent }.
 * Deduplicates inflight probes and caches the result for `minIntervalMs` (default 15s).
 */
export function probeAgy(bin = 'agy', timeoutMs = 12000, { minIntervalMs = PROBE_AGY_MIN_INTERVAL_MS, force = false } = {}) {
  const key = String(bin || 'agy');
  let entry = probeAgyCache.get(key);
  if (!entry) {
    entry = { inflight: null, lastAt: 0, lastResult: null };
    probeAgyCache.set(key, entry);
  }
  if (entry.inflight) return entry.inflight;
  const now = Date.now();
  if (!force && entry.lastResult && entry.lastAt > 0 && now - entry.lastAt < minIntervalMs) {
    return Promise.resolve(entry.lastResult);
  }
  const p = runProbeAgyOnce(bin, timeoutMs).then((res) => {
    entry.lastAt = Date.now();
    entry.lastResult = res;
    entry.inflight = null;
    return res;
  });
  entry.inflight = p;
  return p;
}

/**
 * Queries `agy models` to discover all real model IDs and human-readable names available to this account.
 * Output lines from `agy models` are tab-separated: `<model_id>\t<display_name>`.
 */
export function fetchAgyModels(bin = 'agy', timeoutMs = 15000) {
  return new Promise((resolve) => {
    const child = spawn(bin, ['models'], {
      shell: false,
      windowsHide: true,
      env: childEnv(),
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      killTree(child);
      resolve({ available: false, models: [], error: 'agy models timed out' });
    }, timeoutMs);

    child.stdout.on('data', (c) => (stdout += c.toString('utf8')));
    child.stderr.on('data', (c) => (stderr += c.toString('utf8')));
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ available: false, models: [], error: err.message });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0 && !stdout.includes('\t')) {
        resolve({ available: false, models: [], error: redact(stderr.trim() || `exit code ${code}`) });
        return;
      }
      const models = [];
      const seen = new Set();
      for (const rawLine of stdout.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line || !line.includes('\t')) continue;
        const [idPart, ...labelParts] = line.split('\t');
        const id = idPart.trim();
        const label = labelParts.join(' ').trim() || id;
        if (!id || seen.has(id)) continue;
        seen.add(id);
        models.push({ id, label });
      }
      resolve({ available: true, models });
    });
  });
}

/**
 * Queries `agy usage --json` for Antigravity quota telemetry.
 */
export function fetchAgyUsage(bin = 'agy', timeoutMs = 12000) {
  return new Promise((resolve) => {
    const child = spawn(bin, ['usage', '--json'], {
      shell: false,
      windowsHide: true,
      env: childEnv(),
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      killTree(child);
      resolve({ available: false, error: 'agy usage timed out' });
    }, timeoutMs);

    child.stdout.on('data', (c) => (stdout += c.toString('utf8')));
    child.stderr.on('data', (c) => (stderr += c.toString('utf8')));
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ available: false, error: err.message });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        resolve({ available: false, error: redact(stderr.trim() || `exit code ${code}`) });
        return;
      }
      try {
        resolve({ available: true, data: JSON.parse(stdout.trim()) });
      } catch {
        resolve({ available: true, rawText: stdout.trim() });
      }
    });
  });
}

/**
 * Parses a single NDJSON line emitted by `agy --print= --input-format stream-json --output-format stream-json`.
 * Handles both native Antigravity envelopes (`{ event: 'step_update' | 'result', ... }`)
 * and Claude-compatible envelopes (`{ type: 'assistant' | 'result', ... }`).
 */
export function parseAgyStreamLine(line, { onEvent, streamedTextChunks }) {
  if (!line || !line.trim()) return null;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return null;
  }

  // 1. Native Antigravity CLI `stream-json` format (`event: "init" | "step_update" | "result"`)
  if (typeof msg.event === 'string') {
    if (msg.event === 'step_update' && msg.step_update) {
      const su = msg.step_update;
      if (typeof su.text_delta === 'string' && su.text_delta.length > 0) {
        streamedTextChunks.push(su.text_delta);
        if (su.state === 'DONE' && su.text_delta.trim()) {
          onEvent?.({ kind: 'text', text: su.text_delta.trim() });
        }
      }
      const calls = su.tool_calls ?? su.toolCalls;
      if (Array.isArray(calls)) {
        for (const tc of calls) {
          const toolName = tc.name ?? tc.tool ?? 'tool';
          onEvent?.({ kind: 'tool_call', name: toolName, input: summarizeToolInput(toolName, tc.args ?? tc.input) });
        }
      } else if (su.step_type === 'tool_call' || su.tool_name) {
        const toolName = su.tool_name ?? su.name ?? 'tool';
        onEvent?.({ kind: 'tool_call', name: toolName, input: summarizeToolInput(toolName, su.args ?? su.input) });
      }
      if (su.is_error || su.state === 'ERROR') {
        onEvent?.({ kind: 'tool_result', isError: true, name: su.tool_name ?? su.step_type ?? 'step' });
      }
      return null;
    }

    if (msg.event === 'result' && msg.result && typeof msg.result === 'object') {
      return msg.result;
    }
  }

  // 2. Legacy / Claude-compatible NDJSON format fallback
  if (msg.type === 'text' && typeof msg.text === 'string') {
    streamedTextChunks.push(msg.text);
    if (msg.text.trim()) onEvent?.({ kind: 'text', text: msg.text.trim() });
  } else if (msg.type === 'assistant' && Array.isArray(msg.message?.content)) {
    for (const block of msg.message.content) {
      if (block.type === 'text' && block.text?.trim()) {
        streamedTextChunks.push(block.text);
        onEvent?.({ kind: 'text', text: block.text.trim() });
      }
      if (block.type === 'tool_use') {
        onEvent?.({ kind: 'tool_call', name: block.name, input: summarizeToolInput(block.name, block.input) });
      }
    }
  } else if (msg.type === 'tool_call' || msg.type === 'tool_use') {
    const toolName = msg.name ?? msg.tool ?? 'tool';
    onEvent?.({ kind: 'tool_call', name: toolName, input: summarizeToolInput(toolName, msg.args ?? msg.input) });
  } else if (msg.type === 'tool_result' && (msg.is_error || msg.isError)) {
    onEvent?.({ kind: 'tool_result', isError: true, name: msg.name ?? 'tool' });
  }

  if (
    msg.type === 'result' ||
    typeof msg.response === 'string' ||
    msg.structured_output !== undefined ||
    typeof msg.status === 'string'
  ) {
    return msg;
  }

  return null;
}

/**
 * Builds the agy argv. `--print=` MUST be a single token with an empty value: a bare `--print`
 * (Go string flag) swallows the next flag as its prompt (exit code 2). The prompt itself is
 * delivered over stdin as NDJSON (see buildAgyStdin).
 */
export function buildAgyArgs({ readOnly = false, sandbox = true, model, effort } = {}) {
  const args = [
    '--print=',
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
    '--mode',
    readOnly ? 'plan' : 'accept-edits',
  ];
  if (sandbox) args.push('--sandbox');
  if (model) args.push('--model', model);
  const modelHasEffortSuffix = typeof model === 'string' && /-(low|medium|high|xhigh|max)$/i.test(model);
  if (effort && !modelHasEffortSuffix) args.push('--effort', effort);
  return args;
}

/**
 * One NDJSON line (one turn) for `--input-format stream-json`: {"event":"user","message":{"content":...}}.
 */
export function buildAgyStdin(prompt, systemPrompt) {
  const combined = systemPrompt ? `${systemPrompt}

---

${prompt}` : String(prompt ?? '');
  const content = combined.startsWith('/') ? ` ${combined}` : combined;
  return `${JSON.stringify({ event: 'user', message: { content } })}
`;
}

/**
 * Runs a single Antigravity CLI turn in `cwd`, feeding the prompt over stdin as one stream-json user event.
 */
export function runAgy({
  bin = 'agy',
  prompt,
  systemPrompt,
  model,
  effort,
  cwd,
  readOnly = false,
  sandbox = true,
  timeoutMs = 1800000,
  stallTimeoutMs = 300000,
  signal,
  onEvent,
}) {
  const args = buildAgyArgs({ readOnly, sandbox, model, effort });
  const stdinPayload = buildAgyStdin(prompt, systemPrompt);

  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error('Run cancelled'));

    const child = spawn(bin, args, {
      cwd,
      env: childEnv(),
      shell: false,
      windowsHide: true,
      detached: process.platform !== 'win32',
    });

    let finalEnvelope = null;
    const streamedTextChunks = [];
    let rawStdout = '';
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
      rawStdout += `${line}\n`;
      const maybeResult = parseAgyStreamLine(line, { onEvent, streamedTextChunks });
      if (maybeResult) finalEnvelope = maybeResult;
    });

    child.stderr.on('data', (c) => {
      resetStallTimer();
      stderr += c.toString('utf8');
      if (stderr.length > MAX_STDERR_CHARS) stderr = stderr.slice(-MAX_STDERR_CHARS);
    });

    child.on('error', (err) =>
      finish(() => reject(new Error(`Cannot start Antigravity CLI ("${bin}"): ${err.message}`))),
    );

    child.on('close', (code) =>
      finish(() => {
        if (signal?.aborted) return reject(new Error('Run cancelled'));
        if (stalled) {
          return reject(
            Object.assign(new Error(`Antigravity CLI stream stalled after ${stallTimeoutMs} ms without output`), {
              code: 'AGENT_STALLED',
            }),
          );
        }
        if (timedOut) return reject(new Error(`Antigravity CLI timed out after ${timeoutMs} ms`));

        if (!finalEnvelope && rawStdout.trim().startsWith('{')) {
          try {
            const parsed = JSON.parse(rawStdout.trim());
            finalEnvelope = parsed.result && typeof parsed.result === 'object' ? parsed.result : parsed;
          } catch {
            // handled below
          }
        }

        if (
          finalEnvelope?.status &&
          ['ERROR', 'FAILED', 'CANCELED'].includes(String(finalEnvelope.status).toUpperCase())
        ) {
          return reject(
            Object.assign(
              new Error(`Antigravity CLI error: ${redact(String(finalEnvelope.error ?? finalEnvelope.status))}`),
              { agyError: finalEnvelope.error ?? null, exitCode: code },
            ),
          );
        }

        if (code !== 0 && !finalEnvelope) {
          const err = new Error(`Antigravity CLI exited (code ${code}): ${redact(stderr.trim() || rawStdout.trim())}`);
          if (code === 2) Object.assign(err, { code: 'AGY_USAGE_ERROR', exitCode: 2 });
          return reject(err);
        }

        const textOut =
          finalEnvelope?.structured_output !== undefined
            ? JSON.stringify(finalEnvelope.structured_output)
            : String(
                finalEnvelope?.response ??
                  finalEnvelope?.result ??
                  streamedTextChunks.join('') ??
                  '',
              ).trim();

        const u = finalEnvelope?.usage ?? {};
        resolve({
          provider: 'agy',
          text: textOut,
          usage: {
            inputTokens: (u.input_tokens ?? u.inputTokens ?? 0) + (u.cache_read_tokens ?? 0),
            outputTokens: (u.output_tokens ?? u.outputTokens ?? 0) + (u.thinking_tokens ?? 0),
          },
          turns: finalEnvelope?.num_turns ?? null,
        });
      }),
    );

    child.stdin.on('error', () => {});
    child.stdin.end(stdinPayload, 'utf8');
  });
}

export { parseAgyStreamLine as parseAgyLine };
