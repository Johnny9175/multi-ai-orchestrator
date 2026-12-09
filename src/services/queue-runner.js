import { EventEmitter } from 'node:events';
import crypto from 'node:crypto';
import path from 'node:path';
import { createAgents, ROLES, sanitizeModelOverride } from '../agents/index.js';
import { runPipeline } from '../orchestrator.js';
import { resolveWorkspaceDir } from './workspaces.js';
import { isQuotaOrRateLimitError } from './quota-monitor.js';
import { createWorkspaceFs } from '../tools/fs-tools.js';
import { mergeBranchIntoMain, deleteBranch, buildTaskBranchName } from '../tools/git-tools.js';
import { formatWorkspaceMemoryPrompt } from './memory.js';
import { log, redact } from '../logger.js';

const MAX_TASK_CHARS = 20000;

/** ISO timestamp of 00:00 local time on the day of `date`. */
export function startOfLocalDayISO(date = new Date()) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).toISOString();
}

/** ISO timestamp of the next 00:00 local time after `date`. */
export function nextLocalMidnightISO(date = new Date()) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + 1).toISOString();
}

/**
 * Hybrid fallback telemetry of one finished run: `expected` = non-Claude roles that actually ran,
 * `fell` = those whose final provider was Claude.
 */
export function computeFallbackStats(result, runtimeConfig) {
  let expected = 0;
  let fell = 0;
  for (const role of ROLES) {
    const configured = runtimeConfig?.roles?.[role]?.provider;
    const used = result?.usage?.[role]?.provider;
    if (!configured || configured === 'claude' || !used) continue;
    expected += 1;
    if (String(used).startsWith('claude:')) fell += 1;
  }
  return { fell, expected };
}

/**
 * Multi-Worker Background Queue Runner (v1.1 Autopilot):
 * - Runs up to `MAX_CONCURRENT_RUNS` across distinct workspaces (never stalls Project B when Project A waits on Smart Gate).
 * - Honors DAG task dependencies (`dependsOnRunId`) for `/goal` Epics and `[after prev]` Inbox checklists.
 * - Automatically puts tasks into `sleeping_quota` on rate-limit exhaustion and wakes them when the quota window resets.
 * - Provides 1-tap `mergeRun` and `rollbackRun` post-run actions for Web UI and Telegram Bot.
 */
export function createQueueRunner({
  config,
  store,
  smartGate,
  quotaMonitor,
  claudeAvailable,
  agyAvailable,
  providerHealth = null,
  createAgentsImpl = createAgents,
}) {
  const bus = new EventEmitter();
  const runStreams = new Map(); // runId -> Set<fn(event)>
  const activeRuns = new Map(); // runId -> { runId, workspace, useWorktree, waitingApproval, controller }
  const maxConcurrent = Math.max(1, Number(config.limits?.maxConcurrentRuns) || 2);
  const worktreesRoot = path.join(config.projectRoot, 'data', 'worktrees');

  let pumping = false;
  let stopped = false;
  let dailyCapNotifiedDay = null;

  function sanitizeEvent(event) {
    const clean = { ...event };
    clean.message = redact(clean.message ?? '');
    if (clean.data !== undefined) {
      try {
        clean.data = JSON.parse(redact(JSON.stringify(clean.data)));
      } catch {
        delete clean.data;
      }
    }
    return clean;
  }

  function pushRunEvent(runId, event) {
    const clean = sanitizeEvent(event);
    const stored = store.appendEvent(runId, clean);
    if (stored.type === 'stage' && stored.stage) {
      store.updateRun(runId, { stage: stored.stage });
      bus.emit('stage_changed', store.getRun(runId), stored);
    }
    const listeners = runStreams.get(runId);
    if (listeners) {
      for (const fn of listeners) fn(stored);
    }
    bus.emit('run_event', runId, stored);
    return stored;
  }

  // When a run pauses on Smart Gate, free up worker concurrency for other workspaces immediately
  if (smartGate?.bus) {
    smartGate.bus.on('approval_created', (approval) => {
      const slot = activeRuns.get(approval.runId);
      if (slot) {
        slot.waitingApproval = true;
        void pump();
      }
    });
    smartGate.bus.on('approval_resolved', (approval) => {
      const slot = activeRuns.get(approval.runId);
      if (slot) slot.waitingApproval = false;
    });
  }

  function resolveAutopilotMode(explicitMode, runtimeCfg, savedSettings) {
    if (['guarded', 'trusted', 'overnight'].includes(explicitMode)) return explicitMode;
    if (['guarded', 'trusted', 'overnight'].includes(runtimeCfg?.autopilotMode)) return runtimeCfg.autopilotMode;
    if (['guarded', 'trusted', 'overnight'].includes(savedSettings?.autopilotMode)) return savedSettings.autopilotMode;
    return config.routing?.defaultAutopilotMode || 'trusted';
  }

  function normalizeRuntimeConfig(runtimeConfig) {
    if (!runtimeConfig || typeof runtimeConfig !== 'object' || runtimeConfig.modelOverride === undefined) {
      return runtimeConfig;
    }
    const cleaned = sanitizeModelOverride(runtimeConfig.modelOverride);
    const { modelOverride: _drop, ...rest } = runtimeConfig;
    return cleaned ? { ...rest, modelOverride: cleaned } : rest;
  }

  async function submitTask({
    workspace,
    task,
    preset,
    runtimeConfig: rawRuntimeConfig = null,
    autopilotMode,
    gitBranch = false,
    gitPush = false,
    useWorktree = true,
    baseBranch = null,
    parentRunId = null,
    dependsOnRunId = null,
    source = 'web',
    priority = 0,
  }) {
    const runtimeConfig = normalizeRuntimeConfig(rawRuntimeConfig);
    const trimmedTask = String(task ?? '').trim();
    if (!trimmedTask || trimmedTask.length > MAX_TASK_CHARS) {
      throw new Error(`task must be 1–${MAX_TASK_CHARS} characters`);
    }
    await resolveWorkspaceDir({
      workspaceRoot: config.server.workspaceRoot,
      store,
      workspace,
    });

    const savedSettings = store.getSetting('runtimeConfig', null);
    const chosenPreset = ['hybrid', 'claude', 'agy', 'custom'].includes(preset)
      ? preset
      : runtimeConfig?.preset ?? savedSettings?.preset ?? config.routing.defaultPreset;
    const chosenAutopilot = resolveAutopilotMode(autopilotMode, runtimeConfig, savedSettings);
    const effectiveBranch = Boolean(gitBranch || chosenAutopilot === 'overnight' || baseBranch);

    const run = store.enqueueRun({
      workspace: workspace.trim(),
      task: trimmedTask,
      preset: chosenPreset,
      runtimeConfig,
      autopilotMode: chosenAutopilot,
      gitBranch: effectiveBranch,
      gitPush: Boolean(gitPush),
      useWorktree: useWorktree !== false,
      baseBranch,
      parentRunId,
      dependsOnRunId,
      source,
      priority,
    });

    pushRunEvent(run.id, {
      type: 'stage',
      stage: 'QUEUED',
      message: dependsOnRunId
        ? `Đã xếp hàng DAG (chờ #${String(dependsOnRunId).slice(0, 8)} hoàn tất)`
        : `Đã đưa vào hàng đợi (${source} · ${chosenAutopilot})`,
    });
    bus.emit('run_created', run);
    void pump();
    return store.getRun(run.id);
  }

  /**
   * Decomposes a large Epic / Goal (`/goal`) into 2–6 sequential DAG subtasks on a shared `ai/epic-...` branch.
   */
  async function submitGoal({
    workspace,
    goal,
    preset,
    runtimeConfig: rawRuntimeConfig = null,
    autopilotMode,
    gitBranch = true,
    gitPush = false,
    source = 'web:goal',
  }) {
    const runtimeConfig = normalizeRuntimeConfig(rawRuntimeConfig);
    const trimmedGoal = String(goal ?? '').trim();
    if (!trimmedGoal || trimmedGoal.length > MAX_TASK_CHARS) {
      throw new Error(`goal must be 1–${MAX_TASK_CHARS} characters`);
    }
    const workspaceDir = await resolveWorkspaceDir({
      workspaceRoot: config.server.workspaceRoot,
      store,
      workspace,
    });

    const savedSettings = store.getSetting('runtimeConfig', null);
    const agents = createAgents(config, {
      preset,
      savedSettings,
      runtimeConfig,
      quotaMonitor,
      claudeAvailable,
      agyAvailable,
      providerHealth,
    });

    const wsFs = await createWorkspaceFs(workspaceDir);
    const fileTree = await wsFs.listDir('.', true);
    const memories = store.listWorkspaceMemory(workspace.trim(), 12);
    const workspaceMemoryText = formatWorkspaceMemoryPrompt(memories);

    const decomposed = await agents.decomposeGoal({
      goal: trimmedGoal,
      fileTree,
      workspaceMemoryText,
      workspaceDir,
    });

    const { epicSummary, subtasks } = decomposed.data;
    const epicBranch = gitBranch !== false ? buildTaskBranchName(crypto.randomUUID(), `epic-${epicSummary}`) : null;

    const createdRuns = [];
    let prevRunId = null;

    for (let i = 0; i < subtasks.length; i++) {
      const sub = subtasks[i];
      const stepLabel = `[Epic ${i + 1}/${subtasks.length}] ${sub.title}\n\n${sub.prompt}`;
      const run = await submitTask({
        workspace,
        task: stepLabel,
        preset,
        runtimeConfig,
        autopilotMode: autopilotMode ?? 'trusted',
        gitBranch: Boolean(epicBranch),
        gitPush: i === subtasks.length - 1 ? Boolean(gitPush) : false,
        useWorktree: true,
        baseBranch: epicBranch,
        parentRunId: createdRuns[0]?.id ?? null,
        dependsOnRunId: prevRunId,
        source,
      });
      createdRuns.push(run);
      prevRunId = run.id;
    }

    bus.emit('goal_created', { workspace, epicSummary, epicBranch, runs: createdRuns });
    return { epicSummary, epicBranch, runs: createdRuns };
  }

  function cancelRun(runId) {
    const slot = activeRuns.get(runId);
    if (slot) {
      slot.controller.abort();
      return { id: runId, cancelling: true, state: 'aborting_active' };
    }
    const cancelledQueued = store.cancelQueuedRun(runId);
    if (cancelledQueued) {
      // Cascade cancellation to any downstream DAG dependents
      const cascaded = store.cascadeFailedDependencies();
      pushRunEvent(runId, { type: 'end', stage: 'DONE', message: 'cancelled' });
      bus.emit('run_finished', cancelledQueued);
      for (const dep of cascaded) bus.emit('run_finished', dep);
      return { id: runId, cancelling: true, state: 'cancelled_queued' };
    }
    return { id: runId, cancelling: false, state: 'not_running' };
  }

  async function mergeRun(runId) {
    const run = store.getRun(runId);
    if (!run) throw new Error('Không tìm thấy tiến trình (Run).');
    if (!run.branchName) throw new Error('Task này không có nhánh Git cô lập để merge.');
    if (run.result?.git?.merged) {
      return { alreadyMerged: true, branchName: run.branchName, targetBranch: run.result.git.mergedInto || 'main' };
    }
    const workspaceDir = await resolveWorkspaceDir({
      workspaceRoot: config.server.workspaceRoot,
      store,
      workspace: run.workspace,
    });
    const mergeOut = await mergeBranchIntoMain(workspaceDir, run.branchName, { deleteAfterMerge: false });
    const nextResult = {
      ...(run.result ?? {}),
      git: {
        ...(run.result?.git ?? {}),
        merged: true,
        mergedInto: mergeOut.targetBranch,
        mergedAt: new Date().toISOString(),
      },
    };
    const updated = store.updateRun(runId, { result: nextResult });
    pushRunEvent(runId, {
      type: 'log',
      stage: 'DONE',
      message: `Đã merge nhánh ${run.branchName} vào ${mergeOut.targetBranch}`,
    });
    bus.emit('run_updated', updated);
    return { ...mergeOut, run: updated };
  }

  async function rollbackRun(runId) {
    const run = store.getRun(runId);
    if (!run) throw new Error('Không tìm thấy tiến trình (Run).');
    if (!run.branchName) throw new Error('Task này không có nhánh Git cô lập để xóa/rollback.');
    const workspaceDir = await resolveWorkspaceDir({
      workspaceRoot: config.server.workspaceRoot,
      store,
      workspace: run.workspace,
    });
    const delOut = await deleteBranch(workspaceDir, run.branchName);
    const nextResult = {
      ...(run.result ?? {}),
      git: {
        ...(run.result?.git ?? {}),
        rolledBack: true,
        branchDeleted: delOut.deleted,
        rolledBackAt: new Date().toISOString(),
      },
    };
    const updated = store.updateRun(runId, { result: nextResult });
    pushRunEvent(runId, {
      type: 'log',
      stage: 'DONE',
      message: `Đã xóa/rollback nhánh cô lập ${run.branchName}`,
    });
    bus.emit('run_updated', updated);
    return { ...delOut, run: updated };
  }

  function countExecutingWorkers() {
    let count = 0;
    for (const slot of activeRuns.values()) {
      // Runs paused on Smart Gate do not consume a CPU/CLI worker slot
      if (!slot.waitingApproval) count += 1;
    }
    return count;
  }

  function getBusyWorkspaces() {
    // Prevent two runs from modifying the exact same workspace concurrently
    return [...new Set([...activeRuns.values()].map((s) => s.workspace))];
  }

  /**
   * MAX_RUNS_PER_DAY guardrail: once the cap is reached, parks queued runs in `sleeping_quota`
   * until the next local midnight. Returns true when claiming must stop.
   */
  function enforceDailyRunCap() {
    const limit = Number(config.limits?.maxRunsPerDay) || 0;
    if (limit <= 0) return false;
    const now = new Date();
    if (store.countRunsStartedSince(startOfLocalDayISO(now)) < limit) return false;

    const wakeAt = nextLocalMidnightISO(now);
    const msg = `Đạt trần MAX_RUNS_PER_DAY (${limit}) — Tạm ngủ tới ${wakeAt}`;
    const parked = store.parkQueuedRuns({ wakeAt, message: msg });
    for (const sleeping of parked) {
      pushRunEvent(sleeping.id, { type: 'warn', stage: 'QUEUED', message: msg, data: { wakeAt } });
      bus.emit('quota_sleep', sleeping, wakeAt);
    }
    const dayKey = startOfLocalDayISO(now);
    if (parked.length > 0 && dailyCapNotifiedDay !== dayKey) {
      dailyCapNotifiedDay = dayKey;
      log('warn', 'Daily run cap reached; queued runs parked', { limit, parked: parked.length, wakeAt });
      bus.emit('guardrail', { kind: 'runs_per_day', limit, parked: parked.length, wakeAt });
    }
    return true;
  }

  async function pump() {
    if (stopped || pumping) return;
    pumping = true;
    try {
      while (!stopped && countExecutingWorkers() < maxConcurrent) {
        if (enforceDailyRunCap()) break;
        const nextRun = store.claimNextQueuedRun(getBusyWorkspaces());
        if (!nextRun) break;
        // Launch worker asynchronously so parallel slots can fill immediately
        void executeClaimedRun(nextRun);
      }
    } finally {
      pumping = false;
    }
  }

  async function executeClaimedRun(run) {
    const controller = new AbortController();
    activeRuns.set(run.id, {
      runId: run.id,
      workspace: run.workspace,
      useWorktree: run.useWorktree,
      waitingApproval: false,
      controller,
    });
    bus.emit('run_started', run);

    // Reset-time hints parsed from provider quota errors during this execution (ISO strings).
    const resetHints = [];

    try {
      const workspaceDir = await resolveWorkspaceDir({
        workspaceRoot: config.server.workspaceRoot,
        store,
        workspace: run.workspace,
      });
      const savedSettings = store.getSetting('runtimeConfig', null);
      const agents = createAgentsImpl(config, {
        preset: run.preset,
        savedSettings,
        runtimeConfig: run.runtimeConfig,
        quotaMonitor,
        claudeAvailable,
        agyAvailable,
        providerHealth,
      });

      const result = await runPipeline({
        runId: run.id,
        task: run.task,
        workspaceDir,
        agents,
        limits: config.limits,
        smartGate,
        options: {
          autopilotMode: run.autopilotMode,
          gitBranch: run.gitBranch,
          gitPush: run.gitPush,
          useWorktree: run.useWorktree,
          baseBranch: run.baseBranch,
          worktreesRoot,
          workspaceName: run.workspace,
          store,
          resume: store.loadRunCheckpoint(run.id),
          onCheckpoint: (cp) => store.saveRunCheckpoint(run.id, cp),
        },
        signal: controller.signal,
        emit: (e) => {
          if (e.data?.branchName) {
            store.updateRun(run.id, { branchName: e.data.branchName });
          }
          if (typeof e.data?.resetAt === 'string') resetHints.push(e.data.resetAt);
          pushRunEvent(run.id, e);
        },
      });

      try {
        const { fell, expected } = computeFallbackStats(result, agents.runtimeConfig);
        providerHealth?.recordRun?.({ runId: run.id, fell, expected });
      } catch (statErr) {
        log('warn', 'Fallback telemetry failed', { runId: run.id, error: redact(statErr.message) });
      }

      const rawPatch = redact(result.patchDiff ?? '');
      delete result.patchDiff;
      const redactedResult = JSON.parse(redact(JSON.stringify(result)));

      store.clearRunCheckpoint(run.id);
      const updated = store.updateRun(run.id, {
        status: 'done',
        stage: 'DONE',
        finishedAt: new Date().toISOString(),
        branchName: redactedResult.branchName ?? run.branchName,
        patchDiff: rawPatch || null,
        result: redactedResult,
      });

      if (redactedResult.status !== 'approved') {
        const cascaded = store.cascadeFailedDependencies();
        for (const dep of cascaded) bus.emit('run_finished', dep);
      }

      pushRunEvent(run.id, {
        type: 'result',
        stage: 'DONE',
        message: result.status,
        data: redactedResult,
      });
      pushRunEvent(run.id, { type: 'end', stage: 'DONE', message: updated?.status ?? 'done' });
      bus.emit('run_finished', updated);
    } catch (err) {
      const cancelled = controller.signal.aborted;
      const partialPatch = err?.patchDiff ? redact(String(err.patchDiff)) : null;

      // Quota Sleep & Auto-Resume when all available providers hit rate/quota limits
      const tokenCapHit = !cancelled && err?.code === 'TOKEN_CAP_EXCEEDED';
      if (!cancelled && !tokenCapHit && isQuotaOrRateLimitError(err)) {
        const hints = [...resetHints, err?.resetAt, ...(Array.isArray(err?.resetHints) ? err.resetHints : [])].filter(
          (h) => typeof h === 'string',
        );
        const wakeAt =
          quotaMonitor?.getNextResetTime?.({ hints }) ?? new Date(Date.now() + 30 * 60 * 1000).toISOString();
        const sleepMsg = `Hết hạn mức Quota AI — Tạm ngủ tự động tới ${wakeAt}`;
        const sleeping = store.updateRun(run.id, {
          status: 'sleeping_quota',
          stage: 'QUEUED',
          wakeAt,
          patchDiff: partialPatch,
          error: sleepMsg,
        });
        log('warn', 'Run parked in sleeping_quota until reset', { runId: run.id, wakeAt });
        pushRunEvent(run.id, { type: 'warn', stage: 'QUEUED', message: sleepMsg, data: { wakeAt } });
        bus.emit('quota_sleep', sleeping, wakeAt);
        return;
      }

      store.clearRunCheckpoint(run.id);
      const errMsg = redact(cancelled ? 'Run cancelled' : err.message);
      const updated = store.updateRun(run.id, {
        status: cancelled ? 'cancelled' : 'failed',
        stage: 'DONE',
        finishedAt: new Date().toISOString(),
        patchDiff: partialPatch,
        error: errMsg,
      });
      const cascaded = store.cascadeFailedDependencies();
      log('error', 'Run failed', { runId: run.id, error: errMsg });
      pushRunEvent(run.id, { type: 'error', stage: 'DONE', message: errMsg });
      pushRunEvent(run.id, { type: 'end', stage: 'DONE', message: updated?.status ?? 'failed' });
      bus.emit('run_finished', updated);
      for (const dep of cascaded) bus.emit('run_finished', dep);
      if (tokenCapHit) {
        bus.emit('guardrail', { kind: 'tokens_per_run', run: updated, used: err.used, limit: err.limit });
      }
    } finally {
      runStreams.delete(run.id);
      activeRuns.delete(run.id);
      if (!stopped) void pump();
    }
  }

  function checkSleepingQuotaRuns() {
    if (stopped) return;
    const woken = store.wakeDueSleepingRuns();
    if (woken.length > 0) {
      for (const run of woken) {
        pushRunEvent(run.id, {
          type: 'stage',
          stage: 'QUEUED',
          message: 'Đã tới giờ hồi Quota — Tự động đánh thức chạy tiếp!',
        });
        bus.emit('run_woken', run);
      }
      void pump();
    }
  }

  function subscribeRunEvents(runId, listener) {
    let set = runStreams.get(runId);
    if (!set) {
      set = new Set();
      runStreams.set(runId, set);
    }
    set.add(listener);
    return () => {
      set.delete(listener);
      if (set.size === 0) runStreams.delete(runId);
    };
  }

  // Kick queue & quota-wake loop on boot
  const bootTimer = setTimeout(() => {
    checkSleepingQuotaRuns();
    void pump();
  }, 400);
  const wakeTimer = setInterval(checkSleepingQuotaRuns, 10_000);

  return {
    bus,
    submitTask,
    submitGoal,
    cancelRun,
    mergeRun,
    rollbackRun,
    checkSleepingQuotaRuns,
    subscribeRunEvents,
    getActiveRunId: () => [...activeRuns.keys()][0] ?? null,
    getActiveRunIds: () => [...activeRuns.keys()],
    stop() {
      stopped = true;
      clearTimeout(bootTimer);
      clearInterval(wakeTimer);
      for (const slot of activeRuns.values()) slot.controller.abort();
    },
  };
}
