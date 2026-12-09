// Live Model Catalog Service: discovers real available models across Antigravity CLI (`agy models`),
// Claude Code CLI (official aliases + pinned model IDs), and Gemini Direct API (`/v1beta/models`),
// with SQLite + memory caching so the UI loads instantaneously.
import { fetchAgyModels } from '../providers/agy-cli.js';

export const CLAUDE_CURATED_MODELS = [
  { id: 'opus', label: 'Claude Opus (Alias mới nhất — Mạnh nhất)' },
  { id: 'sonnet', label: 'Claude Sonnet (Alias cân bằng tốc độ & chất lượng)' },
  { id: 'haiku', label: 'Claude Haiku (Siêu nhanh · Tiết kiệm Quota)' },
  { id: 'opusplan', label: 'Opus Plan + Sonnet Code (Claude Hybrid)' },
  { id: 'claude-opus-4-6', label: 'Claude Opus 4.6 (Pinned ID)' },
  { id: 'claude-sonnet-4-6', label: 'Claude Sonnet 4.6 (Pinned ID)' },
  { id: 'claude-haiku-4-5', label: 'Claude Haiku 4.5 (Pinned ID)' },
];

export const AGY_FALLBACK_MODELS = [
  { id: 'default', label: 'Mặc định theo AGY CLI (default)' },
  { id: 'gemini-4-carbon-high', label: 'Gemini 4 Carbon (High)' },
  { id: 'gemini-4-carbon-medium', label: 'Gemini 4 Carbon (Medium)' },
  { id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' },
  { id: 'gemini-4-neon-medium', label: 'Gemini 4 Neon (Medium)' },
  { id: 'gemini-4-hydrogen-high', label: 'Gemini 4 Hydrogen (High)' },
  { id: 'claude-opus-5-5-high', label: 'Claude Opus 5.5 (High)' },
  { id: 'claude-opus-5-5-medium', label: 'Claude Opus 5.5 (Medium)' },
  { id: 'claude-sonnet-5-5-high', label: 'Claude Sonnet 5.5 (High)' },
  { id: 'claude-sonnet-5-5-medium', label: 'Claude Sonnet 5.5 (Medium)' },
];

export const GEMINI_FALLBACK_MODELS = [
  { id: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro' },
  { id: 'gemini-2.5-flash', label: 'Gemini 2.5 Flash' },
  { id: 'gemini-2.5-flash-lite', label: 'Gemini 2.5 Flash Lite' },
];

async function fetchGeminiApiModels(apiKey, timeoutMs = 10000) {
  if (!apiKey) return { live: false, models: GEMINI_FALLBACK_MODELS };
  try {
    const res = await fetch('https://generativelanguage.googleapis.com/v1beta/models?pageSize=100', {
      headers: { 'x-goog-api-key': apiKey },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return { live: false, models: GEMINI_FALLBACK_MODELS };
    const json = await res.json();
    const list = [];
    for (const m of json.models ?? []) {
      const methods = m.supportedGenerationMethods ?? [];
      if (!methods.includes('generateContent')) continue;
      const id = String(m.name ?? '').replace(/^models\//, '').trim();
      if (!id || id.includes('embedding') || id.includes('imagen') || id.includes('veo') || id.includes('tts')) {
        continue;
      }
      list.push({ id, label: m.displayName ? `${m.displayName} (${id})` : id });
    }
    return list.length > 0 ? { live: true, models: list } : { live: false, models: GEMINI_FALLBACK_MODELS };
  } catch {
    return { live: false, models: GEMINI_FALLBACK_MODELS };
  }
}

export function createModelCatalog({
  config,
  store,
  agyAvailable = true,
  fetchAgyModelsFn = fetchAgyModels,
} = {}) {
  let memCache = store?.getSetting?.('cachedModelCatalog', null) ?? null;
  let lastFetchMs = 0;

  async function getCatalog(forceRefresh = false) {
    const now = Date.now();
    if (!forceRefresh && memCache && now - lastFetchMs < 5 * 60 * 1000) {
      return memCache;
    }
    // If we have a persisted catalog from SQLite and caller didn't ask for a forced CLI scan, return immediately
    // and refresh asynchronously in the background if stale.
    if (!forceRefresh && memCache && lastFetchMs === 0) {
      lastFetchMs = now;
      void refreshLive().catch(() => {});
      return memCache;
    }
    return refreshLive();
  }

  async function refreshLive() {
    let agyList = AGY_FALLBACK_MODELS;
    let agyLive = false;

    if (agyAvailable) {
      const agyRes = await fetchAgyModelsFn(config.agy?.bin || 'agy');
      if (agyRes.available && agyRes.models.length > 0) {
        agyLive = true;
        const withDefault = [{ id: 'default', label: 'Mặc định theo AGY CLI (default)' }];
        for (const m of agyRes.models) {
          if (m.id !== 'default') withDefault.push(m);
        }
        agyList = withDefault;
      }
    }

    const gemRes = await fetchGeminiApiModels(config.keys?.gemini || '');

    const catalog = {
      updatedAt: new Date().toISOString(),
      sources: {
        claude: 'curated_cli_aliases',
        agy: agyLive ? 'live_cli (agy models)' : 'fallback_presets',
        gemini: gemRes.live ? 'live_api (v1beta/models)' : 'fallback_presets',
      },
      claude: CLAUDE_CURATED_MODELS,
      agy: agyList,
      gemini: gemRes.models,
    };

    memCache = catalog;
    lastFetchMs = Date.now();
    try {
      store?.setSetting?.('cachedModelCatalog', catalog);
    } catch {}
    return catalog;
  }

  return { getCatalog, refreshLive };
}
