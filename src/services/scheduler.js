// Cron / Interval Scheduler + Rich Workspace AI_TASKS.md Inbox Watcher + Morning Digest Emitter
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import path from 'node:path';
import { log } from '../logger.js';

const SHORTHANDS = {
  '@hourly': '0 * * * *',
  '@daily': '0 9 * * *',
  '@midnight': '0 0 * * *',
  '@weekly': '0 9 * * 1',
};

function parseCronField(field, min, max) {
  const allowed = new Set();
  for (const part of field.split(',')) {
    const [rangePart, stepPart] = part.trim().split('/');
    const step = stepPart ? Number.parseInt(stepPart, 10) : 1;
    if (!Number.isInteger(step) || step <= 0) throw new Error(`Invalid cron step in "${field}"`);

    let start = min;
    let end = max;
    if (rangePart !== '*') {
      if (rangePart.includes('-')) {
        const [a, b] = rangePart.split('-').map((x) => Number.parseInt(x, 10));
        if (!Number.isInteger(a) || !Number.isInteger(b) || a < min || b > max || a > b) {
          throw new Error(`Invalid cron range "${part}"`);
        }
        start = a;
        end = b;
      } else {
        const val = Number.parseInt(rangePart, 10);
        if (!Number.isInteger(val) || val < min || val > max) {
          throw new Error(`Invalid cron value "${part}"`);
        }
        start = val;
        end = stepPart ? max : val;
      }
    }
    for (let v = start; v <= end; v += step) allowed.add(v);
  }
  return allowed;
}

/**
 * Computes the next execution Date from `fromDate` for either:
 * - `@every <N>(m|h|d)` (e.g. `@every 30m`, `@every 2h`)
 * - `@hourly`, `@daily`, `@midnight`, `@weekly`
 * - Standard 5-field cron: `min hour dom month dow`
 */
export function computeNextRun(exprRaw, fromDate = new Date()) {
  const expr = SHORTHANDS[exprRaw?.trim()?.toLowerCase()] ?? String(exprRaw ?? '').trim();
  if (!expr) throw new Error('Cron expression cannot be empty');

  const everyMatch = expr.match(/^@every\s+(\d+)\s*([mhd])$/i);
  if (everyMatch) {
    const qty = Number.parseInt(everyMatch[1], 10);
    const unit = everyMatch[2].toLowerCase();
    if (qty <= 0) throw new Error('Interval must be positive');
    const mult = unit === 'm' ? 60_000 : unit === 'h' ? 3_600_000 : 86_400_000;
    return new Date(fromDate.getTime() + qty * mult).toISOString();
  }

  const fields = expr.split(/\s+/);
  if (fields.length !== 5) {
    throw new Error('Use 5-field cron (min hour dom month dow) or @every 30m / @hourly / @daily');
  }

  const mins = parseCronField(fields[0], 0, 59);
  const hours = parseCronField(fields[1], 0, 23);
  const doms = parseCronField(fields[2], 1, 31);
  const months = parseCronField(fields[3], 1, 12);
  const dows = parseCronField(fields[4], 0, 6);

  const cursor = new Date(fromDate.getTime());
  cursor.setSeconds(0, 0);
  cursor.setMinutes(cursor.getMinutes() + 1);

  for (let i = 0; i < 525_600; i++) {
    if (
      months.has(cursor.getMonth() + 1) &&
      doms.has(cursor.getDate()) &&
      dows.has(cursor.getDay()) &&
      hours.has(cursor.getHours()) &&
      mins.has(cursor.getMinutes())
    ) {
      return cursor.toISOString();
    }
    cursor.setMinutes(cursor.getMinutes() + 1);
  }
  throw new Error(`No matching time within 1 year for cron "${exprRaw}"`);
}

/**
 * Parses optional inline modifiers inside an `AI_TASKS.md` checkbox item.
 * Example: `[--branch --overnight --max after:prev] Implement refresh token rotation`
 */
export function parseInboxTaskLine(rawText) {
  let text = String(rawText ?? '').trim();
  const opts = {
    preset: undefined,
    autopilotMode: undefined,
    gitBranch: false,
    gitPush: false,
    thinkingLevel: null,
    afterPrev: false,
  };

  const bracket = text.match(/^\[([^\]]+)\]\s+(.+)$/);
  if (bracket) {
    const tokens = bracket[1]
      .trim()
      .split(/[\s,]+/)
      .map((t) => t.toLowerCase())
      .filter(Boolean);
    let recognized = false;

    for (const tok of tokens) {
      if (tok === '--branch' || tok === 'branch') {
        opts.gitBranch = true;
        recognized = true;
      } else if (tok === '--push' || tok === 'push') {
        opts.gitPush = true;
        recognized = true;
      } else if (tok === '--agy' || tok === 'agy') {
        opts.preset = 'agy';
        recognized = true;
      } else if (tok === '--claude' || tok === 'claude') {
        opts.preset = 'claude';
        recognized = true;
      } else if (['--guarded', '--trusted', '--overnight', 'guarded', 'trusted', 'overnight'].includes(tok)) {
        opts.autopilotMode = tok.replace(/^--/, '');
        recognized = true;
      } else if (['--off', '--low', '--medium', '--high', '--xhigh', '--max'].includes(tok)) {
        opts.thinkingLevel = tok.slice(2);
        recognized = true;
      } else if (tok === 'after' || tok === 'prev' || tok === 'after:prev' || tok === '--after-prev') {
        opts.afterPrev = true;
        recognized = true;
      }
    }

    if (recognized) {
      text = bracket[2].trim();
    }
  }

  return { prompt: text, ...opts };
}

/**
 * Starts both the recurring cron scheduler, Morning Digest timer, and the `AI_TASKS.md` inbox file watcher.
 */
export function startScheduler({
  store,
  queueRunner,
  workspaceRoot,
  listWorkspaces,
  inboxFilename = 'AI_TASKS.md',
  morningDigestCron = '0 7 * * *',
}) {
  const bus = new EventEmitter();
  let stopped = false;

  // Persistent map of runId -> { filePath, rawTask } stored in SQLite settings so restarts don't orphan checkboxes
  const savedInbox = store.getSetting('inboxPendingMap', {});
  const inboxPending = new Map(Object.entries(savedInbox || {}));

  function persistInboxMap() {
    try {
      const obj = Object.fromEntries([...inboxPending.entries()].slice(-100));
      store.setSetting('inboxPendingMap', obj);
    } catch {}
  }

  let nextDigestAt = null;
  try {
    nextDigestAt = store.getSetting('nextMorningDigestAt', null) || computeNextRun(morningDigestCron);
    store.setSetting('nextMorningDigestAt', nextDigestAt);
  } catch {
    nextDigestAt = null;
  }

  // Mark inbox tasks `[x]` or `[!]` once the run finishes
  queueRunner.bus.on('run_finished', async (run) => {
    const entry = inboxPending.get(run.id);
    if (!entry) return;
    inboxPending.delete(run.id);
    persistInboxMap();

    try {
      const content = await fs.readFile(entry.filePath, 'utf8');
      const shortId = run.id.slice(0, 8);
      const ok = run.status === 'done' && run.result?.status === 'approved';
      const mark = ok ? 'x' : '!';
      const note = ok ? `done #${shortId}` : `failed #${shortId}`;

      const updated = content.replace(
        new RegExp(`^(\\s*-\\s*)\\[~\\](\\s+.*<!--\\s*run:${shortId}\\s*-->.*)$`, 'm'),
        `$1[${mark}]$2 (${note})`,
      );
      if (updated !== content) {
        await fs.writeFile(entry.filePath, updated, 'utf8');
      }
    } catch (err) {
      log('warn', 'Could not update inbox markdown status', { filePath: entry.filePath, error: err.message });
    }
  });

  async function tickSchedules() {
    if (stopped) return;
    const now = new Date();
    const nowIso = now.toISOString();

    for (const sched of store.listSchedules()) {
      if (!sched.enabled) continue;
      let next = sched.nextRunAt;
      if (!next) {
        try {
          next = computeNextRun(sched.cronExpr, now);
          store.updateSchedule(sched.id, { nextRunAt: next });
        } catch (err) {
          log('warn', 'Disabling schedule with invalid cron', { id: sched.id, error: err.message });
          store.updateSchedule(sched.id, { enabled: false });
          continue;
        }
      }
      if (next <= nowIso) {
        try {
          await queueRunner.submitTask({
            workspace: sched.workspace,
            task: sched.task,
            preset: sched.preset,
            runtimeConfig: sched.runtimeConfig,
            autopilotMode: sched.autopilotMode,
            gitBranch: sched.gitBranch,
            source: `schedule:${sched.name}`,
          });
          const future = computeNextRun(sched.cronExpr, now);
          store.updateSchedule(sched.id, { lastRunAt: nowIso, nextRunAt: future });
          log('info', 'Triggered scheduled AI task', { schedule: sched.name, workspace: sched.workspace });
        } catch (err) {
          log('error', 'Scheduled task enqueue failed', { schedule: sched.name, error: err.message });
        }
      }
    }

    // Check Morning Digest schedule
    if (nextDigestAt && nextDigestAt <= nowIso) {
      try {
        const since24h = new Date(now.getTime() - 24 * 3600 * 1000).toISOString();
        const summary = store.getDigestSummary(since24h);
        nextDigestAt = computeNextRun(morningDigestCron, now);
        store.setSetting('nextMorningDigestAt', nextDigestAt);
        if (summary.totalRecent > 0 || summary.queuedCount > 0 || summary.sleepingCount > 0) {
          bus.emit('morning_digest', summary);
        }
      } catch (err) {
        log('warn', 'Morning digest tick failed', { error: err.message });
      }
    }
  }

  async function tickInboxFiles() {
    if (stopped) return;
    let workspaces = [];
    try {
      if (typeof listWorkspaces === 'function') {
        workspaces = await listWorkspaces();
      } else {
        const entries = await fs.readdir(workspaceRoot, { withFileTypes: true });
        workspaces = entries
          .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
          .map((e) => ({ name: e.name, path: path.join(workspaceRoot, e.name), exists: true }));
      }
    } catch {
      return;
    }

    for (const ws of workspaces) {
      if (!ws.exists || !ws.path) continue;
      const inboxPath = path.join(ws.path, inboxFilename);
      let content;
      try {
        content = await fs.readFile(inboxPath, 'utf8');
      } catch {
        continue;
      }
      const lines = content.split(/\r?\n/);
      let changed = false;
      let lastEnqueuedRunId = null;

      for (let i = 0; i < lines.length; i++) {
        // Also notice any preceding in-progress `[~] ... <!-- run:abcd1234 -->` line for `[after prev]`
        const inProg = lines[i].match(/<!--\s*run:([0-9a-f]{8,36})\s*-->/i);
        if (inProg) {
          const matchFull = [...inboxPending.keys()].find((k) => k.startsWith(inProg[1]));
          if (matchFull) lastEnqueuedRunId = matchFull;
        }

        const m = lines[i].match(/^(\s*)-\s*\[\s\]\s+(.+)$/);
        if (!m) continue;
        const parsed = parseInboxTaskLine(m[2]);
        if (!parsed.prompt) continue;

        try {
          const run = await queueRunner.submitTask({
            workspace: ws.name,
            task: parsed.prompt,
            preset: parsed.preset,
            autopilotMode: parsed.autopilotMode,
            runtimeConfig: parsed.thinkingLevel ? { thinkingLevel: parsed.thinkingLevel } : null,
            gitBranch: parsed.gitBranch,
            gitPush: parsed.gitPush,
            dependsOnRunId: parsed.afterPrev ? lastEnqueuedRunId : null,
            source: 'inbox',
          });
          lines[i] = `${m[1]}- [~] ${m[2].trim()} <!-- run:${run.id.slice(0, 8)} -->`;
          inboxPending.set(run.id, { filePath: inboxPath, rawTask: parsed.prompt });
          lastEnqueuedRunId = run.id;
          changed = true;
        } catch (err) {
          log('warn', 'Failed to enqueue task from inbox file', { workspace: ws.name, error: err.message });
        }
      }
      if (changed) {
        persistInboxMap();
        await fs.writeFile(inboxPath, lines.join('\n'), 'utf8').catch(() => {});
      }
    }
  }

  const schedTimer = setInterval(() => {
    tickSchedules().catch((err) => log('error', 'Scheduler tick error', { error: err.message }));
  }, 20_000);

  const inboxTimer = setInterval(() => {
    tickInboxFiles().catch((err) => log('error', 'Inbox watcher error', { error: err.message }));
  }, 15_000);

  const bootTimer = setTimeout(() => {
    tickSchedules().catch(() => {});
    tickInboxFiles().catch(() => {});
  }, 2500);

  return {
    bus,
    stop() {
      stopped = true;
      clearTimeout(bootTimer);
      clearInterval(schedTimer);
      clearInterval(inboxTimer);
    },
  };
}
