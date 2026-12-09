// Telegram direct chat: plain Q&A with Claude. The model gets NO tools, NO MCP, NO CLAUDE.md/skills and runs in an
// empty temp directory; the prompt contains only the chat transcript. AGY is not offered: `agy` cannot be isolated
// from the filesystem (it read a file outside its cwd even with --mode plan --sandbox), so it is refused here.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runClaude } from '../providers/claude-cli.js';
import { startOfLocalDayISO } from './queue-runner.js';

export const CHAT_PROVIDERS = ['claude'];
const DEFAULT_CHAT_CFG = { historyTurns: 10, maxPerDay: 100, timeoutMs: 120000, maxInputChars: 4000 };
const MAX_TRANSCRIPT_CHARS = 12000;
const MAX_CONCURRENT_CHATS = 2;
const SYSTEM_PROMPT =
  'Bạn là trợ lý hỏi đáp thuần chữ. Bạn không có công cụ nào và không được đọc, ghi hay liệt kê file, chạy lệnh hay truy cập máy của người dùng. Trả lời ngắn gọn bằng ngôn ngữ của người dùng.';

export function buildTranscript(history, userText, maxChars = MAX_TRANSCRIPT_CHARS) {
  const lines = history.map((m) => `[${m.role === 'user' ? 'User' : 'Assistant'}] ${m.content}`);
  lines.push(`[User] ${userText}`);
  let kept = [];
  let total = 0;
  for (let i = lines.length - 1; i >= 0; i--) {
    total += lines[i].length + 1;
    if (total > maxChars && kept.length > 0) break;
    kept.unshift(lines[i]);
  }
  return `${kept.join('\n')}\n[Assistant]`;
}

// The chat cwd is visible to the model (and shows up in CLI output), so it must not contain the OS user name.
// os.tmpdir() on Windows is under %LOCALAPPDATA% (contains the user name); ProgramData is a neutral machine-wide
// location where any user may create folders. Fallbacks: os.tmpdir() when it is already neutral (POSIX /tmp),
// else the root of the temp drive.
export function resolveChatWorkDir() {
  const name = 'ai-control-plane-chat-cwd';
  const user = os.userInfo().username.toLowerCase();
  const home = path.resolve(os.homedir()).toLowerCase();
  const neutral = (dir) => {
    const low = path.resolve(dir).toLowerCase();
    return !low.includes(user) && !low.startsWith(home);
  };
  const candidates = [process.env.ProgramData, os.tmpdir(), path.parse(os.tmpdir()).root].filter(Boolean);
  const base = candidates.find(neutral) ?? candidates[candidates.length - 1];
  return path.join(base, name);
}

export function createChatService({ config, store, providerHealth = null, runClaudeFn = runClaude, cwd = null }) {
  const chatCfg = { ...DEFAULT_CHAT_CFG, ...(config.telegram?.chat ?? {}) };
  const workDir = cwd ?? resolveChatWorkDir();
  const busyChats = new Set();

  function ensureWorkDir() {
    fs.mkdirSync(workDir, { recursive: true });
  }

  function getProvider(chatId) {
    const saved = store.getChatProvider(chatId);
    return CHAT_PROVIDERS.includes(saved) ? saved : 'claude';
  }

  function setProvider(chatId, provider) {
    if (!CHAT_PROVIDERS.includes(provider)) return { ok: false, reason: 'agy_unsupported' };
    store.setChatProvider(chatId, provider);
    return { ok: true };
  }

  function reset(chatId) {
    store.clearChatHistory(chatId);
  }

  function usedToday() {
    return store.countChatUserMessagesSince(startOfLocalDayISO());
  }

  /** Returns { ok:true, text, warnTokenCap? } or { ok:false, reason } (reason is a fixed enum, never raw error text). */
  async function ask(chatId, text) {
    const id = String(chatId);
    const userText = String(text ?? '').trim();
    if (!userText) return { ok: false, reason: 'empty' };
    if (getProvider(id) !== 'claude') return { ok: false, reason: 'agy_unsupported' };
    if (userText.length > chatCfg.maxInputChars) return { ok: false, reason: 'too_long' };
    if (chatCfg.maxPerDay > 0 && usedToday() >= chatCfg.maxPerDay) return { ok: false, reason: 'daily_cap' };
    if (providerHealth?.isDown?.('claude')) return { ok: false, reason: 'provider_down' };
    if (busyChats.has(id)) return { ok: false, reason: 'busy' };
    if (busyChats.size >= MAX_CONCURRENT_CHATS) return { ok: false, reason: 'busy_global' };

    const history = store.getChatHistory(id, chatCfg.historyTurns * 2);
    const prompt = buildTranscript(history, userText);
    const tokenCap = config.limits?.maxTokensPerRun ?? 0;
    if (tokenCap > 0 && Math.ceil(prompt.length / 4) > tokenCap) return { ok: false, reason: 'token_cap' };

    busyChats.add(id);
    const ctrl = new AbortController();
    let toolBlocked = false;
    try {
      ensureWorkDir();
      const result = await runClaudeFn({
        bin: config.claude.bin,
        prompt,
        systemPrompt: SYSTEM_PROMPT,
        model: config.models.debugger,
        cwd: workDir,
        maxTurns: 1,
        timeoutMs: chatCfg.timeoutMs,
        stallTimeoutMs: chatCfg.timeoutMs,
        signal: ctrl.signal,
        tools: [],
        noSessionPersistence: true,
        disableSlashCommands: true,
        strictMcp: true,
        safeMode: true,
        onEvent: (e) => {
          if (e?.kind === 'tool_call') {
            toolBlocked = true;
            ctrl.abort();
          }
        },
      });
      if (toolBlocked) return { ok: false, reason: 'tool_blocked' };
      const answer = String(result?.text ?? '').trim();
      if (!answer) return { ok: false, reason: 'empty_answer' };
      store.appendChatMessage(id, 'user', userText);
      store.appendChatMessage(id, 'assistant', answer);
      store.pruneChat(id, chatCfg.historyTurns * 2);
      let warnTokenCap = false;
      const used = (result?.usage?.inputTokens ?? 0) + (result?.usage?.outputTokens ?? 0);
      if (tokenCap > 0 && used > tokenCap) {
        store.clearChatHistory(id);
        warnTokenCap = true;
      }
      return { ok: true, text: answer, warnTokenCap };
    } catch {
      return { ok: false, reason: toolBlocked ? 'tool_blocked' : 'provider_error' };
    } finally {
      busyChats.delete(id);
    }
  }

  return { ask, getProvider, setProvider, reset, usedToday, workDir };
}
