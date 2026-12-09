// Provider circuit breaker + startup health checks.
// Permanent (configuration) failures open the circuit for a cooldown so later roles/runs skip the provider
// instead of spawning/calling it again; transient failures (quota, stall, 5xx, timeouts) never open it.
import { EventEmitter } from 'node:events';
import { redact } from '../logger.js';
import { isQuotaOrRateLimitError } from './quota-monitor.js';
import { probeAgy } from '../providers/agy-cli.js';

export const PROVIDERS = ['claude', 'agy', 'gemini'];
const DEFAULT_COOLDOWN_MS = 30 * 60_000;
const TRANSIENT_PATTERN = /timed out|ECONN|ETIMEDOUT|\b5\d\d\b|overloaded|unavailable/i;
const AGY_PERMANENT_PATTERN =
  /took ".*" as its prompt|flag provided but not defined|unknown flag|failed to decode stream input|stream input message/i;
const GEMINI_PERMANENT_PATTERN =
  /\b(401|403)\b|ACCESS_TOKEN_TYPE_UNSUPPORTED|API key not valid|API_KEY_INVALID|UNAUTHENTICATED|PERMISSION_DENIED/i;
const GEMINI_INVALID_KEY_PATTERN = /API_KEY_INVALID|API key not valid|API key expired/i;

/**
 * Classifies a provider failure as 'permanent' (needs human/config fix) or 'transient'.
 */
export function classifyProviderError(provider, err) {
  if (err?.permanent === true || err?.code === 'PERMANENT') return 'permanent';
  const msg = String(err?.message ?? err ?? '');
  if (isQuotaOrRateLimitError(err) || err?.code === 'AGENT_STALLED') {
    return 'transient';
  }
  if (provider === 'agy' && (err?.code === 'AGY_USAGE_ERROR' || AGY_PERMANENT_PATTERN.test(msg))) {
    return 'permanent';
  }
  if (provider === 'gemini' && GEMINI_PERMANENT_PATTERN.test(msg)) {
    return 'permanent';
  }
  if (TRANSIENT_PATTERN.test(msg)) {
    return 'transient';
  }
  return 'transient';
}

/**
 * Pure mapping of the Gemini models-list probe response.
 * Returns { status: 'ok'|'down'|'unknown', permanent, detail }.
 */
export function parseGeminiProbeResponse(status, bodyText = '') {
  if (status >= 200 && status < 300) return { status: 'ok', permanent: false, detail: 'Gemini API sẵn sàng' };
  const body = String(bodyText ?? '');
  if (status === 400) {
    // HTTP 400 is only a rejected key when the body says so; region/precondition errors stay 'unknown'.
    if (GEMINI_INVALID_KEY_PATTERN.test(body)) {
      return { status: 'down', permanent: true, detail: 'Khóa API Gemini bị từ chối' };
    }
    return { status: 'unknown', permanent: false, detail: 'Gemini trả HTTP 400' };
  }
  if (status === 401 || status === 403 || GEMINI_PERMANENT_PATTERN.test(body)) {
    return { status: 'down', permanent: true, detail: 'Khóa API Gemini bị từ chối' };
  }
  return { status: 'unknown', permanent: false, detail: `Gemini trả HTTP ${status}` };
}

const GEMINI_WRONG_TYPE_PATTERN = /ACCESS_TOKEN_TYPE_UNSUPPORTED|API keys are not supported|Bearer token/i;
const GEMINI_KEY_DETAIL = {
  missing: 'Chưa cấu hình GEMINI_API_KEY',
  wrong_type: 'Key sai loại: GEMINI_API_KEY không phải khóa AI Studio (AIza…)',
  auth_failed: 'Khóa API Gemini bị từ chối',
  ok: 'Gemini API sẵn sàng',
  unknown: 'Không kiểm tra được',
};

/**
 * Pure, offline classification of the GEMINI_API_KEY shape. Returns only an enum, never any part of the key.
 * 'missing' | 'wrong_type' (OAuth/JWT/Bearer or not an AI Studio "AIza…" key) | 'format_ok'.
 */
export function classifyGeminiKey(key) {
  const k = String(key ?? '').trim();
  if (!k) return 'missing';
  if (k.startsWith('ya29.') || k.startsWith('eyJ') || k.startsWith('Bearer ') || !k.startsWith('AIza')) {
    return 'wrong_type';
  }
  return 'format_ok';
}

/**
 * Validates the Gemini key shape, then (only when the shape is plausible) makes one cheap models-list call.
 * Never sends a wrong-type token over the network. Returns { result, detail } where detail is a fixed string.
 * result: 'missing' | 'wrong_type' | 'auth_failed' | 'ok' | 'unknown'.
 */
export async function checkGeminiKey({ key, fetchImpl = fetch, timeoutMs = 8000 } = {}) {
  const format = classifyGeminiKey(key);
  if (format === 'missing' || format === 'wrong_type') {
    return { result: format, detail: GEMINI_KEY_DETAIL[format] };
  }
  try {
    const resp = await fetchImpl('https://generativelanguage.googleapis.com/v1beta/models?pageSize=1', {
      headers: { 'x-goog-api-key': String(key).trim() },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (resp.status >= 200 && resp.status < 300) return { result: 'ok', detail: GEMINI_KEY_DETAIL.ok };
    const body = await resp.text().catch(() => '');
    if (GEMINI_WRONG_TYPE_PATTERN.test(body)) {
      return { result: 'wrong_type', detail: GEMINI_KEY_DETAIL.wrong_type };
    }
    const parsed = parseGeminiProbeResponse(Number(resp.status) || 0, body);
    if (parsed.status === 'down') return { result: 'auth_failed', detail: GEMINI_KEY_DETAIL.auth_failed };
    return { result: 'unknown', detail: parsed.detail };
  } catch {
    return { result: 'unknown', detail: GEMINI_KEY_DETAIL.unknown };
  }
}

/**
 * Records a Gemini key check into the health registry (probe + circuit breaker + keyCheck).
 */
export function applyGeminiKeyCheck(health, { result, detail }) {
  if (typeof health.setKeyCheck === 'function') health.setKeyCheck('gemini', { result });
  if (result === 'missing') {
    health.setProbe('gemini', { status: 'unavailable', detail });
  } else if (result === 'wrong_type' || result === 'auth_failed') {
    health.setProbe('gemini', { status: 'down', detail });
    const gemErr = Object.assign(new Error(detail), { code: 'PERMANENT', permanent: true });
    if (typeof health.markDown === 'function') health.markDown('gemini', gemErr);
    else health.markFailure('gemini', gemErr);
  } else if (result === 'ok') {
    health.setProbe('gemini', { status: 'ok', detail });
    health.markOk('gemini');
  } else {
    health.setProbe('gemini', { status: 'unknown', detail });
  }
}

const HYBRID_ALERT_COOLDOWN_MS = 30 * 60_000;

export function createProviderHealth({
  cooldownMs = DEFAULT_COOLDOWN_MS,
  now = Date.now,
  fallbackWindow = 10,
  fallbackAlertPct = 60,
  fallbackMinRuns = 3,
} = {}) {
  const bus = new EventEmitter();
  const downState = new Map(); // provider -> { until, reason }
  const wasDown = new Set();
  const probes = new Map(); // provider -> { status, detail, checkedAt }
  const keyChecks = new Map(); // provider -> { result, checkedAt }
  const runWindow = []; // [{ runId, fell, expected }]
  let hybridDegraded = false;
  let hybridAlerted = false;
  let lastHybridAlertAt = null;

  function isDown(provider) {
    const st = downState.get(provider);
    if (!st) return false;
    return now() < st.until;
  }

  function markDown(provider, reasonOrErr) {
    const raw = typeof reasonOrErr === 'string' ? reasonOrErr : (reasonOrErr?.message ?? reasonOrErr ?? 'unknown error');
    const reason = redact(String(raw)).slice(0, 200);
    const wasActive = isDown(provider);
    const until = now() + cooldownMs;
    downState.set(provider, { until, reason });
    if (!wasActive) {
      wasDown.add(provider);
      bus.emit('provider_down', { provider, reason, until });
    }
    return true;
  }

  function markFailure(provider, err) {
    if (classifyProviderError(provider, err) !== 'permanent') return false;
    return markDown(provider, err);
  }

  function markOk(provider) {
    downState.delete(provider);
    if (wasDown.delete(provider)) bus.emit('provider_recovered', { provider });
  }

  function setProbe(provider, { status, detail = '' }) {
    probes.set(provider, { status, detail: redact(String(detail)).slice(0, 200), checkedAt: now() });
  }

  function setKeyCheck(provider, { result }) {
    keyChecks.set(provider, { result, checkedAt: now() });
  }

  function snapshot() {
    const out = {};
    for (const p of PROVIDERS) {
      const probe = probes.get(p);
      const st = downState.get(p);
      if (st && now() < st.until) {
        out[p] = { status: 'down', checkedAt: probe?.checkedAt ?? null, detail: st.reason, downUntil: st.until };
      } else if (probe) {
        const status = probe.status === 'down' ? 'unknown' : probe.status;
        out[p] = { status, checkedAt: probe.checkedAt, detail: probe.detail, downUntil: null };
      } else {
        out[p] = { status: 'unknown', checkedAt: null, detail: '', downUntil: null };
      }
      out[p].keyCheck = keyChecks.get(p) ?? null;
    }
    return out;
  }

  function fallbackTotals() {
    let fell = 0;
    let expected = 0;
    for (const r of runWindow) {
      fell += r.fell;
      expected += r.expected;
    }
    const ratioPct = expected > 0 ? Math.round((fell / expected) * 100) : 0;
    return { fell, expected, ratioPct, runs: runWindow.length };
  }

  function fallbackSnapshot() {
    const t = fallbackTotals();
    return {
      enabled: fallbackAlertPct > 0,
      degraded: hybridDegraded,
      ratioPct: t.ratioPct,
      fell: t.fell,
      expected: t.expected,
      runs: t.runs,
      windowRuns: fallbackWindow,
      thresholdPct: fallbackAlertPct,
    };
  }

  /**
   * Records one finished run's fallback telemetry: `expected` = non-Claude roles that ran, `fell` = those that ended on Claude.
   */
  function recordRun({ runId = null, fell = 0, expected = 0 } = {}) {
    if (!(expected > 0)) return;
    runWindow.push({ runId, fell: Math.min(fell, expected), expected });
    while (runWindow.length > fallbackWindow) runWindow.shift();
    if (!(fallbackAlertPct > 0)) return;
    const t = fallbackTotals();
    const payload = {
      ratioPct: t.ratioPct,
      fell: t.fell,
      expected: t.expected,
      runs: t.runs,
      thresholdPct: fallbackAlertPct,
    };
    if (!hybridDegraded) {
      if (t.runs >= fallbackMinRuns && t.ratioPct > fallbackAlertPct) {
        hybridDegraded = true;
        if (lastHybridAlertAt === null || now() - lastHybridAlertAt >= HYBRID_ALERT_COOLDOWN_MS) {
          hybridAlerted = true;
          lastHybridAlertAt = now();
          bus.emit('hybrid_degraded', payload);
        }
      }
    } else if (t.ratioPct <= fallbackAlertPct / 2) {
      hybridDegraded = false;
      if (hybridAlerted) {
        hybridAlerted = false;
        bus.emit('hybrid_recovered', payload);
      }
    }
  }

  return {
    bus,
    isDown,
    markDown,
    markFailure,
    markOk,
    setProbe,
    setKeyCheck,
    snapshot,
    recordRun,
    fallbackSnapshot,
  };
}

/**
 * Startup / on-demand health checks. Never sends a model prompt.
 */
export async function runHealthChecks({
  config,
  claudeAvailable,
  claudeVersion,
  agyAvailable,
  health,
  fetchImpl = fetch,
}) {
  if (claudeAvailable) {
    health.setProbe('claude', { status: 'ok', detail: claudeVersion ? `Claude CLI ${claudeVersion}` : 'Claude CLI sẵn sàng' });
    health.markOk('claude');
  } else {
    health.setProbe('claude', { status: 'unavailable', detail: 'Không tìm thấy lệnh trên máy' });
  }

  if (!agyAvailable) {
    health.setProbe('agy', { status: 'unavailable', detail: 'Không tìm thấy lệnh trên máy' });
  } else {
    const res = await probeAgy(config.agy?.bin || 'agy');
    if (res.ok) {
      health.setProbe('agy', { status: 'ok', detail: res.detail });
      health.markOk('agy');
    } else if (res.permanent) {
      health.setProbe('agy', { status: 'down', detail: res.detail });
      const agyErr = Object.assign(new Error(res.detail), { code: 'AGY_USAGE_ERROR', permanent: true });
      if (typeof health.markDown === 'function') health.markDown('agy', agyErr);
      else health.markFailure('agy', agyErr);
    } else {
      health.setProbe('agy', { status: 'unknown', detail: res.detail });
    }
  }

  const check = await checkGeminiKey({ key: config.keys?.gemini, fetchImpl });
  applyGeminiKeyCheck(health, check);
  return health.snapshot();
}

/**
 * On-demand credential self-check (POST /api/providers/check). Providers using CLI login are 'not_applicable'.
 * Returns only enums and fixed strings: never the key or any part of it.
 */
export async function checkProviderCredentials({ config, health, fetchImpl = fetch }) {
  const check = await checkGeminiKey({ key: config.keys?.gemini, fetchImpl });
  applyGeminiKeyCheck(health, check);
  return {
    gemini: { result: check.result, detail: check.detail, checkedAt: new Date().toISOString() },
    claude: { result: 'not_applicable' },
    agy: { result: 'not_applicable' },
  };
}
