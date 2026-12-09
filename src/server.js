// AI Control Plane Daemon v1.1 (Full Autopilot):
// REST + SSE + Multi-Worker SQLite Queue + Git Worktree Isolation + Smart Gate Workspace Allowlist
// + Auto-Stack Detector + Workspace Memory + Epic Goal DAG + Quota Sleep + Telegram Bot.
// Binds strictly to 127.0.0.1.
import http from 'node:http';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { loadConfig } from './config.js';
import { log, redact } from './logger.js';
import { checkClaudeCli } from './providers/claude-cli.js';
import { checkAgyCli } from './providers/agy-cli.js';
import { createProviderHealth, runHealthChecks, checkProviderCredentials } from './services/provider-health.js';
import { buildDefaultRuntimeConfig, resolveRuntimeConfig, sanitizeModelOverride } from './agents/index.js';
import { createStore } from './services/store.js';
import { createSmartGate } from './services/smart-gate.js';
import { createQuotaMonitor } from './services/quota-monitor.js';
import { createModelCatalog } from './services/model-catalog.js';
import { createQueueRunner, startOfLocalDayISO } from './services/queue-runner.js';
import { listAllWorkspaces, registerWorkspace, resolveWorkspaceDir } from './services/workspaces.js';
import { detectWorkspaceStack } from './services/stack-detector.js';
import { computeNextRun, startScheduler } from './services/scheduler.js';
import { createChatService } from './services/chat-service.js';
import { createTelegramManager, TelegramManagerError } from './services/telegram-manager.js';

const HOST = '127.0.0.1';
const MAX_BODY_BYTES = 64 * 1024;
const MAX_IMPORT_BYTES = 1024 * 1024;
const IMPORT_ERROR_CODES = new Set([
  'invalid_payload',
  'invalid_format',
  'invalid_version',
  'invalid_roles',
  'too_many_roles',
  'role_limit_exceeded',
]);
const MAX_SCHEDULE_NAME_CHARS = 120;
const MAX_SCHEDULE_TASK_CHARS = 20000; // matches queue-runner MAX_TASK_CHARS
const DIST_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'web', 'dist');
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json',
};

const SECURITY_HEADERS = {
  'Content-Security-Policy':
    "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
};

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function normalizeScheduleRuntimeConfig(runtimeConfig) {
  if (runtimeConfig === null || runtimeConfig === undefined) return null;
  if (typeof runtimeConfig !== 'object' || Array.isArray(runtimeConfig)) {
    throw new HttpError(400, 'runtimeConfig must be an object or null');
  }
  if (runtimeConfig.modelOverride === undefined) return runtimeConfig;
  let cleaned;
  try {
    cleaned = sanitizeModelOverride(runtimeConfig.modelOverride);
  } catch (err) {
    throw new HttpError(400, err.message);
  }
  const { modelOverride: _drop, ...rest } = runtimeConfig;
  return cleaned ? { ...rest, modelOverride: cleaned } : rest;
}

function sendJson(res, status, body) {
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(body));
}

function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(a).digest();
  const hb = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(ha, hb);
}

async function readJsonBody(req, maxBytes = MAX_BODY_BYTES) {
  const type = req.headers['content-type'] ?? '';
  if (!type.toLowerCase().startsWith('application/json')) {
    throw new HttpError(415, 'Content-Type must be application/json');
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) throw new HttpError(413, 'Request body too large');
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, 'Invalid JSON');
  }
}

async function serveStatic(req, res) {
  const url = new URL(req.url, 'http://localhost');
  let rel;
  try {
    rel = decodeURIComponent(url.pathname);
  } catch {
    throw new HttpError(400, 'Bad path');
  }
  if (rel.includes('\0')) throw new HttpError(400, 'Bad path');
  let file = path.resolve(DIST_DIR, `.${rel}`);
  const inside = path.relative(DIST_DIR, file);
  if (inside.startsWith('..') || path.isAbsolute(inside)) throw new HttpError(404, 'Not found');

  try {
    const stat = await fs.stat(file);
    if (stat.isDirectory()) file = path.join(file, 'index.html');
  } catch {
    file = path.join(DIST_DIR, 'index.html');
  }
  let body;
  try {
    body = await fs.readFile(file);
  } catch {
    res.writeHead(503, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('UI is not built. Run: npm run build:web');
    return;
  }
  res.writeHead(200, {
    ...SECURITY_HEADERS,
    'Content-Type': MIME[path.extname(file)] ?? 'application/octet-stream',
  });
  res.end(body);
}

export async function startControlPlane(config, overrides = {}) {
  const { workspaceRoot, uiToken, port, dbPath, inboxFilename, morningDigestCron } = config.server;
  if (!uiToken || uiToken.length < 32) {
    throw new Error('UI_TOKEN must be set to at least 32 characters (see .env.example).');
  }
  if (!workspaceRoot || !path.isAbsolute(workspaceRoot)) {
    throw new Error('WORKSPACE_ROOT must be set to an absolute path.');
  }

  let claudeVersion = null;
  let claudeAvailable = overrides.claudeAvailable ?? false;
  if (overrides.claudeAvailable === undefined) {
    try {
      claudeVersion = await checkClaudeCli(config.claude.bin);
      claudeAvailable = true;
    } catch (err) {
      log('warn', 'Claude Code CLI unavailable at startup', { error: err.message });
    }
  }

  let agyAvailable = overrides.agyAvailable ?? false;
  if (overrides.agyAvailable === undefined) {
    const agyCheck = await checkAgyCli(config.agy.bin);
    agyAvailable = agyCheck.available;
    if (!agyAvailable) log('warn', 'Antigravity CLI unavailable at startup', { error: agyCheck.error });
  }

  if (!claudeAvailable && !agyAvailable && !overrides.allowNoProviders) {
    throw new Error('Neither Claude Code CLI nor Antigravity CLI (`agy`) is available.');
  }

  const store = overrides.store ?? createStore(dbPath);
  const smartGate = overrides.smartGate ?? createSmartGate({ store });
  const quotaMonitor =
    overrides.quotaMonitor ??
    createQuotaMonitor({
      agyBin: config.agy.bin,
      warn5hTokens: config.claude.warn5hTokens,
      agyAvailable,
    });

  const modelCatalog =
    overrides.modelCatalog ??
    createModelCatalog({
      config,
      store,
      agyAvailable,
    });

  const providerHealth =
    overrides.providerHealth ??
    createProviderHealth({
      fallbackWindow: config.limits?.fallbackWindowRuns,
      fallbackAlertPct: config.limits?.fallbackAlertPct,
      fallbackMinRuns: config.limits?.fallbackMinRuns,
    });

  const queueRunner =
    overrides.queueRunner ??
    createQueueRunner({
      config,
      store,
      smartGate,
      quotaMonitor,
      claudeAvailable,
      agyAvailable,
      providerHealth,
    });

  const listWorkspaces = () => listAllWorkspaces({ workspaceRoot, inboxFilename, store });

  const scheduler = overrides.disableScheduler
    ? { bus: null, stop() {} }
    : startScheduler({
        store,
        queueRunner,
        workspaceRoot,
        listWorkspaces,
        inboxFilename,
        morningDigestCron,
      });

  const envPath = overrides.envPath ?? path.join(config.projectRoot, '.env');
  const chatService = createChatService({
    config,
    store,
    providerHealth,
    ...(overrides.chatRunners?.claude ? { runClaudeFn: overrides.chatRunners.claude } : {}),
  });
  const telegramManager = createTelegramManager({
    config,
    store,
    envPath,
    chatService,
    disabled: Boolean(overrides.disableTelegram),
    botDeps: { store, queueRunner, smartGate, quotaMonitor, scheduler, listWorkspaces, providerHealth, routing: config.routing },
    onChange: () => {
      try {
        broadcastGlobal('telegram_updated', telegramManager.getPublicState());
      } catch {}
    },
  });
  const telegram = overrides.disableTelegram
    ? { enabled: false, connected: false, botUsername: null, lastError: null, stop() {} }
    : telegramManager.facade;
  if (!overrides.disableTelegram) await telegramManager.start();

  const runHealthChecksFn = overrides.runHealthChecks ?? runHealthChecks;
  const healthRefreshMinIntervalMs = overrides.healthRefreshMinIntervalMs ?? 15_000;
  let healthInflight = null;
  let lastHealthCheckAt = 0;

  const runProviderHealthChecks = () => {
    if (healthInflight) return healthInflight;
    const now = Date.now();
    if (lastHealthCheckAt > 0 && now - lastHealthCheckAt < healthRefreshMinIntervalMs) {
      return Promise.resolve(providerHealth.snapshot());
    }
    const p = Promise.resolve()
      .then(() => runHealthChecksFn({ config, claudeAvailable, claudeVersion, agyAvailable, health: providerHealth }))
      .then((snap) => {
        const out = snap ?? providerHealth.snapshot();
        lastHealthCheckAt = Date.now();
        broadcastGlobal('provider_health', out);
        return out;
      })
      .catch((err) => {
        lastHealthCheckAt = Date.now();
        log('warn', 'Provider health check failed', { error: redact(err.message) });
        return providerHealth.snapshot();
      })
      .finally(() => {
        healthInflight = null;
      });
    healthInflight = p;
    return p;
  };

  const checkCredentialsFn = overrides.checkProviderCredentials ?? checkProviderCredentials;
  let credCheckInflight = null;
  let lastCredCheck = null; // { at, checks }

  const runProviderCredentialCheck = () => {
    if (credCheckInflight) return credCheckInflight;
    if (lastCredCheck && Date.now() - lastCredCheck.at < healthRefreshMinIntervalMs) {
      return Promise.resolve(lastCredCheck.checks);
    }
    const p = Promise.resolve()
      .then(() => checkCredentialsFn({ config, health: providerHealth }))
      .then((checks) => {
        lastCredCheck = { at: Date.now(), checks };
        broadcastGlobal('provider_health', providerHealth.snapshot());
        return checks;
      })
      .finally(() => {
        credCheckInflight = null;
      });
    credCheckInflight = p;
    return p;
  };

  const globalClients = new Set(); // Set<fn(payload)>
  const broadcastGlobal = (type, data) => {
    const payload = JSON.stringify({ type, ts: new Date().toISOString(), data });
    for (const send of globalClients) send(payload);
  };

  queueRunner.bus.on('run_created', (run) => broadcastGlobal('run_updated', run));
  queueRunner.bus.on('run_started', (run) => broadcastGlobal('run_updated', run));
  queueRunner.bus.on('run_updated', (run) => broadcastGlobal('run_updated', run));
  queueRunner.bus.on('stage_changed', (run) => broadcastGlobal('run_updated', run));
  queueRunner.bus.on('run_finished', (run) => broadcastGlobal('run_updated', run));
  queueRunner.bus.on('quota_sleep', (run) => broadcastGlobal('run_updated', run));
  queueRunner.bus.on('run_woken', (run) => broadcastGlobal('run_updated', run));
  queueRunner.bus.on('goal_created', (goal) => broadcastGlobal('run_updated', goal));
  providerHealth.bus.on('provider_down', () => broadcastGlobal('provider_health', providerHealth.snapshot()));
  providerHealth.bus.on('provider_recovered', () => broadcastGlobal('provider_health', providerHealth.snapshot()));
  providerHealth.bus.on('hybrid_degraded', () => broadcastGlobal('provider_health', providerHealth.snapshot()));
  providerHealth.bus.on('hybrid_recovered', () => broadcastGlobal('provider_health', providerHealth.snapshot()));
  smartGate.bus.on('approval_created', (approval) => broadcastGlobal('approval_created', approval));
  smartGate.bus.on('approval_resolved', (approval) => broadcastGlobal('approval_resolved', approval));

  function streamRunEvents(req, res, run) {
    res.writeHead(200, {
      ...SECURITY_HEADERS,
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store',
      Connection: 'keep-alive',
    });
    const send = (event) => res.write(`data: ${JSON.stringify(event)}\n\n`);
    for (const event of store.getEvents(run.id)) send(event);
    if (['done', 'failed', 'cancelled'].includes(run.status)) {
      res.end();
      return;
    }
    const unsub = queueRunner.subscribeRunEvents(run.id, (event) => {
      send(event);
      if (event.type === 'end') res.end();
    });
    const heartbeat = setInterval(() => res.write(': ping\n\n'), 15000);
    req.on('close', () => {
      clearInterval(heartbeat);
      unsub();
    });
  }

  function streamGlobalEvents(req, res) {
    res.writeHead(200, {
      ...SECURITY_HEADERS,
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store',
      Connection: 'keep-alive',
    });
    const send = (jsonStr) => res.write(`data: ${jsonStr}\n\n`);
    send(JSON.stringify({ type: 'hello', ts: new Date().toISOString() }));
    globalClients.add(send);
    const heartbeat = setInterval(() => res.write(': ping\n\n'), 15000);
    req.on('close', () => {
      clearInterval(heartbeat);
      globalClients.delete(send);
    });
  }

  function ensureUuid(id, label = 'Resource') {
    if (!UUID_PATTERN.test(id)) throw new HttpError(404, `${label} not found`);
  }

  function getActiveRuntimeSettings() {
    const saved = store.getSetting('runtimeConfig', null);
    return resolveRuntimeConfig(config, saved, null);
  }

  let boundPort = port;
  const server = http.createServer(async (req, res) => {
    try {
      const allowedHosts = new Set([`127.0.0.1:${boundPort}`, `localhost:${boundPort}`]);
      if (!allowedHosts.has(req.headers.host ?? '')) throw new HttpError(403, 'Forbidden host');

      const url = new URL(req.url, `http://${req.headers.host}`);
      if (!url.pathname.startsWith('/api/')) {
        if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'Method not allowed');
        await serveStatic(req, res);
        return;
      }

      const auth = req.headers.authorization ?? '';
      const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
      if (!token || !safeEqual(token, uiToken)) throw new HttpError(401, 'Unauthorized');

      const parts = url.pathname.split('/').filter(Boolean); // ['api', ...]

      // GET /api/status
      if (parts.length === 2 && parts[1] === 'status' && req.method === 'GET') {
        const recent = store.listRuns({ limit: 40 });
        const rt = getActiveRuntimeSettings();
        const ph = providerHealth.snapshot();
        sendJson(res, 200, {
          ok: true,
          version: '1.2.1',
          workspaceRoot,
          inboxFilename,
          defaultPreset: rt.preset,
          defaultAutopilotMode: rt.autopilotMode || config.routing?.defaultAutopilotMode || 'trusted',
          maxConcurrentRuns: config.limits?.maxConcurrentRuns ?? 2,
          autoFallback: rt.autoFallback,
          runtimeConfig: rt,
          providers: {
            claude: {
              available: claudeAvailable,
              version: claudeVersion,
              health: ph.claude,
              models: {
                orchestrator: config.models.orchestrator,
                coder: config.models.coder,
                debugger: config.models.debugger,
              },
            },
            agy: { available: agyAvailable, model: config.models.agy, effort: config.agy.effort, health: ph.agy },
            gemini: { available: Boolean(config.keys.gemini), model: config.models.gemini, health: ph.gemini },
          },
          telegram: {
            enabled: telegram.enabled,
            connected: telegram.connected,
            botUsername: telegram.botUsername,
            lastError: telegram.lastError,
          },
          activeRunId: queueRunner.getActiveRunId(),
          activeRunIds: queueRunner.getActiveRunIds ? queueRunner.getActiveRunIds() : [],
          queuedCount: recent.filter((r) => r.status === 'queued').length,
          sleepingCount: recent.filter((r) => r.status === 'sleeping_quota').length,
          pendingApprovalsCount: smartGate.listPending().length,
          hybridHealth: providerHealth.fallbackSnapshot?.() ?? null,
          guardrails: {
            maxTokensPerRun: config.limits?.maxTokensPerRun ?? 0,
            maxRunsPerDay: config.limits?.maxRunsPerDay ?? 0,
            runsToday: store.countRunsStartedSince?.(startOfLocalDayISO()) ?? 0,
          },
        });
        return;
      }

      // GET /api/models (Live & Cached Model Catalog across AGY, Claude, and Gemini)
      if (parts.length === 2 && parts[1] === 'models' && req.method === 'GET') {
        const force = url.searchParams.get('refresh') === '1';
        sendJson(res, 200, await modelCatalog.getCatalog(force));
        return;
      }

      // /api/roles (Dynamic Custom Specialist Agent Roles: List, Create, Update/Toggle, Delete)
      if (parts[1] === 'roles') {
        if (parts.length === 2 && req.method === 'GET') {
          sendJson(res, 200, { customRoles: store.listCustomRoles() });
          return;
        }
        if (parts.length === 3 && parts[2] === 'export' && req.method === 'GET') {
          res.setHeader('Content-Disposition', 'attachment; filename="custom-roles.json"');
          sendJson(res, 200, store.exportCustomRoles());
          return;
        }
        if (parts.length === 3 && parts[2] === 'import' && req.method === 'POST') {
          const body = await readJsonBody(req, MAX_IMPORT_BYTES);
          const dryRun = body?.dryRun === true;
          const onDuplicate = body?.onDuplicate === 'rename' ? 'rename' : 'skip';
          let result;
          try {
            result = store.importCustomRoles(body?.payload, { onDuplicate, dryRun });
          } catch (err) {
            if (IMPORT_ERROR_CODES.has(err.message)) throw new HttpError(400, err.message);
            throw err;
          }
          if (!dryRun && result.imported.length > 0) {
            broadcastGlobal('settings_updated', { customRoles: store.listCustomRoles() });
          }
          sendJson(res, 200, { result, dryRun, customRoles: store.listCustomRoles() });
          return;
        }
        if (parts.length === 2 && req.method === 'POST') {
          const body = await readJsonBody(req);
          try {
            const created = store.createCustomRole(body ?? {});
            broadcastGlobal('settings_updated', { customRoles: store.listCustomRoles() });
            sendJson(res, 201, { role: created, customRoles: store.listCustomRoles() });
          } catch (err) {
            throw new HttpError(400, err.message);
          }
          return;
        }
        if (parts.length === 3 && req.method === 'PUT') {
          ensureUuid(parts[2], 'CustomRole');
          const body = await readJsonBody(req);
          const updated = store.updateCustomRole(parts[2], body ?? {});
          if (!updated) throw new HttpError(404, 'Custom role not found');
          broadcastGlobal('settings_updated', { customRoles: store.listCustomRoles() });
          sendJson(res, 200, { role: updated, customRoles: store.listCustomRoles() });
          return;
        }
        if (parts.length === 3 && req.method === 'DELETE') {
          ensureUuid(parts[2], 'CustomRole');
          const deleted = store.deleteCustomRole(parts[2]);
          if (!deleted) throw new HttpError(404, 'Custom role not found');
          broadcastGlobal('settings_updated', { customRoles: store.listCustomRoles() });
          sendJson(res, 200, { deleted: true, customRoles: store.listCustomRoles() });
          return;
        }
      }

      // /api/settings (Runtime Protocol, Model, Thinking & Autopilot Mode Configuration)
      if (parts[1] === 'settings') {
        if (parts.length === 2 && req.method === 'GET') {
          sendJson(res, 200, {
            runtimeConfig: getActiveRuntimeSettings(),
            presets: {
              hybrid: buildDefaultRuntimeConfig(config, 'hybrid'),
              agy: buildDefaultRuntimeConfig(config, 'agy'),
              claude: buildDefaultRuntimeConfig(config, 'claude'),
            },
          });
          return;
        }
        if (parts.length === 2 && req.method === 'PUT') {
          const body = await readJsonBody(req);
          const validated = resolveRuntimeConfig(config, null, body?.runtimeConfig ?? body);
          store.setSetting('runtimeConfig', validated);
          broadcastGlobal('settings_updated', validated);
          sendJson(res, 200, { runtimeConfig: validated });
          return;
        }
        if (parts.length === 3 && parts[2] === 'reset' && req.method === 'POST') {
          const def = buildDefaultRuntimeConfig(config);
          store.setSetting('runtimeConfig', def);
          broadcastGlobal('settings_updated', def);
          sendJson(res, 200, { runtimeConfig: def });
          return;
        }
      }

      // /api/workspaces (List, Add/Create/Scan, Remove, Details/Memory/Allowlist)
      if (parts[1] === 'workspaces') {
        if (parts.length === 2 && req.method === 'GET') {
          sendJson(res, 200, { workspaces: await listWorkspaces() });
          return;
        }
        if (parts.length === 2 && req.method === 'POST') {
          const body = await readJsonBody(req);
          try {
            const out = await registerWorkspace({
              workspaceRoot,
              store,
              name: body?.name,
              targetPath: body?.path,
              createIfMissing: Boolean(body?.createIfMissing),
              scanSubfolders: Boolean(body?.scanSubfolders),
            });
            sendJson(res, 201, { ...out, workspaces: await listWorkspaces() });
          } catch (err) {
            throw new HttpError(400, err.message);
          }
          return;
        }
        if (parts.length === 3 && req.method === 'DELETE') {
          const wsName = decodeURIComponent(parts[2]);
          const removed = store.removeCustomWorkspace(wsName);
          if (!removed) throw new HttpError(404, 'Chỉ có thể gỡ các Workspace gắn thêm ngoài WORKSPACE_ROOT.');
          sendJson(res, 200, { removed: true, workspaces: await listWorkspaces() });
          return;
        }
        if (parts.length === 4 && parts[3] === 'details' && req.method === 'GET') {
          const wsName = decodeURIComponent(parts[2]);
          let wsDir;
          try {
            wsDir = await resolveWorkspaceDir({ workspaceRoot, store, workspace: wsName });
          } catch (err) {
            throw new HttpError(404, err.message);
          }
          const stack = await detectWorkspaceStack(wsDir);
          sendJson(res, 200, {
            workspace: wsName,
            path: wsDir,
            stacks: stack.stacks,
            autoAllowedCommands: stack.autoAllowedCommands,
            smokeConfig: stack.smokeConfig,
            memory: store.listWorkspaceMemory(wsName, 25),
            allowlist: store.listWorkspaceAllowRules(wsName),
          });
          return;
        }
        if (parts.length === 4 && parts[3] === 'memory' && req.method === 'POST') {
          const wsName = decodeURIComponent(parts[2]);
          const body = await readJsonBody(req);
          const lesson = String(body?.lesson ?? '').trim();
          if (!lesson) throw new HttpError(400, 'lesson is required');
          const created = store.addWorkspaceMemory({ workspace: wsName, lesson });
          sendJson(res, 201, { item: created, memory: store.listWorkspaceMemory(wsName, 25) });
          return;
        }
        if (parts.length === 5 && parts[3] === 'memory' && req.method === 'DELETE') {
          const wsName = decodeURIComponent(parts[2]);
          const memId = decodeURIComponent(parts[4]);
          store.deleteWorkspaceMemory(memId);
          sendJson(res, 200, { memory: store.listWorkspaceMemory(wsName, 25) });
          return;
        }
        if (parts.length === 4 && parts[3] === 'allowlist' && req.method === 'DELETE') {
          const wsName = decodeURIComponent(parts[2]);
          const body = await readJsonBody(req);
          if (!body?.commandPattern) throw new HttpError(400, 'commandPattern is required');
          store.removeWorkspaceAllowRule(wsName, body.commandPattern);
          sendJson(res, 200, { allowlist: store.listWorkspaceAllowRules(wsName) });
          return;
        }
      }

      // GET /api/providers/health[?refresh=1]
      if (parts.length === 3 && parts[1] === 'providers' && parts[2] === 'health' && req.method === 'GET') {
        const snap =
          url.searchParams.get('refresh') === '1' ? await runProviderHealthChecks() : providerHealth.snapshot();
        sendJson(res, 200, { ok: true, providers: snap, hybrid: providerHealth.fallbackSnapshot?.() ?? null });
        return;
      }

      // POST /api/providers/check  (credential self-check; returns enums/fixed strings only, never key material)
      if (parts.length === 3 && parts[1] === 'providers' && parts[2] === 'check' && req.method === 'POST') {
        const checks = await runProviderCredentialCheck();
        sendJson(res, 200, { ok: true, checks });
        return;
      }

      // GET /api/quota
      if (parts.length === 2 && parts[1] === 'quota' && req.method === 'GET') {
        const force = url.searchParams.get('refresh') === '1';
        sendJson(res, 200, await quotaMonitor.getFullReport(force));
        return;
      }

      // GET /api/stream (global SSE)
      if (parts.length === 2 && parts[1] === 'stream' && req.method === 'GET') {
        streamGlobalEvents(req, res);
        return;
      }

      // POST /api/goals (Epic / Goal DAG decomposition)
      if (parts.length === 2 && parts[1] === 'goals' && req.method === 'POST') {
        const body = await readJsonBody(req);
        try {
          const created = await queueRunner.submitGoal({
            workspace: body?.workspace,
            goal: body?.goal ?? body?.task,
            preset: body?.preset,
            runtimeConfig: body?.runtimeConfig ?? null,
            autopilotMode: body?.autopilotMode,
            gitBranch: body?.gitBranch !== false,
            gitPush: Boolean(body?.gitPush),
            source: 'web:goal',
          });
          sendJson(res, 201, created);
        } catch (err) {
          throw new HttpError(400, err.message);
        }
        return;
      }

      // /api/runs
      if (parts[1] === 'runs') {
        if (parts.length === 2 && req.method === 'GET') {
          const limit = Number(url.searchParams.get('limit') ?? 40);
          sendJson(res, 200, { runs: store.listRuns({ limit }) });
          return;
        }
        if (parts.length === 2 && req.method === 'POST') {
          const body = await readJsonBody(req);
          try {
            const run = await queueRunner.submitTask({
              workspace: body?.workspace,
              task: body?.task,
              preset: body?.preset,
              runtimeConfig: body?.runtimeConfig ?? null,
              autopilotMode: body?.autopilotMode,
              gitBranch: Boolean(body?.gitBranch),
              gitPush: Boolean(body?.gitPush),
              useWorktree: body?.useWorktree !== false,
              baseBranch: body?.baseBranch || null,
              parentRunId: body?.parentRunId || null,
              dependsOnRunId: body?.dependsOnRunId || null,
              source: 'web',
            });
            sendJson(res, 201, run);
          } catch (err) {
            throw new HttpError(400, err.message);
          }
          return;
        }
        if (parts.length === 3 && req.method === 'GET') {
          ensureUuid(parts[2], 'Run');
          const run = store.getRun(parts[2]);
          if (!run) throw new HttpError(404, 'Run not found');
          sendJson(res, 200, run);
          return;
        }
        if (parts.length === 4 && parts[3] === 'patch' && req.method === 'GET') {
          ensureUuid(parts[2], 'Run');
          const run = store.getRun(parts[2]);
          if (!run) throw new HttpError(404, 'Run not found');
          sendJson(res, 200, { id: run.id, patchDiff: run.patchDiff || '' });
          return;
        }
        if (parts.length === 4 && parts[3] === 'events' && req.method === 'GET') {
          ensureUuid(parts[2], 'Run');
          const run = store.getRun(parts[2]);
          if (!run) throw new HttpError(404, 'Run not found');
          streamRunEvents(req, res, run);
          return;
        }
        if (parts.length === 4 && parts[3] === 'cancel' && req.method === 'POST') {
          ensureUuid(parts[2], 'Run');
          const run = store.getRun(parts[2]);
          if (!run) throw new HttpError(404, 'Run not found');
          sendJson(res, 202, queueRunner.cancelRun(run.id));
          return;
        }
        if (parts.length === 4 && parts[3] === 'merge' && req.method === 'POST') {
          ensureUuid(parts[2], 'Run');
          try {
            const out = await queueRunner.mergeRun(parts[2]);
            sendJson(res, 200, out);
          } catch (err) {
            throw new HttpError(400, err.message);
          }
          return;
        }
        if (parts.length === 4 && parts[3] === 'rollback' && req.method === 'POST') {
          ensureUuid(parts[2], 'Run');
          try {
            const out = await queueRunner.rollbackRun(parts[2]);
            sendJson(res, 200, out);
          } catch (err) {
            throw new HttpError(400, err.message);
          }
          return;
        }
      }

      // /api/approvals
      if (parts[1] === 'approvals') {
        if (parts.length === 2 && req.method === 'GET') {
          sendJson(res, 200, { approvals: smartGate.listPending() });
          return;
        }
        if (parts.length === 4 && parts[3] === 'decide' && req.method === 'POST') {
          ensureUuid(parts[2], 'Approval');
          const body = await readJsonBody(req);
          const decision =
            body?.decision === 'approved' ? 'approved' : body?.decision === 'rejected' ? 'rejected' : null;
          if (!decision) throw new HttpError(400, 'decision must be "approved" or "rejected"');
          const resolved = smartGate.decide(parts[2], decision, 'web', {
            rememberForWorkspace: Boolean(body?.rememberForWorkspace),
          });
          if (!resolved) throw new HttpError(404, 'Pending approval not found');
          sendJson(res, 200, resolved);
          return;
        }
      }

      // /api/telegram
      if (parts[1] === 'telegram') {
        const tgError = (err) => {
          if (!(err instanceof TelegramManagerError)) throw err;
          const table = {
            FORMAT: [400, 'Invalid Telegram token format'],
            REJECTED: [400, 'Telegram rejected the token'],
            NETWORK: [502, 'Cannot reach Telegram'],
            NOT_CONFIGURED: [409, 'Telegram bot is not configured'],
            NOT_FOUND: [404, 'Chat not found'],
            INVALID_CHAT: [400, 'Invalid chat id'],
            RATE_LIMITED: [429, 'Too many requests'],
            PERSIST_FAILED: [500, 'Cannot save the allowed chat list'],
          };
          const [status, message] = table[err.code] ?? [400, 'Telegram request failed'];
          throw new HttpError(status, message);
        };
        try {
          if (parts.length === 2 && req.method === 'GET') {
            sendJson(res, 200, telegramManager.getPublicState());
            return;
          }
          if (parts.length === 2 && req.method === 'DELETE') {
            await telegramManager.disconnect();
            sendJson(res, 200, telegramManager.getPublicState());
            return;
          }
          if (parts.length === 3 && parts[2] === 'token' && req.method === 'PUT') {
            const body = await readJsonBody(req);
            await telegramManager.setToken(body?.token);
            sendJson(res, 200, telegramManager.getPublicState());
            return;
          }
          if (parts.length === 3 && parts[2] === 'pair-code' && req.method === 'POST') {
            sendJson(res, 200, telegramManager.createPairCode());
            return;
          }
          if (parts.length === 3 && parts[2] === 'pair-code' && req.method === 'DELETE') {
            telegramManager.cancelPairCode();
            sendJson(res, 200, telegramManager.getPublicState());
            return;
          }
          if (parts.length === 4 && parts[2] === 'chats' && req.method === 'DELETE') {
            await telegramManager.removeChat(decodeURIComponent(parts[3]));
            sendJson(res, 200, telegramManager.getPublicState());
            return;
          }
          if (parts.length === 3 && parts[2] === 'test' && req.method === 'POST') {
            const body = await readJsonBody(req);
            sendJson(res, 200, await telegramManager.sendTest(body?.chatId));
            return;
          }
        } catch (err) {
          tgError(err);
        }
      }

      // /api/schedules
      if (parts[1] === 'schedules') {
        if (parts.length === 2 && req.method === 'GET') {
          sendJson(res, 200, { schedules: store.listSchedules() });
          return;
        }
        if (parts.length === 2 && req.method === 'POST') {
          const body = await readJsonBody(req);
          const name = String(body?.name ?? '').trim();
          const workspace = String(body?.workspace ?? '').trim();
          const task = String(body?.task ?? '').trim();
          const cronExpr = String(body?.cronExpr ?? '').trim();
          if (!name || !workspace || !task || !cronExpr) {
            throw new HttpError(400, 'name, workspace, task, and cronExpr are required');
          }
          if (name.length > MAX_SCHEDULE_NAME_CHARS) {
            throw new HttpError(400, `name must be at most ${MAX_SCHEDULE_NAME_CHARS} characters`);
          }
          if (task.length > MAX_SCHEDULE_TASK_CHARS) {
            throw new HttpError(400, `task must be at most ${MAX_SCHEDULE_TASK_CHARS} characters`);
          }
          let nextRunAt;
          try {
            await resolveWorkspaceDir({ workspaceRoot, store, workspace });
            nextRunAt = computeNextRun(cronExpr);
          } catch (err) {
            throw new HttpError(400, err.message);
          }
          const scheduleRuntimeConfig = normalizeScheduleRuntimeConfig(body?.runtimeConfig);
          const created = store.createSchedule({
            name,
            workspace,
            task,
            preset: ['hybrid', 'claude', 'agy', 'custom'].includes(body?.preset)
              ? body.preset
              : config.routing.defaultPreset,
            runtimeConfig: scheduleRuntimeConfig,
            autopilotMode: body?.autopilotMode || 'trusted',
            gitBranch: Boolean(body?.gitBranch),
            cronExpr,
            enabled: body?.enabled !== false,
            nextRunAt,
          });
          sendJson(res, 201, created);
          return;
        }
        if (parts.length === 3 && req.method === 'PATCH') {
          ensureUuid(parts[2], 'Schedule');
          const existing = store.getSchedule(parts[2]);
          if (!existing) throw new HttpError(404, 'Schedule not found');
          const body = await readJsonBody(req);
          const patch = {};
          for (const key of ['name', 'task']) {
            if (body?.[key] === undefined) continue;
            const value = typeof body[key] === 'string' ? body[key].trim() : '';
            if (!value) throw new HttpError(400, `${key} must be a non-empty string`);
            const maxChars = key === 'name' ? MAX_SCHEDULE_NAME_CHARS : MAX_SCHEDULE_TASK_CHARS;
            if (value.length > maxChars) throw new HttpError(400, `${key} must be at most ${maxChars} characters`);
            patch[key] = value;
          }
          if (body?.workspace !== undefined) {
            const workspace = typeof body.workspace === 'string' ? body.workspace.trim() : '';
            if (!workspace) throw new HttpError(400, 'workspace must be a non-empty string');
            try {
              await resolveWorkspaceDir({ workspaceRoot, store, workspace });
            } catch (err) {
              throw new HttpError(400, err.message);
            }
            patch.workspace = workspace;
          }
          if (body?.preset !== undefined) {
            if (!['hybrid', 'claude', 'agy', 'custom'].includes(body.preset)) {
              throw new HttpError(400, 'preset must be hybrid, claude, agy or custom');
            }
            patch.preset = body.preset;
          }
          if (body?.autopilotMode !== undefined) {
            if (!['guarded', 'trusted', 'overnight'].includes(body.autopilotMode)) {
              throw new HttpError(400, 'autopilotMode must be guarded, trusted or overnight');
            }
            patch.autopilotMode = body.autopilotMode;
          }
          if (body?.gitBranch !== undefined) {
            if (typeof body.gitBranch !== 'boolean') throw new HttpError(400, 'gitBranch must be a boolean');
            patch.gitBranch = body.gitBranch;
          }
          if (body?.runtimeConfig !== undefined) {
            patch.runtimeConfig = normalizeScheduleRuntimeConfig(body.runtimeConfig);
          }
          let cronForNext = existing.cronExpr;
          if (body?.cronExpr !== undefined) {
            const cronExpr = typeof body.cronExpr === 'string' ? body.cronExpr.trim() : '';
            if (!cronExpr) throw new HttpError(400, 'cronExpr must be a non-empty string');
            try {
              patch.nextRunAt = computeNextRun(cronExpr);
            } catch (err) {
              throw new HttpError(400, err.message);
            }
            patch.cronExpr = cronExpr;
            cronForNext = cronExpr;
          }
          if (typeof body?.enabled === 'boolean') {
            patch.enabled = body.enabled;
            if (body.enabled) {
              try {
                patch.nextRunAt = computeNextRun(cronForNext);
              } catch (err) {
                throw new HttpError(400, err.message);
              }
            }
          }
          sendJson(res, 200, store.updateSchedule(parts[2], patch));
          return;
        }
        if (parts.length === 3 && req.method === 'DELETE') {
          ensureUuid(parts[2], 'Schedule');
          const deleted = store.deleteSchedule(parts[2]);
          if (!deleted) throw new HttpError(404, 'Schedule not found');
          sendJson(res, 200, { deleted: true });
          return;
        }
        if (parts.length === 4 && parts[3] === 'run-now' && req.method === 'POST') {
          ensureUuid(parts[2], 'Schedule');
          const sched = store.getSchedule(parts[2]);
          if (!sched) throw new HttpError(404, 'Schedule not found');
          const run = await queueRunner.submitTask({
            workspace: sched.workspace,
            task: sched.task,
            preset: sched.preset,
            runtimeConfig: sched.runtimeConfig,
            autopilotMode: sched.autopilotMode,
            gitBranch: sched.gitBranch,
            source: `schedule:${sched.name}`,
          });
          store.updateSchedule(sched.id, { lastRunAt: new Date().toISOString() });
          sendJson(res, 201, run);
          return;
        }
      }

      throw new HttpError(404, 'Not found');
    } catch (err) {
      if (err instanceof HttpError) {
        if (!res.headersSent) sendJson(res, err.status, { error: err.message });
        return;
      }
      log('error', 'Request failed', { path: req.url, error: err.message });
      if (!res.headersSent) sendJson(res, 500, { error: 'Internal server error' });
    }
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, HOST, () => {
      const addr = server.address();
      boundPort = typeof addr === 'object' && addr ? addr.port : port;
      resolve();
    });
  });

  if (!overrides.disableHealthCheck && !overrides.providerHealth) {
    void runProviderHealthChecks();
  }

  log('info', `AI Control Plane listening on http://${HOST}:${boundPort}`, {
    claudeCode: claudeVersion ?? 'unavailable',
    agyAvailable,
    telegramEnabled: telegram.enabled,
  });

  async function close() {
    scheduler.stop();
    await telegram.stop();
    queueRunner.stop?.();
    await new Promise((resolve) => server.close(() => resolve()));
    store.close();
  }

  return {
    server,
    port: boundPort,
    store,
    smartGate,
    queueRunner,
    quotaMonitor,
    providerHealth,
    close,
  };
}

const isMain = process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (isMain) {
  const config = loadConfig();
  const pidFile = path.join(config.projectRoot, 'data', 'daemon.pid');
  startControlPlane(config)
    .then((app) => {
      fsSync.mkdirSync(path.dirname(pidFile), { recursive: true });
      fsSync.writeFileSync(pidFile, String(process.pid), 'utf8');
      const shutdown = () => {
        try {
          fsSync.unlinkSync(pidFile);
        } catch {}
        app.close().finally(() => process.exit(0));
      };
      process.on('SIGINT', shutdown);
      process.on('SIGTERM', shutdown);
    })
    .catch((err) => {
      console.error(redact(`Error: ${err.message}`));
      process.exit(1);
    });
}
