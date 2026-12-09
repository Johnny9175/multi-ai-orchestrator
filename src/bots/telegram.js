// Zero-dependency Telegram Bot Remote Control & Full Autopilot Bridge:
// - Smart Gate 1-tap Approve / Reject / "Always Allow for this Workspace"
// - 1-tap Post-Run Actions: View Diff, Merge into main, Rollback branch
// - Reply-to-Iterate: reply directly to any completed task message to continue working on its branch
// - `/goal` Epic DAG decomposition, `/digest` Morning Digest, Quota Sleep & Auto-Wake alerts
// - `/pair <code>` chat pairing, `/chat` plain Q&A with Claude (no tools), `/menu` quick actions
import dns from 'node:dns';
import { randomBytes } from 'node:crypto';
import { log, redact } from '../logger.js';

dns.setDefaultResultOrder('ipv4first');

const STAGE_ICONS = {
  QUEUED: '⏳',
  DECOMPOSE: '🧠',
  PLAN: '📐',
  CODE: '💻',
  TEST: '🧪',
  SMOKE: '🩺',
  DEBUG: '🔧',
  SMART_GATE: '🛡️',
  REVIEW: '🔍',
  DECIDE: '⚖️',
  DONE: '🏁',
};

const TG_MAX = 4000; // below Telegram's 4096 hard limit
const UNAUTH_HINT_INTERVAL_MS = 10 * 60 * 1000;
const BOT_COMMANDS = [
  { command: 'menu', description: 'Menu thao tác nhanh' },
  { command: 'chat', description: 'Chat với AI (Claude)' },
  { command: 'new', description: 'Xóa ngữ cảnh chat AI' },
  { command: 'status', description: 'Trạng thái hệ thống' },
  { command: 'digest', description: 'Báo cáo tổng kết 24h' },
  { command: 'quota', description: 'Hạn mức Claude / Antigravity' },
  { command: 'workspaces', description: 'Danh sách workspace' },
  { command: 'task', description: 'Giao việc: /task <project> | <yêu cầu> (có nút chọn chế độ)' },
  { command: 'goal', description: 'Mục tiêu lớn: /goal <project> | <mục tiêu>' },
  { command: 'cancel', description: 'Hủy task: /cancel [mã]' },
  { command: 'help', description: 'Hướng dẫn' },
  { command: 'id', description: 'Xem Chat ID' },
];

const CHAT_FAIL_TEXT = {
  busy: '⏳ Đang xử lý câu trước, đợi chút rồi gửi tiếp nhé.',
  busy_global: '⏳ Hệ thống đang bận với các chat khác, thử lại sau ít giây.',
  daily_cap: '🛑 Đã đạt trần chat hôm nay (TELEGRAM_CHAT_MAX_PER_DAY). Thử lại vào ngày mai.',
  provider_down: '⚠️ Claude đang tạm vô hiệu hóa, thử lại sau.',
  token_cap: '🛑 Cuộc trò chuyện quá dài so với trần token (MAX_TOKENS_PER_RUN). Gõ /new để bắt đầu lại.',
  tool_blocked: '🛡️ AI cố dùng công cụ — đã chặn. Chat Telegram chỉ là hỏi đáp thuần.',
  agy_unsupported: '⚠️ AGY chat chưa hỗ trợ (không đảm bảo cách ly file). Dùng Claude: /chat claude',
  provider_error: '❌ Không lấy được phản hồi từ AI. Thử lại sau.',
  empty_answer: '❌ AI trả về phản hồi trống. Thử lại.',
  empty: 'Hãy nhập nội dung câu hỏi.',
};

const PICKER_TTL_MS = 10 * 60 * 1000;
const PICKER_MAX_ENTRIES = 50;
const AUTOPILOT_CODES = { g: 'guarded', t: 'trusted', o: 'overnight' };
const PRESET_CODES = { h: 'hybrid', c: 'claude', a: 'agy' };
const AUTOPILOT_LABEL = { guarded: '🛡️ Guarded', trusted: '🤝 Trusted', overnight: '🌙 Overnight' };
const PRESET_LABEL = { hybrid: 'Hybrid', claude: 'Claude', agy: 'AGY' };

function shortId(id) {
  return String(id ?? '').slice(0, 8);
}

function fmtTokens(n) {
  const num = Number(n) || 0;
  if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(2)}M`;
  if (num >= 1_000) return `${(num / 1_000).toFixed(1)}k`;
  return String(num);
}

function parseTaskFlags(headTokens) {
  const workspace = headTokens.find((t) => !t.startsWith('--'));
  const flags = new Set(headTokens.filter((t) => t.startsWith('--')).map((t) => t.toLowerCase()));
  const preset = flags.has('--agy') ? 'agy' : flags.has('--claude') ? 'claude' : undefined;
  const autopilotMode = flags.has('--overnight')
    ? 'overnight'
    : flags.has('--trusted')
      ? 'trusted'
      : flags.has('--guarded')
        ? 'guarded'
        : undefined;
  const gitBranch = flags.has('--branch') || autopilotMode === 'overnight';
  const gitPush = flags.has('--push');
  let thinkingLevel = null;
  for (const f of flags) {
    if (['--off', '--low', '--medium', '--high', '--xhigh', '--max'].includes(f)) {
      thinkingLevel = f.slice(2);
    } else if (f.startsWith('--effort=')) {
      const val = f.slice(9);
      if (['off', 'low', 'medium', 'high', 'xhigh', 'max'].includes(val)) thinkingLevel = val;
    }
  }
  return { workspace, preset, autopilotMode, gitBranch, gitPush, thinkingLevel };
}

/**
 * Exact command parsing: "/task@my_bot do x" -> { cmd: 'task', arg: 'do x' }; "/taskfoo" -> cmd 'taskfoo'.
 * Returns null for non-commands, and { cmd: null } when addressed to a different bot (@other_bot).
 */
export function parseCommand(text, botUsername = null) {
  const m = /^\/([A-Za-z0-9_]+)(?:@([A-Za-z0-9_]+))?(?:\s+([\s\S]*))?$/.exec(String(text ?? '').trim());
  if (!m) return null;
  if (m[2] && botUsername && m[2].toLowerCase() !== String(botUsername).toLowerCase()) {
    return { cmd: null, arg: '' };
  }
  return { cmd: m[1].toLowerCase(), arg: (m[3] ?? '').trim() };
}

/** Splits at line boundaries into chunks <= max chars, never cutting a surrogate pair. */
export function splitMessage(text, max = TG_MAX) {
  const s = String(text ?? '');
  if (s.length <= max) return [s];
  const out = [];
  let cur = null;
  for (const line of s.split('\n')) {
    let rest = line;
    while (rest.length > max) {
      if (cur !== null) {
        out.push(cur);
        cur = null;
      }
      let cut = max;
      const code = rest.charCodeAt(cut - 1);
      if (code >= 0xd800 && code <= 0xdbff) cut -= 1;
      out.push(rest.slice(0, cut));
      rest = rest.slice(cut);
    }
    if (cur === null) cur = rest;
    else if (cur.length + 1 + rest.length <= max) cur += `\n${rest}`;
    else {
      out.push(cur);
      cur = rest;
    }
  }
  if (cur !== null) out.push(cur);
  return out;
}

function classifyTelegramError(err) {
  if (err?.errorCode === 401 || err?.errorCode === 404) return 'invalid_token';
  if (err?.kind === 'network') return 'network';
  return 'unknown';
}

function makeTgError(message, extra = {}) {
  return Object.assign(new Error(redact(String(message))), extra);
}

export function startTelegramBot({
  botToken,
  apiBaseUrl = 'https://api.telegram.org',
  allowedChatIds = [],
  store,
  queueRunner,
  smartGate,
  quotaMonitor,
  scheduler = null,
  listWorkspaces,
  providerHealth = null,
  routing = {},
  pickerTtlMs = PICKER_TTL_MS,
  chatService = null,
  pairing = null,
  onPaired = null,
  onStatusChange = null,
}) {
  const allowedSet = new Set(allowedChatIds.map((x) => String(x).trim()).filter(Boolean));

  if (!botToken) {
    return {
      enabled: false,
      connected: false,
      botUsername: null,
      getStatus: () => ({ connected: false, botUsername: null, lastError: null }),
      addAllowedChat: (id) => allowedSet.add(String(id)),
      removeAllowedChat: (id) => allowedSet.delete(String(id)),
      listAllowedChats: () => [...allowedSet],
      sendTest: async () => 0,
      async stop() {},
    };
  }

  const apiBase = `${apiBaseUrl.replace(/\/+$/, '')}/bot${botToken}`;
  let stopped = false;
  let halted = false; // token rejected by Telegram: polling stops until a new token restarts the bot
  let offset = 0;
  let connected = false;
  let botUsername = null;
  let lastError = null; // 'invalid_token' | 'network' | 'unknown' | null
  let identityBusy = false;
  let commandsRegistered = false;
  let sleepWake = null;
  const activeCtrls = new Set();
  const inflight = new Set();
  const subs = [];
  const unauthHintAt = new Map();

  const progressMessages = new Map(); // runId -> Map<chatId, messageId>
  const approvalMessages = new Map(); // approvalId -> Map<chatId, messageId>
  const pendingTasks = new Map(); // picker token -> { chatId, userId, messageId, ... } (in-memory, nothing enqueued yet)

  // Persistent map of `${chatId}:${messageId}` -> runId so replying to a finished task message triggers follow-up!
  const savedReplies = store.getSetting('telegramReplyMap', {});
  const replyRunMap = new Map(Object.entries(savedReplies || {}));

  function rememberReplyTargets(sentMap, runId) {
    for (const [chatId, msgId] of sentMap) {
      replyRunMap.set(`${chatId}:${msgId}`, runId);
    }
    try {
      const entries = [...replyRunMap.entries()].slice(-80);
      store.setSetting('telegramReplyMap', Object.fromEntries(entries));
    } catch {}
  }

  function setStatus({ nextConnected, nextError }) {
    const changed = connected !== nextConnected || lastError !== nextError;
    connected = nextConnected;
    lastError = nextError;
    if (changed) {
      try {
        onStatusChange?.();
      } catch {}
    }
  }

  function sleep(ms) {
    return new Promise((resolve) => {
      const t = setTimeout(() => {
        sleepWake = null;
        resolve();
      }, ms);
      sleepWake = () => {
        clearTimeout(t);
        sleepWake = null;
        resolve();
      };
    });
  }

  async function tgCallOnce(method, body, timeoutMs) {
    const ctrl = new AbortController();
    activeCtrls.add(ctrl);
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      let res;
      try {
        res = await fetch(`${apiBase}/${method}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
          signal: ctrl.signal,
        });
      } catch (err) {
        throw makeTgError(`Telegram ${method} network error: ${err?.message ?? 'unknown'}`, { kind: 'network' });
      }
      const json = await res.json().catch(() => null);
      if (!json) {
        throw makeTgError(`Telegram ${method} HTTP ${res.status}`, {
          errorCode: res.status,
          kind: res.status >= 500 ? 'network' : 'unknown',
        });
      }
      if (!json.ok) {
        throw makeTgError(json.description || `Telegram ${method} failed`, {
          errorCode: json.error_code ?? res.status,
          retryAfter: json.parameters?.retry_after,
          kind: (json.error_code ?? res.status) >= 500 ? 'network' : 'api',
        });
      }
      return json.result;
    } finally {
      clearTimeout(timer);
      activeCtrls.delete(ctrl);
    }
  }

  async function tgCall(method, body = {}, timeoutMs = 35000) {
    try {
      return await tgCallOnce(method, body, timeoutMs);
    } catch (err) {
      if (err.errorCode === 429 && Number(err.retryAfter) > 0 && Number(err.retryAfter) <= 5 && !stopped) {
        await sleep(Number(err.retryAfter) * 1000);
        if (stopped) throw err;
        return tgCallOnce(method, body, timeoutMs);
      }
      throw err;
    }
  }

  // Sends text split into <= 4000-char messages; the keyboard goes on the last one. Returns the last message.
  async function sendText(chatId, text, replyMarkup = undefined) {
    const safe = redact(String(text ?? ''));
    const chunks = splitMessage(safe.trim() ? safe : '(trống)', TG_MAX);
    let last = null;
    for (let i = 0; i < chunks.length; i++) {
      const isLast = i === chunks.length - 1;
      last = await tgCall('sendMessage', {
        chat_id: chatId,
        text: chunks[i],
        ...(isLast && replyMarkup ? { reply_markup: replyMarkup } : {}),
      });
    }
    return last;
  }

  async function editText(chatId, messageId, text, replyMarkup = undefined) {
    try {
      await tgCall('editMessageText', {
        chat_id: chatId,
        message_id: messageId,
        text: redact(String(text ?? '')).slice(0, TG_MAX),
        ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
      });
    } catch (err) {
      if (!/not modified/i.test(err.message)) {
        log('warn', 'Telegram editMessageText failed', { chatId, error: err.message });
      }
    }
  }

  async function broadcast(text, replyMarkup = undefined) {
    const sent = new Map();
    for (const chatId of [...allowedSet]) {
      try {
        const msg = await sendText(chatId, text, replyMarkup);
        sent.set(chatId, msg.message_id);
      } catch (err) {
        log('warn', 'Telegram broadcast failed', { chatId, error: err.message });
      }
    }
    return sent;
  }

  function on(bus, event, handler) {
    const wrapped = async (...args) => {
      try {
        await handler(...args);
      } catch (err) {
        log('error', 'Telegram event handler error', { event, error: err.message });
      }
    };
    bus.on(event, wrapped);
    subs.push(() => bus.off(event, wrapped));
  }

  function formatProgressCard(run) {
    const icon = STAGE_ICONS[run.stage] ?? '⚙️';
    return [
      `${icon} AI Orchestrator · #${shortId(run.id)}`,
      `📂 Project: ${run.workspace}${run.branchName ? ` (${run.branchName})` : ''}`,
      `🤖 Chế độ: ${run.preset} · Autopilot: ${run.autopilotMode || 'trusted'}`,
      `📍 Giai đoạn: ${run.stage} (${run.status})`,
      `📝 Việc: ${run.task.slice(0, 220)}${run.task.length > 220 ? '…' : ''}`,
    ].join('\n');
  }

  function formatDigestText(summary, quotaSnap = null) {
    const lines = [
      '🌅 BÁO CÁO AUTOPILOT (24H QUA)',
      `✅ Hoàn tất đạt chuẩn: ${summary.approvedCount} task`,
      `❌ Thất bại / Dừng: ${summary.failedCount} task`,
      `📥 Đang chờ hàng đợi: ${summary.queuedCount} · 😴 Ngủ chờ Quota: ${summary.sleepingCount}`,
    ];
    if (summary.branchesReady?.length > 0) {
      lines.push('\n🔀 Nhánh sẵn sàng Merge vào main:');
      for (const b of summary.branchesReady.slice(0, 6)) {
        lines.push(`• [${b.workspace}] ${b.branchName} (#${shortId(b.id)})`);
      }
    }
    if (quotaSnap?.claude) {
      const c = quotaSnap.claude;
      lines.push(
        `\n🔋 Quota Claude 5h: ${c.active5h ? `${c.pct5h}%` : '0%'} · 7d: ${fmtTokens(c.weekTokens)} tokens`,
      );
    }
    return lines.join('\n');
  }

  // ---- Subscribe to Pipeline, Smart Gate, Quota & Digest Events (all wrapped; unsubscribed on stop) ----
  on(queueRunner.bus, 'run_started', async (run) => {
    if (allowedSet.size === 0) return;
    const sent = await broadcast(formatProgressCard(run), {
      inline_keyboard: [[{ text: '🛑 Hủy Task', callback_data: `cancel:${run.id}` }]],
    });
    progressMessages.set(run.id, sent);
  });

  on(queueRunner.bus, 'stage_changed', async (run) => {
    if (!run || run.stage === 'DONE') return;
    const tracked = progressMessages.get(run.id);
    if (!tracked) return;
    for (const [chatId, messageId] of tracked) {
      await editText(chatId, messageId, formatProgressCard(run), {
        inline_keyboard: [[{ text: '🛑 Hủy Task', callback_data: `cancel:${run.id}` }]],
      });
    }
  });

  on(queueRunner.bus, 'quota_sleep', async (run, wakeAt) => {
    progressMessages.delete(run.id);
    if (allowedSet.size === 0) return;
    await broadcast(
      `😴 TẠM NGỦ CHỜ HỒI QUOTA · #${shortId(run.id)}\n📂 Project: ${run.workspace}\n⏰ Tự động thức dậy chạy tiếp lúc: ${new Date(wakeAt).toLocaleString('vi-VN')}`,
      { inline_keyboard: [[{ text: '🛑 Hủy Task', callback_data: `cancel:${run.id}` }]] },
    );
  });

  if (providerHealth?.bus) {
    on(providerHealth.bus, 'provider_down', async ({ provider, reason, until }) => {
      if (allowedSet.size === 0) return;
      await broadcast(
        `⚠️ Provider ${provider} bị tạm vô hiệu đến ${new Date(until).toLocaleTimeString('vi-VN')}: ${redact(String(reason ?? ''))}`,
      );
    });
    on(providerHealth.bus, 'provider_recovered', async ({ provider }) => {
      if (allowedSet.size === 0) return;
      await broadcast(`✅ Provider ${provider} đã hoạt động trở lại`);
    });
    on(providerHealth.bus, 'hybrid_degraded', async ({ fell, expected, runs, ratioPct, thresholdPct }) => {
      if (allowedSet.size === 0) return;
      await broadcast(
        `⚠️ Hybrid đang chỉ còn Claude: ${fell}/${expected} role-call rơi về Claude (${ratioPct}%) trong ${runs} run gần nhất, vượt ngưỡng ${thresholdPct}%. Kiểm tra AGY/Gemini.`,
      );
    });
    on(providerHealth.bus, 'hybrid_recovered', async () => {
      if (allowedSet.size === 0) return;
      await broadcast('✅ Hybrid đã dùng lại AGY/Gemini');
    });
  }

  on(queueRunner.bus, 'guardrail', async (info) => {
    if (allowedSet.size === 0) return;
    if (info.kind === 'tokens_per_run') {
      await broadcast(
        `🛑 Đạt trần token · #${shortId(info.run.id)} [${info.run.workspace}] đã dừng: ${info.used}/${info.limit} token (MAX_TOKENS_PER_RUN).`,
      );
    } else if (info.kind === 'runs_per_day') {
      await broadcast(
        `🛑 Đạt trần ${info.limit} run/ngày (MAX_RUNS_PER_DAY): ${info.parked} task chuyển sang ngủ, tự thức dậy lúc ${new Date(info.wakeAt).toLocaleString('vi-VN')}.`,
      );
    }
  });

  on(queueRunner.bus, 'run_woken', async (run) => {
    if (allowedSet.size === 0) return;
    await broadcast(`⚡ Đã hồi Quota — Tự động đánh thức Task #${shortId(run.id)} [${run.workspace}] chạy tiếp!`);
  });

  if (scheduler?.bus) {
    on(scheduler.bus, 'morning_digest', async (summary) => {
      if (allowedSet.size === 0) return;
      const q = await quotaMonitor.getFullReport(false).catch(() => null);
      await broadcast(formatDigestText(summary, q));
    });
  }

  on(smartGate.bus, 'approval_created', async (approval, run) => {
    if (allowedSet.size === 0) return;
    const rawDetails = JSON.stringify(approval.details, null, 2) ?? '';
    const detailsText = rawDetails.length > 1100 ? `${rawDetails.slice(0, 1100)}…` : rawDetails;
    const text = [
      `🛡️ SMART GATE CẦN DUYỆT · #${shortId(approval.runId)}`,
      `📂 Project: ${run?.workspace ?? '?'}`,
      `⚠️ Lý do: ${approval.title}`,
      detailsText ? `\nChi tiết:\n${detailsText}` : '',
    ]
      .filter(Boolean)
      .join('\n');

    const rows = [
      [
        { text: '✅ Duyệt 1 lần', callback_data: `approve:${approval.id}` },
        { text: '❌ Từ chối', callback_data: `reject:${approval.id}` },
      ],
    ];
    if (approval.kind === 'risky_command') {
      rows.push([{ text: '🔓 Luôn cho phép trên Workspace này', callback_data: `allow_ws:${approval.id}` }]);
    }
    rows.push([{ text: '🛑 Hủy toàn bộ Task', callback_data: `cancel:${approval.runId}` }]);

    const sent = await broadcast(text, { inline_keyboard: rows });
    approvalMessages.set(approval.id, sent);
  });

  on(smartGate.bus, 'approval_resolved', async (approval) => {
    const tracked = approvalMessages.get(approval.id);
    if (!tracked) return;
    approvalMessages.delete(approval.id);
    const badge = approval.status === 'approved' ? '✅ ĐÃ DUYỆT' : '❌ ĐÃ TỪ CHỐI';
    const text = `🛡️ Smart Gate [${badge} bởi ${approval.decidedBy}]\n${approval.title}`;
    for (const [chatId, messageId] of tracked) {
      await editText(chatId, messageId, text);
    }
  });

  on(queueRunner.bus, 'run_finished', async (run) => {
    progressMessages.delete(run.id);
    if (allowedSet.size === 0) return;
    const fullRun = store.getRun(run.id) ?? run;
    const res = fullRun.result;
    const ok = fullRun.status === 'done' && res?.status === 'approved';
    const icon = ok ? '✅' : fullRun.status === 'cancelled' ? '🛑' : '❌';

    const lines = [
      `${icon} KẾT QUẢ TASK #${shortId(fullRun.id)} — ${(res?.status ?? fullRun.status).toUpperCase()}`,
      `📂 Project: ${fullRun.workspace}${fullRun.branchName ? ` (nhánh ${fullRun.branchName})` : ''}`,
      `📝 Việc: ${fullRun.task.slice(0, 180)}`,
    ];
    if (res) {
      lines.push(
        `🧪 Kiểm thử: ${res.tests.skipped ? 'Bỏ qua' : res.tests.passed ? 'PASS' : 'FAIL'}`,
        `📄 File thay đổi: ${res.changes.length} file${res.git?.rolledBack ? ' (đã Auto-Rollback sạch)' : ''}`,
        `🔍 Review: ${res.review?.summary ?? '(không có)'}`,
      );
    } else if (fullRun.error) {
      lines.push(`⚠️ Lỗi: ${fullRun.error}`);
    }
    lines.push('💬 Reply trực tiếp tin nhắn này để dặn AI sửa tiếp trên cùng nhánh.');

    const keyboard = [];
    const row1 = [];
    if (fullRun.hasPatch || res?.changes?.length > 0) {
      row1.push({ text: '📄 Xem Diff', callback_data: `diff:${fullRun.id}` });
    }
    if (ok && fullRun.branchName) {
      row1.push({ text: '🔀 Merge vào main', callback_data: `merge:${fullRun.id}` });
      row1.push({ text: '↩️ Rollback nhánh', callback_data: `rollback:${fullRun.id}` });
    }
    if (row1.length > 0) keyboard.push(row1);

    const sent = await broadcast(
      lines.join('\n'),
      keyboard.length > 0 ? { inline_keyboard: keyboard } : undefined,
    );
    rememberReplyTargets(sent, fullRun.id);
  });

  function findRunByPrefix(prefix) {
    const clean = String(prefix ?? '').trim().replace(/^#/, '');
    if (!clean) return null;
    const exact = store.getRun(clean);
    if (exact) return exact;
    return store.listRuns({ limit: 50 }).find((r) => r.id.startsWith(clean)) ?? null;
  }

  function menuKeyboard() {
    return {
      inline_keyboard: [
        [
          { text: '📊 Trạng thái', callback_data: 'menu:status' },
          { text: '📥 Hàng đợi / Digest', callback_data: 'menu:digest' },
        ],
        [
          { text: '🔋 Quota', callback_data: 'menu:quota' },
          { text: '📂 Workspaces', callback_data: 'menu:ws' },
        ],
        [
          { text: '💬 Chat Claude', callback_data: 'chat:claude' },
          { text: '💬 Chat AGY (chưa hỗ trợ)', callback_data: 'chat:agy' },
        ],
        [
          { text: '🧹 Chat mới (/new)', callback_data: 'chat:new' },
          { text: '❓ Trợ giúp', callback_data: 'menu:help' },
        ],
      ],
    };
  }

  function chatKeyboard() {
    return {
      inline_keyboard: [
        [
          { text: 'Claude', callback_data: 'chat:claude' },
          { text: 'AGY (chưa hỗ trợ)', callback_data: 'chat:agy' },
        ],
      ],
    };
  }

  function helpText() {
    return [
      '🤖 AI Control Plane — Full Autopilot',
      '',
      '• /menu — Menu thao tác nhanh',
      '• /chat [claude|agy] — Chọn AI để chat, rồi nhắn thẳng câu hỏi (chỉ hỏi đáp, AI không đụng tới file trên máy)',
      '• /new — Xóa ngữ cảnh chat AI',
      '• /workspaces — Xem danh sách thư mục dự án',
      '• /task <project> [cờ] | <yêu cầu> — Giao việc đơn (không có cờ chế độ → bot hiện nút chọn Autopilot & Preset)',
      '  VD: /task test-app --trusted --branch | Thêm trang health check',
      '• /goal <project> [cờ] | <mục tiêu lớn> — Tự bẻ mục tiêu lớn thành chuỗi bước DAG (luôn tạo nhánh epic)',
      '  (Cờ: --trusted, --overnight, --guarded, --agy, --claude, --branch, --push, --low..--max; --branch không cần cho /goal)',
      '• /status — Xem các worker đang chạy, hàng đợi, ngủ chờ Quota & Smart Gate',
      '• /digest — Xem báo cáo tổng kết 24h & các nhánh sẵn sàng merge',
      '• /quota — Kiểm tra hạn mức Claude 5h/7d & Antigravity',
      '• /cancel [mã_task] — Hủy task đang chạy hoặc trong hàng đợi',
      '• 💬 Mẹo: Reply thẳng vào tin nhắn kết quả để bảo AI sửa tiếp!',
    ].join('\n');
  }

  async function handleChatCommand(chatId, arg) {
    if (!chatService) {
      await sendText(chatId, 'Chat AI chưa khả dụng.');
      return;
    }
    const choice = arg.toLowerCase();
    if (!choice) {
      await sendText(
        chatId,
        `💬 AI đang chọn: ${chatService.getProvider(chatId)}. Nhắn thẳng câu hỏi để chat, /new để xóa ngữ cảnh.`,
        chatKeyboard(),
      );
      return;
    }
    if (choice === 'claude' || choice === 'agy') {
      const res = chatService.setProvider(chatId, choice);
      await sendText(
        chatId,
        res.ok
          ? '✅ Đã chọn Claude. Nhắn thẳng câu hỏi để chat (chỉ hỏi đáp, không đụng tới file trên máy).'
          : CHAT_FAIL_TEXT.agy_unsupported,
      );
      return;
    }
    await sendText(chatId, 'Dùng: /chat claude hoặc /chat agy');
  }

  // Runs in the background (never awaited by the poll loop) so callbacks/commands stay responsive.
  async function runChat(chatId, text) {
    if (!chatService) {
      await sendText(chatId, 'Chat AI chưa khả dụng. Gõ /help để xem lệnh.');
      return;
    }
    const typing = setInterval(() => {
      tgCall('sendChatAction', { chat_id: chatId, action: 'typing' }, 10000).catch(() => {});
    }, 4000);
    tgCall('sendChatAction', { chat_id: chatId, action: 'typing' }, 10000).catch(() => {});
    try {
      const out = await chatService.ask(chatId, text);
      if (!out.ok) {
        const msg =
          out.reason === 'too_long'
            ? '✂️ Tin nhắn quá dài, hãy rút gọn lại.'
            : (CHAT_FAIL_TEXT[out.reason] ?? CHAT_FAIL_TEXT.provider_error);
        await sendText(chatId, msg);
        return;
      }
      await sendText(chatId, out.text);
      if (out.warnTokenCap) {
        await sendText(chatId, '⚠️ Phản hồi vượt trần token (MAX_TOKENS_PER_RUN); ngữ cảnh đã được xóa tự động.');
      }
    } finally {
      clearInterval(typing);
    }
  }

  async function handlePairCommand(msg, arg) {
    const chatId = msg.chat.id;
    const generic = '❌ Mã ghép không hợp lệ hoặc đã hết hạn. Tạo mã mới trong trang Telegram của giao diện web.';
    if (allowedSet.has(String(chatId))) {
      await sendText(chatId, '✅ Chat này đã được ghép rồi. Gõ /menu để bắt đầu.');
      return;
    }
    if (msg.chat.type !== 'private') {
      await sendText(chatId, 'Chỉ ghép được trong chat riêng với bot.');
      return;
    }
    if (!pairing || !onPaired || !/^\d{6}$/.test(arg)) {
      await sendText(chatId, generic);
      return;
    }
    const res = pairing.tryConsume(chatId, arg);
    if (!res.ok) {
      log('warn', 'Telegram pairing attempt rejected', { chatId });
      await sendText(chatId, generic);
      return;
    }
    await onPaired(String(chatId));
    allowedSet.add(String(chatId));
    log('info', 'Telegram chat paired', { chatId });
    await sendText(chatId, '✅ Đã ghép chat thành công. Gõ /menu để bắt đầu hoặc /chat để chat với AI.');
  }

  // ---- /task mode picker: nothing is enqueued until the user taps "Chạy" ----
  function sweepPending() {
    const now = Date.now();
    for (const [token, entry] of pendingTasks) {
      if (now - entry.createdAt > pickerTtlMs) pendingTasks.delete(token);
    }
    while (pendingTasks.size > PICKER_MAX_ENTRIES) {
      pendingTasks.delete(pendingTasks.keys().next().value);
    }
  }

  function pickerDefaults() {
    const saved = store.getSetting('runtimeConfig', null);
    const autopilot = [saved?.autopilotMode, routing?.defaultAutopilotMode].find((v) => AUTOPILOT_LABEL[v]) ?? 'trusted';
    const preset = [saved?.preset, routing?.defaultPreset].find((v) => v) ?? 'hybrid';
    return { autopilot, preset };
  }

  function pickerEffective(entry) {
    const autopilot = entry.autopilotMode ?? entry.defaultAutopilot;
    const preset = entry.preset ?? entry.defaultPreset;
    return { autopilot, preset, gitBranch: entry.gitBranchFlag || autopilot === 'overnight' };
  }

  function pickerText(entry) {
    const eff = pickerEffective(entry);
    const task = entry.task.length > 300 ? `${entry.task.slice(0, 300)}…` : entry.task;
    const presetLabel = PRESET_LABEL[eff.preset] ?? eff.preset;
    return [
      '⚙️ Chọn chế độ cho Task',
      `📂 Project: ${entry.workspace}`,
      `📝 ${task}`,
      `🛡️ Autopilot: ${AUTOPILOT_LABEL[eff.autopilot]} (${entry.autopilotMode ? 'đã chọn' : 'mặc định'})`,
      `🤖 Preset: ${presetLabel} (${entry.preset ? 'đã chọn' : 'mặc định'})`,
      ...(eff.gitBranch ? [`🌿 Nhánh: có${eff.autopilot === 'overnight' ? ' (overnight bắt buộc)' : ''}`] : []),
      ...(entry.thinkingLevel ? [`🧠 Thinking: ${entry.thinkingLevel}`] : []),
      ...(entry.gitPush ? ['⬆️ Push: có'] : []),
      `Hết hạn sau ${Math.round(pickerTtlMs / 60000)} phút.`,
    ].join('\n');
  }

  function pickerKeyboard(entry, token) {
    const eff = pickerEffective(entry);
    const mark = (selected, label) => (selected ? `✅ ${label}` : label);
    return {
      inline_keyboard: [
        Object.entries(AUTOPILOT_CODES).map(([code, mode]) => ({
          text: mark(eff.autopilot === mode, AUTOPILOT_LABEL[mode]),
          callback_data: `tp:${token}:a:${code}`,
        })),
        Object.entries(PRESET_CODES).map(([code, preset]) => ({
          text: mark(eff.preset === preset, PRESET_LABEL[preset]),
          callback_data: `tp:${token}:p:${code}`,
        })),
        [
          { text: '▶️ Chạy', callback_data: `tp:${token}:run` },
          { text: '✖ Huỷ', callback_data: `tp:${token}:x` },
        ],
      ],
    };
  }

  async function handlePickerCallback(cb, chatId, parts, answer) {
    sweepPending();
    const messageId = cb.message?.message_id;
    const [, token, op, val] = parts;
    const entry = pendingTasks.get(token);
    if (!entry) {
      await answer('Yêu cầu đã hết hạn, hãy gửi lại /task.', true);
      if (messageId) await editText(chatId, messageId, '⌛ Yêu cầu đã hết hạn. Gửi lại /task để tạo mới.');
      return;
    }
    if (
      String(entry.chatId) !== String(chatId) ||
      entry.messageId !== messageId ||
      (entry.userId !== undefined && cb.from?.id !== undefined && entry.userId !== cb.from.id) ||
      (entry.userId !== undefined && cb.from?.id === undefined)
    ) {
      await answer('Chỉ người tạo lệnh mới bấm được.', true);
      return;
    }

    if (op === 'a' || op === 'p') {
      const codes = op === 'a' ? AUTOPILOT_CODES : PRESET_CODES;
      const value = Object.hasOwn(codes, val) ? codes[val] : undefined;
      if (!value || entry.state !== 'open') {
        await answer('Không hợp lệ.');
        return;
      }
      const field = op === 'a' ? 'autopilotMode' : 'preset';
      if (entry[field] !== value) {
        entry[field] = value;
        await editText(chatId, messageId, pickerText(entry), pickerKeyboard(entry, token));
      }
      await answer();
      return;
    }

    if (op === 'x') {
      if (entry.state !== 'open') {
        await answer('Đang gửi task, không huỷ được.');
        return;
      }
      pendingTasks.delete(token);
      await answer();
      await editText(chatId, messageId, '✖ Đã huỷ, không có task nào được tạo.');
      return;
    }

    if (op === 'run') {
      if (entry.state !== 'open') {
        await answer('Task này đã được xử lý.');
        return;
      }
      entry.state = 'running';
      const eff = pickerEffective(entry);
      try {
        const run = await queueRunner.submitTask({
          workspace: entry.workspace,
          task: entry.task,
          preset: entry.preset ?? undefined,
          autopilotMode: entry.autopilotMode ?? undefined,
          runtimeConfig: entry.thinkingLevel ? { thinkingLevel: entry.thinkingLevel } : null,
          gitBranch: eff.gitBranch,
          gitPush: entry.gitPush,
          source: 'telegram',
        });
        pendingTasks.delete(token);
        await answer();
        await editText(
          chatId,
          messageId,
          `📥 Đã xếp hàng Task #${shortId(run.id)}\n📂 Project: ${run.workspace}\n🤖 Chế độ: ${run.preset} · Autopilot: ${run.autopilotMode}`,
          { inline_keyboard: [[{ text: '🛑 Hủy Task', callback_data: `cancel:${run.id}` }]] },
        );
      } catch (err) {
        pendingTasks.delete(token);
        await answer();
        await editText(chatId, messageId, `❌ Không thể tạo task: ${err.message}`);
      }
      return;
    }

    await answer('Không hợp lệ.');
  }

  async function handleCommand(chatId, cmd, arg, ctx = {}) {
    if (cmd === 'start' || cmd === 'help') {
      await sendText(chatId, helpText());
      return;
    }

    if (cmd === 'menu') {
      await sendText(chatId, '📋 Menu — chọn thao tác:', menuKeyboard());
      return;
    }

    if (cmd === 'chat') {
      await handleChatCommand(chatId, arg);
      return;
    }

    if (cmd === 'new') {
      if (!chatService) {
        await sendText(chatId, 'Chat AI chưa khả dụng.');
        return;
      }
      chatService.reset(chatId);
      await sendText(chatId, '🧹 Đã xóa ngữ cảnh chat. Cuộc trò chuyện mới bắt đầu.');
      return;
    }

    if (cmd === 'workspaces' || cmd === 'ws') {
      const list = await listWorkspaces();
      if (list.length === 0) {
        await sendText(chatId, 'Chưa có thư mục con nào trong WORKSPACE_ROOT.');
      } else {
        await sendText(
          chatId,
          `📂 Các workspace sẵn sàng (${list.length}):\n` +
            list.map((w) => `• ${w.name}${w.isGit ? ' (git)' : ''}`).join('\n'),
        );
      }
      return;
    }

    if (cmd === 'digest') {
      const since24h = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
      const summary = store.getDigestSummary(since24h);
      const q = await quotaMonitor.getFullReport(false).catch(() => null);
      await sendText(chatId, formatDigestText(summary, q));
      return;
    }

    if (cmd === 'status') {
      const runs = store.listRuns({ limit: 25 });
      const activeList = runs.filter((r) => r.status === 'running' || r.status === 'waiting_approval');
      const queued = runs.filter((r) => r.status === 'queued');
      const sleeping = runs.filter((r) => r.status === 'sleeping_quota');
      const pendingApprovals = smartGate.listPending();

      const lines = [
        '📊 TRẠNG THÁI HỆ THỐNG (Multi-Worker)',
        activeList.length > 0
          ? activeList
              .map((r) => `▶️ #${shortId(r.id)} [${r.workspace}] — ${r.stage} (${r.status})`)
              .join('\n')
          : '💤 Hiện không có worker nào đang bận.',
        `📥 Hàng đợi chờ: ${queued.length} task · 😴 Ngủ chờ Quota: ${sleeping.length}`,
        `🛡️ Smart Gate chờ duyệt: ${pendingApprovals.length}`,
      ];
      if (queued.length > 0) {
        lines.push('\nTiếp theo trong hàng đợi:');
        for (const q of queued.slice(0, 5)) {
          lines.push(
            `• #${shortId(q.id)} [${q.workspace}]${q.dependsOnRunId ? ` (chờ #${shortId(q.dependsOnRunId)})` : ''}: ${q.task.slice(0, 75)}`,
          );
        }
      }
      await sendText(chatId, lines.join('\n'));
      return;
    }

    if (cmd === 'quota') {
      const q = await quotaMonitor.getFullReport(true);
      const c = q.claude;
      const lines = [
        '🔋 HẠN MỨC QUOTA AI THỰC TẾ',
        '',
        '📌 Claude Code CLI (Ước lượng từ ~/.claude/projects/*.jsonl):',
        `• Cửa sổ 5h: ${c.active5h ? `${fmtTokens(c.used5hTokens)} / ${fmtTokens(c.warn5hTokens)} (${c.pct5h}% đã dùng)` : 'Đang rảnh (0%)'}`,
        c.windowEndAt ? `• Hồi cửa sổ 5h lúc: ${new Date(c.windowEndAt).toLocaleString('vi-VN')}` : '',
        `• Tổng 7 ngày qua: ${fmtTokens(c.weekTokens)} tokens (${fmtTokens(c.burnPerMin)}/phút)`,
        '',
        '📌 Antigravity CLI (Chính xác từ `agy usage --json`):',
      ].filter(Boolean);

      if (!q.agy?.available) {
        lines.push(`• Không khả dụng (${q.agy?.reason ?? 'AGY offline'})`);
      } else if (Array.isArray(q.agy.groups) && q.agy.groups.length > 0) {
        for (const g of q.agy.groups) {
          lines.push(`▸ ${g.name}:`);
          for (const b of g.buckets ?? []) {
            const resetStr = b.resetAt ? ` (reset: ${new Date(b.resetAt).toLocaleString('vi-VN')})` : '';
            const statusIcon = b.exhausted ? '🔴' : b.remainingPct <= 25 ? '🟡' : '🟢';
            lines.push(`  ${statusIcon} ${b.name}: còn ${b.remainingPct ?? '?'}%${resetStr}`);
          }
        }
      } else {
        lines.push('• Sẵn sàng (chưa có dữ liệu nhóm hạn mức)');
      }

      await sendText(chatId, lines.join('\n'));
      return;
    }

    if (cmd === 'cancel') {
      const target = arg
        ? findRunByPrefix(arg)
        : store
            .listRuns({ limit: 10 })
            .find((r) => ['running', 'waiting_approval', 'sleeping_quota', 'queued'].includes(r.status));
      if (!target) {
        await sendText(chatId, 'Không tìm thấy task đang chạy, trong hàng đợi hoặc khớp mã để hủy.');
        return;
      }
      const res = queueRunner.cancelRun(target.id);
      await sendText(
        chatId,
        res.cancelling
          ? res.state === 'cancelled_queued'
            ? `🛑 Đã hủy task #${shortId(target.id)} khỏi hàng đợi.`
            : `🛑 Đã gửi lệnh hủy cho task #${shortId(target.id)}.`
          : `Task #${shortId(target.id)} không còn chạy.`,
      );
      return;
    }

    if (cmd === 'goal') {
      const body = arg;
      const sepIdx = body.indexOf('|');
      if (sepIdx === -1) {
        await sendText(chatId, 'Sai cú pháp. Dùng:\n/goal <project> [--overnight] | <mục tiêu lớn>');
        return;
      }
      const headTokens = body.slice(0, sepIdx).trim().split(/\s+/).filter(Boolean);
      const goalPrompt = body.slice(sepIdx + 1).trim();
      const { workspace, preset, autopilotMode, gitPush, thinkingLevel } = parseTaskFlags(headTokens);
      if (!workspace || !goalPrompt) {
        await sendText(chatId, 'Thiếu tên workspace hoặc nội dung mục tiêu.');
        return;
      }
      await sendText(chatId, `🧠 Đang phân rã mục tiêu lớn cho [${workspace}] thành chuỗi bước DAG…`);
      try {
        const out = await queueRunner.submitGoal({
          workspace,
          goal: goalPrompt,
          preset,
          autopilotMode: autopilotMode ?? 'trusted',
          runtimeConfig: thinkingLevel ? { thinkingLevel } : null,
          gitBranch: true, // epics always run on their own branch, so --branch is not needed
          gitPush,
          source: 'telegram:goal',
        });
        const summaryLines = [
          `🚀 Đã tạo Epic "${out.epicSummary}" (${out.runs.length} bước nối tiếp trên nhánh ${out.epicBranch}):`,
          ...out.runs.map((r, i) => `${i + 1}. #${shortId(r.id)} — ${r.task.split('\n')[0]}`),
        ];
        await sendText(chatId, summaryLines.join('\n'));
      } catch (err) {
        await sendText(chatId, `❌ Không thể khởi tạo Epic: ${err.message}`);
      }
      return;
    }

    if (cmd === 'task') {
      const body = arg;
      const sepIdx = body.indexOf('|');
      if (sepIdx === -1) {
        await sendText(chatId, 'Sai cú pháp. Dùng:\n/task <project> | <mô tả công việc>');
        return;
      }
      const headTokens = body.slice(0, sepIdx).trim().split(/\s+/).filter(Boolean);
      const taskPrompt = body.slice(sepIdx + 1).trim();
      const { workspace, preset, autopilotMode, gitBranch, gitPush, thinkingLevel } = parseTaskFlags(headTokens);

      if (!workspace || !taskPrompt) {
        await sendText(chatId, 'Thiếu tên workspace hoặc nội dung công việc.');
        return;
      }

      if (preset === undefined && autopilotMode === undefined) {
        sweepPending();
        const defaults = pickerDefaults();
        const token = randomBytes(4).toString('hex');
        const entry = {
          chatId,
          userId: ctx.userId,
          messageId: null,
          workspace,
          task: taskPrompt,
          preset: null,
          autopilotMode: null,
          defaultPreset: defaults.preset,
          defaultAutopilot: defaults.autopilot,
          gitBranchFlag: gitBranch,
          gitPush,
          thinkingLevel,
          createdAt: Date.now(),
          state: 'open',
        };
        pendingTasks.set(token, entry);
        try {
          const sent = await sendText(chatId, pickerText(entry), pickerKeyboard(entry, token));
          entry.messageId = sent?.message_id ?? null;
        } catch (err) {
          pendingTasks.delete(token);
          throw err;
        }
        return;
      }

      try {
        const run = await queueRunner.submitTask({
          workspace,
          task: taskPrompt,
          preset,
          autopilotMode,
          runtimeConfig: thinkingLevel ? { thinkingLevel } : null,
          gitBranch,
          gitPush,
          source: 'telegram',
        });
        await sendText(
          chatId,
          `📥 Đã xếp hàng Task #${shortId(run.id)}\n📂 Project: ${run.workspace}\n🤖 Chế độ: ${run.preset} · Autopilot: ${run.autopilotMode}`,
          { inline_keyboard: [[{ text: '🛑 Hủy Task', callback_data: `cancel:${run.id}` }]] },
        );
      } catch (err) {
        await sendText(chatId, `❌ Không thể tạo task: ${err.message}`);
      }
      return;
    }

    await sendText(chatId, 'Lệnh không nhận diện được. Gõ /help để xem hướng dẫn.');
  }

  async function handleIncomingMessage(msg) {
    const chatId = msg.chat.id;
    const text = String(msg.text ?? '').trim();
    if (!text) return;

    const parsed = parseCommand(text, botUsername);
    if (parsed && parsed.cmd === null) return; // addressed to another bot in a group

    if (parsed?.cmd === 'id') {
      await sendText(chatId, `Chat ID của bạn là: ${chatId}`);
      return;
    }

    if (parsed?.cmd === 'pair') {
      await handlePairCommand(msg, parsed.arg);
      return;
    }

    if (!allowedSet.has(String(chatId))) {
      const key = String(chatId);
      const now = Date.now();
      if (now - (unauthHintAt.get(key) ?? 0) >= UNAUTH_HINT_INTERVAL_MS) {
        if (unauthHintAt.size > 500) unauthHintAt.clear();
        unauthHintAt.set(key, now);
        log('warn', 'Unauthorized Telegram chat attempted access', { chatId });
        await sendText(
          chatId,
          `🔒 Chat này chưa được cấp quyền (Chat ID: ${chatId}).\nMở trang Telegram trong giao diện web, tạo mã ghép rồi gửi /pair <mã> tại đây.`,
        );
      }
      return;
    }

    // Reply-to-Iterate: replying to any finished task result message enqueues a follow-up task on its branch!
    const replyMsgId = msg.reply_to_message?.message_id;
    if (replyMsgId && !parsed) {
      const parentRunId = replyRunMap.get(`${chatId}:${replyMsgId}`);
      const parentRun = parentRunId ? store.getRun(parentRunId) : null;
      if (parentRun) {
        try {
          const followPrompt = [
            `Tiếp nối Task #${shortId(parentRun.id)} ("${parentRun.task.slice(0, 140)}"):`,
            `Yêu cầu chỉnh sửa bổ sung từ người dùng: ${text}`,
          ].join('\n');
          const childRun = await queueRunner.submitTask({
            workspace: parentRun.workspace,
            task: followPrompt,
            preset: parentRun.preset,
            autopilotMode: parentRun.autopilotMode || 'trusted',
            gitBranch: Boolean(parentRun.branchName || parentRun.gitBranch),
            baseBranch: parentRun.branchName || null,
            runtimeConfig: parentRun.runtimeConfig?.thinkingLevel
              ? { thinkingLevel: parentRun.runtimeConfig.thinkingLevel }
              : null,
            parentRunId: parentRun.id,
            source: 'telegram:reply',
          });
          await sendText(
            chatId,
            `🔁 Đã tạo Task nối tiếp #${shortId(childRun.id)} trên [${childRun.workspace}]${parentRun.branchName ? ` (nhánh ${parentRun.branchName})` : ''}!`,
            { inline_keyboard: [[{ text: '🛑 Hủy Task', callback_data: `cancel:${childRun.id}` }]] },
          );
        } catch (err) {
          await sendText(chatId, `❌ Không tạo được task nối tiếp: ${err.message}`);
        }
        return;
      }
    }

    if (!parsed) {
      // Plain text: direct chat with the selected AI. Fire-and-forget so the poll loop is never blocked.
      void runChat(chatId, text).catch((err) => log('error', 'Telegram chat error', { error: err.message }));
      return;
    }

    await handleCommand(chatId, parsed.cmd, parsed.arg, { userId: msg.from?.id });
  }

  async function handleCallback(cb) {
    let answered = false;
    const answer = async (text, alert = false) => {
      if (answered) return;
      answered = true;
      await tgCall('answerCallbackQuery', {
        callback_query_id: cb.id,
        ...(text ? { text } : {}),
        ...(alert ? { show_alert: true } : {}),
      }).catch(() => {});
    };

    try {
      const chatId = cb.message?.chat?.id;
      const data = String(cb.data ?? '');
      if (!chatId || !allowedSet.has(String(chatId))) {
        await answer('Không có quyền!', true);
        return;
      }

      const [action, id] = data.split(':');
      if (action === 'tp') {
        await handlePickerCallback(cb, chatId, data.split(':'), answer);
        return;
      }
      if (action === 'approve' || action === 'reject' || action === 'allow_ws') {
        const status = action === 'reject' ? 'rejected' : 'approved';
        const rememberForWorkspace = action === 'allow_ws';
        const resolved = smartGate.decide(id, status, 'telegram', { rememberForWorkspace });
        await answer(
          resolved
            ? rememberForWorkspace
              ? 'Đã duyệt & lưu quyền vĩnh viễn cho Workspace!'
              : status === 'approved'
                ? 'Đã duyệt!'
                : 'Đã từ chối!'
            : 'Yêu cầu này đã được xử lý trước đó.',
        );
        return;
      }

      if (action === 'diff' && id) {
        const run = store.getRun(id);
        await answer('Đang lấy bản Diff...');
        if (!run) {
          await sendText(chatId, 'Không tìm thấy dữ liệu task.');
          return;
        }
        const patch = run.patchDiff || '(Không có bản diff nào được ghi nhận)';
        const header = `📄 DIFF TASK #${shortId(run.id)} [${run.workspace}]\n\n`;
        const chunks = splitMessage(redact(`${header}${patch}`), TG_MAX);
        const shown = chunks.slice(0, 3);
        if (chunks.length > 3) shown[2] = `${shown[2]}\n…(đã cắt, còn ${chunks.length - 3} phần)`;
        for (const part of shown) await sendText(chatId, part);
        return;
      }

      if (action === 'merge' && id) {
        await answer('Đang merge vào nhánh chính...');
        try {
          const out = await queueRunner.mergeRun(id);
          await sendText(
            chatId,
            out.alreadyMerged
              ? `ℹ️ Nhánh ${out.branchName} đã được merge vào ${out.targetBranch} từ trước.`
              : `✅ Đã merge thành công nhánh ${out.branchName} vào ${out.targetBranch}!`,
          );
        } catch (err) {
          await sendText(chatId, `❌ Merge thất bại: ${err.message}`);
        }
        return;
      }

      if (action === 'rollback' && id) {
        await answer('Đang xóa nhánh cô lập...');
        try {
          const out = await queueRunner.rollbackRun(id);
          await sendText(chatId, `↩️ Đã rollback & xóa nhánh cô lập ${out.branchName || ''}.`);
        } catch (err) {
          await sendText(chatId, `❌ Rollback thất bại: ${err.message}`);
        }
        return;
      }

      if (action === 'cancel' && id) {
        const res = queueRunner.cancelRun(id);
        await answer(res.cancelling ? 'Đang hủy task...' : 'Task đã kết thúc.');
        return;
      }

      if (action === 'menu') {
        await answer();
        const map = { status: 'status', digest: 'digest', quota: 'quota', ws: 'workspaces', help: 'help' };
        if (map[id]) await handleCommand(chatId, map[id], '');
        return;
      }

      if (action === 'chat') {
        await answer();
        if (id === 'new') await handleCommand(chatId, 'new', '');
        else if (id === 'claude' || id === 'agy') await handleChatCommand(chatId, id);
        return;
      }

      await answer('Không hợp lệ.');
    } catch (err) {
      log('error', 'Telegram callback handler error', { error: err.message });
    } finally {
      await answer();
    }
  }

  let announcedBoot = false;
  async function refreshBotIdentity() {
    if (botUsername || identityBusy || stopped) return;
    identityBusy = true;
    try {
      const me = await tgCall('getMe', {}, 25000);
      botUsername = me.username ?? null;
      setStatus({ nextConnected: true, nextError: null });
      log('info', 'Telegram Bot connected', { username: botUsername, allowedChats: allowedSet.size });
      if (!commandsRegistered) {
        commandsRegistered = true;
        await tgCall('setMyCommands', { commands: BOT_COMMANDS }, 15000).catch((err) =>
          log('warn', 'Telegram setMyCommands failed', { error: err.message }),
        );
      }
      if (!announcedBoot && allowedSet.size > 0) {
        announcedBoot = true;
        await broadcast('🟢 AI Control Plane đã trực tuyến!\nGõ /menu để xem thao tác nhanh hoặc /chat để chat với AI.');
      }
    } catch (err) {
      if (stopped) return;
      const kind = classifyTelegramError(err);
      setStatus({ nextConnected: false, nextError: kind });
      if (kind === 'invalid_token') {
        halted = true;
        log('warn', 'Telegram token rejected by Telegram — polling stopped');
      } else {
        log('warn', 'Telegram getMe slow/failed — will retry in loop', { error: err.message });
      }
    } finally {
      identityBusy = false;
    }
  }

  function dispatch(upd) {
    const job = (async () => {
      if (upd.message?.text && upd.message?.chat?.id) {
        await handleIncomingMessage(upd.message);
      } else if (upd.callback_query) {
        await handleCallback(upd.callback_query);
      }
    })()
      .catch((err) => log('error', 'Telegram update handler error', { error: err.message }))
      .finally(() => inflight.delete(job));
    inflight.add(job);
  }

  async function pollLoop() {
    await refreshBotIdentity();

    let backoffMs = 2000;
    while (!stopped && !halted) {
      try {
        const updates = await tgCall(
          'getUpdates',
          { offset, timeout: 25, allowed_updates: ['message', 'callback_query'] },
          40000,
        );
        setStatus({ nextConnected: true, nextError: null });
        backoffMs = 2000;
        if (!botUsername) void refreshBotIdentity();

        for (const upd of updates ?? []) {
          offset = upd.update_id + 1;
          dispatch(upd);
        }
      } catch (err) {
        if (stopped) break;
        const kind = classifyTelegramError(err);
        setStatus({ nextConnected: false, nextError: kind });
        if (kind === 'invalid_token') {
          halted = true;
          log('warn', 'Telegram token rejected by Telegram — polling stopped');
          break;
        }
        log('warn', 'Telegram poll transient error', { error: err.message });
        await sleep(backoffMs);
        backoffMs = Math.min(30000, backoffMs * 2);
      }
    }
  }

  const pollDone = pollLoop().catch((err) => log('error', 'Telegram poll loop crashed', { error: err.message }));

  return {
    get enabled() {
      return true;
    },
    get connected() {
      return connected;
    },
    get botUsername() {
      return botUsername;
    },
    getStatus: () => ({ connected, botUsername, lastError }),
    addAllowedChat(id) {
      allowedSet.add(String(id));
    },
    removeAllowedChat(id) {
      allowedSet.delete(String(id));
    },
    listAllowedChats: () => [...allowedSet],
    async sendTest(chatIds) {
      let sent = 0;
      for (const id of chatIds ?? [...allowedSet]) {
        try {
          await sendText(id, '✅ Test OK — AI Control Plane đang kết nối với chat này.');
          sent += 1;
        } catch (err) {
          log('warn', 'Telegram test message failed', { chatId: id, error: err.message });
        }
      }
      return sent;
    },
    /** Resolves once the poll loop has exited, so a restart never runs two getUpdates loops on one token. */
    async stop() {
      stopped = true;
      pendingTasks.clear();
      for (const unsub of subs.splice(0)) unsub();
      for (const ctrl of [...activeCtrls]) ctrl.abort();
      sleepWake?.();
      await pollDone;
    },
  };
}
