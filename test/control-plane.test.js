import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { createStore } from '../src/services/store.js';
import {
  classifyExtraCommand,
  assessChangesRisk,
  createSmartGate,
  isSafeRelativePath,
} from '../src/services/smart-gate.js';
import { computeNextRun, parseInboxTaskLine } from '../src/services/scheduler.js';
import { isQuotaOrRateLimitError, normalizeAgyUsage, parseQuotaResetAt, createQuotaMonitor } from '../src/services/quota-monitor.js';
import { createModelCatalog } from '../src/services/model-catalog.js';
import {
  parseAgyStreamLine,
  parseAgyLine,
  buildAgyArgs,
  buildAgyStdin,
  parseAgyHelpCompat,
  probeAgy,
} from '../src/providers/agy-cli.js';
import {
  classifyProviderError,
  classifyGeminiKey,
  checkGeminiKey,
  createProviderHealth,
  parseGeminiProbeResponse,
  runHealthChecks,
} from '../src/services/provider-health.js';
import { loadConfig } from '../src/config.js';
import { createQueueRunner, nextLocalMidnightISO, computeFallbackStats } from '../src/services/queue-runner.js';
import { createWorkspaceFs } from '../src/tools/fs-tools.js';
import { runApprovedCommand } from '../src/tools/exec-tool.js';
import { createAgents, resolveRuntimeConfig, sanitizeModelOverride, buildChainError, summarizeProviderError } from '../src/agents/index.js';
import { detectWorkspaceStack } from '../src/services/stack-detector.js';
import { mergeBranchIntoMain } from '../src/tools/git-tools.js';
import { runPipeline } from '../src/orchestrator.js';
import { redact } from '../src/logger.js';
import { startControlPlane } from '../src/server.js';
import { spawnSync } from 'node:child_process';
import http from 'node:http';
import { EventEmitter } from 'node:events';
import { updateEnvFile } from '../src/services/env-file.js';
import { validateBotToken, maskToken, createPairing } from '../src/services/telegram-manager.js';
import { parseCommand, splitMessage, startTelegramBot } from '../src/bots/telegram.js';
import { buildClaudeArgs } from '../src/providers/claude-cli.js';
import { createChatService } from '../src/services/chat-service.js';
import { vi as viDict, en as enDict } from '../web/src/i18n-dict.js';

test('SQLite store queues runs, replays events, and manages approvals', () => {
  const store = createStore(':memory:');
  try {
    const r1 = store.enqueueRun({ workspace: 'app-a', task: 'First task', priority: 0 });
    const r2 = store.enqueueRun({ workspace: 'app-b', task: 'Urgent task', priority: 10 });

    const claimed = store.claimNextQueuedRun();
    assert.equal(claimed.id, r2.id);
    assert.equal(claimed.status, 'running');

    store.appendEvent(r2.id, { type: 'stage', stage: 'CODE', message: 'Coding' });
    const events = store.getEvents(r2.id);
    assert.equal(events.length, 1);
    assert.equal(events[0].stage, 'CODE');

    const ap = store.createApproval({
      runId: r2.id,
      kind: 'risky_command',
      title: 'Approve custom script',
      details: { cmd: 'npx something' },
    });
    assert.equal(store.listPendingApprovals().length, 1);

    const resolved = store.resolveApproval(ap.id, { status: 'approved', decidedBy: 'telegram' });
    assert.equal(resolved.status, 'approved');
    assert.equal(resolved.decidedBy, 'telegram');
    assert.equal(store.listPendingApprovals().length, 0);

    const cancelled = store.cancelQueuedRun(r1.id);
    assert.equal(cancelled.status, 'cancelled');
  } finally {
    store.close();
  }
});

test('Scheduler parses shorthands, @every intervals, and 5-field cron', () => {
  const base = new Date('2026-12-04T10:00:00.000Z');
  const next30m = new Date(computeNextRun('@every 30m', base));
  assert.equal(next30m.getTime() - base.getTime(), 30 * 60 * 1000);

  const nextCron = new Date(computeNextRun('15 * * * *', base));
  assert.equal(nextCron.getUTCMinutes(), 15);

  assert.throws(() => computeNextRun('invalid cron string', base));
});

test('Smart Gate classifies commands, mass deletions, and quota errors accurately', () => {
  assert.equal(classifyExtraCommand('rm -rf /').policy, 'block');
  assert.equal(classifyExtraCommand('npm install && whoami').policy, 'block');
  assert.equal(classifyExtraCommand('pytest tests/unit').policy, 'ask');

  const safeDiff = assessChangesRisk([
    { path: 'a.js', status: 'modified' },
    { path: 'b.js', status: 'deleted' },
  ]);
  assert.equal(safeDiff.risky, false);

  const riskyDiff = assessChangesRisk([
    { path: '1.js', status: 'deleted' },
    { path: '2.js', status: 'deleted' },
    { path: '3.js', status: 'deleted' },
  ]);
  assert.equal(riskyDiff.risky, true);

  assert.equal(isQuotaOrRateLimitError(new Error('You hit the 5-hour usage limit')), true);
  assert.equal(isQuotaOrRateLimitError(new Error('SyntaxError in file')), false);
});

test('Pipeline pauses on Smart Gate, resumes when approved, and completes run', async () => {
  const tmpWorkspace = await fs.mkdtemp(path.join(os.tmpdir(), 'mao-pipe-'));
  const store = createStore(':memory:');
  const smartGate = createSmartGate({ store });

  try {
    await fs.writeFile(path.join(tmpWorkspace, 'hello.js'), 'export const x = 1;\n', 'utf8');
    const run = store.enqueueRun({ workspace: 'proj', task: 'Add y export and verify' });
    store.claimNextQueuedRun();

    // Auto-approve whenever Smart Gate fires
    let gateTriggered = false;
    smartGate.bus.on('approval_created', (ap) => {
      gateTriggered = true;
      setTimeout(() => smartGate.decide(ap.id, 'approved', 'telegram'), 30);
    });

    const mockAgents = {
      preset: 'hybrid',
      models: { orchestrator: 'opus', coder: 'opus', debugger: 'sonnet', gemini: 'gemini', agy: 'default' },
      decompose: async () => ({
        provider: 'claude:opus',
        usage: { inputTokens: 10, outputTokens: 10 },
        data: {
          goal: 'Export y = 2',
          requirements: ['Add y = 2'],
          constraints: [],
          acceptanceCriteria: ['check.mjs exits 0'],
        },
      }),
      plan: async () => ({
        provider: 'gemini:pro',
        usage: { inputTokens: 10, outputTokens: 10 },
        data: {
          summary: 'Update hello.js and run check',
          steps: [{ id: '1', description: 'Write check.mjs and update hello.js', files: ['hello.js', 'check.mjs'] }],
          // Includes an extra command outside default allowlist (`node --version`) to trigger Smart Gate!
          verifyCommands: ['node check.mjs', 'node --version'],
          acceptanceCriteria: ['Passes check.mjs'],
          risks: [],
        },
      }),
      code: async ({ workspaceDir }) => {
        await fs.writeFile(path.join(workspaceDir, 'hello.js'), 'export const x = 1;\nexport const y = 2;\n', 'utf8');
        await fs.writeFile(
          path.join(workspaceDir, 'check.mjs'),
          "import { y } from './hello.js'; if (y !== 2) process.exit(1);\n",
          'utf8',
        );
        return { provider: 'agy:default', text: 'Done', usage: { inputTokens: 20, outputTokens: 15 } };
      },
      debug: async () => ({ provider: 'agy:default', text: 'Debug', usage: { inputTokens: 0, outputTokens: 0 } }),
      review: async () => ({
        provider: 'gemini:pro',
        usage: { inputTokens: 15, outputTokens: 10 },
        data: { approved: true, summary: 'Clean implementation', issues: [] },
      }),
      decide: async () => ({
        provider: 'claude:opus',
        usage: { inputTokens: 5, outputTokens: 5 },
        data: { action: 'stop', reason: 'done', instructions: '' },
      }),
    };

    const events = [];
    const result = await runPipeline({
      runId: run.id,
      task: run.task,
      workspaceDir: tmpWorkspace,
      agents: mockAgents,
      limits: { maxDebugRounds: 2, maxReviewRounds: 1, maxAutoDeleteFiles: 3, commandTimeoutMs: 15000 },
      smartGate,
      emit: (e) => events.push(e),
    });

    assert.equal(gateTriggered, true, 'Smart Gate should have paused for non-allowlisted command');
    assert.equal(result.status, 'approved');
    assert.equal(result.tests.passed, true);
    assert.equal(result.changes.length, 2);
  } finally {
    store.close();
    await fs.rm(tmpWorkspace, { recursive: true, force: true });
  }
});

test('Control Plane HTTP server enforces auth/host guards and serves API endpoints', async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'mao-root-'));
  await fs.mkdir(path.join(tmpRoot, 'demo-project'));
  const token = 'a'.repeat(40);

  const config = {
    projectRoot: tmpRoot,
    keys: { gemini: '' },
    claude: { bin: 'claude', warn5hTokens: 3_500_000 },
    agy: { bin: 'agy', model: '', effort: 'high' },
    routing: { defaultPreset: 'hybrid', autoFallback: true },
    models: { orchestrator: 'opus', coder: 'opus', debugger: 'sonnet', gemini: 'gemini', agy: 'default' },
    gemini: { thinkingLevel: 'HIGH' },
    limits: {
      maxDebugRounds: 2,
      maxReviewRounds: 1,
      maxAgentTurns: 10,
      maxAutoDeleteFiles: 3,
      agentTimeoutMs: 60000,
      commandTimeoutMs: 15000,
    },
    server: {
      workspaceRoot: tmpRoot,
      uiToken: token,
      port: 0,
      dbPath: ':memory:',
      inboxFilename: 'AI_TASKS.md',
    },
    telegram: { botToken: '', allowedChatIds: [] },
  };

  const app = await startControlPlane(config, {
    claudeAvailable: true,
    agyAvailable: true,
    disableScheduler: true,
    disableTelegram: true,
    disableHealthCheck: true,
  });

  try {
    const base = `http://127.0.0.1:${app.port}`;

    // Unauthorized without Bearer token
    const unauth = await fetch(`${base}/api/status`);
    assert.equal(unauth.status, 401);

    // Authenticated status & workspaces
    const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
    const stRes = await fetch(`${base}/api/status`, { headers });
    assert.equal(stRes.status, 200);
    const st = await stRes.json();
    assert.equal(st.ok, true);
    assert.equal(st.providers.agy.available, true);
    assert.ok(['ok', 'down', 'unavailable', 'unknown'].includes(st.providers.agy.health.status));
    assert.ok(st.providers.claude.health && st.providers.gemini.health);

    const phRes = await fetch(`${base}/api/providers/health`, { headers });
    assert.equal(phRes.status, 200);
    const ph = await phRes.json();
    assert.deepEqual(Object.keys(ph.providers).sort(), ['agy', 'claude', 'gemini']);
    const phUnauth = await fetch(`${base}/api/providers/health`);
    assert.equal(phUnauth.status, 401);

    const wsRes = await fetch(`${base}/api/workspaces`, { headers });
    const ws = await wsRes.json();
    assert.deepEqual(ws.workspaces.map((w) => w.name), ['demo-project']);

    // Create & delete schedule
    const scRes = await fetch(`${base}/api/schedules`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        name: 'Nightly Check',
        workspace: 'demo-project',
        cronExpr: '@daily',
        task: 'Run tests and fix warnings',
      }),
    });
    assert.equal(scRes.status, 201);
    const sc = await scRes.json();
    assert.ok(sc.id);

    const delRes = await fetch(`${base}/api/schedules/${sc.id}`, { method: 'DELETE', headers });
    assert.equal(delRes.status, 200);

    // Workspaces API: create in root, attach external directory, scan parent, delete custom
    const createWsRes = await fetch(`${base}/api/workspaces`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ name: 'fresh-app', path: '' }),
    });
    assert.equal(createWsRes.status, 201);
    const createdWsBody = await createWsRes.json();
    assert.ok(createdWsBody.workspaces.some((w) => w.name === 'fresh-app'));

    const externalRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'mao-ext-'));
    const extProj = path.join(externalRoot, 'external-proj');
    await fs.mkdir(extProj);
    try {
      const scanRes = await fetch(`${base}/api/workspaces`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ path: externalRoot, scanSubfolders: true }),
      });
      assert.equal(scanRes.status, 201);
      const scanBody = await scanRes.json();
      assert.equal(scanBody.count, 1);
      assert.ok(scanBody.workspaces.some((w) => w.name === 'external-proj' && w.source === 'custom'));

      const rmWsRes = await fetch(`${base}/api/workspaces/external-proj`, { method: 'DELETE', headers });
      assert.equal(rmWsRes.status, 200);
    } finally {
      await fs.rm(externalRoot, { recursive: true, force: true });
    }

    // Settings API: GET, PUT custom per-role protocol/model/effort, POST reset
    const getSetRes = await fetch(`${base}/api/settings`, { headers });
    assert.equal(getSetRes.status, 200);
    const getSetBody = await getSetRes.json();
    assert.ok(getSetBody.runtimeConfig.roles.coder);

    const putSetRes = await fetch(`${base}/api/settings`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({
        runtimeConfig: {
          preset: 'custom',
          autoFallback: true,
          roles: {
            orchestrator: { provider: 'claude', model: 'opus', effort: 'max' },
            planner: { provider: 'gemini', model: 'gemini-2.5-pro', effort: 'high' },
            coder: { provider: 'agy', model: 'pro', effort: 'xhigh' },
            debugger: { provider: 'claude', model: 'sonnet', effort: 'medium' },
            reviewer: { provider: 'agy', model: 'default', effort: 'low' },
          },
        },
      }),
    });
    assert.equal(putSetRes.status, 200);
    const putSetBody = await putSetRes.json();
    assert.equal(putSetBody.runtimeConfig.roles.coder.provider, 'agy');
    assert.equal(putSetBody.runtimeConfig.roles.coder.effort, 'xhigh');
    assert.equal(putSetBody.runtimeConfig.roles.orchestrator.effort, 'max');

    const resetSetRes = await fetch(`${base}/api/settings/reset`, { method: 'POST', headers });
    assert.equal(resetSetRes.status, 200);

    // v1.1 Workspace Autopilot details & persistent memory API
    const addMemRes = await fetch(`${base}/api/workspaces/demo-project/memory`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ lesson: 'Always use built-in node:sqlite instead of native addons' }),
    });
    assert.equal(addMemRes.status, 201);
    const addMemBody = await addMemRes.json();
    assert.equal(addMemBody.memory.length, 1);

    const detRes = await fetch(`${base}/api/workspaces/demo-project/details`, { headers });
    assert.equal(detRes.status, 200);
    const detBody = await detRes.json();
    assert.equal(detBody.memory.length, 1);

    const delMemRes = await fetch(
      `${base}/api/workspaces/demo-project/memory/${encodeURIComponent(addMemBody.item.id)}`,
      { method: 'DELETE', headers },
    );
    assert.equal(delMemRes.status, 200);
  } finally {
    await app.close();
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});

test('v1.1 Auto-Stack Detector, Inbox modifier parser, Workspace Allowlist, and Trusted Autopilot mode', async () => {
  const tmpWs = await fs.mkdtemp(path.join(os.tmpdir(), 'mao-stack-'));
  const store = createStore(':memory:');
  const smartGate = createSmartGate({ store });

  try {
    await fs.writeFile(
      path.join(tmpWs, 'package.json'),
      JSON.stringify({ name: 'demo', scripts: { test: 'node -e "process.exit(0)"', typecheck: 'tsc --noEmit' } }),
      'utf8',
    );
    await fs.writeFile(path.join(tmpWs, 'tsconfig.json'), '{}', 'utf8');
    await fs.writeFile(path.join(tmpWs, 'pyproject.toml'), '[tool.pytest]\n', 'utf8');

    const stack = await detectWorkspaceStack(tmpWs);
    assert.ok(stack.stacks.includes('node'));
    assert.ok(stack.stacks.includes('typescript'));
    assert.ok(stack.stacks.includes('python'));
    assert.ok(stack.autoAllowedCommands.includes('npm run typecheck'));
    assert.ok(stack.autoAllowedCommands.includes('pytest'));

    const parsedLine = parseInboxTaskLine('[--branch --overnight --max after:prev] Ship OAuth refresh rotation');
    assert.equal(parsedLine.gitBranch, true);
    assert.equal(parsedLine.autopilotMode, 'overnight');
    assert.equal(parsedLine.thinkingLevel, 'max');
    assert.equal(parsedLine.afterPrev, true);
    assert.equal(parsedLine.prompt, 'Ship OAuth refresh rotation');

    // Remember-for-workspace persists Smart Gate approval rule
    const r0 = store.enqueueRun({ workspace: 'stack-ws', task: 'Verify allowlist' });
    const ap = store.createApproval({
      runId: r0.id,
      kind: 'risky_command',
      title: 'Approve node --version',
      details: { workspaceName: 'stack-ws', commands: ['node --version'] },
    });
    smartGate.decide(ap.id, 'approved', 'telegram', { rememberForWorkspace: true });
    assert.equal(store.isCommandAllowedForWorkspace('stack-ws', 'node --version'), true);

    // Trusted Autopilot mode runs gated safe commands without pausing while blocking destructive commands
    let gateCount = 0;
    smartGate.bus.on('approval_created', () => {
      gateCount += 1;
    });

    const mockAgents = {
      preset: 'hybrid',
      models: {},
      decompose: async () => ({
        provider: 'claude:opus',
        usage: {},
        data: { goal: 'Trusted check', requirements: ['ok'], constraints: [], acceptanceCriteria: ['ok'] },
      }),
      plan: async () => ({
        provider: 'agy:default',
        usage: {},
        data: {
          summary: 'Run safe extra command + blocked destructive command',
          steps: [{ id: '1', description: 'Add out.js', files: ['out.js'] }],
          verifyCommands: ['node -v', 'rm -rf /'],
          acceptanceCriteria: ['node -v passes and rm -rf / is blocked'],
          risks: [],
        },
      }),
      code: async ({ workspaceDir }) => {
        await fs.writeFile(path.join(workspaceDir, 'out.js'), 'export const ok = true;\n', 'utf8');
        return { provider: 'claude:opus', text: 'ok', usage: {} };
      },
      debug: async () => ({ provider: 'claude:sonnet', text: '', usage: {} }),
      review: async () => ({
        provider: 'agy:default',
        usage: {},
        data: { approved: true, summary: 'Looks good', issues: [] },
      }),
      decide: async () => ({
        provider: 'claude:opus',
        usage: {},
        data: { action: 'stop', reason: 'done', instructions: '' },
      }),
    };

    const res = await runPipeline({
      runId: r0.id,
      task: 'Trusted run',
      workspaceDir: tmpWs,
      agents: mockAgents,
      limits: { maxDebugRounds: 1, maxReviewRounds: 0, maxAutoDeleteFiles: 3, commandTimeoutMs: 10000 },
      smartGate,
      options: { autopilotMode: 'trusted', workspaceName: 'stack-ws', store },
      emit: () => {},
    });

    assert.equal(gateCount, 0, 'Trusted Autopilot must not pause on gated safe commands');
    assert.equal(res.status, 'approved');
    assert.equal(res.tests.passed, true);
    assert.deepEqual(res.tests.results.map((x) => x.command), ['node -v']);
  } finally {
    store.close();
    await fs.rm(tmpWs, { recursive: true, force: true });
  }
});

test('v1.1 Auto-Rollback + Patch preservation on failure, and Git Worktree isolation + 1-tap Merge', async () => {
  // Part A: Non-git workspace auto-rolls back dirty changes on rejection while preserving unified patchDiff
  const nonGitDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mao-rb-'));
  try {
    await fs.writeFile(path.join(nonGitDir, 'app.js'), 'export const v = 1;\n', 'utf8');

    const rejectAgents = {
      preset: 'hybrid',
      models: {},
      decompose: async () => ({
        provider: 'claude:opus',
        usage: {},
        data: { goal: 'Bad edit', requirements: ['edit'], constraints: [], acceptanceCriteria: ['pass'] },
      }),
      plan: async () => ({
        provider: 'agy:default',
        usage: {},
        data: {
          summary: 'Modify app.js and create temp.js',
          steps: [{ id: '1', description: 'Dirty edits', files: ['app.js', 'temp.js'] }],
          verifyCommands: [],
          acceptanceCriteria: ['none'],
          risks: [],
        },
      }),
      code: async ({ workspaceDir }) => {
        await fs.writeFile(path.join(workspaceDir, 'app.js'), 'export const v = 999; // broken\n', 'utf8');
        await fs.writeFile(path.join(workspaceDir, 'temp.js'), 'export const leftover = true;\n', 'utf8');
        return { provider: 'claude:opus', text: 'dirty', usage: {} };
      },
      debug: async () => ({ provider: 'claude:sonnet', text: '', usage: {} }),
      review: async () => ({
        provider: 'agy:default',
        usage: {},
        data: {
          approved: false,
          summary: 'Critical regression',
          issues: [{ severity: 'critical', file: 'app.js', description: 'Broken value', suggestion: 'Revert' }],
        },
      }),
      decide: async () => ({
        provider: 'claude:opus',
        usage: {},
        data: { action: 'stop', reason: 'Unrecoverable', instructions: '' },
      }),
    };

    const failedRes = await runPipeline({
      runId: 'rb-run-12345678',
      task: 'Try bad edit',
      workspaceDir: nonGitDir,
      agents: rejectAgents,
      limits: { maxDebugRounds: 0, maxReviewRounds: 1, maxAutoDeleteFiles: 3, commandTimeoutMs: 10000 },
      emit: () => {},
    });

    assert.equal(failedRes.status, 'stopped');
    assert.equal(failedRes.git.rolledBack, true);
    assert.ok(failedRes.patchDiff.includes('+export const v = 999; // broken'), 'Unified patch must preserve changes');
    const restoredApp = await fs.readFile(path.join(nonGitDir, 'app.js'), 'utf8');
    assert.equal(restoredApp, 'export const v = 1;\n', 'app.js must be restored to exact baseline');
    await assert.rejects(() => fs.stat(path.join(nonGitDir, 'temp.js')), 'Newly created temp.js must be removed');
  } finally {
    await fs.rm(nonGitDir, { recursive: true, force: true });
  }

  // Part B: Real Git repo runs inside isolated Worktree without mutating main tree until 1-tap mergeBranchIntoMain
  const gitRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'mao-wt-repo-'));
  const wtHolder = await fs.mkdtemp(path.join(os.tmpdir(), 'mao-wt-dir-'));
  try {
    const git = (...args) => {
      const r = spawnSync('git', args, { cwd: gitRoot, encoding: 'utf8' });
      assert.equal(r.status, 0, `git ${args.join(' ')} failed: ${r.stderr}`);
      return r.stdout.trim();
    };
    git('init', '-b', 'main');
    git('config', 'user.email', 'autopilot@test.local');
    git('config', 'user.name', 'Autopilot Test');
    await fs.writeFile(path.join(gitRoot, '.gitignore'), 'node_modules/\n', 'utf8');
    await fs.writeFile(path.join(gitRoot, 'index.js'), 'export const greet = () => "hi";\n', 'utf8');
    // Create a real node_modules sentinel to prove worktree junction cleanup never deletes parent node_modules!
    await fs.mkdir(path.join(gitRoot, 'node_modules', 'dummy-pkg'), { recursive: true });
    await fs.writeFile(path.join(gitRoot, 'node_modules', 'dummy-pkg', 'index.js'), 'module.exports = 42;\n', 'utf8');
    git('add', '-A');
    git('commit', '-m', 'initial commit');

    const wtAgents = {
      preset: 'hybrid',
      models: {},
      decompose: async () => ({
        provider: 'claude:opus',
        usage: {},
        data: { goal: 'Add feature in worktree', requirements: ['add feature.js'], constraints: [], acceptanceCriteria: ['ok'] },
      }),
      plan: async () => ({
        provider: 'agy:default',
        usage: {},
        data: {
          summary: 'Create feature.js inside isolated worktree',
          steps: [{ id: '1', description: 'Write feature.js', files: ['feature.js'] }],
          verifyCommands: [],
          acceptanceCriteria: ['feature.js committed on ai/* branch'],
          risks: [],
        },
      }),
      code: async ({ workspaceDir }) => {
        assert.notEqual(path.resolve(workspaceDir), path.resolve(gitRoot), 'Coder must run in isolated worktree, not main repo');
        await fs.writeFile(path.join(workspaceDir, 'feature.js'), 'export const feature = "v1.1";\n', 'utf8');
        return { provider: 'claude:opus', text: 'done', usage: {} };
      },
      debug: async () => ({ provider: 'claude:sonnet', text: '', usage: {} }),
      review: async () => ({
        provider: 'agy:default',
        usage: {},
        data: { approved: true, summary: 'Ship it', issues: [] },
      }),
      decide: async () => ({
        provider: 'claude:opus',
        usage: {},
        data: { action: 'stop', reason: 'done', instructions: '' },
      }),
    };

    const wtRes = await runPipeline({
      runId: 'deadbeef-1111-2222-3333-444455556666',
      task: 'Add isolated feature',
      workspaceDir: gitRoot,
      agents: wtAgents,
      limits: { maxDebugRounds: 0, maxReviewRounds: 0, maxAutoDeleteFiles: 3, commandTimeoutMs: 10000 },
      options: {
        autopilotMode: 'trusted',
        gitBranch: true,
        useWorktree: true,
        worktreesRoot: wtHolder,
      },
      emit: () => {},
    });

    assert.equal(wtRes.status, 'approved');
    assert.ok(wtRes.branchName?.startsWith('ai/'), `Expected ai/* branch, got ${wtRes.branchName}`);
    assert.equal(wtRes.git.worktree, true);
    assert.equal(wtRes.git.committed, true);

    // Main working tree is still untouched on `main` AND parent node_modules sentinel is 100% intact!
    assert.equal(git('rev-parse', '--abbrev-ref', 'HEAD'), 'main');
    await assert.rejects(() => fs.stat(path.join(gitRoot, 'feature.js')), 'feature.js must not exist on main before merge');
    const sentinel = await fs.readFile(path.join(gitRoot, 'node_modules', 'dummy-pkg', 'index.js'), 'utf8');
    assert.equal(sentinel, 'module.exports = 42;\n', 'Parent node_modules must never be touched by worktree cleanup');

    // 1-tap Merge brings feature.js cleanly onto `main`
    const mergeOut = await mergeBranchIntoMain(gitRoot, wtRes.branchName);
    assert.equal(mergeOut.merged, true);
    assert.equal(mergeOut.targetBranch, 'main');
    const mergedFeature = await fs.readFile(path.join(gitRoot, 'feature.js'), 'utf8');
    assert.equal(mergedFeature.replace(/\r\n/g, '\n'), 'export const feature = "v1.1";\n');
  } finally {
    await fs.rm(wtHolder, { recursive: true, force: true });
    await fs.rm(gitRoot, { recursive: true, force: true });
  }
});

test('v1.1 DAG task dependencies, Quota Sleep & Auto-Wake, and Busy-Workspace concurrency guard', () => {
  const store = createStore(':memory:');
  try {
    const step1 = store.enqueueRun({ workspace: 'ws-a', task: 'Epic Step 1', autopilotMode: 'trusted' });
    const step2 = store.enqueueRun({
      workspace: 'ws-a',
      task: 'Epic Step 2',
      autopilotMode: 'trusted',
      dependsOnRunId: step1.id,
    });
    const parallelWsB = store.enqueueRun({ workspace: 'ws-b', task: 'Independent Project B' });

    // Claiming while ws-a is free picks step1 (step2 is blocked on step1)
    const c1 = store.claimNextQueuedRun([]);
    assert.equal(c1.id, step1.id);

    // While ws-a is busy, claiming next skips step2 and picks parallelWsB!
    const c2 = store.claimNextQueuedRun(['ws-a']);
    assert.equal(c2.id, parallelWsB.id);

    // Even when ws-a is not busy, step2 cannot be claimed until step1 is 'done' & approved
    assert.equal(store.claimNextQueuedRun([]), null);

    // Park parallelWsB into `sleeping_quota` with a past wakeAt timestamp and verify wakeDueSleepingRuns
    const pastIso = new Date(Date.now() - 5000).toISOString();
    store.updateRun(parallelWsB.id, { status: 'sleeping_quota', stage: 'QUEUED', wakeAt: pastIso });
    const woken = store.wakeDueSleepingRuns(new Date().toISOString());
    assert.equal(woken.length, 1);
    assert.equal(woken[0].id, parallelWsB.id);
    assert.equal(woken[0].status, 'queued');
    assert.ok(woken[0].priority >= 50);

    // Complete step1 as approved -> step2 now unlocks!
    store.updateRun(step1.id, {
      status: 'done',
      stage: 'DONE',
      finishedAt: new Date().toISOString(),
      result: { status: 'approved' },
    });
    // Claim woken parallelWsB (higher priority 50), then step2!
    const c3 = store.claimNextQueuedRun([]);
    assert.equal(c3.id, parallelWsB.id);
    const c4 = store.claimNextQueuedRun(['ws-b']);
    assert.equal(c4.id, step2.id);

    // Cascade cancellation when a dependency fails
    const badParent = store.enqueueRun({ workspace: 'ws-c', task: 'Parent that fails' });
    const childDep = store.enqueueRun({ workspace: 'ws-c', task: 'Child dependent', dependsOnRunId: badParent.id });
    store.updateRun(badParent.id, { status: 'failed', stage: 'DONE', error: 'Boom' });
    const cascaded = store.cascadeFailedDependencies();
    assert.equal(cascaded.length, 1);
    assert.equal(cascaded[0].id, childDep.id);
    assert.equal(store.getRun(childDep.id).status, 'cancelled');
  } finally {
    store.close();
  }
});

test('v1.2 Dynamic Custom Agent Roles, Toggleable Core Roles, Live Model Catalog, and AGY Usage Quota Parser', async () => {
  // 1. Verify `agy usage --json` group & bucket normalization
  const parsedQuota = normalizeAgyUsage({
    available: true,
    data: {
      command: {
        name: 'usage',
        data: {
          groups: [
            {
              name: 'Gemini Models',
              description: 'Gemini 4 Carbon / Neon',
              buckets: [
                { id: 'gemini-5h', name: 'Five Hour Limit Remaining', window: '5h', remaining_fraction: 0.546, reset_time: '2026-12-07T09:45:02Z' },
                { id: 'gemini-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: 0.491, reset_time: '2026-12-12T23:51:13Z' },
              ],
            },
            {
              name: 'Claude and GPT models',
              description: 'Claude Opus 5.5 / Sonnet 5.5',
              buckets: [
                { id: '3p-5h', name: 'Five Hour Limit Remaining', window: '5h', remaining_fraction: 0, reset_time: '2026-12-07T07:02:53Z' },
              ],
            },
          ],
        },
      },
    },
  });
  assert.equal(parsedQuota.available, true);
  assert.equal(parsedQuota.groups.length, 2);
  assert.equal(parsedQuota.groups[0].buckets[0].remainingPct, 55);
  assert.equal(parsedQuota.groups[0].buckets[0].exhausted, false);
  assert.equal(parsedQuota.groups[1].buckets[0].remainingPct, 0);
  assert.equal(parsedQuota.groups[1].buckets[0].exhausted, true);

  // 2. Verify live Model Catalog caching & discovery
  const store = createStore(':memory:');
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mao-v12-'));
  try {
    const catalogSvc = createModelCatalog({
      config: { agy: { bin: 'agy' }, keys: { gemini: '' } },
      store,
      agyAvailable: true,
      fetchAgyModelsFn: async () => ({
        available: true,
        models: [
          { id: 'gemini-4-carbon-high', label: 'Gemini 4 Carbon (High)' },
          { id: 'claude-opus-5-5-high', label: 'Claude Opus 5.5 (High)' },
        ],
      }),
    });
    const cat = await catalogSvc.getCatalog(true);
    assert.equal(cat.sources.agy, 'live_cli (agy models)');
    assert.equal(cat.agy[0].id, 'default');
    assert.equal(cat.agy[1].id, 'gemini-4-carbon-high');
    assert.ok(cat.claude.some((m) => m.id === 'opus'));

    // 3. Verify Custom Specialist Roles CRUD + HTTP endpoints (/api/roles & /api/models)
    const token = 'b'.repeat(40);
    const app = await startControlPlane(
      {
        projectRoot: tmpDir,
        keys: { gemini: '' },
        claude: { bin: 'claude', warn5hTokens: 3_500_000 },
        agy: { bin: 'agy', model: '', effort: 'high' },
        routing: { defaultPreset: 'hybrid', defaultAutopilotMode: 'trusted', autoFallback: true },
        models: { orchestrator: 'opus', coder: 'opus', debugger: 'sonnet', gemini: 'gemini-2.5-pro', agy: 'default' },
        gemini: { thinkingLevel: 'HIGH' },
        limits: {
          maxConcurrentRuns: 2,
          maxDebugRounds: 1,
          maxReviewRounds: 1,
          maxAgentTurns: 10,
          maxAutoDeleteFiles: 3,
          agentTimeoutMs: 30000,
          stallTimeoutMs: 30000,
          commandTimeoutMs: 10000,
        },
        server: { workspaceRoot: tmpDir, uiToken: token, port: 0, dbPath: ':memory:', inboxFilename: 'AI_TASKS.md' },
        telegram: { botToken: '', allowedChatIds: [] },
      },
      { claudeAvailable: true, agyAvailable: true, disableScheduler: true, disableTelegram: true, disableHealthCheck: true, modelCatalog: catalogSvc },
    );

    try {
      const base = `http://127.0.0.1:${app.port}`;
      const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };

      const modRes = await fetch(`${base}/api/models`, { headers });
      assert.equal(modRes.status, 200);
      const modBody = await modRes.json();
      assert.ok(modBody.agy.some((m) => m.id === 'claude-opus-5-5-high'));

      const createRoleRes = await fetch(`${base}/api/roles`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          label: 'Security Auditor',
          description: 'Checks OWASP Top 10',
          phase: 'reviewer',
          mode: 'readonly',
          provider: 'agy',
          model: 'gemini-4-carbon-high',
          effort: 'high',
          systemPrompt: 'Audit security.',
        }),
      });
      assert.equal(createRoleRes.status, 201);
      const createdBody = await createRoleRes.json();
      const roleId = createdBody.role.id;
      assert.equal(createdBody.customRoles.length, 1);

      const updRoleRes = await fetch(`${base}/api/roles/${roleId}`, {
        method: 'PUT',
        headers,
        body: JSON.stringify({ enabled: false }),
      });
      assert.equal(updRoleRes.status, 200);
      assert.equal((await updRoleRes.json()).role.enabled, false);

      const delRoleRes = await fetch(`${base}/api/roles/${roleId}`, { method: 'DELETE', headers });
      assert.equal(delRoleRes.status, 200);
      assert.equal((await delRoleRes.json()).customRoles.length, 0);
    } finally {
      await app.close();
    }

    // 4. Verify Pipeline skips disabled Orchestrator/Planner AND runs enabled Custom Specialist Agents (`post_code` + `reviewer`)
    const qaWriter = store.createCustomRole({
      label: 'QA Unit Test Writer',
      phase: 'post_code',
      mode: 'coding',
      provider: 'claude',
      model: 'sonnet',
      effort: 'high',
      systemPrompt: 'Write unit tests.',
    });
    const secAuditor = store.createCustomRole({
      label: 'Security Auditor',
      phase: 'reviewer',
      mode: 'readonly',
      provider: 'agy',
      model: 'default',
      effort: 'high',
      systemPrompt: 'Audit security.',
    });

    let decomposeCalled = false;
    let planCalled = false;
    const specialistCalls = [];

    const fastAgents = {
      preset: 'custom',
      models: {},
      isRoleEnabled: (key) => !['orchestrator', 'planner', 'reviewer'].includes(key),
      decompose: async () => {
        decomposeCalled = true;
        throw new Error('Orchestrator should have been skipped');
      },
      plan: async () => {
        planCalled = true;
        throw new Error('Planner should have been skipped');
      },
      code: async ({ workspaceDir }) => {
        await fs.writeFile(path.join(workspaceDir, 'math.js'), 'export const add = (a, b) => a + b;\n', 'utf8');
        return { provider: 'claude:opus', text: 'coded', usage: { inputTokens: 10, outputTokens: 10 } };
      },
      debug: async () => ({ provider: 'claude:sonnet', text: '', usage: {} }),
      review: async () => {
        throw new Error('Default reviewer should have been skipped');
      },
      decide: async () => ({ provider: 'claude:opus', usage: {}, data: { action: 'stop', reason: 'done', instructions: '' } }),
      runCustomSpecialist: async ({ customRole, workspaceDir }) => {
        specialistCalls.push(customRole.label);
        if (customRole.id === qaWriter.id) {
          await fs.writeFile(path.join(workspaceDir, 'math.test.js'), '// added by QA specialist\n', 'utf8');
          return { provider: 'claude:sonnet', text: 'added test', usage: { inputTokens: 5, outputTokens: 5 } };
        }
        if (customRole.id === secAuditor.id) {
          return {
            provider: 'agy:default',
            usage: { inputTokens: 8, outputTokens: 4 },
            data: { approved: true, summary: 'Zero security issues', issues: [] },
          };
        }
        throw new Error('Unexpected specialist');
      },
    };

    const pipeOut = await runPipeline({
      runId: 'v12-pipe-run',
      task: 'Add math helper with fast skipped roles + custom specialists',
      workspaceDir: tmpDir,
      agents: fastAgents,
      limits: { maxDebugRounds: 0, maxReviewRounds: 0, maxAutoDeleteFiles: 3, commandTimeoutMs: 10000 },
      options: { store },
      emit: () => {},
    });

    assert.equal(decomposeCalled, false, 'Disabled orchestrator must be skipped');
    assert.equal(planCalled, false, 'Disabled planner must be skipped');
    assert.deepEqual(specialistCalls, ['QA Unit Test Writer', 'Security Auditor']);
    assert.equal(pipeOut.status, 'approved');
    assert.equal(pipeOut.changes.length, 2, 'Both coder and post_code QA specialist files must be recorded');
    assert.ok(pipeOut.review.summary.includes('[Security Auditor] Zero security issues'));
  } finally {
    store.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('v1.2.1 Native Antigravity stream-json envelope parser handles step_update and nested result', () => {
  const chunks = [];
  const events = [];
  const onEvent = (e) => events.push(e);

  assert.equal(
    parseAgyStreamLine(
      JSON.stringify({ event: 'init', conversation_id: 'abc', init: { model: 'gemini-4-hydrogen-low' } }),
      { onEvent, streamedTextChunks: chunks },
    ),
    null,
  );

  assert.equal(
    parseAgyStreamLine(
      JSON.stringify({
        event: 'step_update',
        step_update: { step_index: 1, state: 'ACTIVE', step_type: 'agent_response', text_delta: '{"ok":' },
      }),
      { onEvent, streamedTextChunks: chunks },
    ),
    null,
  );

  assert.equal(
    parseAgyStreamLine(
      JSON.stringify({
        event: 'step_update',
        step_update: { step_index: 1, state: 'DONE', step_type: 'agent_response', text_delta: 'true}\n' },
      }),
      { onEvent, streamedTextChunks: chunks },
    ),
    null,
  );

  const finalResult = parseAgyStreamLine(
    JSON.stringify({
      event: 'result',
      result: {
        conversation_id: 'abc',
        status: 'SUCCESS',
        response: '{"ok":true}\n',
        num_turns: 1,
        usage: { input_tokens: 100, output_tokens: 12, thinking_tokens: 8, cache_read_tokens: 20 },
      },
    }),
    { onEvent, streamedTextChunks: chunks },
  );

  assert.ok(finalResult);
  assert.equal(finalResult.status, 'SUCCESS');
  assert.equal(finalResult.response.trim(), '{"ok":true}');
  assert.equal(chunks.join('').trim(), '{"ok":true}');
  assert.equal(events.length, 1);
  assert.equal(events[0].kind, 'text');
});

test('agy invocation: --print= single token, stream-json stdin NDJSON, native parser', () => {
  const args = buildAgyArgs({ readOnly: true, sandbox: true, model: 'm', effort: 'high' });
  assert.equal(args[0], '--print=');
  assert.ok(!args.includes('--print'));
  assert.ok(!args.includes('text'));
  assert.equal(args[args.indexOf('--input-format') + 1], 'stream-json');
  assert.equal(args[args.indexOf('--mode') + 1], 'plan');
  assert.ok(args.includes('--sandbox'));
  assert.equal(buildAgyArgs({ readOnly: false })[buildAgyArgs({ readOnly: false }).indexOf('--mode') + 1], 'accept-edits');

  const line = buildAgyStdin('hi "x"\nline2', 'sys');
  assert.ok(line.endsWith('\n'));
  assert.equal(line.slice(0, -1).includes('\n'), false);
  assert.deepEqual(JSON.parse(line), { event: 'user', message: { content: 'sys\n\n---\n\nhi "x"\nline2' } });
  const big = buildAgyStdin('a'.repeat(200_000));
  assert.equal(big.trim().split('\n').length, 1);

  const chunks = [];
  assert.doesNotThrow(() => parseAgyLine('warning: ignoring unsupported stream input message event', { streamedTextChunks: chunks }));
  assert.doesNotThrow(() => parseAgyLine('AGY_ERROR: {"short_error":"x"}', { streamedTextChunks: chunks }));
  const ok = parseAgyLine('{"event":"result","result":{"status":"SUCCESS","response":"OK\\n","usage":{"input_tokens":1}}}', {
    streamedTextChunks: chunks,
  });
  assert.equal(ok.status, 'SUCCESS');
  const quota = parseAgyLine(
    '{"event":"result","result":{"status":"ERROR","error":"Individual quota reached. Resets in 1m34s."}}',
    { streamedTextChunks: chunks },
  );
  assert.equal(quota.status, 'ERROR');
  assert.equal(isQuotaOrRateLimitError(new Error(quota.error)), true);
});

test('Smart Gate allows only strictly read-only commands', () => {
  const allowed = [
    'grep -n foo src/a.js',
    'ls -la src',
    'test ! -e dist/x',
    'sha256sum dist/a.bin',
    'ffprobe -v error -show_entries format=duration -of csv=p=0 clip.mp4',
    'grep -niE "a|b" src/a.js',
  ];
  for (const cmd of allowed) assert.equal(classifyExtraCommand(cmd).policy, 'allow', cmd);

  const nonRec = classifyExtraCommand('grep -n foo src/a.js');
  assert.deepEqual(nonRec.args, ['-n', '-e', 'foo', 'src/a.js']);
  assert.notEqual(classifyExtraCommand('grep -rn foo src').policy, 'allow');
  assert.notEqual(classifyExtraCommand('grep -rniE "a|b" src').policy, 'allow');

  const denied = [
    'grep foo a; rm -rf x',
    'ls && whoami',
    'grep foo a | sh',
    'grep foo a > out',
    'ls $(whoami)',
    'ls `id`',
    'grep -f /etc/passwd x',
    'grep foo ../secret',
    'grep foo /etc/passwd',
    'grep foo C:Windows',
    'cat ~/.ssh/id_rsa',
    'ffprobe -i http://evil/x',
    'ffprobe -f lavfi -i x',
    'ffprobe -i pipe:0',
    'sha256sum -c list.txt',
    'test -e a -o -e b',
    'find . -delete',
    'grep foo .env',
    'node -e "require(\'fs\').rmSync(\'x\')"',
    'node -e "console.log(1)"',
    'ls\nrm -rf x',
  ];
  for (const cmd of denied) assert.notEqual(classifyExtraCommand(cmd).policy, 'allow', cmd);
  assert.equal(classifyExtraCommand('node -e "console.log(1)"').policy, 'block');
  assert.equal(classifyExtraCommand('rm -rf /').policy, 'block');
  assert.equal(classifyExtraCommand('npm install && whoami').policy, 'block');
  assert.equal(classifyExtraCommand('pytest tests/unit').policy, 'ask');
});

test('Provider circuit breaker: classification, cooldown, single event, agent skip', async () => {
  const agyUsage = Object.assign(new Error('Antigravity CLI exited (code 2)'), { code: 'AGY_USAGE_ERROR' });
  assert.equal(classifyProviderError('agy', agyUsage), 'permanent');
  assert.equal(classifyProviderError('agy', new Error('--print took "--input-format" as its prompt')), 'permanent');
  assert.equal(classifyProviderError('gemini', new Error('Gemini (m): 401 ACCESS_TOKEN_TYPE_UNSUPPORTED')), 'permanent');
  assert.equal(classifyProviderError('gemini', new Error('403 forbidden')), 'permanent');
  assert.equal(classifyProviderError('gemini', new Error('429 Too Many Requests')), 'transient');
  assert.equal(classifyProviderError('agy', Object.assign(new Error('stalled'), { code: 'AGENT_STALLED' })), 'transient');
  assert.equal(classifyProviderError('gemini', new Error('503 unavailable')), 'transient');
  assert.equal(classifyProviderError('agy', new Error('Individual quota reached. Resets in 1m')), 'transient');

  let t = 1_000_000;
  const health = createProviderHealth({ cooldownMs: 60_000, now: () => t });
  const downs = [];
  const recovered = [];
  health.bus.on('provider_down', (e) => downs.push(e));
  health.bus.on('provider_recovered', (e) => recovered.push(e));

  assert.equal(health.markFailure('agy', new Error('503 unavailable')), false);
  assert.equal(health.isDown('agy'), false);
  for (let i = 0; i < 5; i++) assert.equal(health.markFailure('agy', agyUsage), true);
  assert.equal(health.isDown('agy'), true);
  assert.equal(downs.length, 1);
  assert.equal(health.snapshot().agy.status, 'down');
  assert.deepEqual(Object.keys(health.snapshot()).sort(), ['agy', 'claude', 'gemini']);

  // createAgents must skip the down provider without spawning it
  const cfg = {
    projectRoot: os.tmpdir(),
    keys: { gemini: '' },
    claude: { bin: 'nonexistent-bin-xyz' },
    agy: { bin: 'nonexistent-bin-xyz', model: '', effort: 'high' },
    routing: { defaultPreset: 'hybrid', autoFallback: true },
    models: { orchestrator: 'opus', coder: 'opus', debugger: 'sonnet', gemini: 'gemini', agy: 'default' },
    gemini: { thinkingLevel: 'HIGH' },
    limits: { maxAgentTurns: 2, agentTimeoutMs: 5000, stallTimeoutMs: 5000 },
  };
  const agents = createAgents(cfg, { claudeAvailable: false, agyAvailable: true, providerHealth: health });
  const events = [];
  await assert.rejects(
    agents.runCustomSpecialist({
      customRole: { label: 'Advisor', phase: 'pre_plan', provider: 'agy', model: 'default', effort: 'high', systemPrompt: 's' },
      spec: {},
      workspaceDir: os.tmpdir(),
      onEvent: (e) => events.push(e),
    }),
    /tạm vô hiệu/,
  );
  assert.ok(!events.some((e) => /Cannot start Antigravity/.test(e.message ?? '')));

  t += 61_000;
  assert.equal(health.isDown('agy'), false);
  health.markOk('agy');
  assert.equal(recovered.length, 1);
});

test('Provider health probes parse help/Gemini responses', () => {
  assert.equal(parseAgyHelpCompat('Usage of agy:\n  --input-format string  text|stream-json'), true);
  assert.equal(parseAgyHelpCompat('Usage of agy:\n  --print string'), false);
  assert.equal(parseGeminiProbeResponse(401, 'ACCESS_TOKEN_TYPE_UNSUPPORTED').status, 'down');
  assert.equal(parseGeminiProbeResponse(401, 'x').permanent, true);
  assert.equal(parseGeminiProbeResponse(200, '{}').status, 'ok');
  const r429 = parseGeminiProbeResponse(429, 'quota');
  assert.equal(r429.status, 'unknown');
  assert.equal(r429.permanent, false);
  assert.equal(parseGeminiProbeResponse(400, 'API_KEY_INVALID').status, 'down');
  assert.equal(parseGeminiProbeResponse(400, 'User location is not supported for the API use.').status, 'unknown');
});

test('ORCH-12 security regressions: grep include override, secret paths, ffprobe protocols, node eval, redaction, R1', async () => {
  // (a) S1: grep --include / --exclude / --exclude-dir overrides and recursive grep must be denied (no guard-arg reliance)
  const grepOverrides = [
    'grep --include=.env* KEY src/a.js',
    'grep --exclude=foo KEY src/a.js',
    'grep -r --include=.env* KEY .',
    'grep -r --include=*env* KEY .',
    'grep -r --include=* KEY sub',
    'grep -r --include=?env* KEY .',
    'grep -rn --exclude-dir=. KEY .',
    'grep -rn --exclude-dir= KEY .',
    'grep -rn --exclude=foo KEY .',
  ];
  for (const cmd of grepOverrides) {
    assert.notEqual(classifyExtraCommand(cmd).policy, 'allow', `Expected grep override denied: ${cmd}`);
  }
  assert.notEqual(classifyExtraCommand('grep -rn foo src').policy, 'allow');
  const nonRec = classifyExtraCommand('grep -n foo src/server.js');
  assert.equal(nonRec.policy, 'allow');
  assert.deepEqual(nonRec.args, ['-n', '-e', 'foo', 'src/server.js']);

  // (b) S2: unsafe/sensitive path payloads must be denied
  const badPaths = [
    'foo/../../x',
    '..\\x',
    './.env',
    'sub/.ENV.local',
    '.env.',
    '\\\\server\\share',
    'C:x',
    'ENV~1',
    'sub/ENV~1',
    '.git/config',
    'data/app.db',
    'logs/daemon.log',
    'id_rsa',
    'id_ed25519',
    'credentials',
    'credentials.json',
    '.npmrc',
    '.netrc',
    'x.pem',
    'server.key',
    'cert.p12',
    'cert.pfx',
    'store.db',
    'store.sqlite',
  ];
  for (const p of badPaths) {
    assert.notEqual(classifyExtraCommand(`grep KEY ${p}`).policy, 'allow', `grep should deny path ${p}`);
    assert.notEqual(classifyExtraCommand(`ls ${p}`).policy, 'allow', `ls should deny path ${p}`);
    assert.notEqual(classifyExtraCommand(`sha256sum ${p}`).policy, 'allow', `sha256sum should deny path ${p}`);
  }
  assert.notEqual(classifyExtraCommand('grep -r KEY logs').policy, 'allow');
  assert.notEqual(classifyExtraCommand('ls .GIT').policy, 'allow');

  // (d) ffprobe dangerous protocols/URIs must be denied
  const badFfprobe = [
    'ffprobe -i file:x',
    'ffprobe -i concat:a|b',
    'ffprobe -i "concat:a|b"',
    'ffprobe -i subfile,,start,0,end,0,,:x',
    'ffprobe -i tcp:1.2.3.4:80',
  ];
  for (const cmd of badFfprobe) {
    assert.notEqual(classifyExtraCommand(cmd).policy, 'allow', `ffprobe should deny: ${cmd}`);
  }

  // (e) node eval/print variants must be hard-blocked (never allow or ask)
  const badNodeEval = [
    'node --eval=1',
    'node --eval="console.log(1)"',
    'node -pe 1',
    'node -p 1',
    'node --print 1',
    'node --print=1',
  ];
  for (const cmd of badNodeEval) {
    const res = classifyExtraCommand(cmd);
    assert.equal(res.policy, 'block', `node eval variant must be blocked: ${cmd}`);
  }

  // (f) provider-health markFailure redacts Anthropic & Gemini keys in snapshot().detail
  const fakeAnthropic = 'sk-ant-api03-FakeSecretTokenValue123456';
  const fakeGemini = 'AIzaSyFakeGoogleSecretKeyValue1234567890';
  const health = createProviderHealth();
  const opened = health.markFailure(
    'gemini',
    new Error(`401 API key not valid: ${fakeAnthropic} and ${fakeGemini}`),
  );
  assert.equal(opened, true);
  const gemSnap = health.snapshot().gemini;
  assert.equal(gemSnap.status, 'down');
  assert.equal(gemSnap.detail.includes(fakeAnthropic), false, 'Anthropic key must be redacted');
  assert.equal(gemSnap.detail.includes(fakeGemini), false, 'Gemini key must be redacted');
  assert.ok(gemSnap.detail.includes('[REDACTED]'));

  // S2 readOnly output redaction in runApprovedCommand
  const tmpRedactDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mao-redact-'));
  const fakeEnvSecret = 'FakeEnvSecretValue_987654321';
  process.env.MAO_TEST_FAKE_SECRET_KEY = fakeEnvSecret;
  try {
    await fs.writeFile(
      path.join(tmpRedactDir, 'sample.txt'),
      `MARKER ${fakeEnvSecret} ${fakeAnthropic} ${fakeGemini}\n`,
      'utf8',
    );
    const wsFs = await createWorkspaceFs(tmpRedactDir);
    const spec = classifyExtraCommand('grep MARKER sample.txt');
    assert.equal(spec.policy, 'allow');
    const out = await runApprovedCommand(spec, { workspaceFs: wsFs, timeoutMs: 10000 });
    assert.equal(out.output.includes(fakeEnvSecret), false, 'Env secret must be redacted from readOnly output');
    assert.equal(out.output.includes(fakeAnthropic), false, 'Anthropic secret must be redacted from readOnly output');
    assert.equal(out.output.includes(fakeGemini), false, 'Gemini secret must be redacted from readOnly output');
  } finally {
    delete process.env.MAO_TEST_FAKE_SECRET_KEY;
    await fs.rm(tmpRedactDir, { recursive: true, force: true });
  }

  // R1: startup Gemini probe HTTP 400 "API key not valid" opens circuit breaker (down)
  const r1Health = createProviderHealth();
  const r1DownEvents = [];
  r1Health.bus.on('provider_down', (ev) => r1DownEvents.push(ev));
  const r1Snap = await runHealthChecks({
    config: { keys: { gemini: 'invalid-dummy-key' }, agy: { bin: 'agy' } },
    claudeAvailable: true,
    claudeVersion: '1.0.0',
    agyAvailable: false,
    health: r1Health,
    fetchImpl: async () => ({
      ok: false,
      status: 400,
      text: async () =>
        JSON.stringify({
          error: { code: 400, message: 'API key not valid. Please pass a valid API key.', status: 'INVALID_ARGUMENT' },
        }),
    }),
  });
  assert.equal(r1Health.isDown('gemini'), true, 'HTTP 400 API key not valid must open Gemini circuit');
  assert.equal(r1Snap.gemini.status, 'down');
  assert.ok(r1Snap.gemini.downUntil > Date.now());
  assert.equal(r1DownEvents.length, 1);
  assert.equal(r1DownEvents[0].provider, 'gemini');
});

test('S3: Pipeline blocks read-only commands targeting junctions escaping workspace (PLAN & TOCTOU)', async (t) => {
  const tmpWs = await fs.mkdtemp(path.join(os.tmpdir(), 'mao-s3-ws-'));
  const tmpOutside = await fs.mkdtemp(path.join(os.tmpdir(), 'mao-s3-out-'));
  const secretMarker = 'OUTSIDE_FAKE_SECRET_MARKER_778899';

  try {
    await fs.writeFile(path.join(tmpOutside, 'secret.txt'), `KEY=${secretMarker}\n`, 'utf8');
    await fs.writeFile(path.join(tmpWs, 'ok.js'), 'export const ok = 1;\n', 'utf8');

    let junctionCreated = false;
    try {
      await fs.symlink(tmpOutside, path.join(tmpWs, 'lnk'), 'junction');
      junctionCreated = true;
    } catch {
      t.skip('Filesystem does not permit creating junctions in temp directory');
      return;
    }

    if (junctionCreated) {
      // 1. Pre-existing junction at PLAN stage must be rejected
      const events1 = [];
      const res1 = await runPipeline({
        runId: 's3-plan-junction',
        task: 'Verify pre-existing junction blocked',
        workspaceDir: tmpWs,
        agents: {
          preset: 'hybrid',
          models: {},
          decompose: async () => ({
            provider: 'claude:opus',
            usage: {},
            data: { goal: 'Check', requirements: ['ok'], constraints: [], acceptanceCriteria: ['ok'] },
          }),
          plan: async () => ({
            provider: 'agy:default',
            usage: {},
            data: {
              summary: 'Attempt reading outside junction',
              steps: [{ id: '1', description: 'noop', files: ['ok.js'] }],
              verifyCommands: ['grep KEY lnk/secret.txt', 'grep -r KEY lnk'],
              acceptanceCriteria: ['blocked'],
              risks: [],
            },
          }),
          code: async () => ({ provider: 'claude:opus', text: 'noop', usage: {} }),
          debug: async () => ({ provider: 'claude:sonnet', text: '', usage: {} }),
          review: async () => ({
            provider: 'agy:default',
            usage: {},
            data: { approved: true, summary: 'ok', issues: [] },
          }),
          decide: async () => ({
            provider: 'claude:opus',
            usage: {},
            data: { action: 'stop', reason: 'done', instructions: '' },
          }),
        },
        limits: { maxDebugRounds: 0, maxReviewRounds: 0, maxAutoDeleteFiles: 3, commandTimeoutMs: 10000 },
        emit: (e) => events1.push(e),
      });

      assert.equal(res1.plan.verifyCommands.length, 0, 'Junction paths must be rejected from plan.verifyCommands');
      assert.equal(JSON.stringify(res1).includes(secretMarker), false);
      assert.equal(JSON.stringify(events1).includes(secretMarker), false);

      // 2. TOCTOU: junction created during CODE stage after PLAN allowed non-existent path
      const events2 = [];
      const res2 = await runPipeline({
        runId: 's3-toctou-junction',
        task: 'Verify TOCTOU junction blocked before execution',
        workspaceDir: tmpWs,
        agents: {
          preset: 'hybrid',
          models: {},
          decompose: async () => ({
            provider: 'claude:opus',
            usage: {},
            data: { goal: 'Check TOCTOU', requirements: ['ok'], constraints: [], acceptanceCriteria: ['ok'] },
          }),
          plan: async () => ({
            provider: 'agy:default',
            usage: {},
            data: {
              summary: 'Path created as junction during CODE',
              steps: [{ id: '1', description: 'create junction', files: [] }],
              verifyCommands: ['grep KEY late_lnk/secret.txt'],
              acceptanceCriteria: ['blocked'],
              risks: [],
            },
          }),
          code: async ({ workspaceDir }) => {
            await fs.symlink(tmpOutside, path.join(workspaceDir, 'late_lnk'), 'junction');
            return { provider: 'claude:opus', text: 'created junction', usage: {} };
          },
          debug: async () => ({ provider: 'claude:sonnet', text: '', usage: {} }),
          review: async () => ({
            provider: 'agy:default',
            usage: {},
            data: { approved: false, summary: 'reject', issues: [] },
          }),
          decide: async () => ({
            provider: 'claude:opus',
            usage: {},
            data: { action: 'stop', reason: 'stop', instructions: '' },
          }),
        },
        limits: { maxDebugRounds: 0, maxReviewRounds: 0, maxAutoDeleteFiles: 3, commandTimeoutMs: 10000 },
        emit: (e) => events2.push(e),
      });

      assert.equal(res2.tests.passed, false, 'TOCTOU junction command must fail verification');
      assert.equal(JSON.stringify(res2).includes(secretMarker), false, 'Outside secret must never be read');
      assert.equal(JSON.stringify(events2).includes(secretMarker), false);
    }
  } finally {
    await fs.rm(tmpWs, { recursive: true, force: true });
    await fs.rm(tmpOutside, { recursive: true, force: true });
  }
});

test('S4: /api/providers/health?refresh=1 and probeAgy deduplicate inflight calls and enforce 15s cache', async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'mao-s4-'));
  const token = 'c'.repeat(40);
  let probeCalls = 0;

  const app = await startControlPlane(
    {
      projectRoot: tmpRoot,
      keys: { gemini: '' },
      claude: { bin: 'claude', warn5hTokens: 3_500_000 },
      agy: { bin: 'agy', model: '', effort: 'high' },
      routing: { defaultPreset: 'hybrid', autoFallback: true },
      models: { orchestrator: 'opus', coder: 'opus', debugger: 'sonnet', gemini: 'gemini', agy: 'default' },
      gemini: { thinkingLevel: 'HIGH' },
      limits: {
        maxDebugRounds: 1,
        maxReviewRounds: 1,
        maxAgentTurns: 5,
        maxAutoDeleteFiles: 3,
        agentTimeoutMs: 10000,
        commandTimeoutMs: 10000,
      },
      server: {
        workspaceRoot: tmpRoot,
        uiToken: token,
        port: 0,
        dbPath: ':memory:',
        inboxFilename: 'AI_TASKS.md',
      },
      telegram: { botToken: '', allowedChatIds: [] },
    },
    {
      claudeAvailable: true,
      agyAvailable: false,
      disableScheduler: true,
      disableTelegram: true,
      disableHealthCheck: true,
      runHealthChecks: async ({ health }) => {
        probeCalls += 1;
        await new Promise((r) => setTimeout(r, 40));
        health.setProbe('claude', { status: 'ok', detail: `probed-${probeCalls}` });
        return health.snapshot();
      },
    },
  );

  try {
    const base = `http://127.0.0.1:${app.port}`;
    const headers = { Authorization: `Bearer ${token}` };

    const burst = await Promise.all(
      Array.from({ length: 20 }, () => fetch(`${base}/api/providers/health?refresh=1`, { headers })),
    );
    for (const r of burst) {
      assert.equal(r.status, 200);
      const body = await r.json();
      assert.equal(body.ok, true);
      assert.equal(body.providers.claude.detail, 'probed-1');
    }

    // Immediate follow-up refresh within 15s min interval must return cached snapshot
    for (let i = 0; i < 5; i++) {
      const r = await fetch(`${base}/api/providers/health?refresh=1`, { headers });
      assert.equal(r.status, 200);
      const body = await r.json();
      assert.equal(body.providers.claude.detail, 'probed-1');
    }

    assert.equal(probeCalls, 1, 'Burst and rapid-fire refreshes within 15s must only probe once');

    // Verify probeAgy also deduplicates inflight & caches within 15s
    const p1 = probeAgy(process.execPath, 5000);
    const p2 = probeAgy(process.execPath, 5000);
    assert.equal(p1, p2, 'Concurrent probeAgy calls must share the same inflight Promise');
    const r1 = await p1;
    const r2 = await probeAgy(process.execPath, 5000);
    assert.deepEqual(r2, r1);
  } finally {
    await app.close();
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});

test('Read-only allowlist hardening: blocks recursive grep/ls, globs, Windows device names, and case-insensitive secret paths', () => {
  const mustNotAllow = [
    'grep . .en[v]',
    'grep x .gi[t]/config',
    'grep x id_rs[a]',
    'grep x *.env',
    'grep x CON',
    'grep x NUL.txt',
    'grep -R x src',
    'grep -r x .',
    'grep -rn x src',
    'grep -nR x src',
    'grep -rnm5 x src',
    'grep --recursive x .',
    'grep --dereference-recursive x .',
    'grep -d recurse x .',
    'grep --directories=recurse x .',
    'ls -laR',
  ];
  for (const cmd of mustNotAllow) {
    assert.notEqual(classifyExtraCommand(cmd).policy, 'allow', `Must not auto-allow: ${cmd}`);
  }

  const allowedGrep = classifyExtraCommand('grep -n foo src/server.js');
  assert.equal(allowedGrep.policy, 'allow');
  assert.deepEqual(allowedGrep.args, ['-n', '-e', 'foo', 'src/server.js']);

  const unsafePaths = [
    '.ENV',
    'ID_RSA',
    'KEY.PEM',
    '.GIT/config',
    'Data/a',
    'Logs/l',
    'Credentials.json',
    'a.sqlite3',
    '.NPMRC',
    '.NETRC',
    'id_ed25519.pub',
    'cert.P12',
    'cert.PFX',
    'store.DB',
    'store.SQLITE',
    'server.KEY',
    'CON',
    'PRN',
    'AUX',
    'NUL.txt',
    'con.log',
    'COM1',
    'COM9.txt',
    'LPT1',
    'LPT9.log',
    '.en[v]',
    '*.env',
    'src/?.js',
    'src/{a,b}.js',
    'src/~backup',
    'src/$HOME',
    'src/%APPDATA%',
    'src/a\u0000b',
    'src/a\u007fb',
  ];
  for (const p of unsafePaths) {
    assert.equal(isSafeRelativePath(p), false, `Expected isSafeRelativePath(${JSON.stringify(p)}) === false`);
  }

  assert.equal(isSafeRelativePath('src/server.js'), true);
});

const GUARDRAIL_VALID_KEY = `AIza${'a'.repeat(35)}`;
const mockResp = (status, body = '') => ({ ok: status >= 200 && status < 300, status, text: async () => body });

test('G1: classifyGeminiKey classifies by prefix only and never returns key material', () => {
  assert.equal(classifyGeminiKey(''), 'missing');
  assert.equal(classifyGeminiKey('   '), 'missing');
  assert.equal(classifyGeminiKey(undefined), 'missing');
  assert.equal(classifyGeminiKey('ya29.abcdef'), 'wrong_type');
  assert.equal(classifyGeminiKey('eyJhbGciOi'), 'wrong_type');
  assert.equal(classifyGeminiKey('Bearer abcdef'), 'wrong_type');
  assert.equal(classifyGeminiKey('sk-something'), 'wrong_type');
  assert.equal(classifyGeminiKey(GUARDRAIL_VALID_KEY), 'format_ok');
  assert.equal(classifyGeminiKey('AIzaShort'), 'format_ok');
});

test('G2: checkGeminiKey never sends wrong-type tokens and maps responses to enums', async () => {
  let calls = 0;
  const counting = (resp) => async () => {
    calls += 1;
    if (resp instanceof Error) throw resp;
    return resp;
  };

  const missing = await checkGeminiKey({ key: '', fetchImpl: counting(mockResp(200)) });
  const wrong = await checkGeminiKey({ key: 'ya29.SECRETTOKENVALUE123', fetchImpl: counting(mockResp(200)) });
  assert.equal(missing.result, 'missing');
  assert.equal(wrong.result, 'wrong_type');
  assert.equal(calls, 0, 'wrong-type / missing keys must not trigger any network call');
  assert.equal(JSON.stringify(wrong).includes('SECRETTOKEN'), false);

  assert.equal((await checkGeminiKey({ key: GUARDRAIL_VALID_KEY, fetchImpl: counting(mockResp(200, '{}')) })).result, 'ok');
  const typeErr = await checkGeminiKey({
    key: GUARDRAIL_VALID_KEY,
    fetchImpl: counting(mockResp(401, JSON.stringify({ error: { status: 'UNAUTHENTICATED', details: [{ reason: 'ACCESS_TOKEN_TYPE_UNSUPPORTED' }] } }))),
  });
  assert.equal(typeErr.result, 'wrong_type');
  const invalid = await checkGeminiKey({
    key: GUARDRAIL_VALID_KEY,
    fetchImpl: counting(mockResp(401, JSON.stringify({ error: { details: [{ reason: 'API_KEY_INVALID' }] } }))),
  });
  assert.equal(invalid.result, 'auth_failed');
  assert.equal((await checkGeminiKey({ key: GUARDRAIL_VALID_KEY, fetchImpl: counting(mockResp(503, 'x')) })).result, 'unknown');
  const thrown = await checkGeminiKey({ key: GUARDRAIL_VALID_KEY, fetchImpl: counting(new Error(`boom ${GUARDRAIL_VALID_KEY}`)) });
  assert.equal(thrown.result, 'unknown');
  assert.equal(JSON.stringify(thrown).includes(GUARDRAIL_VALID_KEY), false);
  assert.equal(calls, 5);
});

test('G10: HTTP 400 is auth_failed only for an invalid key; region/other 400 stays unknown and never opens the breaker', async () => {
  const invalidBody = '{"error":{"status":"INVALID_ARGUMENT","details":[{"reason":"API_KEY_INVALID"}]}}';
  const regionBody = '{"error":{"status":"FAILED_PRECONDITION","message":"User location is not supported for the API use."}}';
  const check = (resp) => checkGeminiKey({ key: GUARDRAIL_VALID_KEY, fetchImpl: async () => resp });
  assert.equal((await check(mockResp(400, invalidBody))).result, 'auth_failed');
  assert.equal((await check(mockResp(400, regionBody))).result, 'unknown');
  assert.equal((await check(mockResp(400, 'x'))).result, 'unknown');
  assert.equal((await check(mockResp(403, 'x'))).result, 'auth_failed');

  const health = createProviderHealth();
  const snap = await runHealthChecks({
    config: { keys: { gemini: GUARDRAIL_VALID_KEY }, agy: { bin: 'agy' } },
    claudeAvailable: true,
    claudeVersion: '1.0.0',
    agyAvailable: false,
    health,
    fetchImpl: async () => mockResp(400, regionBody),
  });
  assert.equal(snap.gemini.keyCheck.result, 'unknown');
  assert.notEqual(snap.gemini.status, 'down');
  assert.equal(snap.gemini.downUntil, null);
  assert.equal(health.isDown('gemini'), false);
});

test('G10b (SECURITY): Gemini error bodies (400/403/500) never reflect into checkGeminiKey or health snapshot', async () => {
  const fakeKey = 'AIzaFAKE1234567890abcdefghijklmnopqrstuv';
  const payloads = [
    `{"error":{"message":"bad key ${fakeKey} <script>alert(1)</script>"}}`,
    `{"error":{"status":"INVALID_ARGUMENT","message":"API_KEY_INVALID ${fakeKey} <script>alert(1)</script>","details":[{"reason":"API_KEY_INVALID"}]}}`,
    `{"error":{"status":"FAILED_PRECONDITION","message":"User location is not supported ${fakeKey} <script>x</script>"}}`,
    `<html><script>alert("${fakeKey}")</script></html>`,
  ];
  const cases = [
    [400, ...payloads],
    [403, ...payloads],
    [500, ...payloads],
  ].flatMap(([status, ...bodies]) => bodies.map((body) => ({ status, body })));
  const assertClean = (value, label) => {
    const text = JSON.stringify(value);
    for (const forbidden of ['AIzaFAKE', '<script', '<html', GUARDRAIL_VALID_KEY, fakeKey]) {
      assert.equal(text.includes(forbidden), false, `${label} leaked "${forbidden}"`);
    }
  };
  for (const { status, body } of cases) {
    const label = `HTTP ${status} ${body.slice(0, 24)}`;
    const check = await checkGeminiKey({ key: GUARDRAIL_VALID_KEY, fetchImpl: async () => mockResp(status, body) });
    assert.ok(['ok', 'auth_failed', 'unknown'].includes(check.result), label);
    assertClean(check, label);
    const snap = await runHealthChecks({
      config: { keys: { gemini: GUARDRAIL_VALID_KEY }, agy: { bin: 'agy' } },
      claudeAvailable: true,
      claudeVersion: '1.0.0',
      agyAvailable: false,
      health: createProviderHealth(),
      fetchImpl: async () => mockResp(status, body),
    });
    assertClean(snap, `snapshot ${label}`);
  }
});

test('G3: POST /api/providers/check requires auth, reports wrong_type, and never leaks the key', async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'mao-g3-'));
  const token = 'd'.repeat(40);
  const secret = 'ya29.SECRETTOKENVALUE123';
  const app = await startControlPlane(
    {
      projectRoot: tmpRoot,
      keys: { gemini: secret },
      claude: { bin: 'claude', warn5hTokens: 3_500_000 },
      agy: { bin: 'agy', model: '', effort: 'high' },
      routing: { defaultPreset: 'hybrid', autoFallback: true },
      models: { orchestrator: 'opus', coder: 'opus', debugger: 'sonnet', gemini: 'gemini', agy: 'default' },
      gemini: { thinkingLevel: 'HIGH' },
      limits: { maxDebugRounds: 1, maxReviewRounds: 1, maxAgentTurns: 5, maxAutoDeleteFiles: 3, agentTimeoutMs: 10000, commandTimeoutMs: 10000 },
      server: { workspaceRoot: tmpRoot, uiToken: token, port: 0, dbPath: ':memory:', inboxFilename: 'AI_TASKS.md' },
      telegram: { botToken: '', allowedChatIds: [] },
    },
    { claudeAvailable: true, agyAvailable: false, disableScheduler: true, disableTelegram: true, disableHealthCheck: true },
  );
  try {
    const base = `http://127.0.0.1:${app.port}`;
    const headers = { Authorization: `Bearer ${token}` };
    const noAuth = await fetch(`${base}/api/providers/check`, { method: 'POST' });
    assert.equal(noAuth.status, 401);

    const res = await fetch(`${base}/api/providers/check`, { method: 'POST', headers });
    assert.equal(res.status, 200);
    const text = await res.text();
    const body = JSON.parse(text);
    assert.equal(body.checks.gemini.result, 'wrong_type');
    assert.equal(body.checks.claude.result, 'not_applicable');
    assert.equal(text.includes('ya29'), false);
    assert.equal(text.includes('SECRETTOKEN'), false);

    const healthText = await (await fetch(`${base}/api/providers/health`, { headers })).text();
    const health = JSON.parse(healthText);
    assert.equal(health.providers.gemini.keyCheck.result, 'wrong_type');
    assert.equal(health.providers.gemini.status, 'down');
    assert.deepEqual(Object.keys(health.providers).sort(), ['agy', 'claude', 'gemini']);
    assert.equal(healthText.includes('ya29'), false);
    assert.equal(healthText.includes('SECRETTOKEN'), false);

    const statusText = await (await fetch(`${base}/api/status`, { headers })).text();
    const status = JSON.parse(statusText);
    assert.equal(status.guardrails.maxTokensPerRun, 0);
    assert.equal(status.guardrails.maxRunsPerDay, 0);
    assert.equal(status.hybridHealth.degraded, false);
    assert.equal(statusText.includes('SECRETTOKEN'), false);
  } finally {
    await app.close();
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});

test('G4: runHealthChecks maps 401 ACCESS_TOKEN_TYPE_UNSUPPORTED on an AIza-shaped key to keyCheck wrong_type', async () => {
  const health = createProviderHealth();
  const snap = await runHealthChecks({
    config: { keys: { gemini: GUARDRAIL_VALID_KEY }, agy: { bin: 'agy' } },
    claudeAvailable: true,
    claudeVersion: '1.0.0',
    agyAvailable: false,
    health,
    fetchImpl: async () => mockResp(401, '{"error":{"details":[{"reason":"ACCESS_TOKEN_TYPE_UNSUPPORTED"}]}}'),
  });
  assert.equal(snap.gemini.keyCheck.result, 'wrong_type');
  assert.equal(snap.gemini.status, 'down');
  assert.equal(JSON.stringify(snap).includes(GUARDRAIL_VALID_KEY), false);
});

test('G5: Hybrid fallback tracker alerts once per transition, honors cooldown, hysteresis, window and disable', () => {
  let t = 0;
  const h = createProviderHealth({ fallbackWindow: 5, fallbackAlertPct: 50, fallbackMinRuns: 3, now: () => t });
  const degraded = [];
  const recovered = [];
  h.bus.on('hybrid_degraded', (e) => degraded.push(e));
  h.bus.on('hybrid_recovered', (e) => recovered.push(e));
  const F = () => h.recordRun({ fell: 1, expected: 1 });
  const G = () => h.recordRun({ fell: 0, expected: 1 });

  h.recordRun({ fell: 0, expected: 0 });
  assert.equal(h.fallbackSnapshot().runs, 0, 'runs with expected=0 are ignored');
  F();
  F();
  assert.equal(degraded.length, 0, 'below min runs must not alert');
  F();
  assert.equal(degraded.length, 1);
  assert.equal(degraded[0].ratioPct, 100);
  assert.equal(degraded[0].thresholdPct, 50);
  F();
  F();
  assert.equal(degraded.length, 1, 'staying degraded must not re-alert');
  assert.equal(h.fallbackSnapshot().runs, 5, 'ring buffer is trimmed to the window');

  G();
  G();
  G();
  assert.equal(recovered.length, 0, 'hysteresis: 40% > 25% is still degraded');
  G();
  assert.equal(recovered.length, 1);
  assert.equal(h.fallbackSnapshot().degraded, false);
  G();
  assert.equal(recovered.length, 1);

  F();
  F();
  F();
  assert.equal(h.fallbackSnapshot().degraded, true);
  assert.equal(degraded.length, 1, 'cooldown suppresses a second alert within 30 minutes');
  G();
  G();
  G();
  G();
  G();
  assert.equal(recovered.length, 1, 'no recovered message for an un-alerted degradation');

  t += 31 * 60_000;
  F();
  F();
  F();
  assert.equal(degraded.length, 2);
  const snap = h.fallbackSnapshot();
  assert.deepEqual(snap, {
    enabled: true,
    degraded: true,
    ratioPct: 60,
    fell: 3,
    expected: 5,
    runs: 5,
    windowRuns: 5,
    thresholdPct: 50,
  });

  const off = createProviderHealth({ fallbackWindow: 5, fallbackAlertPct: 0, fallbackMinRuns: 1 });
  let offEvents = 0;
  off.bus.on('hybrid_degraded', () => (offEvents += 1));
  for (let i = 0; i < 6; i++) off.recordRun({ fell: 1, expected: 1 });
  assert.equal(offEvents, 0);
  assert.equal(off.fallbackSnapshot().enabled, false);
});

test('G6: computeFallbackStats counts only non-Claude roles that ended on Claude', () => {
  const rt = {
    roles: {
      orchestrator: { provider: 'claude' },
      planner: { provider: 'gemini' },
      coder: { provider: 'agy' },
      debugger: { provider: 'agy' },
      reviewer: { provider: 'gemini' },
    },
  };
  const result = {
    usage: {
      orchestrator: { provider: 'claude:opus' },
      planner: { provider: 'claude:sonnet' },
      coder: { provider: 'agy:default' },
      reviewer: { provider: 'gemini:pro' },
    },
  };
  assert.deepEqual(computeFallbackStats(result, rt), { fell: 1, expected: 3 });
  assert.deepEqual(computeFallbackStats({ usage: {} }, rt), { fell: 0, expected: 0 });
});

test('G7: MAX_TOKENS_PER_RUN stops the pipeline with TOKEN_CAP_EXCEEDED and is not a quota-sleep error; 0 disables it', async () => {
  const buildAgents = () => ({
    preset: 'hybrid',
    models: { orchestrator: 'opus', coder: 'opus', debugger: 'sonnet', gemini: 'gemini', agy: 'default' },
    decompose: async () => ({
      provider: 'claude:opus',
      usage: { inputTokens: 600, outputTokens: 600 },
      data: { goal: 'Export y', requirements: ['Add y'], constraints: [], acceptanceCriteria: ['ok'] },
    }),
    plan: async () => ({
      provider: 'gemini:pro',
      usage: { inputTokens: 600, outputTokens: 600 },
      data: {
        summary: 'Write y',
        steps: [{ id: '1', description: 'Write y.txt', files: ['y.txt'] }],
        verifyCommands: [],
        acceptanceCriteria: ['y.txt exists'],
        risks: [],
      },
    }),
    code: async ({ workspaceDir }) => {
      await fs.writeFile(path.join(workspaceDir, 'y.txt'), 'y\n', 'utf8');
      return { provider: 'agy:default', text: 'Done', usage: { inputTokens: 600, outputTokens: 600 } };
    },
    debug: async () => ({ provider: 'agy:default', text: 'Debug', usage: { inputTokens: 0, outputTokens: 0 } }),
    review: async () => ({
      provider: 'gemini:pro',
      usage: { inputTokens: 10, outputTokens: 10 },
      data: { approved: true, summary: 'Clean', issues: [] },
    }),
    decide: async () => ({
      provider: 'claude:opus',
      usage: { inputTokens: 10, outputTokens: 10 },
      data: { action: 'stop', reason: 'done', instructions: '' },
    }),
  });

  const tmpCap = await fs.mkdtemp(path.join(os.tmpdir(), 'mao-g7a-'));
  const tmpOff = await fs.mkdtemp(path.join(os.tmpdir(), 'mao-g7b-'));
  try {
    let caught = null;
    try {
      await runPipeline({
        runId: 'cap-run',
        task: 'Write y',
        workspaceDir: tmpCap,
        agents: buildAgents(),
        limits: { maxDebugRounds: 1, maxReviewRounds: 1, maxAutoDeleteFiles: 3, commandTimeoutMs: 15000, maxTokensPerRun: 1500 },
        emit: () => {},
      });
    } catch (err) {
      caught = err;
    }
    assert.ok(caught, 'pipeline must reject when the token cap is exceeded');
    assert.equal(caught.code, 'TOKEN_CAP_EXCEEDED');
    assert.equal(caught.limit, 1500);
    assert.ok(caught.used > 1500);
    assert.equal(isQuotaOrRateLimitError(caught), false, 'token cap must fail the run instead of sleeping it');

    const ok = await runPipeline({
      runId: 'nocap-run',
      task: 'Write y',
      workspaceDir: tmpOff,
      agents: buildAgents(),
      limits: { maxDebugRounds: 1, maxReviewRounds: 1, maxAutoDeleteFiles: 3, commandTimeoutMs: 15000, maxTokensPerRun: 0 },
      emit: () => {},
    });
    assert.equal(ok.status, 'approved');
  } finally {
    await fs.rm(tmpCap, { recursive: true, force: true });
    await fs.rm(tmpOff, { recursive: true, force: true });
  }
});

test('G7b: queue runner fails a run over MAX_TOKENS_PER_RUN, emits tokens_per_run guardrail, and cap 0 does not block', async () => {
  const buildAgents = () => ({
    preset: 'hybrid',
    models: { orchestrator: 'opus', coder: 'opus', debugger: 'sonnet', gemini: 'gemini', agy: 'default' },
    decompose: async () => ({
      provider: 'claude:opus',
      usage: { inputTokens: 600, outputTokens: 600 },
      data: { goal: 'Export y', requirements: ['Add y'], constraints: [], acceptanceCriteria: ['ok'] },
    }),
    plan: async () => ({
      provider: 'gemini:pro',
      usage: { inputTokens: 600, outputTokens: 600 },
      data: {
        summary: 'Write y',
        steps: [{ id: '1', description: 'Write y.txt', files: ['y.txt'] }],
        verifyCommands: [],
        acceptanceCriteria: ['y.txt exists'],
        risks: [],
      },
    }),
    code: async ({ workspaceDir }) => {
      await fs.writeFile(path.join(workspaceDir, 'y.txt'), 'y\n', 'utf8');
      return { provider: 'agy:default', text: 'Done', usage: { inputTokens: 600, outputTokens: 600 } };
    },
    debug: async () => ({ provider: 'agy:default', text: 'Debug', usage: { inputTokens: 0, outputTokens: 0 } }),
    review: async () => ({
      provider: 'gemini:pro',
      usage: { inputTokens: 10, outputTokens: 10 },
      data: { approved: true, summary: 'Clean', issues: [] },
    }),
    decide: async () => ({
      provider: 'claude:opus',
      usage: { inputTokens: 10, outputTokens: 10 },
      data: { action: 'stop', reason: 'done', instructions: '' },
    }),
  });
  const waitFor = async (fn) => {
    for (let i = 0; i < 200; i++) {
      if (fn()) return true;
      await new Promise((r) => setTimeout(r, 50));
    }
    return false;
  };
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'mao-g7b-'));
  const runCase = async (maxTokensPerRun, wsName) => {
    await fs.mkdir(path.join(tmpRoot, wsName), { recursive: true });
    const store = createStore(':memory:');
    const runner = createQueueRunner({
      config: {
        projectRoot: tmpRoot,
        limits: {
          maxConcurrentRuns: 1,
          maxDebugRounds: 1,
          maxReviewRounds: 1,
          maxAutoDeleteFiles: 3,
          commandTimeoutMs: 15000,
          maxTokensPerRun,
        },
        server: { workspaceRoot: tmpRoot },
        routing: { defaultPreset: 'hybrid', defaultAutopilotMode: 'trusted' },
      },
      store,
      smartGate: null,
      quotaMonitor: null,
      claudeAvailable: false,
      agyAvailable: false,
      createAgentsImpl: buildAgents,
    });
    const guardrails = [];
    runner.bus.on('guardrail', (g) => guardrails.push(g));
    try {
      const run = store.enqueueRun({ workspace: wsName, task: 'Write y', gitBranch: false, useWorktree: false });
      const finished = await waitFor(() => ['failed', 'done', 'sleeping_quota'].includes(store.getRun(run.id).status));
      assert.ok(finished, 'run must reach a terminal state');
      return { run: store.getRun(run.id), guardrails };
    } finally {
      runner.stop();
      store.close();
    }
  };
  try {
    const capped = await runCase(1500, 'ws-cap');
    assert.equal(capped.run.status, 'failed');
    assert.match(capped.run.error, /MAX_TOKENS_PER_RUN/);
    assert.notEqual(capped.run.status, 'sleeping_quota');
    assert.equal(capped.guardrails.length, 1);
    assert.equal(capped.guardrails[0].kind, 'tokens_per_run');
    assert.ok(capped.guardrails[0].used > capped.guardrails[0].limit);

    const uncapped = await runCase(0, 'ws-nocap');
    assert.equal(uncapped.run.status, 'done');
    assert.equal(uncapped.guardrails.length, 0);
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});

test('G11: loadConfig guardrail defaults and validation', () => {
  const keys = ['FALLBACK_WINDOW_RUNS', 'FALLBACK_ALERT_PCT', 'FALLBACK_MIN_RUNS', 'MAX_TOKENS_PER_RUN', 'MAX_RUNS_PER_DAY'];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  const restore = () => {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  };
  try {
    for (const k of keys) delete process.env[k];
    const { limits } = loadConfig();
    assert.equal(limits.fallbackWindowRuns, 10);
    assert.equal(limits.fallbackAlertPct, 60);
    assert.equal(limits.fallbackMinRuns, 3);
    assert.equal(limits.maxTokensPerRun, 0);
    assert.equal(limits.maxRunsPerDay, 0);

    process.env.MAX_TOKENS_PER_RUN = '5000';
    process.env.MAX_RUNS_PER_DAY = '7';
    const set = loadConfig().limits;
    assert.equal(set.maxTokensPerRun, 5000);
    assert.equal(set.maxRunsPerDay, 7);

    process.env.MAX_TOKENS_PER_RUN = '-1';
    assert.throws(() => loadConfig(), /MAX_TOKENS_PER_RUN/);
    process.env.MAX_TOKENS_PER_RUN = 'abc';
    assert.throws(() => loadConfig(), /MAX_TOKENS_PER_RUN/);
  } finally {
    restore();
  }
});

test('G8: store parks queued runs until local midnight and wakes them afterwards', () => {
  const store = createStore(':memory:');
  try {
    const a = store.enqueueRun({ workspace: 'w1', task: 'A' });
    store.enqueueRun({ workspace: 'w2', task: 'B' });
    store.enqueueRun({ workspace: 'w3', task: 'C' });
    const dayStart = new Date(2000, 0, 1).toISOString();
    assert.equal(store.countRunsStartedSince(dayStart), 0);
    store.claimNextQueuedRun();
    assert.equal(store.countRunsStartedSince(dayStart), 1);
    assert.equal(store.countRunsStartedSince(new Date(Date.now() + 86_400_000).toISOString()), 0);

    const wakeAt = nextLocalMidnightISO(new Date());
    const parked = store.parkQueuedRuns({ wakeAt, message: 'cap' });
    assert.equal(parked.length, 2);
    for (const r of parked) {
      assert.equal(r.status, 'sleeping_quota');
      assert.equal(r.wakeAt, wakeAt);
    }
    assert.equal(store.getRun(a.id).status === 'running' || store.getRun(a.id).status === 'queued', true);
    assert.equal(store.wakeDueSleepingRuns(new Date(Date.now()).toISOString()).length, 0);
    const woken = store.wakeDueSleepingRuns(new Date(new Date(wakeAt).getTime() + 1000).toISOString());
    assert.equal(woken.length, 2);
    assert.equal(woken[0].status, 'queued');
  } finally {
    store.close();
  }
});

test('G9: MAX_RUNS_PER_DAY parks queued runs once per day via the queue runner; 0 disables the cap', async () => {
  const mkConfig = (maxRunsPerDay) => ({
    projectRoot: os.tmpdir(),
    limits: { maxConcurrentRuns: 2, maxRunsPerDay },
    server: { workspaceRoot: undefined },
    routing: { defaultPreset: 'hybrid', defaultAutopilotMode: 'trusted' },
  });
  const waitFor = async (fn) => {
    for (let i = 0; i < 100; i++) {
      if (fn()) return true;
      await new Promise((r) => setTimeout(r, 50));
    }
    return false;
  };

  const store = createStore(':memory:');
  const runner = createQueueRunner({ config: mkConfig(1), store, smartGate: null, quotaMonitor: null, claudeAvailable: false, agyAvailable: false });
  const guardrails = [];
  runner.bus.on('guardrail', (g) => guardrails.push(g));
  try {
    const r1 = store.enqueueRun({ workspace: 'ghost-a', task: 'one' });
    const r2 = store.enqueueRun({ workspace: 'ghost-b', task: 'two' });
    const r3 = store.enqueueRun({ workspace: 'ghost-c', task: 'three' });
    assert.ok(await waitFor(() => store.getRun(r2.id).status === 'sleeping_quota'), 'second run must be parked at the cap');
    assert.equal(store.getRun(r3.id).status, 'sleeping_quota');
    assert.notEqual(store.getRun(r1.id).status, 'sleeping_quota');
    assert.equal(store.getRun(r2.id).wakeAt, nextLocalMidnightISO(new Date()));
    assert.equal(guardrails.length, 1);
    assert.equal(guardrails[0].kind, 'runs_per_day');
    assert.equal(guardrails[0].parked, 2);

    // Force a wake and let the cap park them again: still only one notification that day.
    store.updateRun(r2.id, { wakeAt: new Date(Date.now() - 1000).toISOString() });
    runner.checkSleepingQuotaRuns();
    assert.ok(await waitFor(() => store.getRun(r2.id).status === 'sleeping_quota' && store.getRun(r2.id).wakeAt > new Date().toISOString()));
    assert.equal(guardrails.length, 1, 'guardrail notification is limited to once per day');
  } finally {
    runner.stop();
    store.close();
  }

  const store0 = createStore(':memory:');
  const runner0 = createQueueRunner({ config: mkConfig(0), store: store0, smartGate: null, quotaMonitor: null, claudeAvailable: false, agyAvailable: false });
  try {
    const a = store0.enqueueRun({ workspace: 'ghost-a', task: 'one' });
    const b = store0.enqueueRun({ workspace: 'ghost-b', task: 'two' });
    assert.ok(await waitFor(() => store0.getRun(a.id).status === 'failed' && store0.getRun(b.id).status === 'failed'));
    assert.notEqual(store0.getRun(b.id).status, 'sleeping_quota');
  } finally {
    runner0.stop();
    store0.close();
  }
});

test('T10a: modelOverride is validated and resolved per provider without throwing on bad data', () => {
  const cfg = {
    routing: { defaultPreset: 'hybrid', autoFallback: true, defaultAutopilotMode: 'trusted' },
    agy: { model: 'default', effort: 'high' },
    models: { orchestrator: 'opus', coder: 'opus', debugger: 'sonnet' },
  };
  const hybrid = resolveRuntimeConfig(cfg, null, {
    thinkingLevel: 'max',
    modelOverride: { claude: 'sonnet', agy: 'gemini-4-neon-high' },
  });
  for (const r of ['orchestrator', 'coder', 'debugger']) assert.equal(hybrid.roles[r].model, 'sonnet');
  for (const r of ['planner', 'reviewer']) assert.equal(hybrid.roles[r].model, 'gemini-4-neon-high');
  assert.equal(hybrid.roles.coder.effort, 'max');

  const claudeOnly = resolveRuntimeConfig(cfg, null, { preset: 'claude', modelOverride: { agy: 'gemini-x' } });
  for (const m of Object.values(claudeOnly.roles).map((r) => r.model)) assert.notEqual(m, 'gemini-x');

  for (const bad of [{ claude: 'a b;rm' }, { claude: 123 }, { claude: {} }, { other: 'x' }, 'sonnet', ['sonnet']]) {
    const res = resolveRuntimeConfig(cfg, null, { modelOverride: bad });
    assert.equal(res.roles.coder.model, 'opus');
    assert.equal(res.roles.planner.model, 'default');
  }

  assert.equal(sanitizeModelOverride(null), null);
  assert.equal(sanitizeModelOverride({ claude: '  ', agy: '' }), null);
  assert.deepEqual(sanitizeModelOverride({ claude: ' claude-opus-4-6 ', agy: 'gemini-4-carbon-medium' }), {
    claude: 'claude-opus-4-6',
    agy: 'gemini-4-carbon-medium',
  });
  assert.throws(() => sanitizeModelOverride({ claude: 'a b' }));
  assert.throws(() => sanitizeModelOverride({ claude: '$(x)' }));
  assert.throws(() => sanitizeModelOverride({ gemini: 'x' }));
  assert.throws(() => sanitizeModelOverride({ claude: 'a'.repeat(101) }));
});

test('T10b: HTTP rejects bad modelOverride and PATCH /api/schedules edits fields with validation', async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'mao-t10-'));
  await fs.mkdir(path.join(tmpRoot, 'demo-project'));
  const token = 'b'.repeat(40);
  const config = {
    projectRoot: tmpRoot,
    keys: { gemini: '' },
    claude: { bin: 'claude', warn5hTokens: 3_500_000 },
    agy: { bin: 'agy', model: '', effort: 'high' },
    routing: { defaultPreset: 'hybrid', autoFallback: true },
    models: { orchestrator: 'opus', coder: 'opus', debugger: 'sonnet', gemini: 'gemini', agy: 'default' },
    gemini: { thinkingLevel: 'HIGH' },
    limits: { maxDebugRounds: 2, maxReviewRounds: 1, maxAgentTurns: 10, maxAutoDeleteFiles: 3, agentTimeoutMs: 60000, commandTimeoutMs: 15000 },
    server: { workspaceRoot: tmpRoot, uiToken: token, port: 0, dbPath: ':memory:', inboxFilename: 'AI_TASKS.md' },
    telegram: { botToken: '', allowedChatIds: [] },
  };
  const app = await startControlPlane(config, {
    claudeAvailable: true,
    agyAvailable: true,
    disableScheduler: true,
    disableTelegram: true,
    disableHealthCheck: true,
  });
  try {
    const base = `http://127.0.0.1:${app.port}`;
    const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
    const send = (method, url, body) =>
      fetch(`${base}${url}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const badCfg = { thinkingLevel: 'high', modelOverride: { claude: 'x; rm -rf /' } };

    assert.equal((await send('POST', '/api/runs', { workspace: 'demo-project', task: 't', runtimeConfig: badCfg })).status, 400);
    assert.equal((await send('POST', '/api/goals', { workspace: 'demo-project', goal: 'g', runtimeConfig: badCfg })).status, 400);
    const base0 = { name: 'N', workspace: 'demo-project', cronExpr: '@daily', task: 'do it' };
    assert.equal((await send('POST', '/api/schedules', { ...base0, runtimeConfig: badCfg })).status, 400);

    const created = await (await send('POST', '/api/schedules', base0)).json();
    const url = `/api/schedules/${created.id}`;
    const okCfg = { thinkingLevel: 'high', modelOverride: { claude: 'sonnet', agy: 'gemini-4-neon-high' } };
    const patchRes = await send('PATCH', url, {
      name: 'Renamed',
      task: 'new task',
      preset: 'agy',
      autopilotMode: 'overnight',
      gitBranch: true,
      cronExpr: '@hourly',
      runtimeConfig: okCfg,
    });
    assert.equal(patchRes.status, 200);
    const patched = await patchRes.json();
    assert.equal(patched.name, 'Renamed');
    assert.equal(patched.preset, 'agy');
    assert.equal(patched.autopilotMode, 'overnight');
    assert.equal(patched.gitBranch, true);
    assert.equal(patched.cronExpr, '@hourly');
    assert.deepEqual(patched.runtimeConfig, okCfg);
    const listed = (await (await send('GET', '/api/schedules')).json()).schedules.find((x) => x.id === created.id);
    assert.equal(listed.name, 'Renamed');

    // Omitted runtimeConfig is kept; null clears it
    assert.deepEqual((await (await send('PATCH', url, { name: 'Again' })).json()).runtimeConfig, okCfg);
    assert.equal((await (await send('PATCH', url, { runtimeConfig: null })).json()).runtimeConfig, null);

    // Toggle still works
    const off = await (await send('PATCH', url, { enabled: false })).json();
    assert.equal(off.enabled, false);
    const on = await (await send('PATCH', url, { enabled: true })).json();
    assert.equal(on.enabled, true);

    for (const bad of [
      { cronExpr: 'not a cron' },
      { workspace: 'ghost-ws' },
      { preset: 'nope' },
      { autopilotMode: 'yolo' },
      { name: '   ' },
      { task: '' },
      { gitBranch: 'yes' },
      { runtimeConfig: badCfg },
      { runtimeConfig: [] },
    ]) {
      assert.equal((await send('PATCH', url, bad)).status, 400, JSON.stringify(bad));
    }

    const before = (await (await send('GET', '/api/schedules')).json()).schedules.find((x) => x.id === created.id);
    assert.ok(before);
    const immutRes = await send('PATCH', url, {
      name: 'Immut',
      nextRunAt: '2000-01-01T00:00:00.000Z',
      lastRunAt: '2000-01-01T00:00:00.000Z',
      id: '00000000-0000-4000-8000-000000000001',
    });
    assert.equal(immutRes.status, 200);
    const after = (await (await send('GET', '/api/schedules')).json()).schedules.find((x) => x.id === created.id);
    assert.ok(after);
    assert.equal(after.nextRunAt, before.nextRunAt);
    assert.equal(after.lastRunAt, before.lastRunAt);
    assert.equal(after.id, before.id);

    for (const workspace of ['..', '../../Windows', '..\\..\\Windows', 'C:\\Windows', '\\\\host\\share', 'demo-project\0']) {
      assert.equal((await send('PATCH', url, { workspace })).status, 400, JSON.stringify(workspace));
    }

    for (const v of ['--dangerously-skip-permissions', 'opus&calc', 'a b', 'opus%PATH%']) {
      const runtimeConfig = { thinkingLevel: 'high', modelOverride: { claude: v } };
      assert.equal((await send('PATCH', url, { runtimeConfig })).status, 400, JSON.stringify(v));
      assert.equal(
        (await send('POST', '/api/runs', { workspace: 'demo-project', task: 't', runtimeConfig })).status,
        400,
        JSON.stringify(v),
      );
    }

    assert.equal((await send('PATCH', '/api/schedules/not-a-uuid', { name: 'x' })).status, 404);
    assert.equal((await send('PATCH', '/api/schedules/00000000-0000-4000-8000-000000000000', { name: 'x' })).status, 404);
  } finally {
    await app.close();
  }
});


// ---------------------------------------------------------------------------------------------------------------
// Telegram setup + direct chat (TASK-012)
// ---------------------------------------------------------------------------------------------------------------
const TG_TOKEN_A = `111111111:${'abcdefghij'.repeat(4)}`;
const TG_TOKEN_B = `222222222:${'ZYXWVUTSRQ'.repeat(4)}`;

async function waitUntil(fn, ms = 5000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return false;
}

async function startFakeTelegram(validTokens) {
  const calls = [];
  const queues = new Map();
  let inflight = 0;
  let maxInflight = 0;
  let msgId = 100;
  let updateId = 1;
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', async () => {
      const send = (status, body) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(body));
      };
      const m = /^\/bot([^/]+)\/(\w+)$/.exec(req.url);
      if (!m) return send(404, { ok: false, error_code: 404, description: 'Not Found' });
      const [, tokenStr, method] = m;
      if (!validTokens.has(tokenStr)) return send(401, { ok: false, error_code: 401, description: 'Unauthorized' });
      let body = {};
      try {
        body = raw ? JSON.parse(raw) : {};
      } catch {}
      calls.push({ token: tokenStr, method, body });
      if (method === 'getUpdates') {
        inflight += 1;
        maxInflight = Math.max(maxInflight, inflight);
        let done = false;
        res.on('close', () => {
          if (!done) {
            done = true;
            inflight -= 1;
          }
        });
        if ((queues.get(tokenStr) ?? []).length === 0) await new Promise((r) => setTimeout(r, 120));
        return send(200, { ok: true, result: (queues.get(tokenStr) ?? []).splice(0) });
      }
      if (method === 'getMe') return send(200, { ok: true, result: { id: 1, username: 'fake_bot' } });
      if (method === 'sendMessage') {
        calls[calls.length - 1].messageId = ++msgId;
        return send(200, { ok: true, result: { message_id: msgId } });
      }
      return send(200, { ok: true, result: true });
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    calls,
    get maxInflight() {
      return maxInflight;
    },
    push(tokenStr, update) {
      const list = queues.get(tokenStr) ?? [];
      list.push({ update_id: updateId++, ...update });
      queues.set(tokenStr, list);
    },
    msg(tokenStr, chatId, text, extra = {}) {
      this.push(tokenStr, {
        message: {
          message_id: 1,
          chat: { id: chatId, type: extra.type ?? 'private' },
          text,
          ...(extra.from ? { from: extra.from } : {}),
          ...(extra.reply ? { reply_to_message: extra.reply } : {}),
        },
      });
    },
    cb(tokenStr, chatId, data, extra = {}) {
      this.push(tokenStr, {
        callback_query: {
          id: `cb${updateId}`,
          data,
          ...(extra.from ? { from: extra.from } : {}),
          message: { message_id: extra.messageId ?? 5, chat: { id: chatId } },
        },
      });
    },
    sent(chatId) {
      return calls.filter((c) => c.method === 'sendMessage' && String(c.body.chat_id) === String(chatId));
    },
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

function fakeQueueRunner() {
  const bus = new EventEmitter();
  const state = { cancelled: [], submitted: [] };
  return {
    bus,
    state,
    submitTask: async (opts) => {
      if (opts.workspace === 'bad-ws') throw new Error('Workspace không tồn tại');
      state.submitted.push(opts);
      return { id: 'child-run-0001', workspace: opts.workspace, preset: 'hybrid', autopilotMode: 'trusted' };
    },
    cancelRun: (id) => {
      state.cancelled.push(id);
      return { id, cancelling: true, state: 'cancelled_queued' };
    },
    getActiveRunId: () => null,
    getActiveRunIds: () => [],
    stop() {},
  };
}

async function startTgApp({ fake, botToken = '', allowedChatIds = [], chat = {}, chatRunner, queueRunner, envText = '', limits = {}, replyMap }) {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'mao-tg-'));
  await fs.mkdir(path.join(tmpRoot, 'demo-project'));
  const envPath = path.join(tmpRoot, '.env');
  await fs.writeFile(envPath, envText);
  const uiToken = 'd'.repeat(40);
  const config = {
    projectRoot: tmpRoot,
    keys: { gemini: '' },
    claude: { bin: 'claude', warn5hTokens: 3_500_000 },
    agy: { bin: 'agy', model: '', effort: 'high' },
    routing: { defaultPreset: 'hybrid', autoFallback: true },
    models: { orchestrator: 'opus', coder: 'opus', debugger: 'sonnet', gemini: 'gemini', agy: 'default' },
    gemini: { thinkingLevel: 'HIGH' },
    limits: {
      maxDebugRounds: 2,
      maxReviewRounds: 1,
      maxAgentTurns: 10,
      maxAutoDeleteFiles: 3,
      agentTimeoutMs: 60000,
      commandTimeoutMs: 15000,
      ...limits,
    },
    server: { workspaceRoot: tmpRoot, uiToken, port: 0, dbPath: ':memory:', inboxFilename: 'AI_TASKS.md' },
    telegram: {
      botToken,
      apiBaseUrl: fake.url,
      allowedChatIds,
      chat: { historyTurns: 10, maxPerDay: 100, timeoutMs: 5000, maxInputChars: 4000, ...chat },
    },
  };
  const store = createStore(':memory:');
  if (replyMap) store.setSetting('telegramReplyMap', replyMap);
  const app = await startControlPlane(config, {
    claudeAvailable: true,
    agyAvailable: true,
    disableScheduler: true,
    disableTelegram: false,
    disableHealthCheck: true,
    envPath,
    store,
    ...(chatRunner ? { chatRunners: { claude: chatRunner } } : {}),
    ...(queueRunner ? { queueRunner } : {}),
  });
  const base = `http://127.0.0.1:${app.port}`;
  const api = (method, url, body, auth = true) =>
    fetch(`${base}${url}`, {
      method,
      headers: { ...(auth ? { Authorization: `Bearer ${uiToken}` } : {}), 'Content-Type': 'application/json' },
      body: body === undefined || method === 'GET' ? undefined : JSON.stringify(body),
    });
  return {
    app,
    api,
    envPath,
    tmpRoot,
    config,
    store,
    async close() {
      await app.close();
      delete process.env.TELEGRAM_BOT_TOKEN;
      delete process.env.TELEGRAM_ALLOWED_CHAT_IDS;
      await fs.rm(tmpRoot, { recursive: true, force: true });
    },
  };
}

test('TG1: updateEnvFile preserves other lines and CRLF, rejects control chars, leaves no temp file, serializes writes', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mao-env-'));
  const envPath = path.join(dir, '.env');
  try {
    await fs.writeFile(envPath, '# comment\r\nA=1\r\nTELEGRAM_BOT_TOKEN=old\r\nB=2\r\n');
    const res = await updateEnvFile(envPath, { TELEGRAM_BOT_TOKEN: 'new', C: '3' });
    assert.deepEqual(res.changed.sort(), ['C', 'TELEGRAM_BOT_TOKEN']);
    assert.equal(await fs.readFile(envPath, 'utf8'), '# comment\r\nA=1\r\nTELEGRAM_BOT_TOKEN=new\r\nB=2\r\nC=3\r\n');
    await updateEnvFile(envPath, { TELEGRAM_BOT_TOKEN: null });
    assert.match(await fs.readFile(envPath, 'utf8'), /\r\nTELEGRAM_BOT_TOKEN=\r\n/);
    await assert.rejects(updateEnvFile(envPath, { A: 'x\ny' }));
    await assert.rejects(updateEnvFile(envPath, { A: 'x\ry' }));
    await assert.rejects(updateEnvFile(envPath, { 'BAD KEY': 'x' }));
    assert.match(await fs.readFile(envPath, 'utf8'), /\r\nA=1\r\n/);
    await Promise.all([updateEnvFile(envPath, { P1: 'a' }), updateEnvFile(envPath, { P2: 'b' })]);
    const after = await fs.readFile(envPath, 'utf8');
    assert.match(after, /P1=a/);
    assert.match(after, /P2=b/);
    assert.deepEqual((await fs.readdir(dir)).filter((f) => f.includes('.tmp-')), []);
    const fresh = path.join(dir, 'new.env');
    await updateEnvFile(fresh, { X: '1' });
    assert.equal(await fs.readFile(fresh, 'utf8'), 'X=1\n');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('TG2: validateBotToken accepts only well-formed tokens; maskToken exposes only the last 4 chars', () => {
  assert.equal(validateBotToken(TG_TOKEN_A), true);
  for (const bad of ['', 'abc', '12345:short', `nocolon${'a'.repeat(40)}`, `123456789:${'a'.repeat(29)}`, `123456789:${'a'.repeat(30)}!`, null, 42]) {
    assert.equal(validateBotToken(bad), false, String(bad));
  }
  const mask = maskToken(TG_TOKEN_A);
  assert.equal(mask, `••••${TG_TOKEN_A.slice(-4)}`);
  assert.ok(!mask.includes(TG_TOKEN_A.slice(0, -4)));
  assert.equal(maskToken(''), null);
});

test('TG3/TG4/TG5/TG15: token API is authenticated, never leaks the token, hot-restarts the bot and disconnects cleanly', async () => {
  const fake = await startFakeTelegram(new Set([TG_TOKEN_A, TG_TOKEN_B]));
  const logs = [];
  const orig = { log: console.log, error: console.error };
  console.log = (...a) => logs.push(a.join(' '));
  console.error = (...a) => logs.push(a.join(' '));
  const t = await startTgApp({ fake, envText: '# keep\nFOO=bar\nTELEGRAM_BOT_TOKEN=\nBAZ=qux\n' });
  try {
    for (const [m, u] of [
      ['GET', '/api/telegram'],
      ['PUT', '/api/telegram/token'],
      ['DELETE', '/api/telegram'],
      ['POST', '/api/telegram/pair-code'],
      ['POST', '/api/telegram/test'],
      ['DELETE', '/api/telegram/chats/1'],
    ]) {
      assert.equal((await t.api(m, u, {}, false)).status, 401, `${m} ${u}`);
    }
    const unconfigured = await (await t.api('GET', '/api/telegram')).json();
    assert.equal(unconfigured.configured, false);
    assert.equal(unconfigured.tokenMask, null);
    assert.equal((await t.api('POST', '/api/telegram/pair-code', {})).status, 409);

    const envBefore = await fs.readFile(t.envPath, 'utf8');
    const badFormat = await t.api('PUT', '/api/telegram/token', { token: 'not-a-token' });
    assert.equal(badFormat.status, 400);
    const unknownToken = `333333333:${'qrstuvwxyz'.repeat(4)}`;
    const rejected = await t.api('PUT', '/api/telegram/token', { token: unknownToken });
    assert.equal(rejected.status, 400);
    const rejectedText = await rejected.text();
    assert.ok(!rejectedText.includes(unknownToken));
    assert.equal(await fs.readFile(t.envPath, 'utf8'), envBefore, '.env unchanged on rejected token');

    const ok = await t.api('PUT', '/api/telegram/token', { token: TG_TOKEN_A });
    assert.equal(ok.status, 200);
    const okText = await ok.text();
    const middle = TG_TOKEN_A.slice(5, -4);
    assert.ok(!okText.includes(TG_TOKEN_A) && !okText.includes(middle));
    assert.equal(JSON.parse(okText).tokenMask, `••••${TG_TOKEN_A.slice(-4)}`);
    const envAfter = await fs.readFile(t.envPath, 'utf8');
    assert.equal(envAfter, `# keep\nFOO=bar\nTELEGRAM_BOT_TOKEN=${TG_TOKEN_A}\nBAZ=qux\n`);
    assert.ok(await waitUntil(() => fake.calls.some((c) => c.token === TG_TOKEN_A && c.method === 'getUpdates')));
    const getText = await (await t.api('GET', '/api/telegram')).text();
    const statusText = await (await t.api('GET', '/api/status')).text();
    for (const body of [getText, statusText]) assert.ok(!body.includes(TG_TOKEN_A) && !body.includes(middle));

    // TG5: hot restart with a new token; the old poll loop is gone and never overlaps the new one.
    assert.equal((await t.api('PUT', '/api/telegram/token', { token: TG_TOKEN_B })).status, 200);
    assert.ok(await waitUntil(() => fake.calls.some((c) => c.token === TG_TOKEN_B && c.method === 'getUpdates')));
    const firstB = fake.calls.findIndex((c) => c.token === TG_TOKEN_B && c.method === 'getUpdates');
    await new Promise((r) => setTimeout(r, 400));
    assert.ok(!fake.calls.slice(firstB).some((c) => c.token === TG_TOKEN_A), 'old token stopped polling');
    assert.equal(fake.maxInflight, 1, 'never two getUpdates loops at once');

    // TG15: disconnect
    const disc = await t.api('DELETE', '/api/telegram');
    assert.equal(disc.status, 200);
    const env2 = await fs.readFile(t.envPath, 'utf8');
    assert.match(env2, /^TELEGRAM_BOT_TOKEN=$/m);
    assert.match(env2, /^TELEGRAM_ALLOWED_CHAT_IDS=$/m);
    assert.match(env2, /FOO=bar/);
    const state = await (await t.api('GET', '/api/telegram')).json();
    assert.equal(state.configured, false);
    assert.equal(state.tokenMask, null);
    const polls = fake.calls.filter((c) => c.method === 'getUpdates').length;
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(fake.calls.filter((c) => c.method === 'getUpdates').length, polls, 'bot stopped');

    for (const line of logs) {
      assert.ok(!line.includes(TG_TOKEN_A) && !line.includes(TG_TOKEN_B) && !line.includes(middle), 'logs never contain the token');
    }
  } finally {
    console.log = orig.log;
    console.error = orig.error;
    await t.close();
    await fake.close();
  }
});

test('TG6: pairing codes are single-use, expire after 5 minutes, are cancelled after 5 wrong tries and lock the chat', () => {
  let clock = 1_000_000;
  const mk = () => createPairing({ now: () => clock });

  const p1 = mk();
  const first = p1.create();
  assert.match(first.code, /^\d{6}$/);
  const second = p1.create();
  if (first.code !== second.code) assert.equal(p1.tryConsume('1', first.code).ok, false, 'new code replaces the old one');

  const p2 = mk();
  const { code } = p2.create();
  assert.deepEqual(p2.tryConsume('9', code), { ok: true });
  assert.equal(p2.tryConsume('9', code).ok, false, 'single use');

  const p3 = mk();
  const c3 = p3.create().code;
  clock += 5 * 60 * 1000;
  assert.equal(p3.tryConsume('9', c3).ok, true, 'still valid exactly at 5 minutes');
  const p4 = mk();
  const c4 = p4.create().code;
  clock += 5 * 60 * 1000 + 1;
  assert.equal(p4.tryConsume('9', c4).ok, false, 'expired after 5 minutes + 1ms');

  const p5 = mk();
  const c5 = p5.create().code;
  const wrong = c5 === '000000' ? '000001' : '000000';
  for (let i = 0; i < 5; i++) assert.equal(p5.tryConsume('7', wrong).ok, false);
  assert.equal(p5.getInfo().active, false, 'code cancelled after 5 failures');
  assert.equal(p5.tryConsume('7', c5).ok, false);
  const c6 = p5.create().code;
  assert.equal(p5.tryConsume('7', c6).reason, 'locked', 'locked chat cannot pair even with a fresh valid code');
  assert.equal(p5.tryConsume('8', c6).ok, true);
});

test('TG6/TG7/TG8: /pair adds a private chat to .env once; strangers and groups are refused and nothing runs', async () => {
  const fake = await startFakeTelegram(new Set([TG_TOKEN_A]));
  let chatCalls = 0;
  const qr = fakeQueueRunner();
  const t = await startTgApp({
    fake,
    botToken: TG_TOKEN_A,
    envText: `TELEGRAM_BOT_TOKEN=${TG_TOKEN_A}\nTELEGRAM_ALLOWED_CHAT_IDS=\n`,
    chatRunner: async () => {
      chatCalls += 1;
      return { text: 'x', usage: {} };
    },
    queueRunner: qr,
  });
  try {
    assert.ok(await waitUntil(() => fake.calls.some((c) => c.method === 'getUpdates')));
    // TG7: unknown chat 777
    for (const text of ['hello', '/chat claude', '/task demo-project | do', '/menu', '/status']) fake.msg(TG_TOKEN_A, 777, text);
    fake.cb(TG_TOKEN_A, 777, 'menu:status');
    fake.cb(TG_TOKEN_A, 777, 'cancel:abc');
    fake.msg(TG_TOKEN_A, 777, '/id');
    assert.ok(await waitUntil(() => fake.sent(777).some((c) => /Chat ID/.test(c.body.text))));
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(chatCalls, 0);
    assert.equal(qr.state.submitted.length, 0);
    assert.equal(qr.state.cancelled.length, 0);
    const hints = fake.sent(777).filter((c) => /\/pair/.test(c.body.text));
    assert.equal(hints.length, 1, 'only one guidance message per 10 minutes');
    assert.ok(fake.calls.filter((c) => c.method === 'answerCallbackQuery').every((c) => /quyền/.test(c.body.text ?? '')));

    // create a code; a group chat cannot use it (TG8)
    const created = await (await t.api('POST', '/api/telegram/pair-code', {})).json();
    assert.match(created.code, /^\d{6}$/);
    fake.msg(TG_TOKEN_A, -4000, `/pair ${created.code}`, { type: 'group' });
    assert.ok(await waitUntil(() => fake.sent(-4000).length > 0));
    let state = await (await t.api('GET', '/api/telegram')).json();
    assert.equal(state.allowedChats.length, 0);
    assert.ok(!JSON.stringify(state).includes(created.code), 'GET never returns the code');

    // wrong code then right code from a private chat
    fake.msg(TG_TOKEN_A, 555, '/pair 000000');
    fake.msg(TG_TOKEN_A, 555, `/pair ${created.code}`);
    assert.ok(await waitUntil(async () => (await (await t.api('GET', '/api/telegram')).json()).allowedChats.length === 1));
    state = await (await t.api('GET', '/api/telegram')).json();
    assert.deepEqual(state.allowedChats, [{ id: '555' }]);
    assert.match(await fs.readFile(t.envPath, 'utf8'), /^TELEGRAM_ALLOWED_CHAT_IDS=555$/m);
    assert.equal(state.pairing.active, false);

    // single use: another chat replaying the code fails
    fake.msg(TG_TOKEN_A, 556, `/pair ${created.code}`);
    assert.ok(await waitUntil(() => fake.sent(556).length > 0));
    state = await (await t.api('GET', '/api/telegram')).json();
    assert.equal(state.allowedChats.length, 1);

    // paired chat is live immediately (no restart)
    fake.msg(TG_TOKEN_A, 555, '/help');
    assert.ok(await waitUntil(() => fake.sent(555).some((c) => /AI Control Plane/.test(c.body.text))));
  } finally {
    await t.close();
    await fake.close();
  }
});

test('TG6b: a failed .env write leaves chat add/remove state unchanged and the bot enforcing the old list', async () => {
  const fake = await startFakeTelegram(new Set([TG_TOKEN_A]));
  const t = await startTgApp({
    fake,
    botToken: TG_TOKEN_A,
    envText: `TELEGRAM_BOT_TOKEN=${TG_TOKEN_A}\nTELEGRAM_ALLOWED_CHAT_IDS=123\n`,
    allowedChatIds: ['123'],
    chatRunner: async () => ({ text: 'ok', usage: {} }),
    queueRunner: fakeQueueRunner(),
  });
  try {
    assert.ok(await waitUntil(() => fake.calls.some((c) => c.method === 'getUpdates')));
    // force every .env write to fail: replace the file with a directory
    await fs.rm(t.envPath);
    await fs.mkdir(t.envPath);

    // revoke fails -> error, chat 123 is still allowed (state and bot unchanged)
    const del = await t.api('DELETE', '/api/telegram/chats/123');
    assert.equal(del.status, 500);
    assert.ok(!JSON.stringify(await del.json()).includes(TG_TOKEN_A));
    let state = await (await t.api('GET', '/api/telegram')).json();
    assert.deepEqual(state.allowedChats, [{ id: '123' }]);

    // add fails (pair) -> chat 555 is NOT authorized and gets no chat access
    const created = await (await t.api('POST', '/api/telegram/pair-code', {})).json();
    fake.msg(TG_TOKEN_A, 555, `/pair ${created.code}`);
    await new Promise((r) => setTimeout(r, 300));
    state = await (await t.api('GET', '/api/telegram')).json();
    assert.deepEqual(state.allowedChats, [{ id: '123' }]);
    fake.msg(TG_TOKEN_A, 555, 'hello');
    await new Promise((r) => setTimeout(r, 200));
    assert.ok(!fake.sent(555).some((c) => /^ok$/.test(c.body.text)), 'unauthorized chat gets no AI answer');

    // restore a real file: revoke now works and the bot rejects the revoked chat
    await fs.rm(t.envPath, { recursive: true });
    await fs.writeFile(t.envPath, `TELEGRAM_BOT_TOKEN=${TG_TOKEN_A}\nTELEGRAM_ALLOWED_CHAT_IDS=123\n`);
    assert.equal((await t.api('DELETE', '/api/telegram/chats/123')).status, 200);
    const before = fake.sent(123).length;
    fake.msg(TG_TOKEN_A, 123, 'still there?');
    await new Promise((r) => setTimeout(r, 300));
    assert.ok(!fake.sent(123).slice(before).some((c) => /^ok$/.test(c.body.text)), 'revoked chat is refused');
  } finally {
    await t.close();
    await fake.close();
  }
});

test('TG9/TG10/TG12/TG13: chat is tool-less, AGY refused, menu/commands registered, poll loop never blocked', async () => {
  const fake = await startFakeTelegram(new Set([TG_TOKEN_A]));
  const qr = fakeQueueRunner();
  const calls = [];
  let release = null;
  const chatRunner = async (opts) => {
    calls.push(opts);
    if (opts.prompt.includes('SLOW')) {
      await new Promise((r) => {
        release = r;
        setTimeout(r, 1500);
      });
    }
    if (opts.prompt.includes('TOOLY')) {
      opts.onEvent({ kind: 'tool_call', name: 'Read', input: {} });
      return { text: 'TOP-SECRET-FILE-CONTENT', usage: {} };
    }
    const lastUser = opts.prompt.split('\n').filter((l) => l.startsWith('[User]')).pop();
    return { text: `answer to: ${lastUser}`, usage: { inputTokens: 5, outputTokens: 5 } };
  };
  const t = await startTgApp({
    fake,
    botToken: TG_TOKEN_A,
    allowedChatIds: ['123'],
    chatRunner,
    queueRunner: qr,
    chat: { historyTurns: 3 },
  });
  try {
    // TG12: commands registered + /menu keyboard + callbacks always answered
    assert.ok(await waitUntil(() => fake.calls.some((c) => c.method === 'setMyCommands')));
    const names = fake.calls.find((c) => c.method === 'setMyCommands').body.commands.map((c) => c.command);
    for (const n of ['menu', 'chat', 'new', 'status', 'digest', 'quota', 'workspaces', 'task', 'goal', 'cancel', 'help', 'id']) {
      assert.ok(names.includes(n), n);
    }
    assert.ok(!names.includes('pair'));
    fake.msg(TG_TOKEN_A, 123, '/menu');
    assert.ok(await waitUntil(() => fake.sent(123).some((c) => c.body.reply_markup?.inline_keyboard?.length >= 3)));
    fake.cb(TG_TOKEN_A, 123, 'menu:status');
    assert.ok(await waitUntil(() => fake.sent(123).some((c) => /TRẠNG THÁI/.test(c.body.text))));
    fake.cb(TG_TOKEN_A, 123, 'bogus:thing');
    assert.ok(await waitUntil(() => fake.calls.filter((c) => c.method === 'answerCallbackQuery').length >= 2));

    // TG9: plain chat, no tools, isolated cwd, prompt contains only the transcript
    fake.msg(TG_TOKEN_A, 123, 'msg 1');
    assert.ok(await waitUntil(() => fake.sent(123).some((c) => /answer to: \[User\] msg 1/.test(c.body.text))));
    const first = calls[0];
    assert.deepEqual(first.tools, []);
    assert.equal(first.noSessionPersistence, true);
    assert.equal(first.safeMode, true);
    assert.equal(first.strictMcp, true);
    assert.equal(first.maxTurns, 1);
    assert.ok(!path.resolve(first.cwd).startsWith(path.resolve(t.tmpRoot)), 'cwd is outside workspace/project root');
    assert.ok(!first.prompt.includes(t.tmpRoot));
    const cwdLow = path.resolve(first.cwd).toLowerCase();
    assert.ok(!cwdLow.includes(os.userInfo().username.toLowerCase()), 'chat cwd does not expose the OS user name');
    assert.ok(!cwdLow.startsWith(path.resolve(os.homedir()).toLowerCase()), 'chat cwd is outside the home directory');
    const args = buildClaudeArgs({ model: 'sonnet', maxTurns: 1, tools: [], safeMode: true, strictMcp: true, noSessionPersistence: true, disableSlashCommands: true });
    assert.equal(args[args.indexOf('--tools') + 1], '');
    assert.ok(args.includes('--safe-mode') && args.includes('--strict-mcp-config'));
    assert.ok(!buildClaudeArgs({ model: 'sonnet', maxTurns: 1 }).includes('--tools'), 'default argv unchanged');

    // AGY refused, provider stays claude
    fake.msg(TG_TOKEN_A, 123, '/chat agy');
    assert.ok(await waitUntil(() => fake.sent(123).some((c) => /AGY chat chưa hỗ trợ/.test(c.body.text))));
    assert.notEqual(t.store.getChatProvider('123'), 'agy');
    fake.msg(TG_TOKEN_A, 123, '/chat claude');
    assert.ok(await waitUntil(() => t.store.getChatProvider('123') === 'claude'));

    // TG10: history limited to N=3 turns
    for (const n of [2, 3, 4, 5]) {
      const before = fake.sent(123).length;
      fake.msg(TG_TOKEN_A, 123, `msg ${n}`);
      assert.ok(await waitUntil(() => fake.sent(123).slice(before).some((c) => new RegExp(`answer to: .*msg ${n}`).test(c.body.text))));
    }
    assert.ok(t.store.getChatHistory('123', 100).length <= 6);
    const last = calls[calls.length - 1];
    assert.ok(!last.prompt.includes('msg 1') && last.prompt.includes('msg 4') && last.prompt.includes('msg 5'));
    fake.msg(TG_TOKEN_A, 123, '/new');
    assert.ok(await waitUntil(() => t.store.getChatHistory('123', 100).length === 0));

    // replying to an unrelated message becomes a chat, never a task
    fake.msg(TG_TOKEN_A, 123, 'unrelated reply', { reply: { message_id: 4242 } });
    assert.ok(await waitUntil(() => fake.sent(123).some((c) => /answer to: \[User\] unrelated reply/.test(c.body.text))));
    assert.equal(qr.state.submitted.length, 0);

    // tool_call => response dropped, nothing stored, content never sent
    fake.msg(TG_TOKEN_A, 123, 'TOOLY please');
    assert.ok(await waitUntil(() => fake.sent(123).some((c) => /đã chặn/.test(c.body.text))));
    assert.ok(!fake.sent(123).some((c) => /TOP-SECRET/.test(c.body.text)));
    assert.ok(!t.store.getChatHistory('123', 100).some((m) => /TOOLY|TOP-SECRET/.test(m.content)));

    // TG13: a slow chat does not block callbacks
    fake.msg(TG_TOKEN_A, 123, 'SLOW question');
    assert.ok(await waitUntil(() => calls.some((c) => c.prompt.includes('SLOW'))));
    fake.cb(TG_TOKEN_A, 123, 'cancel:run-xyz');
    assert.ok(await waitUntil(() => qr.state.cancelled.includes('run-xyz'), 1000), 'callback handled while chat runs');
    assert.ok(!fake.sent(123).some((c) => /answer to: \[User\] SLOW/.test(c.body.text)), 'chat still in flight');
    release?.();
  } finally {
    await t.close();
    await fake.close();
  }
});

test('TG10b: Reply-to-Iterate still creates a follow-up task when replying to a known result message', async () => {
  const fake = await startFakeTelegram(new Set([TG_TOKEN_A]));
  const qr = fakeQueueRunner();
  let chatCalls = 0;
  const t = await startTgApp({
    fake,
    botToken: TG_TOKEN_A,
    allowedChatIds: ['123'],
    queueRunner: qr,
    chatRunner: async () => {
      chatCalls += 1;
      return { text: 'x', usage: {} };
    },
  });
  try {
    // the app uses its own store; seed the same run + reply map there
    const seeded = t.store.enqueueRun({ workspace: 'demo-project', task: 'parent task' });
    t.store.setSetting('telegramReplyMap', { '123:900': seeded.id });
    // bot reads the reply map at start, so restart it through a token refresh
    assert.equal((await t.api('PUT', '/api/telegram/token', { token: TG_TOKEN_A })).status, 200);
    assert.ok(await waitUntil(() => fake.calls.some((c) => c.method === 'getUpdates')));
    fake.msg(TG_TOKEN_A, 123, 'please also add tests', { reply: { message_id: 900 } });
    assert.ok(await waitUntil(() => qr.state.submitted.length === 1));
    assert.equal(qr.state.submitted[0].source, 'telegram:reply');
    assert.equal(chatCalls, 0);
  } finally {
    await t.close();
    await fake.close();
  }
});

async function startPickerFixture(taskText = '/task demo-project | lam X', qr = fakeQueueRunner()) {
  const fake = await startFakeTelegram(new Set([TG_TOKEN_A]));
  const t = await startTgApp({ fake, botToken: TG_TOKEN_A, allowedChatIds: ['123'], queueRunner: qr });
  assert.ok(await waitUntil(() => fake.calls.some((c) => c.method === 'getUpdates')));
  const pickerMsgs = () => fake.sent(123).filter((c) => c.body.reply_markup?.inline_keyboard?.[0]?.[0]?.callback_data?.startsWith('tp:'));
  fake.msg(TG_TOKEN_A, 123, taskText, { from: { id: 77 } });
  assert.ok(await waitUntil(() => pickerMsgs().length === 1));
  const picker = pickerMsgs()[0];
  const token = picker.body.reply_markup.inline_keyboard[2][0].callback_data.split(':')[1];
  const press = (suffix, extra = {}) =>
    fake.cb(TG_TOKEN_A, extra.chatId ?? 123, `tp:${token}:${suffix}`, {
      from: extra.from ?? { id: 77 },
      messageId: extra.messageId ?? picker.messageId,
    });
  const edits = () => fake.calls.filter((c) => c.method === 'editMessageText');
  const answers = () => fake.calls.filter((c) => c.method === 'answerCallbackQuery');
  return { fake, qr, t, picker, token, press, edits, answers, pickerMsgs };
}

async function closePickerFixture(f) {
  await f.t.close();
  await f.fake.close();
}

test('TP1: /task without mode flags shows a picker and enqueues nothing', async () => {
  const f = await startPickerFixture();
  try {
    const kb = f.picker.body.reply_markup.inline_keyboard;
    assert.equal(kb.length, 3);
    assert.equal(kb[0].length, 3);
    assert.equal(kb[1].length, 3);
    for (const row of kb) for (const b of row) assert.ok(Buffer.byteLength(b.callback_data) <= 64);
    assert.match(f.picker.body.text, /Autopilot/);
    assert.equal(f.qr.state.submitted.length, 0);
  } finally {
    await closePickerFixture(f);
  }
});

test('TP2: /task with a mode flag skips the picker and enqueues immediately', async () => {
  const fake = await startFakeTelegram(new Set([TG_TOKEN_A]));
  const qr = fakeQueueRunner();
  const t = await startTgApp({ fake, botToken: TG_TOKEN_A, allowedChatIds: ['123'], queueRunner: qr });
  try {
    assert.ok(await waitUntil(() => fake.calls.some((c) => c.method === 'getUpdates')));
    fake.msg(TG_TOKEN_A, 123, '/task demo-project --trusted | x', { from: { id: 77 } });
    fake.msg(TG_TOKEN_A, 123, '/task demo-project --agy | y', { from: { id: 77 } });
    assert.ok(await waitUntil(() => qr.state.submitted.length === 2));
    assert.equal(qr.state.submitted[0].autopilotMode, 'trusted');
    assert.equal(qr.state.submitted[1].preset, 'agy');
    const pickers = fake.sent(123).filter((c) => JSON.stringify(c.body.reply_markup ?? {}).includes('tp:'));
    assert.equal(pickers.length, 0);
  } finally {
    await t.close();
    await fake.close();
  }
});

test('TP3: toggles edit the same message, Run submits the chosen modes with overnight forcing a branch', async () => {
  const f = await startPickerFixture();
  try {
    f.press('a:o');
    assert.ok(await waitUntil(() => f.edits().length >= 1));
    f.press('p:c');
    assert.ok(await waitUntil(() => f.edits().length >= 2));
    const toggled = f.edits()[1].body;
    assert.equal(toggled.message_id, f.picker.messageId);
    assert.match(toggled.text, /Nhánh: có/);
    const labels = toggled.reply_markup.inline_keyboard.flat().filter((b) => b.text.startsWith('✅')).map((b) => b.text);
    assert.deepEqual(labels, ['✅ 🌙 Overnight', '✅ Claude']);
    f.press('run');
    assert.ok(await waitUntil(() => f.qr.state.submitted.length === 1));
    const s = f.qr.state.submitted[0];
    assert.equal(s.autopilotMode, 'overnight');
    assert.equal(s.preset, 'claude');
    assert.equal(s.gitBranch, true);
    assert.equal(s.source, 'telegram');
    assert.equal(s.runtimeConfig, null);
    assert.ok(await waitUntil(() => f.edits().length >= 3));
    const last = f.edits()[2].body;
    assert.equal(last.reply_markup.inline_keyboard[0][0].callback_data, 'cancel:child-run-0001');
  } finally {
    await closePickerFixture(f);
  }
});

test('TP4: Run without touching anything keeps defaults (no preset/autopilot passed) and the picker shows them', async () => {
  const f = await startPickerFixture();
  try {
    assert.match(f.picker.body.text, /Trusted \(mặc định\)/);
    assert.match(f.picker.body.text, /Hybrid \(mặc định\)/);
    f.press('run');
    assert.ok(await waitUntil(() => f.qr.state.submitted.length === 1));
    const s = f.qr.state.submitted[0];
    assert.equal(s.preset, undefined);
    assert.equal(s.autopilotMode, undefined);
    assert.equal(s.gitBranch, false);
  } finally {
    await closePickerFixture(f);
  }
});

test('TP5: double Run and Run after Cancel never create more than one task', async () => {
  const f = await startPickerFixture();
  try {
    f.press('run');
    f.press('run');
    assert.ok(await waitUntil(() => f.answers().length >= 2));
    assert.ok(await waitUntil(() => f.fake.calls.filter((c) => c.method === 'answerCallbackQuery').length >= 2));
    assert.equal(f.qr.state.submitted.length, 1);
  } finally {
    await closePickerFixture(f);
  }
  const g = await startPickerFixture();
  try {
    g.press('x');
    assert.ok(await waitUntil(() => g.edits().some((c) => /Đã huỷ/.test(c.body.text))));
    assert.equal(g.edits().at(-1).body.reply_markup, undefined);
    g.press('run');
    assert.ok(await waitUntil(() => g.edits().some((c) => /hết hạn/.test(c.body.text))));
    assert.equal(g.qr.state.submitted.length, 0);
  } finally {
    await closePickerFixture(g);
  }
});

test('TP6: only the same user on the same message can use the picker', async () => {
  const f = await startPickerFixture();
  try {
    f.press('run', { chatId: 999 });
    f.press('run', { from: { id: 88 } });
    f.press('run', { messageId: 4242 });
    assert.ok(await waitUntil(() => f.answers().length >= 3));
    assert.ok(await waitUntil(() => f.fake.calls.filter((c) => c.method === 'answerCallbackQuery').length >= 3));
    assert.equal(f.qr.state.submitted.length, 0);
    f.press('run');
    assert.ok(await waitUntil(() => f.qr.state.submitted.length === 1));
  } finally {
    await closePickerFixture(f);
  }
});

test('TP7: unknown or expired picker token shows an expiry notice and enqueues nothing', async () => {
  const f = await startPickerFixture();
  try {
    f.fake.cb(TG_TOKEN_A, 123, 'tp:zzzzzzzz:run', { from: { id: 77 }, messageId: 55 });
    assert.ok(await waitUntil(() => f.edits().some((c) => c.body.message_id === 55 && /hết hạn/.test(c.body.text))));
    assert.ok(f.answers().some((c) => c.body.show_alert === true));
    assert.equal(f.qr.state.submitted.length, 0);
  } finally {
    await closePickerFixture(f);
  }
});

test('TP8: thinking, --branch and --push flags are carried through the picker', async () => {
  const f = await startPickerFixture('/task demo-project --high --branch --push | x');
  try {
    f.press('run');
    assert.ok(await waitUntil(() => f.qr.state.submitted.length === 1));
    const s = f.qr.state.submitted[0];
    assert.deepEqual(s.runtimeConfig, { thinkingLevel: 'high' });
    assert.equal(s.gitBranch, true);
    assert.equal(s.gitPush, true);
  } finally {
    await closePickerFixture(f);
  }
});

test('TP9: Reply-to-Iterate carries the parent thinkingLevel', async () => {
  const fake = await startFakeTelegram(new Set([TG_TOKEN_A]));
  const qr = fakeQueueRunner();
  const t = await startTgApp({ fake, botToken: TG_TOKEN_A, allowedChatIds: ['123'], queueRunner: qr });
  try {
    const seeded = t.store.enqueueRun({ workspace: 'demo-project', task: 'parent task', runtimeConfig: { thinkingLevel: 'high' } });
    t.store.setSetting('telegramReplyMap', { '123:900': seeded.id });
    assert.equal((await t.api('PUT', '/api/telegram/token', { token: TG_TOKEN_A })).status, 200);
    assert.ok(await waitUntil(() => fake.calls.some((c) => c.method === 'getUpdates')));
    fake.msg(TG_TOKEN_A, 123, 'more please', { reply: { message_id: 900 } });
    assert.ok(await waitUntil(() => qr.state.submitted.length === 1));
    assert.deepEqual(qr.state.submitted[0].runtimeConfig, { thinkingLevel: 'high' });
  } finally {
    await t.close();
    await fake.close();
  }
});

test('TP10: a failing submit edits the picker into an error without buttons', async () => {
  const f = await startPickerFixture('/task bad-ws | x');
  try {
    f.press('run');
    assert.ok(await waitUntil(() => f.edits().some((c) => /Không thể tạo task/.test(c.body.text))));
    assert.equal(f.edits().at(-1).body.reply_markup, undefined);
    assert.equal(f.qr.state.submitted.length, 0);
  } finally {
    await closePickerFixture(f);
  }
});

async function startDirectPicker({ pickerTtlMs, runtimeConfig } = {}) {
  const fake = await startFakeTelegram(new Set([TG_TOKEN_A]));
  const qr = fakeQueueRunner();
  const store = createStore(':memory:');
  if (runtimeConfig) store.setSetting('runtimeConfig', runtimeConfig);
  const bot = startTelegramBot({
    botToken: TG_TOKEN_A,
    apiBaseUrl: fake.url,
    allowedChatIds: ['123'],
    store,
    queueRunner: qr,
    smartGate: { bus: new EventEmitter(), listPending: () => [] },
    quotaMonitor: { getFullReport: async () => null },
    listWorkspaces: async () => [],
    routing: { defaultPreset: 'hybrid' },
    ...(pickerTtlMs === undefined ? {} : { pickerTtlMs }),
  });
  assert.ok(await waitUntil(() => fake.calls.some((c) => c.method === 'getUpdates')));
  const pickerMsgs = () => fake.sent(123).filter((c) => c.body.reply_markup?.inline_keyboard?.[0]?.[0]?.callback_data?.startsWith('tp:'));
  const tokenOf = (picker) => picker.body.reply_markup.inline_keyboard[2][0].callback_data.split(':')[1];
  const press = (picker, suffix) =>
    fake.cb(TG_TOKEN_A, 123, `tp:${tokenOf(picker)}:${suffix}`, { from: { id: 77 }, messageId: picker.messageId });
  const edits = () => fake.calls.filter((c) => c.method === 'editMessageText');
  return {
    fake,
    qr,
    pickerMsgs,
    press,
    edits,
    send: (text) => fake.msg(TG_TOKEN_A, 123, text, { from: { id: 77 } }),
    async close() {
      await bot.stop();
      await fake.close();
    },
  };
}

test('TP11: picker TTL expiry answers "expired" and enqueues nothing', async () => {
  const f = await startDirectPicker({ pickerTtlMs: 50 });
  try {
    f.send('/task demo-project | lam X');
    assert.ok(await waitUntil(() => f.pickerMsgs().length === 1));
    await new Promise((r) => setTimeout(r, 120));
    f.press(f.pickerMsgs()[0], 'run');
    assert.ok(await waitUntil(() => f.edits().some((c) => /hết hạn/.test(c.body.text))));
    assert.equal(f.qr.state.submitted.length, 0);
  } finally {
    await f.close();
  }
});

test('TP12: the 50-entry cap evicts the oldest picker only', async () => {
  const f = await startDirectPicker();
  try {
    for (let i = 0; i < 51; i += 1) f.send(`/task demo-project | task ${i}`);
    assert.ok(await waitUntil(() => f.pickerMsgs().length === 51, 15000));
    const pickers = f.pickerMsgs();
    f.press(pickers[0], 'run');
    assert.ok(await waitUntil(() => f.edits().some((c) => c.body.message_id === pickers[0].messageId && /hết hạn/.test(c.body.text))));
    assert.equal(f.qr.state.submitted.length, 0);
    f.press(pickers[1], 'run');
    assert.ok(await waitUntil(() => f.qr.state.submitted.length === 1));
    assert.equal(f.qr.state.submitted[0].task, 'task 1');
  } finally {
    await f.close();
  }
});

test('TP13: the picker pre-selects the saved runtimeConfig preset and autopilot', async () => {
  const f = await startDirectPicker({ runtimeConfig: { preset: 'claude', autopilotMode: 'guarded' } });
  try {
    f.send('/task demo-project | lam X');
    assert.ok(await waitUntil(() => f.pickerMsgs().length === 1));
    const picker = f.pickerMsgs()[0];
    assert.match(picker.body.text, /Guarded \(mặc định\)/);
    assert.match(picker.body.text, /Claude \(mặc định\)/);
    const labels = picker.body.reply_markup.inline_keyboard.flat().filter((b) => b.text.startsWith('✅')).map((b) => b.text);
    assert.deepEqual(labels, ['✅ 🛡️ Guarded', '✅ Claude']);
    f.press(picker, 'run');
    assert.ok(await waitUntil(() => f.qr.state.submitted.length === 1));
    assert.equal(f.qr.state.submitted[0].preset, undefined);
    assert.equal(f.qr.state.submitted[0].autopilotMode, undefined);
  } finally {
    await f.close();
  }
});

test('TP14: toggling overnight and back restores the original --branch state', async () => {
  const f = await startPickerFixture();
  try {
    f.press('a:o');
    assert.ok(await waitUntil(() => f.edits().length >= 1));
    assert.match(f.edits()[0].body.text, /Nhánh: có/);
    f.press('a:t');
    assert.ok(await waitUntil(() => f.edits().length >= 2));
    assert.doesNotMatch(f.edits()[1].body.text, /Nhánh/);
    f.press('run');
    assert.ok(await waitUntil(() => f.qr.state.submitted.length === 1));
    assert.equal(f.qr.state.submitted[0].autopilotMode, 'trusted');
    assert.equal(f.qr.state.submitted[0].gitBranch, false);
  } finally {
    await closePickerFixture(f);
  }
  const g = await startPickerFixture('/task demo-project --branch | x');
  try {
    g.press('a:o');
    g.press('a:g');
    assert.ok(await waitUntil(() => g.edits().length >= 2));
    assert.match(g.edits()[1].body.text, /Nhánh: có/);
    g.press('run');
    assert.ok(await waitUntil(() => g.qr.state.submitted.length === 1));
    assert.equal(g.qr.state.submitted[0].gitBranch, true);
  } finally {
    await closePickerFixture(g);
  }
});

test('TP15: callbacks from a non-allowed chat or without `from` are rejected with no side effect', async () => {
  const f = await startPickerFixture();
  try {
    f.press('run', { chatId: 999 });
    assert.ok(await waitUntil(() => f.answers().some((c) => /Không có quyền/.test(c.body.text ?? ''))));
    f.fake.cb(TG_TOKEN_A, 123, `tp:${f.token}:run`, { messageId: f.picker.messageId });
    assert.ok(await waitUntil(() => f.answers().some((c) => /Chỉ người tạo/.test(c.body.text ?? ''))));
    assert.equal(f.qr.state.submitted.length, 0);
    assert.equal(f.edits().length, 0);
    f.press('run');
    assert.ok(await waitUntil(() => f.qr.state.submitted.length === 1));
  } finally {
    await closePickerFixture(f);
  }
});

test('TP16: Cancel during an in-flight Run does not claim cancellation and the task is enqueued once', async () => {
  const qr = fakeQueueRunner();
  const realSubmit = qr.submitTask;
  let release;
  const gate = new Promise((r) => (release = r));
  qr.submitTask = async (opts) => {
    await gate;
    return realSubmit(opts);
  };
  const f = await startPickerFixture('/task demo-project | lam X', qr);
  try {
    f.press('run');
    f.press('x');
    assert.ok(await waitUntil(() => f.answers().some((c) => /không huỷ được/.test(c.body.text ?? ''))));
    assert.equal(f.qr.state.submitted.length, 0);
    release();
    assert.ok(await waitUntil(() => f.qr.state.submitted.length === 1));
    assert.ok(await waitUntil(() => f.edits().some((c) => /Đã xếp hàng/.test(c.body.text))));
    assert.equal(f.edits().some((c) => /Đã huỷ/.test(c.body.text)), false);
    assert.equal(f.qr.state.submitted.length, 1);
  } finally {
    release();
    await closePickerFixture(f);
  }
});

test('TP17: prototype keys in picker callback data are rejected', async () => {
  const f = await startPickerFixture();
  try {
    for (const bad of ['a:__proto__', 'a:constructor', 'p:__proto__', 'p:toString', 'p:hasOwnProperty']) f.press(bad);
    assert.ok(await waitUntil(() => f.answers().filter((c) => c.body.text === 'Không hợp lệ.').length === 5));
    assert.equal(f.edits().length, 0);
    assert.equal(f.qr.state.submitted.length, 0);
    f.press('run');
    assert.ok(await waitUntil(() => f.qr.state.submitted.length === 1));
    assert.equal(f.qr.state.submitted[0].preset, undefined);
    assert.equal(f.qr.state.submitted[0].autopilotMode, undefined);
  } finally {
    await closePickerFixture(f);
  }
});

test('TG10/TG11: chat service caps, history, token cap and provider breaker; chat never counts as a run', async () => {
  const store = createStore(':memory:');
  try {
    let calls = 0;
    const runner = async () => {
      calls += 1;
      return { text: 'ok', usage: { inputTokens: 1, outputTokens: 1 } };
    };
    const mk = (chat, limits = {}, health = null) =>
      createChatService({
        config: { claude: { bin: 'claude' }, models: { debugger: 'sonnet' }, limits, telegram: { chat } },
        store,
        providerHealth: health,
        runClaudeFn: runner,
        cwd: path.join(os.tmpdir(), 'mao-chat-cwd-test'),
      });

    const capped = mk({ historyTurns: 10, maxPerDay: 2, maxInputChars: 100, timeoutMs: 1000 });
    assert.equal((await capped.ask('1', 'a')).ok, true);
    assert.equal((await capped.ask('1', 'b')).ok, true);
    const third = await capped.ask('1', 'c');
    assert.deepEqual([third.ok, third.reason], [false, 'daily_cap']);
    assert.equal(calls, 2);
    assert.equal((await capped.ask('2', 'x'.repeat(101))).reason, 'too_long');
    assert.equal(store.countRunsStartedSince(new Date(0).toISOString()), 0, 'chat does not create runs');

    const unlimited = mk({ historyTurns: 10, maxPerDay: 0, maxInputChars: 100, timeoutMs: 1000 });
    for (let i = 0; i < 4; i++) assert.equal((await unlimited.ask('1', `m${i}`)).ok, true);

    const before = calls;
    const tokenCapped = mk({ historyTurns: 10, maxPerDay: 0, maxInputChars: 4000, timeoutMs: 1000 }, { maxTokensPerRun: 10 });
    assert.equal((await tokenCapped.ask('3', 'y'.repeat(400))).reason, 'token_cap');
    const down = mk({ historyTurns: 10, maxPerDay: 0, maxInputChars: 4000, timeoutMs: 1000 }, {}, { isDown: (p) => p === 'claude' });
    assert.equal((await down.ask('4', 'hi')).reason, 'provider_down');
    assert.equal(calls, before, 'runner not called for refused requests');

    assert.deepEqual(unlimited.setProvider('9', 'agy'), { ok: false, reason: 'agy_unsupported' });
    assert.equal(unlimited.getProvider('9'), 'claude');
  } finally {
    store.close();
  }
});

test('TG14: parseCommand is exact and splitMessage never loses content or cuts surrogate pairs', () => {
  assert.deepEqual(parseCommand('/task@my_bot do x', 'my_bot'), { cmd: 'task', arg: 'do x' });
  assert.equal(parseCommand('/task@other_bot do x', 'my_bot').cmd, null);
  assert.equal(parseCommand('/taskfoo bar').cmd, 'taskfoo');
  assert.equal(parseCommand('/cancelx').cmd, 'cancelx');
  assert.equal(parseCommand('/goals x').cmd, 'goals');
  assert.equal(parseCommand('hello'), null);
  assert.deepEqual(parseCommand('/cancel  abc '), { cmd: 'cancel', arg: 'abc' });

  const lines = Array.from({ length: 900 }, (_, i) => `line ${String(i).padStart(4, '0')} xx`);
  const text = lines.join('\n');
  assert.ok(text.length > 9000);
  const parts = splitMessage(text, 4000);
  assert.ok(parts.length >= 3);
  assert.ok(parts.every((p) => p.length <= 4000));
  assert.equal(parts.join('\n'), text);

  const emoji = '😀'.repeat(4000);
  const emojiParts = splitMessage(emoji, 4000);
  assert.ok(emojiParts.length >= 2);
  assert.ok(emojiParts.every((p) => p.length <= 4000 && !/[\ud800-\udbff]$/.test(p) && !/^[\udc00-\udfff]/.test(p)));
  assert.equal(emojiParts.join(''), emoji);
});

test('T8: cancelRun cancels a queued run (Telegram /cancel includes the queue)', () => {
  const store = createStore(':memory:');
  const runner = createQueueRunner({
    config: {
      projectRoot: os.tmpdir(),
      limits: { maxConcurrentRuns: 1, maxRunsPerDay: 0 },
      server: {},
      routing: { defaultPreset: 'hybrid', defaultAutopilotMode: 'trusted' },
    },
    store,
    smartGate: null,
    quotaMonitor: null,
    claudeAvailable: false,
    agyAvailable: false,
  });
  runner.stop(); // no worker picks the run up: it stays queued
  try {
    const run = store.enqueueRun({ workspace: 'x', task: 'queued task' });
    assert.equal(store.getRun(run.id).status, 'queued');
    const res = runner.cancelRun(run.id);
    assert.equal(res.cancelling, true);
    assert.equal(res.state, 'cancelled_queued');
    assert.equal(store.getRun(run.id).status, 'cancelled');
    assert.equal(runner.cancelRun('does-not-exist').cancelling, false);
  } finally {
    store.close();
  }
});

test('S1: runtime config ignores model ids that fail the model pattern and keeps the old model', () => {
  const cfg = {
    routing: { defaultPreset: 'hybrid', autoFallback: true, defaultAutopilotMode: 'trusted' },
    agy: { model: 'default', effort: 'high' },
    models: { orchestrator: 'opus', coder: 'opus', debugger: 'sonnet' },
  };
  for (const bad of ['x; rm -rf', 'has space', 'new\nline', 'a'.repeat(101), '$(whoami)']) {
    const res = resolveRuntimeConfig(cfg, { preset: 'custom', roles: { coder: { model: bad } } }, null);
    assert.equal(res.roles.coder.model, 'opus', JSON.stringify(bad));
  }
  const ok = resolveRuntimeConfig(cfg, { preset: 'custom', roles: { coder: { model: ' claude-sonnet-4-6 ' } } }, null);
  assert.equal(ok.roles.coder.model, 'claude-sonnet-4-6');
});

test('S3: schedules enforce name <= 120 and task <= 20000 characters on POST and PATCH', async () => {
  const fake = await startFakeTelegram(new Set());
  const t = await startTgApp({ fake });
  try {
    const base0 = { workspace: 'demo-project', cronExpr: '@daily' };
    const post = (name, task) => t.api('POST', '/api/schedules', { ...base0, name, task });
    assert.equal((await post('n'.repeat(121), 't')).status, 400);
    assert.equal((await post('n', 't'.repeat(20001))).status, 400);
    const created = await post('n'.repeat(120), 't'.repeat(20000));
    assert.equal(created.status, 201);
    const id = (await created.json()).id;
    assert.equal((await t.api('PATCH', `/api/schedules/${id}`, { name: 'n'.repeat(121) })).status, 400);
    assert.equal((await t.api('PATCH', `/api/schedules/${id}`, { task: 't'.repeat(20001) })).status, 400);
    assert.equal((await t.api('PATCH', `/api/schedules/${id}`, { name: 'n'.repeat(120), task: 't'.repeat(20000) })).status, 200);
  } finally {
    await t.close();
    await fake.close();
  }
});

test('I18N: vi/en dictionaries have the same keys and placeholders, including all tg.* and nav.telegram keys', () => {
  const viKeys = Object.keys(viDict).sort();
  const enKeys = Object.keys(enDict).sort();
  assert.deepEqual(viKeys, enKeys);
  const ph = (s) => (String(s).match(/\{\w+\}/g) ?? []).sort().join(',');
  for (const k of viKeys) assert.equal(ph(viDict[k]), ph(enDict[k]), `placeholders differ for ${k}`);
  assert.ok(viKeys.filter((k) => k.startsWith('tg.')).length > 40);
  for (const k of ['nav.telegram', 'nav.telegramSetup', 'hdr.telegramTitle', 'hdr.telegramSub']) {
    assert.ok(k in viDict && k in enDict, k);
  }
});

/* ---- TASK-013: custom role JSON export / import ---- */
const ROLE_IO_FIXTURE = (over = {}) => ({
  label: 'Sec Auditor',
  description: 'desc',
  phase: 'reviewer',
  mode: 'readonly',
  provider: 'agy',
  model: 'gemini-4-carbon-high',
  effort: 'high',
  systemPrompt: 'Audit security.',
  enabled: true,
  ...over,
});
const roleEnvelope = (roles) => ({ format: 'mao-custom-roles', version: 1, roles });

test('R1/R2/R3 roles export envelope, round-trip import, dryRun does not write, import forces enabled=false', () => {
  const store = createStore(':memory:');
  try {
    const a = store.createCustomRole(ROLE_IO_FIXTURE({ label: 'Alpha' }));
    store.createCustomRole(ROLE_IO_FIXTURE({ label: 'Beta', systemPrompt: 'Beta prompt', enabled: false }));
    const exp = store.exportCustomRoles();
    assert.equal(exp.format, 'mao-custom-roles');
    assert.equal(exp.version, 1);
    assert.equal(exp.roles.length, 2);
    for (const r of exp.roles) {
      assert.equal('id' in r, false);
      assert.equal('key' in r, false);
      assert.equal('createdAt' in r, false);
    }
    store.deleteCustomRole(a.id);
    store.deleteCustomRole(store.listCustomRoles()[0].id);
    assert.equal(store.listCustomRoles().length, 0);

    const dry = store.importCustomRoles(exp, { dryRun: true });
    assert.equal(dry.imported.length, 2);
    assert.equal(store.listCustomRoles().length, 0);

    const res = store.importCustomRoles(exp);
    assert.deepEqual(res.imported.sort(), ['Alpha', 'Beta']);
    const list = store.listCustomRoles();
    assert.equal(list.length, 2);
    assert.notEqual(list[0].id, a.id);
    assert.equal(list.every((r) => r.enabled === false), true);
    assert.equal(list.find((r) => r.label === 'Beta').systemPrompt, 'Beta prompt');
    assert.equal(list.find((r) => r.label === 'Alpha').model, 'gemini-4-carbon-high');
  } finally {
    store.close();
  }
});

test('R4 roles import duplicate policy: skip / rename, never overwrite', () => {
  const store = createStore(':memory:');
  try {
    const orig = store.createCustomRole(ROLE_IO_FIXTURE({ label: 'Dup', systemPrompt: 'original' }));
    const payload = roleEnvelope([
      ROLE_IO_FIXTURE({ label: ' dup ', systemPrompt: 'new1' }),
      ROLE_IO_FIXTURE({ label: 'Fresh', systemPrompt: 'f1' }),
      ROLE_IO_FIXTURE({ label: 'FRESH', systemPrompt: 'f2' }),
    ]);
    const skip = store.importCustomRoles(payload, { onDuplicate: 'skip' });
    assert.deepEqual(skip.imported, ['Fresh']);
    assert.equal(skip.skipped.length, 2);
    assert.equal(store.getCustomRole(orig.id).systemPrompt, 'original');
    assert.equal(store.listCustomRoles().length, 2);

    const ren = store.importCustomRoles(payload, { onDuplicate: 'rename' });
    assert.equal(ren.renamed.length, 3);
    assert.ok(ren.imported.includes('dup (2)'));
    assert.ok(ren.imported.includes('Fresh (2)'));
    assert.ok(ren.imported.includes('FRESH (3)'));
    assert.equal(store.getCustomRole(orig.id).systemPrompt, 'original');
    const labels = store.listCustomRoles().map((r) => r.label.toLowerCase());
    assert.equal(new Set(labels).size, labels.length);
  } finally {
    store.close();
  }
});

test('R5/R6/R9 roles import rejects bad payloads, sanitises items, resists prototype pollution', () => {
  const store = createStore(':memory:');
  try {
    for (const bad of [null, [], 'x', { format: 'x', version: 1, roles: [] }, { format: 'mao-custom-roles', version: 2, roles: [{}] }, roleEnvelope('no'), roleEnvelope([])]) {
      assert.throws(() => store.importCustomRoles(bad), /invalid_/);
    }
    assert.throws(() => store.importCustomRoles(roleEnvelope(Array.from({ length: 51 }, (_, i) => ROLE_IO_FIXTURE({ label: `L${i}` })))), /too_many_roles/);

    const long = 'p'.repeat(13000);
    const res = store.importCustomRoles(
      roleEnvelope([
        null,
        [],
        'str',
        ROLE_IO_FIXTURE({ label: '' }),
        ROLE_IO_FIXTURE({ label: 'NoPrompt', systemPrompt: '  ' }),
        ROLE_IO_FIXTURE({ label: 'BadModel', model: 'bad model; rm -rf /' }),
        ROLE_IO_FIXTURE({ label: 'ModelObj', model: { a: 1 } }),
        ROLE_IO_FIXTURE({ label: 'BadEnums', phase: 'zzz', provider: 'evil', effort: 'nope', mode: 'coding' }),
        ROLE_IO_FIXTURE({ label: 'Long', systemPrompt: long }),
        ROLE_IO_FIXTURE({ label: 'PreCoding', phase: 'pre_plan', mode: 'coding' }),
        ROLE_IO_FIXTURE({ label: 'RevCoding', phase: 'reviewer', mode: 'coding' }),
        JSON.parse('{"label":"Pollute","systemPrompt":"x","__proto__":{"polluted":1},"constructor":{"prototype":{"polluted2":1}}}'),
      ]),
    );
    assert.equal(({}).polluted, undefined);
    assert.equal(({}).polluted2, undefined);
    assert.deepEqual(res.rejected.map((r) => r.index), [0, 1, 2, 3, 4, 5, 6]);
    assert.equal(res.rejected[5].reason, 'model_invalid');
    const byLabel = Object.fromEntries(store.listCustomRoles().map((r) => [r.label, r]));
    assert.equal(byLabel.BadEnums.phase, 'reviewer');
    assert.equal(byLabel.BadEnums.mode, 'readonly');
    assert.equal(byLabel.BadEnums.provider, 'agy');
    assert.equal(byLabel.BadEnums.effort, 'high');
    assert.equal(byLabel.Long.systemPrompt.length, 12000);
    assert.equal(byLabel.PreCoding.mode, 'readonly');
    assert.equal(byLabel.RevCoding.mode, 'readonly');
    assert.ok(byLabel.Pollute);
    assert.equal(Object.values(byLabel).every((r) => r.enabled === false), true);
  } finally {
    store.close();
  }
});

test('R7/R8 roles import/export HTTP: auth, route order, body limits', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mao-roleio-'));
  const token = 'c'.repeat(40);
  const store = createStore(':memory:');
  const catalogSvc = createModelCatalog({
    config: { agy: { bin: 'agy' }, keys: { gemini: '' } },
    store,
    agyAvailable: false,
  });
  const app = await startControlPlane(
    {
      projectRoot: tmpDir,
      keys: { gemini: '' },
      claude: { bin: 'claude', warn5hTokens: 3_500_000 },
      agy: { bin: 'agy', model: '', effort: 'high' },
      routing: { defaultPreset: 'hybrid', defaultAutopilotMode: 'trusted', autoFallback: true },
      models: { orchestrator: 'opus', coder: 'opus', debugger: 'sonnet', gemini: 'gemini-2.5-pro', agy: 'default' },
      gemini: { thinkingLevel: 'HIGH' },
      limits: { maxConcurrentRuns: 2, maxDebugRounds: 1, maxReviewRounds: 1, maxAgentTurns: 10, maxAutoDeleteFiles: 3, agentTimeoutMs: 30000, stallTimeoutMs: 30000, commandTimeoutMs: 10000 },
      server: { workspaceRoot: tmpDir, uiToken: token, port: 0, dbPath: ':memory:', inboxFilename: 'AI_TASKS.md' },
      telegram: { botToken: '', allowedChatIds: [] },
    },
    { claudeAvailable: true, agyAvailable: false, disableScheduler: true, disableTelegram: true, disableHealthCheck: true, modelCatalog: catalogSvc },
  );
  try {
    const base = `http://127.0.0.1:${app.port}`;
    const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };

    // R8: auth
    assert.equal((await fetch(`${base}/api/roles/export`)).status, 401);
    assert.equal((await fetch(`${base}/api/roles/import`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status, 401);

    // R1: export reachable (not treated as an id), no secrets
    const expRes = await fetch(`${base}/api/roles/export`, { headers });
    assert.equal(expRes.status, 200);
    assert.match(expRes.headers.get('content-disposition') ?? '', /attachment/);
    const expText = await expRes.text();
    assert.equal(expText.includes(token), false);
    assert.equal(JSON.parse(expText).format, 'mao-custom-roles');

    // import: dryRun then commit
    const payload = roleEnvelope([ROLE_IO_FIXTURE({ label: 'HttpRole' })]);
    const dry = await fetch(`${base}/api/roles/import`, { method: 'POST', headers, body: JSON.stringify({ payload, dryRun: true }) });
    assert.equal(dry.status, 200);
    assert.equal((await dry.json()).customRoles.length, 0);
    const real = await fetch(`${base}/api/roles/import`, { method: 'POST', headers, body: JSON.stringify({ payload }) });
    assert.equal(real.status, 200);
    const realBody = await real.json();
    assert.equal(realBody.customRoles.length, 1);
    assert.equal(realBody.customRoles[0].enabled, false);

    // invalid payload -> 400 with fixed code, never 500
    const badRes = await fetch(`${base}/api/roles/import`, { method: 'POST', headers, body: JSON.stringify({ payload: { format: 'nope' } }) });
    assert.equal(badRes.status, 400);
    assert.equal((await badRes.json()).error, 'invalid_format');
    const noPayload = await fetch(`${base}/api/roles/import`, { method: 'POST', headers, body: '{}' });
    assert.equal(noPayload.status, 400);

    // R7: limits
    const mid = JSON.stringify({ payload: roleEnvelope([ROLE_IO_FIXTURE({ label: 'Big', systemPrompt: 'x'.repeat(12000) })]), pad: 'y'.repeat(100 * 1024) });
    const midRes = await fetch(`${base}/api/roles/import`, { method: 'POST', headers, body: mid });
    assert.equal(midRes.status, 200);
    const plain = await fetch(`${base}/api/roles`, { method: 'POST', headers, body: JSON.stringify({ label: 'X', systemPrompt: 'y'.repeat(100 * 1024) }) });
    assert.equal(plain.status, 413);
    const huge = await fetch(`${base}/api/roles/import`, { method: 'POST', headers, body: JSON.stringify({ pad: 'z'.repeat(1100 * 1024) }) });
    assert.equal(huge.status, 413);
  } finally {
    await app.close();
    store.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('Q1/Q2: parseQuotaResetAt reads real provider messages; getNextResetTime prefers hints (min + 30s)', () => {
  const now = Date.parse('2026-12-09T02:30:00.000Z');
  assert.equal(
    parseQuotaResetAt("You've hit your 5-hour limit · resets 10:40am (Asia/Bangkok)", now),
    '2026-12-09T03:40:00.000Z',
  );
  // Already passed today in that zone -> next day
  assert.equal(parseQuotaResetAt('limit reached, resets 9:00am (Asia/Bangkok)', now), '2026-12-10T02:00:00.000Z');
  const rel = parseQuotaResetAt('Third-party quota reached. Resets in 119h1m42s.', now);
  assert.equal(Date.parse(rel), now + (119 * 3600 + 60 + 42) * 1000);
  assert.equal(parseQuotaResetAt('Resets in 300h', now), null); // beyond 8 days
  assert.equal(parseQuotaResetAt('quota reached | 1000000000', now), null); // epoch in the past
  assert.equal(parseQuotaResetAt('quota reached', now), null);
  assert.equal(parseQuotaResetAt('', now), null);
  assert.doesNotThrow(() => parseQuotaResetAt('resets 1pm (Not/AZone)', now));
  assert.equal(Date.parse(parseQuotaResetAt('resets 1pm (Not/AZone)', now)) > now, true);

  const mon = createQuotaMonitor({ agyAvailable: false });
  const at = Date.now() + 3 * 3600_000;
  const far = Date.now() + 100 * 3600_000;
  assert.equal(
    mon.getNextResetTime({ hints: [new Date(far).toISOString(), new Date(at).toISOString(), 'garbage'] }),
    new Date(at + 30_000).toISOString(),
  );
  const fallback = Date.parse(mon.getNextResetTime({ hints: [] }));
  assert.ok(fallback > Date.now());
});

test('E1: chain error lists every provider in order, redacts secrets, keeps quota detection', () => {
  const quota = new Error("You've hit your 5-hour limit · resets 10:40am (Asia/Bangkok)");
  const agyQ = new Error('Third-party quota reached. Resets in 119h1m42s.');
  const gem = new Error('{"error":{"code":401,"message":"API key AIzaSyA1234567890abcdefghijklmnopqrstuvw invalid"}}');
  const chain = [
    { provider: 'claude', quota: true, summary: summarizeProviderError(quota), resetAt: null },
    { provider: 'agy', quota: true, summary: summarizeProviderError(agyQ), resetAt: null },
    { provider: 'gemini', quota: false, summary: summarizeProviderError(gem), resetAt: null },
  ];
  const err = buildChainError('planner', chain);
  assert.equal(err.code, 'ALL_PROVIDERS_FAILED');
  assert.ok(err.message.indexOf('claude:') < err.message.indexOf('agy:'));
  assert.ok(err.message.indexOf('agy:') < err.message.indexOf('gemini:'));
  assert.ok(!/AIza/.test(err.message));
  assert.ok(!err.message.includes('{'));
  assert.equal(isQuotaOrRateLimitError(err), true);
  const hard = buildChainError('planner', [
    { provider: 'claude', quota: false, summary: 'not installed', resetAt: null },
    { provider: 'agy', quota: false, summary: 'exit 2', resetAt: null },
  ]);
  assert.equal(isQuotaOrRateLimitError(hard), false);
  assert.ok(summarizeProviderError(new Error('x'.repeat(1000))).length <= 161);
});

test('S1: provider error summaries redact OAuth, Bearer and header credentials', () => {
  const cases = [
    ['tok ya29.a0AfH6SMBxxxxxxxxxxxxxxxxxxxx', ['ya29.', 'a0AfH6SMB']],
    ['Authorization: Bearer abcDEF123456789xyz', ['abcDEF123456789xyz']],
    ['x-goog-api-key: SECRETVALUE123456', ['SECRETVALUE123456']],
    ['sent bearer lowercaseTOKEN987654 to server', ['lowercaseTOKEN987654']],
    ['line one\nAuthorization: Bearer multiLineTok12345\nline three', ['multiLineTok12345']],
    ['GET /v1?key=QUERYKEYVALUE12345&x=1 failed', ['QUERYKEYVALUE12345']],
    [`${'a'.repeat(150)}ya29.${'q'.repeat(40)}`, ['ya29.', 'qqqqqqqq']],
  ];
  for (const [input, secrets] of cases) {
    const out = summarizeProviderError(new Error(input));
    for (const secret of secrets) assert.ok(!out.includes(secret), `leaked ${secret} in: ${out}`);
    const chainMsg = buildChainError('planner', [{ provider: 'claude', quota: false, summary: out, resetAt: null }]).message;
    for (const secret of secrets) assert.ok(!chainMsg.includes(secret));
  }
});

test('S2: summarizeProviderError is linear on many braces and keeps text after JSON', () => {
  const started = Date.now();
  const out = summarizeProviderError(new Error('{'.repeat(100_000)));
  assert.ok(Date.now() - started < 1000);
  assert.ok(out.length <= 161);
  assert.equal(
    summarizeProviderError(new Error('failed {"a":{"b":1}} then quota reached {"c":2} tail')),
    'failed then quota reached tail',
  );
});

test('S1b: secrets straddling the 8000-char scan cap do not leak; redact is linear on 1MB', () => {
  const big = '{' + 'a'.repeat(7900) + '}';
  const variants = [
    ['AIza' + 'B'.repeat(35), ['AIza', 'BBBB']],
    ['ya29.' + 'Q'.repeat(40), ['ya29', 'QQQQ']],
    ['Bearer ' + 'Z'.repeat(40), ['Bearer Z', 'ZZZZ']],
  ];
  for (const [secret, banned] of variants) {
    for (const offset of [7985, 7990, 7995]) {
      const prefix = 'err ' + big;
      const msg = prefix + ' '.repeat(Math.max(0, offset - prefix.length)) + secret + ' tail';
      const out = summarizeProviderError(new Error(msg));
      for (const b of banned) assert.ok(!out.includes(b), `leaked ${b} at ${offset}: ${out}`);
    }
  }
  const started = Date.now();
  redact('x'.repeat(500_000) + 'AIza' + 'B'.repeat(500_000));
  assert.ok(Date.now() - started < 1000);
});

test('S2b: redact masks JSON-quoted headers, Basic values, api_key and access_token', () => {
  const cases = [
    ['{"x-goog-api-key":"SECRETVALUE123456"}', 'SECRETVALUE123456'],
    ['"x-goog-api-key": "SECRETVALUE123456"', 'SECRETVALUE123456'],
    ['Authorization: Basic dXNlcjpwYXNz', 'dXNlcjpwYXNz'],
    ['api_key=FAKEAPIKEYVALUE99', 'FAKEAPIKEYVALUE99'],
    ['"access_token":"FAKEACCESSTOK77"', 'FAKEACCESSTOK77'],
    ['"refresh_token":"FAKEREFRESH55"', 'FAKEREFRESH55'],
  ];
  for (const [input, secret] of cases) assert.ok(!redact(input).includes(secret), `leaked in ${input}`);
  assert.equal(isQuotaOrRateLimitError('429 rate limit key=abc'), true);
});

test('F1/F2/E1: auto fallback never reaches Gemini unless the role is assigned to it; failures form a chain', async () => {
  const cfg = {
    projectRoot: os.tmpdir(),
    keys: { gemini: 'AIzaFAKEKEYFORTESTSONLY00000000000000000' },
    claude: { bin: 'nonexistent-bin-xyz' },
    agy: { bin: 'nonexistent-bin-xyz', model: '', effort: 'high' },
    routing: { defaultPreset: 'hybrid', autoFallback: true },
    models: { orchestrator: 'opus', coder: 'opus', debugger: 'sonnet', gemini: 'gemini-x', agy: 'default' },
    gemini: { thinkingLevel: 'HIGH' },
    limits: { maxAgentTurns: 2, agentTimeoutMs: 5000, stallTimeoutMs: 5000 },
  };
  const agents = createAgents(cfg, { claudeAvailable: true, agyAvailable: true, providerHealth: null });
  const realFetch = globalThis.fetch;
  let geminiCalls = 0;
  globalThis.fetch = async () => {
    geminiCalls += 1;
    return new Response('{"error":{"code":401,"message":"bad key"}}', { status: 401, headers: { 'content-type': 'application/json' } });
  };
  try {
    const run = (provider) =>
      agents.runCustomSpecialist({
        customRole: { label: 'Advisor', phase: 'pre_plan', provider, model: 'default', effort: 'high', systemPrompt: 's' },
        spec: {},
        workspaceDir: os.tmpdir(),
      });
    await assert.rejects(run('agy'), (e) => {
      assert.equal(e.code, 'ALL_PROVIDERS_FAILED');
      assert.match(e.message, /agy:.*claude:/);
      assert.ok(!/gemini:/.test(e.message));
      return true;
    });
    assert.equal(geminiCalls, 0, 'Gemini must not be called as an automatic fallback');

    await assert.rejects(run('gemini'), (e) => {
      assert.match(e.message, /gemini:.*agy:.*claude:/);
      assert.ok(!/AIza/.test(e.message));
      return true;
    });
    assert.ok(geminiCalls >= 1, 'a role assigned to Gemini still calls Gemini first');
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('Q3/R1/R2/F3: quota sleep wakes at the parsed reset time and resumes without re-running decompose/plan', async () => {
  const counts = { decompose: 0, plan: 0, code: 0 };
  const quotaMsg = 'Third-party quota reached. Resets in 3h0m0s.';
  const buildAgents = () => ({
    preset: 'hybrid',
    models: { orchestrator: 'opus', coder: 'opus', debugger: 'sonnet', gemini: 'gemini', agy: 'default' },
    decompose: async () => {
      counts.decompose += 1;
      return {
        provider: 'claude:opus',
        usage: { inputTokens: 1, outputTokens: 1 },
        data: { goal: 'Export z', requirements: ['Add z'], constraints: [], acceptanceCriteria: ['ok'] },
      };
    },
    plan: async () => {
      counts.plan += 1;
      return {
        provider: 'agy:default',
        usage: { inputTokens: 1, outputTokens: 1 },
        data: {
          summary: 'Write z',
          steps: [{ id: '1', description: 'Write z.txt', files: ['z.txt'] }],
          verifyCommands: [],
          acceptanceCriteria: ['z.txt exists'],
          risks: [],
        },
      };
    },
    code: async ({ workspaceDir }) => {
      counts.code += 1;
      if (counts.code === 1) {
        const err = new Error(`Tất cả provider thất bại cho vai trò "coder" — claude: [quota reached] limit; agy: [quota reached] ${quotaMsg}`);
        err.resetHints = [new Date(Date.now() + 3 * 3600_000).toISOString()];
        err.resetAt = err.resetHints[0];
        throw err;
      }
      await fs.writeFile(path.join(workspaceDir, 'z.txt'), 'z\n', 'utf8');
      return { provider: 'agy:default', text: 'Done', usage: { inputTokens: 1, outputTokens: 1 } };
    },
    debug: async () => ({ provider: 'agy:default', text: 'Debug', usage: { inputTokens: 0, outputTokens: 0 } }),
    review: async () => ({
      provider: 'agy:default',
      usage: { inputTokens: 1, outputTokens: 1 },
      data: { approved: true, summary: 'Clean', issues: [] },
    }),
    decide: async () => ({
      provider: 'claude:opus',
      usage: { inputTokens: 1, outputTokens: 1 },
      data: { action: 'stop', reason: 'done', instructions: '' },
    }),
  });
  const waitFor = async (fn) => {
    for (let i = 0; i < 200; i++) {
      if (fn()) return true;
      await new Promise((r) => setTimeout(r, 50));
    }
    return false;
  };
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'mao-q3-'));
  await fs.mkdir(path.join(tmpRoot, 'ws-q3'), { recursive: true });
  const store = createStore(':memory:');
  const runner = createQueueRunner({
    config: {
      projectRoot: tmpRoot,
      limits: { maxConcurrentRuns: 1, maxDebugRounds: 1, maxReviewRounds: 1, maxAutoDeleteFiles: 3, commandTimeoutMs: 15000, maxTokensPerRun: 0 },
      server: { workspaceRoot: tmpRoot },
      routing: { defaultPreset: 'hybrid', defaultAutopilotMode: 'trusted' },
    },
    store,
    smartGate: null,
    quotaMonitor: createQuotaMonitor({ agyAvailable: false }),
    claudeAvailable: false,
    agyAvailable: false,
    createAgentsImpl: buildAgents,
  });
  try {
    const before = Date.now();
    const run = store.enqueueRun({ workspace: 'ws-q3', task: 'Write z', gitBranch: false, useWorktree: false });
    assert.ok(await waitFor(() => store.getRun(run.id).status === 'sleeping_quota'), 'run must sleep on quota');
    const sleeping = store.getRun(run.id);
    const wake = Date.parse(sleeping.wakeAt);
    assert.ok(Math.abs(wake - (before + 3 * 3600_000 + 30_000)) < 60_000, `wakeAt must follow the parsed reset time, got ${sleeping.wakeAt}`);
    const cp = store.loadRunCheckpoint(run.id);
    assert.equal(cp.v, 1);
    assert.equal(cp.stage, 'CODE');
    assert.equal(cp.spec.goal, 'Export z');
    assert.deepEqual(counts, { decompose: 1, plan: 1, code: 1 });

    store.updateRun(run.id, { wakeAt: new Date(Date.now() - 1000).toISOString() });
    runner.checkSleepingQuotaRuns();
    assert.ok(await waitFor(() => store.getRun(run.id).status === 'done'), 'woken run must finish');
    assert.deepEqual(counts, { decompose: 1, plan: 1, code: 2 }, 'resume must skip decompose and plan');
    assert.equal(store.loadRunCheckpoint(run.id), null, 'checkpoint is cleared when the run finishes');
  } finally {
    runner.stop();
    store.close();
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});

test('R2: store checkpoints save/load/clear and cancelling a sleeping run clears them; invalid checkpoint restarts from DECOMPOSE', async () => {
  const store = createStore(':memory:');
  try {
    const r = store.enqueueRun({ workspace: 'w', task: 'T' });
    assert.equal(store.loadRunCheckpoint(r.id), null);
    store.saveRunCheckpoint(r.id, { v: 1, stage: 'PLAN', spec: { goal: 'g' } });
    assert.equal(store.loadRunCheckpoint(r.id).stage, 'PLAN');
    store.clearRunCheckpoint(r.id);
    assert.equal(store.loadRunCheckpoint(r.id), null);
    store.saveRunCheckpoint(r.id, { v: 1, stage: 'PLAN', spec: { goal: 'g' } });
    assert.ok(store.cancelQueuedRun(r.id));
    assert.equal(store.loadRunCheckpoint(r.id), null);
  } finally {
    store.close();
  }

  for (const bad of [{ v: 2, stage: 'PLAN', spec: { goal: 'g' } }, { v: 1, stage: 'CODE', spec: { goal: 'g' } }, 'junk', { v: 1, stage: 'PLAN', spec: {} }]) {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'mao-r2-'));
    let decomposed = 0;
    const agents = {
      preset: 'hybrid',
      models: {},
      decompose: async () => {
        decomposed += 1;
        throw new Error('stop after decompose');
      },
    };
    try {
      await assert.rejects(
        runPipeline({
          runId: 'r2',
          task: 'T',
          workspaceDir: tmp,
          agents,
          limits: { maxDebugRounds: 1, maxReviewRounds: 1, maxAutoDeleteFiles: 3, commandTimeoutMs: 5000 },
          smartGate: null,
          options: { resume: bad, useWorktree: false, gitBranch: false },
          emit: () => {},
        }),
        /stop after decompose/,
      );
      assert.equal(decomposed, 1, 'invalid checkpoint must fall back to a full run');
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  }
});
