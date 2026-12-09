import { EventEmitter } from 'node:events';

// Commands that are outright destructive/malicious and NEVER even offered for approval.
const HARD_BLOCKED_PATTERNS = [
  /\brm\s+-rf\s+\/($|\s)/i,
  /\bformat\s+[a-z]:/i,
  /\bdel\s+\/[sqf]/i,
  /\bshutdown\b/i,
  /\bcurl\b.*\|\s*(sh|bash|powershell|pwsh)/i,
  /\biwr\b.*\|\s*iex/i,
];

// Commands that are non-allowlisted by default, yet safe to run IF the user clicks Approve in Smart Gate.
const GATED_SAFE_BINARIES = new Set([
  'npm',
  'npx',
  'pnpm',
  'yarn',
  'node',
  'python',
  'pytest',
  'pip',
  'git',
  'cargo',
  'go',
  'dotnet',
  'pio',
  'platformio',
  'tsc',
]);


// ---------------------------------------------------------------------------------------------
// Read-only command allowlist (policy "allow"): grep / ls / test / sha256sum / md5sum / ffprobe.
// Everything is tokenized by hand (no shell is ever used), flags are whitelisted per binary and
// every path argument must be a plain workspace-relative path. Anything unrecognized falls through
// to the legacy block/ask flow, never to "allow".
// ---------------------------------------------------------------------------------------------

const NODE_EVAL_FLAGS = new Set(['-e', '--eval', '-p', '--print', '-pe', '-ep']);

const BLOCKED_PATH_SEGMENTS = new Set(['.git', 'data', 'logs']);
const BLOCKED_FILE_PREFIX_RE = /^(id_rsa|id_ed25519|credentials|\.npmrc|\.netrc)/i;
const BLOCKED_FILE_EXT_RE = /\.(pem|key|p12|pfx|db|sqlite|sqlite3)$/i;
const WINDOWS_RESERVED_NAME_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

/**
 * Splits a command into tokens. Quoted segments ('...' or "...") are merged into the token
 * (no escapes). Returns null on unsafe input: unclosed quote, shell operators, control chars.
 * `|` is tolerated only inside quotes and is reported via `pipe` so only grep can accept it.
 */
function tokenizeReadOnly(command) {
  const tokens = [];
  let cur = '';
  let has = false;
  let pipe = false;
  let quote = null;
  const push = () => {
    if (has) tokens.push({ value: cur, pipe });
    cur = '';
    has = false;
    pipe = false;
  };
  for (const ch of command) {
    if (/[\u0000-\u001f\u007f]/.test(ch)) return null;
    if (/[;&`$<>]/.test(ch)) return null;
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        if (ch === '|') pipe = true;
        cur += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      has = true;
      continue;
    }
    if (ch === '|') return null;
    if (ch === ' ' || ch === '\t') {
      push();
      continue;
    }
    cur += ch;
    has = true;
  }
  if (quote) return null;
  push();
  return tokens;
}

export function isSafeRelativePath(tok) {
  if (!tok || typeof tok !== 'string' || tok.length > 260) return false;
  if (/[\u0000-\u001f\u007f]/.test(tok)) return false;
  if (/^[-/\\~]/.test(tok)) return false;
  if (/^[a-zA-Z]:/.test(tok)) return false;
  if (/[\[\]*?{}~$%=:|"<>]/.test(tok)) return false;
  const segs = tok.split(/[\\/]/);
  for (const seg of segs) {
    if (!seg || seg === '.') continue;
    if (seg === '..') return false;
    const clean = seg.replace(/[. ]+$/, '').toLowerCase();
    if (!clean) return false;
    const stem = clean.split('.')[0].replace(/ +$/, '');
    if (WINDOWS_RESERVED_NAME_RE.test(stem)) return false;
    if (clean.startsWith('.env')) return false;
    if (BLOCKED_PATH_SEGMENTS.has(clean)) return false;
    if (BLOCKED_FILE_PREFIX_RE.test(clean)) return false;
    if (BLOCKED_FILE_EXT_RE.test(clean)) return false;
  }
  return true;
}

const GREP_SHORT = /^-[nilHhcEFwsvIq]+$/;
const GREP_NUM = /^-[mABC]$/;
const GREP_NUM_ATTACHED = /^-[nilHhcEFwsvIq]*[mABC]\d{1,4}$/;
const GREP_LONG_FLAGS = new Set([
  '--line-number',
  '--ignore-case',
  '--files-with-matches',
  '--count',
  '--no-messages',
]);

function allowGrep(toks) {
  const flags = [];
  const paths = [];
  let pattern = null;
  for (let i = 0; i < toks.length; i++) {
    const { value: v, pipe } = toks[i];
    if (pattern === null && !v.startsWith('-')) {
      pattern = v;
      continue;
    }
    if (pipe) return null;
    if (v.startsWith('--')) {
      if (!GREP_LONG_FLAGS.has(v)) return null;
      flags.push(v);
    } else if (v.startsWith('-')) {
      if (GREP_NUM.test(v)) {
        const next = toks[i + 1]?.value;
        if (!next || !/^\d{1,4}$/.test(next)) return null;
        flags.push(v, next);
        i++;
      } else if (GREP_SHORT.test(v) || GREP_NUM_ATTACHED.test(v)) {
        flags.push(v);
      } else {
        return null;
      }
    } else {
      if (!isSafeRelativePath(v)) return null;
      paths.push(v);
    }
  }
  if (pattern === null || paths.length === 0) return null;
  return { args: [...flags, '-e', pattern, ...paths], pathArgs: paths };
}

function allowSimple(toks, { flagRe, minPaths = 0 }) {
  const args = [];
  const pathArgs = [];
  for (const { value: v, pipe } of toks) {
    if (pipe) return null;
    if (v.startsWith('-')) {
      if (!flagRe || !flagRe.test(v)) return null;
      args.push(v);
      continue;
    }
    if (!isSafeRelativePath(v)) return null;
    pathArgs.push(v);
    args.push(v);
  }
  if (pathArgs.length < minPaths) return null;
  return { args, pathArgs };
}

const TEST_FLAGS = new Set(['-e', '-f', '-d', '-s', '-r', '-w', '-x', '-L']);

function allowTest(toks) {
  let vals = toks.map((t) => t.value);
  if (toks.some((t) => t.pipe)) return null;
  if (vals[0] === '!') vals = vals.slice(1);
  if (vals.length !== 2 || !TEST_FLAGS.has(vals[0]) || !isSafeRelativePath(vals[1])) return null;
  return { args: toks.map((t) => t.value), pathArgs: [vals[1]] };
}

const FFPROBE_VALUE_FLAGS = new Set(['-v', '-show_entries', '-of', '-select_streams']);
const FFPROBE_BARE_FLAGS = new Set(['-show_format', '-show_streams', '-count_frames']);
const FFPROBE_VALUE_RE = /^[A-Za-z0-9_=,.:-]+$/;

function allowFfprobe(toks) {
  const args = [];
  const pathArgs = [];
  for (let i = 0; i < toks.length; i++) {
    const { value: v, pipe } = toks[i];
    if (pipe) return null;
    if (FFPROBE_BARE_FLAGS.has(v)) {
      args.push(v);
    } else if (FFPROBE_VALUE_FLAGS.has(v)) {
      const next = toks[i + 1];
      if (!next || next.pipe || !FFPROBE_VALUE_RE.test(next.value) || next.value.includes('//') || next.value.startsWith('-')) {
        return null;
      }
      args.push(v, next.value);
      i++;
    } else if (v === '-i') {
      const next = toks[i + 1];
      if (!next || next.pipe || !isSafeRelativePath(next.value)) return null;
      args.push(v, next.value);
      pathArgs.push(next.value);
      i++;
    } else if (!v.startsWith('-') && isSafeRelativePath(v)) {
      args.push(v);
      pathArgs.push(v);
    } else {
      return null;
    }
  }
  return pathArgs.length === 1 ? { args, pathArgs } : null;
}

function classifyReadOnly(normalized, raw) {
  const toks = tokenizeReadOnly(raw);
  if (!toks || toks.length === 0) return null;
  const bin = toks[0].value.toLowerCase();
  if (toks[0].pipe) return null;
  const rest = toks.slice(1);
  let parsed = null;
  switch (bin) {
    case 'grep':
      parsed = allowGrep(rest);
      break;
    case 'ls':
      parsed = allowSimple(rest, { flagRe: /^-[laht1dF]+$/ });
      break;
    case 'test':
      parsed = allowTest(rest);
      break;
    case 'sha256sum':
    case 'md5sum':
      parsed = allowSimple(rest, { flagRe: /^-b$/, minPaths: 1 });
      break;
    case 'ffprobe':
      parsed = allowFfprobe(rest);
      break;
    default:
      return null;
  }
  if (!parsed) return null;
  return {
    policy: 'allow',
    reason: 'Read-only verification command',
    program: bin,
    args: parsed.args,
    pathArgs: parsed.pathArgs,
    display: normalized,
    readOnly: true,
  };
}

function isNodeEval(tokens) {
  const bin = tokens[0].split(/[\\/]/).pop().replace(/\.exe$/i, '').toLowerCase();
  if (bin !== 'node') return false;
  return tokens.slice(1).some(
    (t) =>
      NODE_EVAL_FLAGS.has(t) ||
      /^--(eval|print)=/i.test(t) ||
      /^-[a-z]*[ep]/i.test(t),
  );
}

/**
 * Evaluates a candidate command that failed the zero-prompt allowlist.
 * Returns { policy: 'block' | 'ask' | 'allow', reason, program, args, display }.
 * `allow` is reserved for a strict read-only allowlist (grep/ls/test/sha256sum/md5sum/ffprobe).
 */
export function classifyExtraCommand(command) {
  const rawCommand = String(command ?? '').trim();
  const normalized = String(command ?? '').trim().replace(/\s+/g, ' ');
  if (!normalized) return { policy: 'block', reason: 'Empty command' };

  for (const pat of HARD_BLOCKED_PATTERNS) {
    if (pat.test(normalized)) {
      return { policy: 'block', reason: 'Hard-blocked destructive pattern' };
    }
  }

  if (/[\u0000-\u001f\u007f]/.test(rawCommand)) {
    return { policy: 'block', reason: 'Control characters are not allowed' };
  }

  const readOnly = classifyReadOnly(normalized, rawCommand);
  if (readOnly) return readOnly;

  // `node -e` cannot be proven read-only statically (child_process, fetch, dynamic import, eval...)
  const rawTokens = tokenizeReadOnly(rawCommand);
  const evalCheckTokens = rawTokens?.length ? rawTokens.map((t) => t.value) : normalized.split(' ').filter(Boolean);
  if (evalCheckTokens.length && isNodeEval(evalCheckTokens)) {
    return {
      policy: 'block',
      reason: 'node -e không thể xác minh chỉ-đọc; dùng grep/ls/test hoặc `node <file.js>`',
    };
  }

  // Disallow shell chaining/redirection so spawn(shell:false) stays deterministic
  if (/[;&|`$<>]/.test(normalized)) {
    return { policy: 'block', reason: 'Shell operators are not allowed' };
  }

  const parts = normalized.split(' ').filter(Boolean);
  const bin = parts[0].toLowerCase().replace(/\.exe$/, '');
  if (!GATED_SAFE_BINARIES.has(bin)) {
    return { policy: 'block', reason: `Binary "${parts[0]}" is not in gated binary list` };
  }

  return {
    policy: 'ask',
    reason: `Command "${normalized}" is outside auto-allowlist (requires Smart Gate approval)`,
    program: bin,
    args: parts.slice(1),
    display: normalized,
  };
}

/**
 * Assesses workspace file changes before completion/review for high-risk modifications.
 */
export function assessChangesRisk(changes, { maxAutoDeleteFiles = 3 } = {}) {
  const deleted = changes.filter((c) => c.status === 'deleted').map((c) => c.path);
  const pkgChanged = changes.some((c) => c.path === 'package.json' || c.path.endsWith('/package.json'));

  const reasons = [];
  if (deleted.length >= maxAutoDeleteFiles) {
    reasons.push(`Xóa ${deleted.length} file hiện có (${deleted.slice(0, 6).join(', ')})`);
  }
  if (pkgChanged && deleted.length > 0) {
    reasons.push('Thay đổi package.json kèm xóa file');
  }

  if (reasons.length === 0) return { risky: false };
  return {
    risky: true,
    kind: 'mass_delete',
    title: `Smart Gate: Kiểm tra thay đổi nhạy cảm (${reasons.join('; ')})`,
    details: {
      deletedFiles: deleted,
      modifiedCount: changes.filter((c) => c.status === 'modified').length,
      createdCount: changes.filter((c) => c.status === 'created').length,
      reasons,
    },
  };
}

/**
 * Coordinates Smart Gate pause/resume promises across the pipeline, Web UI, and Telegram Bot.
 * Emits:
 *   - 'approval_created' (approval, run)
 *   - 'approval_resolved' (approval, run)
 */
export function createSmartGate({ store, timeoutMs = 3600 * 1000 }) {
  const bus = new EventEmitter();
  const waiters = new Map(); // approvalId -> { resolve, timer, prevStage }

  /**
   * Pauses a running pipeline until the user approves/rejects on Web or Telegram.
   * Resolves to { approved: boolean, approval }.
   */
  function requestApproval({ runId, kind, title, details = {}, signal, onEmit }) {
    if (signal?.aborted) return Promise.reject(new Error('Run cancelled'));

    const runBefore = store.getRun(runId);
    const prevStage = runBefore?.stage ?? 'CODE';
    const approval = store.createApproval({ runId, kind, title, details });
    const updatedRun = store.updateRun(runId, { status: 'waiting_approval', stage: 'SMART_GATE' });

    onEmit?.({
      type: 'approval_required',
      stage: 'SMART_GATE',
      message: title,
      data: approval,
    });
    bus.emit('approval_created', approval, updatedRun);

    return new Promise((resolve, reject) => {
      const cleanup = () => {
        const w = waiters.get(approval.id);
        if (w?.timer) clearTimeout(w.timer);
        waiters.delete(approval.id);
        signal?.removeEventListener('abort', onAbort);
      };

      const onAbort = () => {
        cleanup();
        store.resolveApproval(approval.id, { status: 'rejected', decidedBy: 'system' });
        reject(new Error('Run cancelled'));
      };

      const timer = setTimeout(() => {
        cleanup();
        const timedOut = store.resolveApproval(approval.id, { status: 'rejected', decidedBy: 'timeout' });
        store.updateRun(runId, { status: 'running', stage: prevStage });
        onEmit?.({
          type: 'approval_resolved',
          stage: prevStage,
          message: `Smart Gate hết thời gian chờ → Tự động từ chối: ${title}`,
          data: timedOut,
        });
        bus.emit('approval_resolved', timedOut, store.getRun(runId));
        resolve({ approved: false, approval: timedOut });
      }, timeoutMs);

      signal?.addEventListener('abort', onAbort, { once: true });
      waiters.set(approval.id, {
        prevStage,
        timer,
        resolve: (resolvedApproval) => {
          cleanup();
          store.updateRun(runId, { status: 'running', stage: prevStage });
          onEmit?.({
            type: 'approval_resolved',
            stage: prevStage,
            message: `Smart Gate [${resolvedApproval.status.toUpperCase()} bởi ${resolvedApproval.decidedBy}]: ${title}`,
            data: resolvedApproval,
          });
          bus.emit('approval_resolved', resolvedApproval, store.getRun(runId));
          resolve({ approved: resolvedApproval.status === 'approved', approval: resolvedApproval });
        },
      });
    });
  }

  /**
   * Resolves a pending approval from Web UI or Telegram Bot.
   * When `rememberForWorkspace` is true on an approved `risky_command`, persists each command
   * in `workspace_allowlist` so future runs on that workspace execute hands-off.
   */
  function decide(approvalId, status, decidedBy = 'web', { rememberForWorkspace = false } = {}) {
    const resolved = store.resolveApproval(approvalId, { status, decidedBy });
    if (!resolved) return null;

    if (
      status === 'approved' &&
      rememberForWorkspace &&
      resolved.kind === 'risky_command' &&
      typeof store.addWorkspaceAllowRule === 'function'
    ) {
      const wsName = resolved.details?.workspaceName;
      const cmds = Array.isArray(resolved.details?.commands) ? resolved.details.commands : [];
      if (wsName) {
        for (const cmd of cmds) {
          store.addWorkspaceAllowRule(wsName, cmd, decidedBy);
        }
      }
    }

    const waiter = waiters.get(approvalId);
    if (waiter) {
      waiter.resolve(resolved);
    } else {
      bus.emit('approval_resolved', resolved, store.getRun(resolved.runId));
    }
    return resolved;
  }

  return {
    bus,
    requestApproval,
    decide,
    listPending: () => store.listPendingApprovals(),
    getApproval: (id) => store.getApproval(id),
  };
}
