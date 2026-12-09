// Unified Quota & Usage Monitor: combines Claude Code 5h/7d JSONL telemetry (from claude-monitor)
// with Antigravity CLI (`agy usage --json`) quota reporting, incremental file caching, and rate-limit detection.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fetchAgyUsage } from '../providers/agy-cli.js';

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const BLOCK_5H = 5 * HOUR;
const WEEK_7D = 7 * 24 * HOUR;
const MAX_DEPTH = 4;

const RATE_LIMIT_PATTERNS = [
  /5-hour/i,
  /usage limit/i,
  /rate[_\s-]?limit/i,
  /quota exceeded/i,
  /too many requests/i,
  /\b429\b/,
  /credit balance is too low/i,
  /quota reached/i,
  /RESOURCE_EXHAUSTED/i,
];

export function isQuotaOrRateLimitError(err) {
  const msg = String(err?.message ?? err ?? '');
  return RATE_LIMIT_PATTERNS.some((p) => p.test(msg));
}

const MAX_RESET_WINDOW_MS = 8 * 24 * HOUR;

function zonedParts(ms, timeZone) {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    second: 'numeric',
  });
  const out = {};
  for (const part of fmt.formatToParts(new Date(ms))) out[part.type] = Number(part.value);
  return out;
}

// Next instant (strictly after nowMs) whose wall-clock time in `timeZone` (or local when invalid/absent) is hh:mm.
function nextWallClockMs(nowMs, hh, mm, timeZone) {
  let tz;
  if (timeZone) {
    try {
      new Intl.DateTimeFormat('en-US', { timeZone });
      tz = timeZone;
    } catch {
      tz = undefined;
    }
  }
  if (!tz) {
    const d = new Date(nowMs);
    d.setHours(hh, mm, 0, 0);
    if (d.getTime() <= nowMs) d.setDate(d.getDate() + 1);
    return d.getTime();
  }
  const p = zonedParts(nowMs, tz);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  const offset = asUtc - nowMs; // zone offset relative to UTC at "now"
  let target = Date.UTC(p.year, p.month - 1, p.day, hh, mm, 0) - offset;
  if (target <= nowMs) target += 24 * HOUR;
  return target;
}

/**
 * Extracts the quota reset instant from a provider error text. Conservative: returns an ISO string only
 * when it lies within (now, now + 8d], otherwise null.
 * Supports: "resets 10:40am (Asia/Bangkok)", "Resets in 119h1m42s", trailing "|<epoch>", and ISO timestamps.
 */
export function parseQuotaResetAt(text, nowMs = Date.now()) {
  const s = String(text ?? '');
  if (!s) return null;
  let ms = null;

  const rel = s.match(/resets?\s+in\s+((?:\d+\s*d\s*)?(?:\d+\s*h\s*)?(?:\d+\s*m\s*)?(?:\d+(?:\.\d+)?\s*s)?)/i);
  const relBody = rel?.[1]?.trim();
  if (relBody) {
    const g = (u) => Number(relBody.match(new RegExp(String.raw`(\d+(?:\.\d+)?)\s*${u}`, 'i'))?.[1] ?? 0);
    const total = g('d') * 24 * HOUR + g('h') * HOUR + g('m') * MIN + g('s') * 1000;
    if (total > 0) ms = nowMs + total;
  }

  if (ms === null) {
    const clock = s.match(/resets?\s+(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b(?:\s*\(([^)]{1,64})\))?/i);
    if (clock) {
      let hh = Number(clock[1]) % 12;
      if (/pm/i.test(clock[3])) hh += 12;
      const mm = Number(clock[2] ?? 0);
      if (mm < 60 && Number(clock[1]) >= 1 && Number(clock[1]) <= 12) {
        ms = nextWallClockMs(nowMs, hh, mm, clock[4]?.trim());
      }
    }
  }

  if (ms === null) {
    const epoch = s.match(/\|(\d{10,13})\s*$/);
    if (epoch) {
      const n = Number(epoch[1]);
      ms = epoch[1].length <= 10 ? n * 1000 : n;
    }
  }

  if (ms === null) {
    const iso = s.match(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})/);
    if (iso) {
      const t = Date.parse(iso[0]);
      if (Number.isFinite(t)) ms = t;
    }
  }

  if (ms === null || !Number.isFinite(ms) || ms <= nowMs || ms > nowMs + MAX_RESET_WINDOW_MS) return null;
  return new Date(ms).toISOString();
}

function getClaudeProjectDirs() {
  const env = process.env.CLAUDE_CONFIG_DIR;
  const bases = env
    ? env.split(/[,;]/).map((s) => s.trim()).filter(Boolean)
    : [path.join(os.homedir(), '.claude'), path.join(os.homedir(), '.config', 'claude')];
  return bases
    .map((b) => path.join(b, 'projects'))
    .filter((d) => {
      try {
        return fs.statSync(d).isDirectory();
      } catch {
        return false;
      }
    });
}

function walkJsonl(dir, depth, out) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (depth < MAX_DEPTH) walkJsonl(p, depth + 1, out);
    } else if (e.isFile() && e.name.endsWith('.jsonl')) {
      out.push(p);
    }
  }
}

function floorHour(t) {
  const d = new Date(t);
  d.setMinutes(0, 0, 0);
  return d.getTime();
}

// Module-level incremental cache: filePath -> { mtimeMs, size, entries: [{ key, t, q }] }
const fileCache = new Map();

function parseJsonlFileEntries(file) {
  const entries = [];
  let content;
  try {
    content = fs.readFileSync(file, 'utf8');
  } catch {
    return entries;
  }
  for (const line of content.split('\n')) {
    if (!line.trim()) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (entry.type !== 'assistant' || !entry.message?.usage) continue;
    const t = entry.timestamp ? Date.parse(entry.timestamp) : NaN;
    if (!Number.isFinite(t)) continue;
    const key = entry.message.id ? `${entry.message.id}:${entry.requestId ?? ''}` : null;
    const u = entry.message.usage;
    const q = (u.input_tokens || 0) + (u.output_tokens || 0) + (u.cache_creation_input_tokens || 0);
    entries.push({ key, t, q });
  }
  return entries;
}

export function scanClaudeUsage({ warn5hTokens = 3_500_000 } = {}) {
  const now = Date.now();
  const cutoff = now - 8 * 24 * HOUR;
  const dirs = getClaudeProjectDirs();
  const files = [];
  for (const d of dirs) walkJsonl(d, 0, files);

  const seen = new Set();
  const events = [];

  for (const file of files) {
    let st;
    try {
      st = fs.statSync(file);
    } catch {
      continue;
    }
    if (st.mtimeMs < cutoff) continue;

    let cached = fileCache.get(file);
    if (!cached || cached.mtimeMs !== st.mtimeMs || cached.size !== st.size) {
      cached = {
        mtimeMs: st.mtimeMs,
        size: st.size,
        entries: parseJsonlFileEntries(file),
      };
      fileCache.set(file, cached);
    }

    for (const item of cached.entries) {
      if (item.t < cutoff) continue;
      if (item.key) {
        if (seen.has(item.key)) continue;
        seen.add(item.key);
      }
      events.push({ t: item.t, q: item.q });
    }
  }

  events.sort((a, b) => a.t - b.t);

  let start = null;
  let end = null;
  let used5h = 0;
  for (const e of events) {
    if (start === null || e.t >= end) {
      start = floorHour(e.t);
      end = start + BLOCK_5H;
      used5h = 0;
    }
    used5h += e.q;
  }
  const active5h = start !== null && now < end;
  if (!active5h) used5h = 0;

  let weekTokens = 0;
  let last10m = 0;
  for (const e of events) {
    if (e.t >= now - WEEK_7D) weekTokens += e.q;
    if (e.t >= now - 10 * MIN && e.t <= now) last10m += e.q;
  }

  const pct5h = warn5hTokens > 0 ? Math.min(100, Math.round((used5h / warn5hTokens) * 100)) : 0;

  return {
    active5h,
    used5hTokens: used5h,
    warn5hTokens,
    pct5h,
    nearLimit: active5h && warn5hTokens > 0 && used5h >= warn5hTokens,
    windowStartAt: active5h ? new Date(start).toISOString() : null,
    windowEndAt: active5h ? new Date(end).toISOString() : null,
    weekTokens,
    burnPerMin: Math.round(last10m / 10),
  };
}

/**
 * Normalizes `agy usage --json` output into clean `{ groups: [{ name, description, buckets: [...] }] }`
 * with `remainingPct`, `usedPct`, `exhausted`, and `resetAt` fields for Web Dashboard & Telegram `/quota`.
 */
export function normalizeAgyUsage(agyRaw) {
  if (!agyRaw || !agyRaw.available) {
    return {
      available: false,
      source: 'cli (agy usage --json)',
      reason: agyRaw?.error ?? agyRaw?.reason ?? 'AGY CLI not available',
      groups: [],
    };
  }

  const rawGroups = agyRaw.data?.command?.data?.groups;
  const groups = [];

  if (Array.isArray(rawGroups) && rawGroups.length > 0) {
    for (const g of rawGroups) {
      const buckets = (g.buckets ?? []).map((b) => {
        const frac = typeof b.remaining_fraction === 'number' ? Math.max(0, Math.min(1, b.remaining_fraction)) : null;
        const remainingPct = frac !== null ? Math.round(frac * 100) : null;
        const usedPct = remainingPct !== null ? 100 - remainingPct : null;
        return {
          id: b.id || b.window || b.name,
          name: b.name || b.window || 'Limit',
          window: b.window || (String(b.name).toLowerCase().includes('week') ? 'weekly' : '5h'),
          remainingFraction: frac,
          remainingPct,
          usedPct,
          exhausted: remainingPct === 0,
          resetAt: b.reset_time || null,
          description: b.description || '',
        };
      });
      groups.push({
        name: g.name || 'Models',
        description: g.description || '',
        buckets,
      });
    }
  } else if (typeof agyRaw.data?.response === 'string' || typeof agyRaw.rawText === 'string') {
    // Fallback parser for TSV lines: `Group\tLimit Name\t49%\t2026-12-12T23:51:13Z`
    const byGroup = new Map();
    const rawLines = String(agyRaw.data?.response ?? agyRaw.rawText ?? '').split(/\r?\n/);
    for (const line of rawLines) {
      const parts = line.trim().split('\t');
      if (parts.length < 3) continue;
      const [groupName, bucketName, pctStr, resetAt] = parts;
      const pctMatch = pctStr.match(/(\d+(?:\.\d+)?)%/);
      const remainingPct = pctMatch ? Math.round(Number(pctMatch[1])) : null;
      if (!byGroup.has(groupName)) byGroup.set(groupName, []);
      byGroup.get(groupName).push({
        id: `${groupName}-${bucketName}`.toLowerCase().replace(/[^a-z0-9]+/g, '-'),
        name: bucketName,
        window: bucketName.toLowerCase().includes('week') ? 'weekly' : '5h',
        remainingFraction: remainingPct !== null ? remainingPct / 100 : null,
        remainingPct,
        usedPct: remainingPct !== null ? 100 - remainingPct : null,
        exhausted: remainingPct === 0,
        resetAt: resetAt || null,
        description: '',
      });
    }
    for (const [name, buckets] of byGroup) {
      groups.push({ name, description: '', buckets });
    }
  }

  return {
    available: true,
    source: 'cli (agy usage --json)',
    description: agyRaw.data?.command?.data?.description || '',
    groups,
  };
}

export function createQuotaMonitor({ agyBin = 'agy', warn5hTokens = 3_500_000, agyAvailable = true } = {}) {
  let cachedClaude = null;
  let claudeAt = 0;
  let cachedAgy = null;
  let agyAt = 0;

  function getClaudeSnapshot(force = false) {
    const now = Date.now();
    if (!force && cachedClaude && now - claudeAt < 15000) return cachedClaude;
    cachedClaude = {
      source: 'local_jsonl (~/.claude/projects)',
      ...scanClaudeUsage({ warn5hTokens }),
    };
    claudeAt = now;
    return cachedClaude;
  }

  async function getAgySnapshot(force = false) {
    if (!agyAvailable) {
      return { available: false, source: 'cli (agy usage --json)', reason: 'AGY CLI not detected', groups: [] };
    }
    const now = Date.now();
    if (!force && cachedAgy && now - agyAt < 60000) return cachedAgy;
    const raw = await fetchAgyUsage(agyBin);
    cachedAgy = normalizeAgyUsage(raw);
    agyAt = now;
    return cachedAgy;
  }

  async function getFullReport(force = false) {
    const claude = getClaudeSnapshot(force);
    const agy = await getAgySnapshot(force);
    return {
      updatedAt: new Date().toISOString(),
      claude,
      agy,
    };
  }

  function shouldPreemptivelyFallbackClaude() {
    const snap = getClaudeSnapshot(false);
    return snap.nearLimit;
  }

  /**
   * Computes an ISO timestamp when quota is expected to recover across Claude 5h window
   * and any exhausted AGY quota buckets, or 30-minute cooldown fallback.
   */
  function getNextResetTime({ hints } = {}) {
    const candidates = [];
    const now = Date.now();

    // Reset instants parsed from real provider errors take precedence over estimates.
    const hintMs = (Array.isArray(hints) ? hints : [])
      .map((h) => Date.parse(h))
      .filter((t) => Number.isFinite(t) && t > now && t <= now + MAX_RESET_WINDOW_MS);
    if (hintMs.length > 0) return new Date(Math.min(...hintMs) + 30 * 1000).toISOString();

    const snap = getClaudeSnapshot(false);
    if (snap?.active5h && snap?.windowEndAt) {
      const endMs = Date.parse(snap.windowEndAt);
      if (Number.isFinite(endMs) && endMs > now) candidates.push(endMs + 60 * 1000);
    }

    if (cachedAgy?.groups) {
      for (const g of cachedAgy.groups) {
        for (const b of g.buckets ?? []) {
          if (b.exhausted && b.resetAt) {
            const rMs = Date.parse(b.resetAt);
            if (Number.isFinite(rMs) && rMs > now) candidates.push(rMs + 30 * 1000);
          }
        }
      }
    }

    if (candidates.length > 0) {
      return new Date(Math.min(...candidates)).toISOString();
    }
    return new Date(now + 30 * 60 * 1000).toISOString();
  }

  return {
    getClaudeSnapshot,
    getAgySnapshot,
    getFullReport,
    shouldPreemptivelyFallbackClaude,
    getNextResetTime,
  };
}
