import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const MAX_EVENTS_PER_RUN = 5000;
const MAX_MEMORIES_PER_WS = 25;

function safeJsonParse(raw, fallback = null) {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function ensureColumn(db, tableName, colName, colDef) {
  const cols = db.prepare(`PRAGMA table_info(${tableName})`).all();
  if (!cols.some((c) => c.name === colName)) {
    db.exec(`ALTER TABLE ${tableName} ADD COLUMN ${colName} ${colDef};`);
  }
}

/**
 * Persistent SQLite store backed by Node's built-in `node:sqlite`.
 * Stores runs (with DAG dependencies, quota-sleep, worktrees, patches), events,
 * approvals, schedules, workspaces, workspace_allowlist, workspace_memory, and settings.
 */
export function createStore(dbPath) {
  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }

  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON;');

  db.exec(`
    CREATE TABLE IF NOT EXISTS runs (
      id TEXT PRIMARY KEY,
      workspace TEXT NOT NULL,
      task TEXT NOT NULL,
      preset TEXT NOT NULL DEFAULT 'hybrid',
      runtime_json TEXT,
      autopilot_mode TEXT NOT NULL DEFAULT 'guarded',
      git_branch INTEGER NOT NULL DEFAULT 0,
      git_push INTEGER NOT NULL DEFAULT 0,
      use_worktree INTEGER NOT NULL DEFAULT 1,
      base_branch TEXT,
      parent_run_id TEXT,
      depends_on_run_id TEXT,
      wake_at TEXT,
      patch_diff TEXT,
      source TEXT NOT NULL DEFAULT 'web',
      priority INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL,
      stage TEXT,
      branch_name TEXT,
      created_at TEXT NOT NULL,
      started_at TEXT,
      finished_at TEXT,
      result_json TEXT,
      error TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_runs_status_created
      ON runs (status, priority DESC, created_at ASC);

    CREATE TABLE IF NOT EXISTS run_events (
      run_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      ts TEXT NOT NULL,
      event_json TEXT NOT NULL,
      PRIMARY KEY (run_id, seq),
      FOREIGN KEY (run_id) REFERENCES runs(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS approvals (
      id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      title TEXT NOT NULL,
      details_json TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      decided_by TEXT,
      created_at TEXT NOT NULL,
      decided_at TEXT,
      FOREIGN KEY (run_id) REFERENCES runs(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_approvals_status
      ON approvals (status, created_at ASC);

    CREATE TABLE IF NOT EXISTS schedules (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      workspace TEXT NOT NULL,
      task TEXT NOT NULL,
      preset TEXT NOT NULL DEFAULT 'hybrid',
      runtime_json TEXT,
      autopilot_mode TEXT NOT NULL DEFAULT 'trusted',
      git_branch INTEGER NOT NULL DEFAULT 0,
      cron_expr TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      last_run_at TEXT,
      next_run_at TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS workspaces (
      name TEXT PRIMARY KEY,
      abs_path TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS workspace_allowlist (
      workspace TEXT NOT NULL,
      command_pattern TEXT NOT NULL,
      created_by TEXT NOT NULL DEFAULT 'user',
      created_at TEXT NOT NULL,
      PRIMARY KEY (workspace, command_pattern)
    );

    CREATE TABLE IF NOT EXISTS workspace_memory (
      id TEXT PRIMARY KEY,
      workspace TEXT NOT NULL,
      lesson TEXT NOT NULL,
      source_run_id TEXT,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_ws_memory_ws
      ON workspace_memory (workspace, created_at DESC);

    CREATE TABLE IF NOT EXISTS custom_roles (
      id TEXT PRIMARY KEY,
      key TEXT NOT NULL UNIQUE,
      label TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      phase TEXT NOT NULL DEFAULT 'reviewer',
      mode TEXT NOT NULL DEFAULT 'readonly',
      provider TEXT NOT NULL DEFAULT 'agy',
      model TEXT NOT NULL DEFAULT 'default',
      effort TEXT NOT NULL DEFAULT 'high',
      system_prompt TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value_json TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS telegram_chat_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      chat_id TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
      content TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_telegram_chat_messages_chat ON telegram_chat_messages (chat_id, id);

    CREATE TABLE IF NOT EXISTS telegram_chat_state (
      chat_id TEXT PRIMARY KEY,
      provider TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);

  // Safe schema migrations for existing v1.0.0 SQLite databases
  ensureColumn(db, 'runs', 'runtime_json', 'TEXT');
  ensureColumn(db, 'runs', 'autopilot_mode', "TEXT NOT NULL DEFAULT 'guarded'");
  ensureColumn(db, 'runs', 'use_worktree', 'INTEGER NOT NULL DEFAULT 1');
  ensureColumn(db, 'runs', 'base_branch', 'TEXT');
  ensureColumn(db, 'runs', 'parent_run_id', 'TEXT');
  ensureColumn(db, 'runs', 'depends_on_run_id', 'TEXT');
  ensureColumn(db, 'runs', 'wake_at', 'TEXT');
  ensureColumn(db, 'runs', 'patch_diff', 'TEXT');
  ensureColumn(db, 'schedules', 'runtime_json', 'TEXT');
  ensureColumn(db, 'schedules', 'autopilot_mode', "TEXT NOT NULL DEFAULT 'trusted'");

  // Recover cleanly from any interrupted process crash while keeping `sleeping_quota` runs intact
  const nowIso = new Date().toISOString();
  db.prepare(`
    UPDATE approvals
       SET status = 'rejected', decided_by = 'system', decided_at = ?
     WHERE status = 'pending'
  `).run(nowIso);
  db.prepare(`
    UPDATE runs
       SET status = 'failed',
           finished_at = ?,
           error = 'Interrupted by daemon restart'
     WHERE status IN ('running', 'waiting_approval')
  `).run(nowIso);

  function mapRun(row) {
    if (!row) return null;
    return {
      id: row.id,
      workspace: row.workspace,
      task: row.task,
      preset: row.preset,
      runtimeConfig: safeJsonParse(row.runtime_json, null),
      autopilotMode: row.autopilot_mode || 'guarded',
      gitBranch: Boolean(row.git_branch),
      gitPush: Boolean(row.git_push),
      useWorktree: row.use_worktree === undefined ? true : Boolean(row.use_worktree),
      baseBranch: row.base_branch || null,
      parentRunId: row.parent_run_id || null,
      dependsOnRunId: row.depends_on_run_id || null,
      wakeAt: row.wake_at || null,
      hasPatch: Boolean(row.patch_diff),
      patchDiff: row.patch_diff || null,
      source: row.source,
      priority: row.priority,
      status: row.status,
      stage: row.stage,
      branchName: row.branch_name,
      createdAt: row.created_at,
      startedAt: row.started_at,
      finishedAt: row.finished_at,
      result: safeJsonParse(row.result_json, null),
      error: row.error,
    };
  }

  function mapRunCompact(row) {
    const full = mapRun(row);
    if (!full) return null;
    // Omit potentially large patchDiff string on bulk list queries
    const { patchDiff, ...rest } = full;
    return rest;
  }

  function mapApproval(row) {
    if (!row) return null;
    return {
      id: row.id,
      runId: row.run_id,
      kind: row.kind,
      title: row.title,
      details: safeJsonParse(row.details_json, {}),
      status: row.status,
      decidedBy: row.decided_by,
      createdAt: row.created_at,
      decidedAt: row.decided_at,
    };
  }

  function mapSchedule(row) {
    if (!row) return null;
    return {
      id: row.id,
      name: row.name,
      workspace: row.workspace,
      task: row.task,
      preset: row.preset,
      runtimeConfig: safeJsonParse(row.runtime_json, null),
      autopilotMode: row.autopilot_mode || 'trusted',
      gitBranch: Boolean(row.git_branch),
      cronExpr: row.cron_expr,
      enabled: Boolean(row.enabled),
      lastRunAt: row.last_run_at,
      nextRunAt: row.next_run_at,
      createdAt: row.created_at,
    };
  }

  // ---- Workspaces Registry ----
  function upsertWorkspace({ name, absPath }) {
    const cleanName = String(name ?? '').trim();
    const createdAt = new Date().toISOString();
    db.prepare(`
      INSERT INTO workspaces (name, abs_path, created_at)
      VALUES (?, ?, ?)
      ON CONFLICT(name) DO UPDATE SET abs_path = excluded.abs_path
    `).run(cleanName, absPath, createdAt);
    return getCustomWorkspace(cleanName);
  }

  function getCustomWorkspace(name) {
    const row = db.prepare('SELECT * FROM workspaces WHERE name = ?').get(name);
    if (!row) return null;
    return { name: row.name, absPath: row.abs_path, createdAt: row.created_at };
  }

  function listCustomWorkspaces() {
    return db
      .prepare('SELECT * FROM workspaces ORDER BY name ASC')
      .all()
      .map((r) => ({ name: r.name, absPath: r.abs_path, createdAt: r.created_at }));
  }

  function removeCustomWorkspace(name) {
    const res = db.prepare('DELETE FROM workspaces WHERE name = ?').run(name);
    return res.changes > 0;
  }

  // ---- Persistent Workspace Allowlist ("Always Allow for this Workspace") ----
  function addWorkspaceAllowRule(workspace, commandPattern, createdBy = 'user') {
    const ws = String(workspace ?? '').trim();
    const cmd = String(commandPattern ?? '').trim().replace(/\s+/g, ' ');
    if (!ws || !cmd) return null;
    const createdAt = new Date().toISOString();
    db.prepare(`
      INSERT INTO workspace_allowlist (workspace, command_pattern, created_by, created_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(workspace, command_pattern)
      DO UPDATE SET created_by = excluded.created_by, created_at = excluded.created_at
    `).run(ws, cmd, createdBy, createdAt);
    return { workspace: ws, commandPattern: cmd, createdBy, createdAt };
  }

  function listWorkspaceAllowRules(workspace) {
    return db
      .prepare('SELECT * FROM workspace_allowlist WHERE workspace = ? ORDER BY created_at DESC')
      .all(String(workspace ?? '').trim())
      .map((r) => ({
        workspace: r.workspace,
        commandPattern: r.command_pattern,
        createdBy: r.created_by,
        createdAt: r.created_at,
      }));
  }

  function removeWorkspaceAllowRule(workspace, commandPattern) {
    const res = db
      .prepare('DELETE FROM workspace_allowlist WHERE workspace = ? AND command_pattern = ?')
      .run(String(workspace ?? '').trim(), String(commandPattern ?? '').trim().replace(/\s+/g, ' '));
    return res.changes > 0;
  }

  function isCommandAllowedForWorkspace(workspace, commandDisplay) {
    const ws = String(workspace ?? '').trim();
    const cmd = String(commandDisplay ?? '').trim().replace(/\s+/g, ' ');
    if (!ws || !cmd) return false;
    const row = db
      .prepare('SELECT 1 FROM workspace_allowlist WHERE workspace = ? AND command_pattern = ?')
      .get(ws, cmd);
    return Boolean(row);
  }

  // ---- Persistent Workspace Memory (Auto-Lessons) ----
  function addWorkspaceMemory({ workspace, lesson, sourceRunId = null }) {
    const ws = String(workspace ?? '').trim();
    const cleanLesson = String(lesson ?? '').trim().replace(/\s+/g, ' ').slice(0, 260);
    if (!ws || !cleanLesson) return null;

    const existing = db
      .prepare('SELECT id, workspace, lesson, source_run_id, created_at FROM workspace_memory WHERE workspace = ? AND lower(lesson) = lower(?)')
      .get(ws, cleanLesson);
    if (existing) {
      return {
        id: existing.id,
        workspace: existing.workspace,
        lesson: existing.lesson,
        sourceRunId: existing.source_run_id,
        createdAt: existing.created_at,
      };
    }

    const id = crypto.randomUUID();
    const createdAt = new Date().toISOString();
    db.prepare(`
      INSERT INTO workspace_memory (id, workspace, lesson, source_run_id, created_at)
      VALUES (?, ?, ?, ?, ?)
    `).run(id, ws, cleanLesson, sourceRunId, createdAt);

    // Keep latest MAX_MEMORIES_PER_WS lessons per workspace
    db.prepare(`
      DELETE FROM workspace_memory
       WHERE workspace = ?
         AND id NOT IN (
           SELECT id FROM workspace_memory
            WHERE workspace = ?
            ORDER BY created_at DESC
            LIMIT ?
         )
    `).run(ws, ws, MAX_MEMORIES_PER_WS);

    return { id, workspace: ws, lesson: cleanLesson, sourceRunId, createdAt };
  }

  function listWorkspaceMemory(workspace, limit = 12) {
    const safeLimit = Math.max(1, Math.min(50, Number(limit) || 12));
    return db
      .prepare('SELECT * FROM workspace_memory WHERE workspace = ? ORDER BY created_at DESC LIMIT ?')
      .all(String(workspace ?? '').trim(), safeLimit)
      .map((r) => ({
        id: r.id,
        workspace: r.workspace,
        lesson: r.lesson,
        sourceRunId: r.source_run_id,
        createdAt: r.created_at,
      }));
  }

  function deleteWorkspaceMemory(id) {
    const res = db.prepare('DELETE FROM workspace_memory WHERE id = ?').run(String(id ?? '').trim());
    return res.changes > 0;
  }

  // ---- Dynamic Custom Agent Roles (Add / Edit / Toggle / Delete) ----
  function mapCustomRole(r) {
    if (!r) return null;
    return {
      id: r.id,
      key: r.key,
      label: r.label,
      description: r.description || '',
      phase: r.phase, // 'pre_plan' | 'post_code' | 'reviewer'
      mode: r.mode,   // 'readonly' | 'coding'
      provider: r.provider,
      model: r.model,
      effort: r.effort,
      systemPrompt: r.system_prompt,
      enabled: Boolean(r.enabled),
      createdAt: r.created_at,
    };
  }

  function listCustomRoles() {
    return db.prepare('SELECT * FROM custom_roles ORDER BY created_at ASC').all().map(mapCustomRole);
  }

  function getCustomRole(id) {
    return mapCustomRole(db.prepare('SELECT * FROM custom_roles WHERE id = ?').get(id));
  }

  function createCustomRole({
    label,
    description = '',
    phase = 'reviewer',
    mode = 'readonly',
    provider = 'agy',
    model = 'default',
    effort = 'high',
    systemPrompt,
    enabled = true,
  }) {
    const cleanLabel = String(label ?? '').trim().slice(0, 60);
    const cleanPrompt = String(systemPrompt ?? '').trim().slice(0, 12000);
    if (!cleanLabel) throw new Error('Tên vai trò (label) không được để trống.');
    if (!cleanPrompt) throw new Error('System Prompt của vai trò không được để trống.');

    const validPhase = ['pre_plan', 'post_code', 'reviewer'].includes(phase) ? phase : 'reviewer';
    // Only `post_code` roles may directly mutate code; `pre_plan` and `reviewer` are strictly read-only
    const validMode = validPhase === 'post_code' && mode === 'coding' ? 'coding' : 'readonly';
    const allowedProvs = validMode === 'coding' ? ['claude', 'agy'] : ['claude', 'agy', 'gemini'];
    const validProv = allowedProvs.includes(provider) ? provider : 'agy';
    const validEffort = ['off', 'low', 'medium', 'high', 'xhigh', 'max'].includes(effort) ? effort : 'high';

    const slugBase =
      cleanLabel
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '_')
        .replace(/^_+|_+$/g, '')
        .slice(0, 24) || 'agent';
    const id = crypto.randomUUID();
    const key = `custom_${slugBase}_${id.slice(0, 6)}`;
    const createdAt = new Date().toISOString();

    db.prepare(`
      INSERT INTO custom_roles (
        id, key, label, description, phase, mode, provider, model, effort, system_prompt, enabled, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      key,
      cleanLabel,
      String(description ?? '').trim().slice(0, 180),
      validPhase,
      validMode,
      validProv,
      String(model ?? 'default').trim() || 'default',
      validEffort,
      cleanPrompt,
      enabled ? 1 : 0,
      createdAt,
    );
    return getCustomRole(id);
  }

  // ---- Custom role JSON export / import ----
  const ROLES_EXPORT_FORMAT = 'mao-custom-roles';
  const ROLES_EXPORT_VERSION = 1;
  const MAX_IMPORT_ROLES = 50;
  const MAX_CUSTOM_ROLES = 100;
  const IMPORT_MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/@\-[\]]{0,99}$/;

  function isPlainObject(v) {
    if (v === null || typeof v !== 'object' || Array.isArray(v)) return false;
    const proto = Object.getPrototypeOf(v);
    return proto === Object.prototype || proto === null;
  }

  function exportCustomRoles() {
    return {
      format: ROLES_EXPORT_FORMAT,
      version: ROLES_EXPORT_VERSION,
      exportedAt: new Date().toISOString(),
      roles: listCustomRoles().map((r) => ({
        label: r.label,
        description: r.description,
        phase: r.phase,
        mode: r.mode,
        provider: r.provider,
        model: r.model,
        effort: r.effort,
        systemPrompt: r.systemPrompt,
        enabled: r.enabled,
      })),
    };
  }

  // Whitelisted, explicit-field sanitising of one imported item. Returns { role } or { error }.
  function sanitizeImportedRole(raw) {
    if (!isPlainObject(raw)) return { error: 'not_object' };
    const str = (v) => (typeof v === 'string' ? v : '');
    const label = str(Object.hasOwn(raw, 'label') ? raw.label : '').trim().slice(0, 60);
    const systemPrompt = str(Object.hasOwn(raw, 'systemPrompt') ? raw.systemPrompt : '').trim().slice(0, 12000);
    if (!label) return { error: 'label_empty' };
    if (!systemPrompt) return { error: 'prompt_empty' };
    const description = str(Object.hasOwn(raw, 'description') ? raw.description : '').trim().slice(0, 180);
    const rawModel = Object.hasOwn(raw, 'model') ? raw.model : 'default';
    let model = 'default';
    if (rawModel !== undefined && rawModel !== null && rawModel !== '') {
      if (typeof rawModel !== 'string') return { error: 'model_invalid' };
      model = rawModel.trim() || 'default';
      if (model !== 'default' && !IMPORT_MODEL_PATTERN.test(model)) return { error: 'model_invalid' };
    }
    const phaseIn = Object.hasOwn(raw, 'phase') ? raw.phase : undefined;
    const phase = ['pre_plan', 'post_code', 'reviewer'].includes(phaseIn) ? phaseIn : 'reviewer';
    const modeIn = Object.hasOwn(raw, 'mode') ? raw.mode : undefined;
    const mode = phase === 'post_code' && modeIn === 'coding' ? 'coding' : 'readonly';
    const provs = mode === 'coding' ? ['claude', 'agy'] : ['claude', 'agy', 'gemini'];
    const provIn = Object.hasOwn(raw, 'provider') ? raw.provider : undefined;
    const provider = provs.includes(provIn) ? provIn : 'agy';
    const effIn = Object.hasOwn(raw, 'effort') ? raw.effort : undefined;
    const effort = ['off', 'low', 'medium', 'high', 'xhigh', 'max'].includes(effIn) ? effIn : 'high';
    return { role: { label, description, phase, mode, provider, model, effort, systemPrompt } };
  }

  function importCustomRoles(payload, { onDuplicate = 'skip', dryRun = false } = {}) {
    if (!isPlainObject(payload)) throw new Error('invalid_payload');
    if (payload.format !== ROLES_EXPORT_FORMAT) throw new Error('invalid_format');
    if (payload.version !== ROLES_EXPORT_VERSION) throw new Error('invalid_version');
    const items = payload.roles;
    if (!Array.isArray(items) || items.length < 1) throw new Error('invalid_roles');
    if (items.length > MAX_IMPORT_ROLES) throw new Error('too_many_roles');
    const policy = onDuplicate === 'rename' ? 'rename' : 'skip';

    const existing = listCustomRoles();
    const taken = new Set(existing.map((r) => r.label.trim().toLowerCase()));
    const result = { imported: [], skipped: [], renamed: [], rejected: [] };
    const toInsert = [];

    items.forEach((raw, index) => {
      const s = sanitizeImportedRole(raw);
      if (s.error) {
        result.rejected.push({ index, reason: s.error });
        return;
      }
      const role = s.role;
      let finalLabel = role.label;
      if (taken.has(finalLabel.toLowerCase())) {
        if (policy === 'skip') {
          result.skipped.push({ index, label: role.label, reason: 'duplicate_label' });
          return;
        }
        let n = 2;
        for (;;) {
          const suffix = ` (${n})`;
          const candidate = `${role.label.slice(0, 60 - suffix.length).trimEnd()}${suffix}`;
          if (!taken.has(candidate.toLowerCase())) {
            finalLabel = candidate;
            break;
          }
          n += 1;
        }
        result.renamed.push({ index, from: role.label, to: finalLabel });
      }
      taken.add(finalLabel.toLowerCase());
      toInsert.push({ ...role, label: finalLabel });
      result.imported.push(finalLabel);
    });

    if (existing.length + toInsert.length > MAX_CUSTOM_ROLES) throw new Error('role_limit_exceeded');
    if (dryRun || toInsert.length === 0) return result;

    const stmt = db.prepare(`
      INSERT INTO custom_roles (
        id, key, label, description, phase, mode, provider, model, effort, system_prompt, enabled, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
    `);
    db.exec('BEGIN');
    try {
      for (const r of toInsert) {
        const id = crypto.randomUUID();
        const slugBase =
          r.label
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, '_')
            .replace(/^_+|_+$/g, '')
            .slice(0, 24) || 'agent';
        stmt.run(
          id,
          `custom_${slugBase}_${id.slice(0, 6)}`,
          r.label,
          r.description,
          r.phase,
          r.mode,
          r.provider,
          r.model,
          r.effort,
          r.systemPrompt,
          new Date().toISOString(),
        );
      }
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
    return result;
  }

  function updateCustomRole(id, patch = {}) {
    const existing = getCustomRole(id);
    if (!existing) return null;

    const nextPhase = ['pre_plan', 'post_code', 'reviewer'].includes(patch.phase) ? patch.phase : existing.phase;
    const rawMode = patch.mode ?? existing.mode;
    const nextMode = nextPhase === 'post_code' && rawMode === 'coding' ? 'coding' : 'readonly';
    const allowedProvs = nextMode === 'coding' ? ['claude', 'agy'] : ['claude', 'agy', 'gemini'];
    const nextProv = allowedProvs.includes(patch.provider) ? patch.provider : allowedProvs.includes(existing.provider) ? existing.provider : 'agy';
    const nextLabel = patch.label !== undefined ? String(patch.label).trim().slice(0, 60) || existing.label : existing.label;
    const nextDesc = patch.description !== undefined ? String(patch.description).trim().slice(0, 180) : existing.description;
    const nextModel = patch.model !== undefined ? String(patch.model).trim() || 'default' : existing.model;
    const nextEffort = ['off', 'low', 'medium', 'high', 'xhigh', 'max'].includes(patch.effort) ? patch.effort : existing.effort;
    const nextPrompt =
      patch.systemPrompt !== undefined
        ? String(patch.systemPrompt).trim().slice(0, 12000) || existing.systemPrompt
        : existing.systemPrompt;
    const nextEnabled = patch.enabled !== undefined ? (patch.enabled ? 1 : 0) : existing.enabled ? 1 : 0;

    db.prepare(`
      UPDATE custom_roles
         SET label = ?, description = ?, phase = ?, mode = ?, provider = ?, model = ?, effort = ?, system_prompt = ?, enabled = ?
       WHERE id = ?
    `).run(nextLabel, nextDesc, nextPhase, nextMode, nextProv, nextModel, nextEffort, nextPrompt, nextEnabled, id);
    return getCustomRole(id);
  }

  function deleteCustomRole(id) {
    const res = db.prepare('DELETE FROM custom_roles WHERE id = ?').run(String(id ?? '').trim());
    return res.changes > 0;
  }

  // ---- Persistent Settings ----
  function getSetting(key, fallback = null) {
    const row = db.prepare('SELECT value_json FROM settings WHERE key = ?').get(key);
    return row ? safeJsonParse(row.value_json, fallback) : fallback;
  }

  function setSetting(key, value) {
    const updatedAt = new Date().toISOString();
    db.prepare(`
      INSERT INTO settings (key, value_json, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at
    `).run(key, JSON.stringify(value), updatedAt);
    return getSetting(key);
  }

  // Run checkpoints (spec/plan saved before CODE so a quota-sleeping run can resume) live in `settings`.
  function saveRunCheckpoint(id, checkpoint) {
    setSetting(`runCheckpoint:${id}`, checkpoint);
  }

  function loadRunCheckpoint(id) {
    return getSetting(`runCheckpoint:${id}`, null);
  }

  function clearRunCheckpoint(id) {
    db.prepare('DELETE FROM settings WHERE key = ?').run(`runCheckpoint:${id}`);
  }

  // ---- Runs ----
  const stmtInsertRun = db.prepare(`
    INSERT INTO runs (
      id, workspace, task, preset, runtime_json, autopilot_mode,
      git_branch, git_push, use_worktree, base_branch, parent_run_id, depends_on_run_id,
      source, priority, status, stage, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', 'QUEUED', ?)
  `);

  const stmtGetRun = db.prepare('SELECT * FROM runs WHERE id = ?');

  function enqueueRun({
    workspace,
    task,
    preset = 'hybrid',
    runtimeConfig = null,
    autopilotMode = 'guarded',
    gitBranch = false,
    gitPush = false,
    useWorktree = true,
    baseBranch = null,
    parentRunId = null,
    dependsOnRunId = null,
    source = 'web',
    priority = 0,
  }) {
    const id = crypto.randomUUID();
    const createdAt = new Date().toISOString();
    const mode = ['guarded', 'trusted', 'overnight'].includes(autopilotMode) ? autopilotMode : 'guarded';
    stmtInsertRun.run(
      id,
      workspace,
      task,
      preset,
      runtimeConfig ? JSON.stringify(runtimeConfig) : null,
      mode,
      gitBranch ? 1 : 0,
      gitPush ? 1 : 0,
      useWorktree === false ? 0 : 1,
      baseBranch || null,
      parentRunId || null,
      dependsOnRunId || null,
      source,
      priority,
      createdAt,
    );
    return getRun(id);
  }

  function getRun(id) {
    return mapRun(stmtGetRun.get(id));
  }

  function listRuns({ limit = 40, status } = {}) {
    const safeLimit = Math.max(1, Math.min(200, Number(limit) || 40));
    if (status) {
      const rows = db
        .prepare('SELECT * FROM runs WHERE status = ? ORDER BY created_at DESC LIMIT ?')
        .all(status, safeLimit);
      return rows.map(mapRunCompact);
    }
    const rows = db.prepare('SELECT * FROM runs ORDER BY created_at DESC LIMIT ?').all(safeLimit);
    return rows.map(mapRunCompact);
  }

  /**
   * Cancels queued runs whose `depends_on_run_id` has failed, rejected, or cancelled.
   * Returns array of newly cancelled dependent runs.
   */
  function cascadeFailedDependencies() {
    const blocked = db
      .prepare(`
        SELECT r.id
          FROM runs r
          JOIN runs dep ON dep.id = r.depends_on_run_id
         WHERE r.status = 'queued'
           AND (
             dep.status IN ('failed', 'cancelled')
             OR (dep.status = 'done' AND dep.result_json IS NOT NULL AND dep.result_json LIKE '%"status":"rejected"%')
             OR (dep.status = 'done' AND dep.result_json IS NOT NULL AND dep.result_json LIKE '%"status":"stopped"%')
           )
      `)
      .all();

    if (blocked.length === 0) return [];
    const finishedAt = new Date().toISOString();
    const out = [];
    for (const row of blocked) {
      const res = db
        .prepare(`
          UPDATE runs
             SET status = 'cancelled',
                 stage = 'DONE',
                 finished_at = ?,
                 error = 'Bỏ qua vì task phụ thuộc trước đó thất bại hoặc bị hủy'
           WHERE id = ? AND status = 'queued'
        `)
        .run(finishedAt, row.id);
      if (res.changes > 0) out.push(getRun(row.id));
    }
    return out;
  }

  /**
   * Claims the highest-priority queued run whose workspace is not in `busyWorkspaces`
   * and whose `depends_on_run_id` (if any) has completed cleanly (`status = 'done'`).
   */
  function claimNextQueuedRun(busyWorkspaces = []) {
    cascadeFailedDependencies();
    const busySet = new Set((busyWorkspaces ?? []).map((w) => String(w)));

    const candidates = db
      .prepare(`
        SELECT r.id, r.workspace
          FROM runs r
          LEFT JOIN runs dep ON dep.id = r.depends_on_run_id
         WHERE r.status = 'queued'
           AND (
             r.depends_on_run_id IS NULL
             OR (
               dep.status = 'done'
               AND (dep.result_json IS NULL OR dep.result_json LIKE '%"status":"approved"%')
             )
           )
         ORDER BY r.priority DESC, r.created_at ASC
         LIMIT 25
      `)
      .all();

    const picked = candidates.find((c) => !busySet.has(c.workspace));
    if (!picked) return null;

    const startedAt = new Date().toISOString();
    const res = db
      .prepare("UPDATE runs SET status = 'running', stage = 'DECOMPOSE', started_at = ? WHERE id = ? AND status = 'queued'")
      .run(startedAt, picked.id);
    if (res.changes === 0) return null;
    return getRun(picked.id);
  }

  /**
   * Wakes any `sleeping_quota` runs whose `wake_at <= nowIso` back to `queued` with boosted priority.
   */
  function wakeDueSleepingRuns(nowIso = new Date().toISOString()) {
    const due = db
      .prepare("SELECT id, priority FROM runs WHERE status = 'sleeping_quota' AND (wake_at IS NULL OR wake_at <= ?)")
      .all(nowIso);
    if (due.length === 0) return [];

    const woken = [];
    for (const row of due) {
      const nextPrio = Math.max(Number(row.priority) || 0, 50);
      const res = db
        .prepare(`
          UPDATE runs
             SET status = 'queued',
                 stage = 'QUEUED',
                 priority = ?,
                 wake_at = NULL,
                 error = NULL
           WHERE id = ? AND status = 'sleeping_quota'
        `)
        .run(nextPrio, row.id);
      if (res.changes > 0) woken.push(getRun(row.id));
    }
    return woken;
  }

  /**
   * Number of runs claimed (started) at or after `sinceIso`; used for the MAX_RUNS_PER_DAY guardrail.
   */
  function countRunsStartedSince(sinceIso) {
    return db.prepare('SELECT COUNT(*) AS n FROM runs WHERE started_at IS NOT NULL AND started_at >= ?').get(sinceIso).n;
  }

  /**
   * Parks every `queued` run into `sleeping_quota` until `wakeAt`. Returns the parked runs.
   */
  function parkQueuedRuns({ wakeAt, message }) {
    const ids = db.prepare("SELECT id FROM runs WHERE status = 'queued'").all();
    const parked = [];
    for (const row of ids) {
      const res = db
        .prepare(
          "UPDATE runs SET status = 'sleeping_quota', stage = 'QUEUED', wake_at = ?, error = ? WHERE id = ? AND status = 'queued'",
        )
        .run(wakeAt, message, row.id);
      if (res.changes > 0) parked.push(getRun(row.id));
    }
    return parked;
  }

  function updateRun(id, patch) {
    const sets = [];
    const vals = [];
    if (patch.status !== undefined) {
      sets.push('status = ?');
      vals.push(patch.status);
    }
    if (patch.stage !== undefined) {
      sets.push('stage = ?');
      vals.push(patch.stage);
    }
    if (patch.branchName !== undefined) {
      sets.push('branch_name = ?');
      vals.push(patch.branchName);
    }
    if (patch.baseBranch !== undefined) {
      sets.push('base_branch = ?');
      vals.push(patch.baseBranch);
    }
    if (patch.wakeAt !== undefined) {
      sets.push('wake_at = ?');
      vals.push(patch.wakeAt);
    }
    if (patch.patchDiff !== undefined) {
      sets.push('patch_diff = ?');
      vals.push(patch.patchDiff);
    }
    if (patch.priority !== undefined) {
      sets.push('priority = ?');
      vals.push(patch.priority);
    }
    if (patch.startedAt !== undefined) {
      sets.push('started_at = ?');
      vals.push(patch.startedAt);
    }
    if (patch.finishedAt !== undefined) {
      sets.push('finished_at = ?');
      vals.push(patch.finishedAt);
    }
    if (patch.result !== undefined) {
      sets.push('result_json = ?');
      vals.push(patch.result === null ? null : JSON.stringify(patch.result));
    }
    if (patch.error !== undefined) {
      sets.push('error = ?');
      vals.push(patch.error);
    }
    if (sets.length === 0) return getRun(id);
    vals.push(id);
    db.prepare(`UPDATE runs SET ${sets.join(', ')} WHERE id = ?`).run(...vals);
    return getRun(id);
  }

  function cancelQueuedRun(id) {
    const finishedAt = new Date().toISOString();
    const res = db
      .prepare(`
        UPDATE runs
           SET status = 'cancelled', stage = 'DONE', finished_at = ?, wake_at = NULL, error = 'Cancelled from queue'
         WHERE id = ? AND status IN ('queued', 'sleeping_quota')
      `)
      .run(finishedAt, id);
    if (res.changes > 0) clearRunCheckpoint(id);
    return res.changes > 0 ? getRun(id) : null;
  }

  function getDigestSummary(sinceIso) {
    const recent = db
      .prepare('SELECT * FROM runs WHERE created_at >= ? OR finished_at >= ? ORDER BY created_at DESC')
      .all(sinceIso, sinceIso)
      .map(mapRunCompact);

    const approvedRuns = recent.filter((r) => r.status === 'done' && r.result?.status === 'approved');
    const failedRuns = recent.filter(
      (r) => r.status === 'failed' || (r.status === 'done' && r.result?.status !== 'approved'),
    );
    const queuedCount = db.prepare("SELECT COUNT(*) AS cnt FROM runs WHERE status = 'queued'").get().cnt;
    const sleepingCount = db.prepare("SELECT COUNT(*) AS cnt FROM runs WHERE status = 'sleeping_quota'").get().cnt;

    return {
      sinceIso,
      totalRecent: recent.length,
      approvedCount: approvedRuns.length,
      failedCount: failedRuns.length,
      queuedCount: Number(queuedCount),
      sleepingCount: Number(sleepingCount),
      branchesReady: approvedRuns
        .filter((r) => r.branchName && !r.result?.git?.merged)
        .map((r) => ({ id: r.id, workspace: r.workspace, branchName: r.branchName, task: r.task })),
    };
  }

  const stmtCountEvents = db.prepare('SELECT COUNT(*) AS cnt FROM run_events WHERE run_id = ?');
  const stmtInsertEvent = db.prepare(
    'INSERT INTO run_events (run_id, seq, ts, event_json) VALUES (?, ?, ?, ?)',
  );

  function appendEvent(runId, event) {
    const { cnt } = stmtCountEvents.get(runId);
    const seq = Number(cnt);
    const ts = event.ts ?? new Date().toISOString();
    const full = { ...event, seq, ts };
    if (seq < MAX_EVENTS_PER_RUN) {
      stmtInsertEvent.run(runId, seq, ts, JSON.stringify(full));
    }
    return full;
  }

  function getEvents(runId) {
    const rows = db
      .prepare('SELECT event_json FROM run_events WHERE run_id = ? ORDER BY seq ASC')
      .all(runId);
    return rows.map((r) => safeJsonParse(r.event_json)).filter(Boolean);
  }

  function createApproval({ runId, kind, title, details = {} }) {
    const id = crypto.randomUUID();
    const createdAt = new Date().toISOString();
    db.prepare(`
      INSERT INTO approvals (id, run_id, kind, title, details_json, status, created_at)
      VALUES (?, ?, ?, ?, ?, 'pending', ?)
    `).run(id, runId, kind, title, JSON.stringify(details), createdAt);
    return getApproval(id);
  }

  function getApproval(id) {
    const row = db.prepare('SELECT * FROM approvals WHERE id = ?').get(id);
    return mapApproval(row);
  }

  function listPendingApprovals() {
    const rows = db
      .prepare("SELECT * FROM approvals WHERE status = 'pending' ORDER BY created_at ASC")
      .all();
    return rows.map(mapApproval);
  }

  function resolveApproval(id, { status, decidedBy = 'web' }) {
    if (status !== 'approved' && status !== 'rejected') {
      throw new Error('Approval status must be approved or rejected');
    }
    const decidedAt = new Date().toISOString();
    const res = db
      .prepare(`
        UPDATE approvals
           SET status = ?, decided_by = ?, decided_at = ?
         WHERE id = ? AND status = 'pending'
      `)
      .run(status, decidedBy, decidedAt, id);
    if (res.changes === 0) return null;
    return getApproval(id);
  }

  function createSchedule({
    name,
    workspace,
    task,
    preset = 'hybrid',
    runtimeConfig = null,
    autopilotMode = 'trusted',
    gitBranch = false,
    cronExpr,
    enabled = true,
    nextRunAt = null,
  }) {
    const id = crypto.randomUUID();
    const createdAt = new Date().toISOString();
    const mode = ['guarded', 'trusted', 'overnight'].includes(autopilotMode) ? autopilotMode : 'trusted';
    db.prepare(`
      INSERT INTO schedules (
        id, name, workspace, task, preset, runtime_json, autopilot_mode, git_branch, cron_expr, enabled, next_run_at, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      name,
      workspace,
      task,
      preset,
      runtimeConfig ? JSON.stringify(runtimeConfig) : null,
      mode,
      gitBranch ? 1 : 0,
      cronExpr,
      enabled ? 1 : 0,
      nextRunAt,
      createdAt,
    );
    return getSchedule(id);
  }

  function getSchedule(id) {
    return mapSchedule(db.prepare('SELECT * FROM schedules WHERE id = ?').get(id));
  }

  function listSchedules() {
    return db.prepare('SELECT * FROM schedules ORDER BY created_at DESC').all().map(mapSchedule);
  }

  function updateSchedule(id, patch) {
    const sets = [];
    const vals = [];
    if (patch.name !== undefined) {
      sets.push('name = ?');
      vals.push(patch.name);
    }
    if (patch.workspace !== undefined) {
      sets.push('workspace = ?');
      vals.push(patch.workspace);
    }
    if (patch.task !== undefined) {
      sets.push('task = ?');
      vals.push(patch.task);
    }
    if (patch.preset !== undefined) {
      sets.push('preset = ?');
      vals.push(patch.preset);
    }
    if (patch.runtimeConfig !== undefined) {
      sets.push('runtime_json = ?');
      vals.push(patch.runtimeConfig ? JSON.stringify(patch.runtimeConfig) : null);
    }
    if (patch.autopilotMode !== undefined && ['guarded', 'trusted', 'overnight'].includes(patch.autopilotMode)) {
      sets.push('autopilot_mode = ?');
      vals.push(patch.autopilotMode);
    }
    if (patch.gitBranch !== undefined) {
      sets.push('git_branch = ?');
      vals.push(patch.gitBranch ? 1 : 0);
    }
    if (patch.cronExpr !== undefined) {
      sets.push('cron_expr = ?');
      vals.push(patch.cronExpr);
    }
    if (patch.enabled !== undefined) {
      sets.push('enabled = ?');
      vals.push(patch.enabled ? 1 : 0);
    }
    if (patch.lastRunAt !== undefined) {
      sets.push('last_run_at = ?');
      vals.push(patch.lastRunAt);
    }
    if (patch.nextRunAt !== undefined) {
      sets.push('next_run_at = ?');
      vals.push(patch.nextRunAt);
    }
    if (sets.length === 0) return getSchedule(id);
    vals.push(id);
    db.prepare(`UPDATE schedules SET ${sets.join(', ')} WHERE id = ?`).run(...vals);
    return getSchedule(id);
  }

  function deleteSchedule(id) {
    const res = db.prepare('DELETE FROM schedules WHERE id = ?').run(id);
    return res.changes > 0;
  }

  // ---- Telegram direct chat (plain Q&A, stored locally) ----
  function appendChatMessage(chatId, role, content) {
    db.prepare('INSERT INTO telegram_chat_messages (chat_id, role, content, created_at) VALUES (?, ?, ?, ?)').run(
      String(chatId),
      role,
      String(content),
      new Date().toISOString(),
    );
  }

  function getChatHistory(chatId, limit = 20) {
    const rows = db
      .prepare('SELECT role, content, created_at FROM telegram_chat_messages WHERE chat_id = ? ORDER BY id DESC LIMIT ?')
      .all(String(chatId), Math.max(0, Math.floor(limit)));
    return rows.reverse().map((r) => ({ role: r.role, content: r.content, createdAt: r.created_at }));
  }

  function clearChatHistory(chatId) {
    db.prepare('DELETE FROM telegram_chat_messages WHERE chat_id = ?').run(String(chatId));
  }

  function pruneChat(chatId, keep) {
    db.prepare(
      `DELETE FROM telegram_chat_messages WHERE chat_id = ? AND id NOT IN (
         SELECT id FROM telegram_chat_messages WHERE chat_id = ? ORDER BY id DESC LIMIT ?
       )`,
    ).run(String(chatId), String(chatId), Math.max(0, Math.floor(keep)));
  }

  function countChatUserMessagesSince(sinceIso) {
    const row = db
      .prepare("SELECT COUNT(*) AS n FROM telegram_chat_messages WHERE role = 'user' AND created_at >= ?")
      .get(sinceIso);
    return row?.n ?? 0;
  }

  function getChatProvider(chatId) {
    const row = db.prepare('SELECT provider FROM telegram_chat_state WHERE chat_id = ?').get(String(chatId));
    return row?.provider ?? null;
  }

  function setChatProvider(chatId, provider) {
    db.prepare(
      `INSERT INTO telegram_chat_state (chat_id, provider, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(chat_id) DO UPDATE SET provider = excluded.provider, updated_at = excluded.updated_at`,
    ).run(String(chatId), provider, new Date().toISOString());
  }

  function deleteChatState(chatId) {
    db.prepare('DELETE FROM telegram_chat_state WHERE chat_id = ?').run(String(chatId));
  }

  function close() {
    db.close();
  }

  return {
    appendChatMessage,
    getChatHistory,
    clearChatHistory,
    pruneChat,
    countChatUserMessagesSince,
    getChatProvider,
    setChatProvider,
    deleteChatState,
    upsertWorkspace,
    getCustomWorkspace,
    listCustomWorkspaces,
    removeCustomWorkspace,
    addWorkspaceAllowRule,
    listWorkspaceAllowRules,
    removeWorkspaceAllowRule,
    isCommandAllowedForWorkspace,
    addWorkspaceMemory,
    listWorkspaceMemory,
    deleteWorkspaceMemory,
    listCustomRoles,
    getCustomRole,
    createCustomRole,
    exportCustomRoles,
    importCustomRoles,
    updateCustomRole,
    deleteCustomRole,
    getSetting,
    setSetting,
    saveRunCheckpoint,
    loadRunCheckpoint,
    clearRunCheckpoint,
    enqueueRun,
    getRun,
    listRuns,
    cascadeFailedDependencies,
    claimNextQueuedRun,
    wakeDueSleepingRuns,
    countRunsStartedSince,
    parkQueuedRuns,
    updateRun,
    cancelQueuedRun,
    getDigestSummary,
    appendEvent,
    getEvents,
    createApproval,
    getApproval,
    listPendingApprovals,
    resolveApproval,
    createSchedule,
    getSchedule,
    listSchedules,
    updateSchedule,
    deleteSchedule,
    close,
  };
}
