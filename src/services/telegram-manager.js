// Telegram setup manager: token validation/masking, chat pairing codes and bot lifecycle (hot start/stop/restart).
// The token lives only in memory + .env; nothing returned from here ever contains it.
import crypto from 'node:crypto';
import { log } from '../logger.js';
import { startTelegramBot } from '../bots/telegram.js';
import { updateEnvFile } from './env-file.js';
import { startOfLocalDayISO } from './queue-runner.js';

export const TOKEN_RE = /^\d{6,12}:[A-Za-z0-9_-]{30,}$/;
export const CHAT_ID_RE = /^-?\d{1,20}$/;

export function validateBotToken(value) {
  return typeof value === 'string' && TOKEN_RE.test(value);
}

export function maskToken(value) {
  const s = typeof value === 'string' ? value : '';
  if (!s) return null;
  return `••••${s.slice(-4)}`;
}

export class TelegramManagerError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code; // FORMAT | REJECTED | NETWORK | NOT_CONFIGURED | NOT_FOUND | INVALID_CHAT | RATE_LIMITED
  }
}

/**
 * At most one active 6-digit code. 5 wrong guesses in total cancel it; a chat with 5 failures is locked for 10 min.
 */
export function createPairing({ ttlMs = 300000, maxFails = 5, lockMs = 600000, now = () => Date.now() } = {}) {
  let active = null; // { code, expiresAt, fails }
  const failsByChat = new Map(); // chatId -> { count, since }

  function create() {
    const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
    active = { code, expiresAt: now() + ttlMs, fails: 0 };
    return { code, expiresAt: new Date(active.expiresAt).toISOString() };
  }

  function cancel() {
    active = null;
  }

  function isLocked(chatId) {
    const rec = failsByChat.get(chatId);
    if (!rec) return false;
    if (now() - rec.since > lockMs) {
      failsByChat.delete(chatId);
      return false;
    }
    return rec.count >= maxFails;
  }

  function tryConsume(chatId, code) {
    const id = String(chatId);
    if (isLocked(id)) return { ok: false, reason: 'locked' };
    if (!active || now() > active.expiresAt) {
      active = null;
      return { ok: false, reason: 'expired' };
    }
    const given = Buffer.from(String(code ?? '').trim());
    const want = Buffer.from(active.code);
    const match = given.length === want.length && crypto.timingSafeEqual(given, want);
    if (match) {
      active = null;
      failsByChat.delete(id);
      return { ok: true };
    }
    const rec = failsByChat.get(id) ?? { count: 0, since: now() };
    rec.count += 1;
    failsByChat.set(id, rec);
    active.fails += 1;
    if (active.fails >= maxFails) active = null;
    return { ok: false, reason: 'invalid' };
  }

  function getInfo() {
    if (active && now() > active.expiresAt) active = null;
    return active ? { active: true, expiresAt: new Date(active.expiresAt).toISOString() } : { active: false, expiresAt: null };
  }

  return { create, cancel, tryConsume, getInfo };
}

function joinChats(ids) {
  return [...new Set(ids)].join(',');
}

export function createTelegramManager({
  config,
  store,
  envPath,
  botDeps,
  chatService,
  pairing = createPairing(),
  startBot = startTelegramBot,
  fetchFn = fetch,
  disabled = false,
  onChange = () => {},
}) {
  const tg = {
    ...config.telegram,
    apiBaseUrl: config.telegram.apiBaseUrl || 'https://api.telegram.org',
    chat: { historyTurns: 10, maxPerDay: 100, ...(config.telegram.chat ?? {}) },
  };
  let token = tg.botToken || '';
  let allowedChatIds = [...new Set(tg.allowedChatIds.map(String).filter((x) => CHAT_ID_RE.test(x)))];
  let bot = null;
  let lastTestAt = 0;
  let queue = Promise.resolve();

  const serialize = (fn) => {
    const run = queue.then(fn);
    queue = run.catch(() => {});
    return run;
  };

  function launch() {
    if (!token || disabled) {
      bot = null;
      return;
    }
    bot = startBot({
      ...botDeps,
      botToken: token,
      apiBaseUrl: tg.apiBaseUrl,
      allowedChatIds,
      chatService,
      pairing,
      onPaired: (chatId) => addChat(chatId),
      onStatusChange: () => onChange(),
    });
  }

  async function halt() {
    const current = bot;
    bot = null;
    if (current) await current.stop();
  }

  async function verifyToken(candidate) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 10000);
    let res;
    try {
      res = await fetchFn(`${tg.apiBaseUrl}/bot${candidate}/getMe`, { method: 'POST', signal: ctrl.signal });
    } catch {
      throw new TelegramManagerError('NETWORK', 'Cannot reach Telegram');
    } finally {
      clearTimeout(timer);
    }
    const json = await res.json().catch(() => null);
    if (!json?.ok) {
      if (res.status >= 500 || res.status === 429) throw new TelegramManagerError('NETWORK', 'Cannot reach Telegram');
      throw new TelegramManagerError('REJECTED', 'Telegram rejected the token');
    }
    return json.result?.username ?? null;
  }

  function setToken(rawToken) {
    const candidate = typeof rawToken === 'string' ? rawToken.trim() : '';
    if (!validateBotToken(candidate)) {
      return Promise.reject(new TelegramManagerError('FORMAT', 'Invalid token format'));
    }
    return serialize(async () => {
      await verifyToken(candidate);
      await updateEnvFile(envPath, { TELEGRAM_BOT_TOKEN: candidate });
      process.env.TELEGRAM_BOT_TOKEN = candidate;
      await halt();
      token = candidate;
      launch();
      log('info', 'Telegram token updated and bot restarted');
      onChange();
    });
  }

  function disconnect() {
    return serialize(async () => {
      await halt();
      await updateEnvFile(envPath, { TELEGRAM_BOT_TOKEN: null, TELEGRAM_ALLOWED_CHAT_IDS: null });
      delete process.env.TELEGRAM_BOT_TOKEN;
      delete process.env.TELEGRAM_ALLOWED_CHAT_IDS;
      for (const id of allowedChatIds) {
        store.clearChatHistory(id);
        store.deleteChatState(id);
      }
      token = '';
      allowedChatIds = [];
      pairing.cancel();
      log('info', 'Telegram disconnected');
      onChange();
    });
  }

  async function persistChats(next) {
    try {
      await updateEnvFile(envPath, { TELEGRAM_ALLOWED_CHAT_IDS: joinChats(next) });
    } catch {
      throw new TelegramManagerError('PERSIST_FAILED', 'Cannot save the allowed chat list');
    }
  }

  function addChat(chatId) {
    const id = String(chatId);
    if (!CHAT_ID_RE.test(id)) return Promise.reject(new TelegramManagerError('INVALID_CHAT', 'Invalid chat id'));
    return serialize(async () => {
      if (allowedChatIds.includes(id)) return;
      const next = [...allowedChatIds, id];
      await persistChats(next);
      allowedChatIds = next;
      process.env.TELEGRAM_ALLOWED_CHAT_IDS = joinChats(next);
      bot?.addAllowedChat?.(id);
      onChange();
    });
  }

  function removeChat(chatId) {
    const id = String(chatId);
    if (!CHAT_ID_RE.test(id)) return Promise.reject(new TelegramManagerError('INVALID_CHAT', 'Invalid chat id'));
    return serialize(async () => {
      if (!allowedChatIds.includes(id)) throw new TelegramManagerError('NOT_FOUND', 'Chat not found');
      const next = allowedChatIds.filter((x) => x !== id);
      await persistChats(next);
      allowedChatIds = next;
      process.env.TELEGRAM_ALLOWED_CHAT_IDS = joinChats(next);
      bot?.removeAllowedChat?.(id);
      store.clearChatHistory(id);
      store.deleteChatState(id);
      onChange();
    });
  }

  function createPairCode() {
    if (!token) throw new TelegramManagerError('NOT_CONFIGURED', 'Bot is not configured');
    return pairing.create();
  }

  function cancelPairCode() {
    pairing.cancel();
  }

  async function sendTest(chatId) {
    if (!token || !bot) throw new TelegramManagerError('NOT_CONFIGURED', 'Bot is not configured');
    const nowMs = Date.now();
    if (nowMs - lastTestAt < 3000) throw new TelegramManagerError('RATE_LIMITED', 'Too many requests');
    lastTestAt = nowMs;
    let targets = allowedChatIds;
    if (chatId !== undefined && chatId !== null && chatId !== '') {
      const id = String(chatId);
      if (!allowedChatIds.includes(id)) throw new TelegramManagerError('NOT_FOUND', 'Chat not found');
      targets = [id];
    }
    return { sent: await bot.sendTest(targets) };
  }

  function getPublicState() {
    const st = bot?.getStatus?.() ?? { connected: false, botUsername: null, lastError: null };
    const chatCfg = tg.chat;
    return {
      configured: Boolean(token),
      tokenMask: maskToken(token),
      botUsername: st.botUsername ?? null,
      connected: Boolean(st.connected),
      lastError: st.lastError ?? null,
      allowedChats: allowedChatIds.map((id) => ({ id })),
      pairing: pairing.getInfo(),
      chat: {
        historyTurns: chatCfg.historyTurns,
        maxPerDay: chatCfg.maxPerDay,
        usedToday: store.countChatUserMessagesSince(startOfLocalDayISO()),
        providers: ['claude'],
        agy: 'unsupported',
      },
    };
  }

  /** Facade with the shape server.js already uses for /api/status and close(). */
  const facade = {
    get enabled() {
      return Boolean(token);
    },
    get connected() {
      return Boolean(bot?.connected);
    },
    get botUsername() {
      return bot?.botUsername ?? null;
    },
    get lastError() {
      return bot?.getStatus?.().lastError ?? null;
    },
    stop: () => serialize(halt),
  };

  return {
    start: () => serialize(async () => launch()),
    setToken,
    disconnect,
    addChat,
    removeChat,
    createPairCode,
    cancelPairCode,
    sendTest,
    getPublicState,
    facade,
  };
}
