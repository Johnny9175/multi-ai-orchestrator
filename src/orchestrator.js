import { createWorkspaceFs, buildUnifiedPatch } from './tools/fs-tools.js';
import { parseCommand, runCommand, runApprovedCommand } from './tools/exec-tool.js';
import {
  createTaskBranch,
  createIsolatedWorktree,
  removeWorktree,
  deleteBranch,
  commitAllAndOptionallyPush,
} from './tools/git-tools.js';
import { classifyExtraCommand, assessChangesRisk, isSafeRelativePath } from './services/smart-gate.js';
import { detectWorkspaceStack } from './services/stack-detector.js';
import { runSmokeProbe } from './services/smoke-probe.js';
import { formatWorkspaceMemoryPrompt, extractLessonsFromRun } from './services/memory.js';

export const STAGES = ['DECOMPOSE', 'PLAN', 'CODE', 'TEST', 'SMOKE', 'DEBUG', 'REVIEW', 'DECIDE', 'SMART_GATE', 'DONE'];

const MAX_RESULT_FILE_CHARS = 20000;

function hasBlockingIssues(review) {
  return review.issues.some((i) => i.severity === 'critical' || i.severity === 'major');
}

const CHECKPOINT_VERSION = 1;

/** Returns the checkpoint when it is structurally valid for resuming, otherwise null (run starts from scratch). */
function validateResumeCheckpoint(cp) {
  if (!cp || typeof cp !== 'object' || cp.v !== CHECKPOINT_VERSION) return null;
  if (!cp.spec || typeof cp.spec !== 'object' || typeof cp.spec.goal !== 'string') return null;
  if (cp.stage === 'PLAN') return cp;
  if (cp.stage === 'CODE' && cp.plan && typeof cp.plan === 'object' && Array.isArray(cp.plan.verifyCommands)) return cp;
  return null;
}

/**
 * Deterministic pipeline with Git Worktree isolation, Auto-Stack unlocking,
 * Smart Gate + Workspace Allowlist, Runtime Smoke Probe, Workspace Memory,
 * Unified Patch capture, and automatic clean rollback on failure/rejection.
 *
 * Note: `options.autopilotMode` defaults to `'guarded'` when omitted so direct
 * `runPipeline()` callers and unit tests keep full Smart Gate checks by default.
 */
export async function runPipeline({
  runId = 'cli-run',
  task,
  workspaceDir,
  agents,
  limits,
  smartGate = null,
  options = {},
  signal,
  emit,
}) {
  const autopilotMode = ['guarded', 'trusted', 'overnight'].includes(options.autopilotMode)
    ? options.autopilotMode
    : 'guarded';
  const wantBranch = Boolean(options.gitBranch || autopilotMode === 'overnight');
  const wantWorktree = options.useWorktree !== false && Boolean(options.worktreesRoot);
  const workspaceName = options.workspaceName || '';
  const store = options.store || null;
  const autoRollback = options.autoRollback !== false;

  const usage = {};
  let totalTokens = 0;
  const checkTokenCap = () => {
    const cap = Number(limits?.maxTokensPerRun) || 0;
    if (cap > 0 && totalTokens > cap) {
      emit({
        type: 'warn',
        stage: 'DONE',
        message: `Vượt trần MAX_TOKENS_PER_RUN (${totalTokens}/${cap}) — dừng run`,
      });
      throw Object.assign(new Error(`Vượt trần MAX_TOKENS_PER_RUN (${totalTokens}/${cap})`), {
        code: 'TOKEN_CAP_EXCEEDED',
        used: totalTokens,
        limit: cap,
      });
    }
  };
  const track = (role, u, provider) => {
    usage[role] ??= { inputTokens: 0, outputTokens: 0, calls: 0, provider: provider ?? '' };
    usage[role].inputTokens += u?.inputTokens ?? 0;
    usage[role].outputTokens += u?.outputTokens ?? 0;
    usage[role].calls += 1;
    if (provider) usage[role].provider = provider;
    totalTokens += (u?.inputTokens ?? 0) + (u?.outputTokens ?? 0);
    checkTokenCap();
  };
  const checkAbort = () => {
    if (signal?.aborted) throw new Error('Run cancelled');
  };
  const enterStage = (stage, message) => {
    checkAbort();
    checkTokenCap();
    emit({ type: 'stage', stage, message });
  };
  const agentListener = (stage, role) => (e) => {
    if (e.kind === 'text') emit({ type: 'text', stage, role, message: e.text });
    else if (e.kind === 'tool_call') {
      emit({ type: 'tool', stage, role, message: e.name, data: e.input });
    } else if (e.kind === 'tool_result' && e.isError) {
      emit({ type: 'warn', stage, role, message: `${e.name} returned an error` });
    } else if (e.kind === 'fallback') {
      emit({
        type: 'warn',
        stage,
        role,
        message: e.message,
        ...(e.resetAt ? { data: { resetAt: e.resetAt } } : {}),
      });
    }
  };

  let activeDir = workspaceDir;
  let branchName = null;
  let worktreeInfo = null;

  if (wantBranch && wantWorktree) {
    try {
      worktreeInfo = await createIsolatedWorktree(
        workspaceDir,
        options.worktreesRoot,
        runId,
        task.slice(0, 40),
        options.baseBranch || null,
      );
      if (worktreeInfo) {
        activeDir = worktreeInfo.worktreeDir;
        branchName = worktreeInfo.branchName;
        emit({
          type: 'log',
          stage: 'DECOMPOSE',
          message: `Đã khởi tạo Git Worktree cô lập (${branchName})`,
          data: { branchName, worktree: true },
        });
      }
    } catch (err) {
      emit({ type: 'warn', stage: 'DECOMPOSE', message: `Không dùng được Git Worktree, chuyển sang nhánh thường: ${err.message}` });
    }
  }

  // Baseline snapshot taken on the target execution directory (`activeDir`).
  const workspaceFs = await createWorkspaceFs(activeDir);

  if (wantBranch && !worktreeInfo) {
    try {
      branchName = await createTaskBranch(workspaceFs.root, runId, task.slice(0, 40));
      if (branchName) {
        emit({ type: 'log', stage: 'DECOMPOSE', message: `Đã tạo nhánh Git cô lập: ${branchName}`, data: { branchName } });
      }
    } catch (err) {
      emit({ type: 'warn', stage: 'DECOMPOSE', message: `Không thể tạo nhánh Git tự động: ${err.message}` });
    }
  }

  let succeeded = false;
  let capturedPatchDiff = '';

  try {
    const stackInfo = await detectWorkspaceStack(workspaceFs.root);
    if (stackInfo.stacks.length > 0) {
      emit({
        type: 'log',
        stage: 'DECOMPOSE',
        message: `Auto-Stack nhận diện: [${stackInfo.stacks.join(', ')}] (${stackInfo.autoAllowedCommands.length} lệnh kiểm thử tự mở khóa)`,
      });
    }

    const savedMemories =
      store && workspaceName && typeof store.listWorkspaceMemory === 'function'
        ? store.listWorkspaceMemory(workspaceName, 12)
        : [];
    let workspaceMemoryText = formatWorkspaceMemoryPrompt(savedMemories);

    const activeCustomRoles = (
      Array.isArray(options.customRoles)
        ? options.customRoles
        : store && typeof store.listCustomRoles === 'function'
          ? store.listCustomRoles()
          : []
    ).filter((r) => r && r.enabled);
    const roleEnabled = (key) => (typeof agents.isRoleEnabled === 'function' ? agents.isRoleEnabled(key) : true);

    // Approved extra command specs keyed by display string
    const approvedExtraSpecs = new Map();

    async function verifySafeExtraPaths(extraSpec) {
      const pathArgs = Array.isArray(extraSpec?.pathArgs) ? extraSpec.pathArgs : [];
      await workspaceFs.resolveSafe('.');
      for (const p of pathArgs) {
        const { rel } = await workspaceFs.resolveSafe(p);
        if (rel !== '.' && !isSafeRelativePath(rel)) {
          throw new Error(`Resolved path is not allowed: ${p}`);
        }
      }
    }

    async function verify(commands) {
      const results = [];
      let skipped = commands.length === 0 && !stackInfo.smokeConfig;
      if (commands.length === 0 && !stackInfo.smokeConfig) {
        emit({ type: 'test', stage: 'TEST', message: 'No verification commands in plan — skipped' });
        return { passed: true, skipped: true, results: [] };
      }

      for (const command of commands) {
        checkAbort();
        const extraSpec = approvedExtraSpecs.get(command);
        if (extraSpec?.readOnly) {
          try {
            await verifySafeExtraPaths(extraSpec);
          } catch (err) {
            const blocked = {
              command: extraSpec.display,
              exitCode: 126,
              timedOut: false,
              passed: false,
              output: `Blocked unsafe path: ${err.message}`,
            };
            emit({
              type: 'warn',
              stage: 'TEST',
              message: `Chặn lệnh chỉ-đọc do đường dẫn không an toàn trước khi chạy (${extraSpec.display}): ${err.message}`,
            });
            results.push(blocked);
            continue;
          }
        }
        const r = extraSpec
          ? await runApprovedCommand(extraSpec, { workspaceFs, timeoutMs: limits.commandTimeoutMs, signal })
          : await runCommand(command, {
              workspaceFs,
              unlockedSpecs: stackInfo.unlockedSpecs,
              timeoutMs: limits.commandTimeoutMs,
              signal,
            });
        emit({
          type: 'test',
          stage: 'TEST',
          message: `${r.command} → ${r.passed ? 'PASS' : r.timedOut ? 'TIMEOUT' : `FAIL (exit ${r.exitCode})`}`,
          data: { command: r.command, passed: r.passed, exitCode: r.exitCode, timedOut: r.timedOut },
        });
        results.push(r);
      }

      let allPassed = results.every((r) => r.passed);

      // Optional Runtime Smoke Probe when unit/build commands pass
      if (allPassed && stackInfo.smokeConfig) {
        enterStage('SMOKE', `Đang kiểm tra khởi chạy thực tế (${stackInfo.smokeConfig.url})`);
        const smokeRes = await runSmokeProbe(stackInfo.smokeConfig, {
          workspaceDir: workspaceFs.root,
          timeoutMs: stackInfo.smokeConfig.timeoutMs,
          signal,
        });
        emit({
          type: 'test',
          stage: 'SMOKE',
          message: `${smokeRes.command} → ${smokeRes.passed ? 'PASS' : 'FAIL'}`,
          data: smokeRes,
        });
        results.push(smokeRes);
        allPassed = allPassed && smokeRes.passed;
        skipped = false;
      }

      return { passed: allPassed, skipped, results };
    }

    // ---- RESUME CHECKPOINT (woken from quota sleep: skip stages whose output was already saved) ----
    const resumeCp = validateResumeCheckpoint(options.resume);
    const saveCheckpoint = (cp) => {
      try {
        options.onCheckpoint?.(cp);
      } catch (cpErr) {
        emit({ type: 'warn', stage: 'PLAN', message: `Không lưu được checkpoint: ${cpErr.message}` });
      }
    };
    let spec = resumeCp?.spec;
    let plan = resumeCp?.stage === 'CODE' ? resumeCp.plan : undefined;
    if (resumeCp) {
      if (typeof resumeCp.workspaceMemoryText === 'string') workspaceMemoryText = resumeCp.workspaceMemoryText;
      emit({
        type: 'log',
        stage: 'QUEUED',
        message: `Tiếp tục từ bước ${resumeCp.stage} (bỏ qua các bước đã xong)`,
      });
    }
    const fileTree = await workspaceFs.listDir('.', true);

    if (!resumeCp) {
      // ---- DECOMPOSE ----
      enterStage('DECOMPOSE', 'Orchestrator đang phân tích yêu cầu');
      if (roleEnabled('orchestrator')) {
        const decomposed = await agents.decompose({
          task,
          fileTree,
          workspaceMemoryText,
          workspaceDir: workspaceFs.root,
          signal,
          onEvent: agentListener('DECOMPOSE', 'orchestrator'),
        });
        track('orchestrator', decomposed.usage, decomposed.provider);
        spec = decomposed.data;
        emit({ type: 'log', stage: 'DECOMPOSE', role: 'orchestrator', message: spec.goal, data: spec });
      } else {
        spec = {
          goal: task.trim().slice(0, 140),
          requirements: [task.trim()],
          constraints: [],
          acceptanceCriteria: ['All applicable verification commands pass cleanly'],
        };
        emit({ type: 'log', stage: 'DECOMPOSE', message: 'Bỏ qua Orchestrator (vai trò đang tắt) → Chuyển thẳng yêu cầu' });
      }

      // ---- CUSTOM PRE-PLAN SPECIALISTS ----
      for (const cr of activeCustomRoles.filter((r) => r.phase === 'pre_plan')) {
        if (typeof agents.runCustomSpecialist !== 'function') break;
        emit({ type: 'log', stage: 'PLAN', role: cr.label, message: `Chuyên gia [${cr.label}] đang phân tích trước khi lập Plan` });
        const adv = await agents.runCustomSpecialist({
          customRole: cr,
          spec,
          fileTree,
          stackInfo,
          workspaceMemoryText,
          workspaceDir: workspaceFs.root,
          signal,
          onEvent: agentListener('PLAN', cr.label),
        });
        track(cr.label, adv.usage, adv.provider);
        if (adv.notes?.trim()) {
          workspaceMemoryText = [workspaceMemoryText, `## Guidance from ${cr.label}\n${adv.notes.trim()}`]
            .filter(Boolean)
            .join('\n\n');
          emit({ type: 'log', stage: 'PLAN', role: cr.label, message: adv.notes.trim().slice(0, 300) });
        }
      }
      saveCheckpoint({ v: 1, stage: 'PLAN', spec, workspaceMemoryText });
    }

    // ---- PLAN ----
    if (!plan) {
      enterStage('PLAN', 'Planner đang thiết kế kế hoạch thực thi');
      if (roleEnabled('planner')) {
        const planned = await agents.plan({
          spec,
          fileTree,
          stackInfo,
          workspaceMemoryText,
          workspaceDir: workspaceFs.root,
          signal,
          onEvent: agentListener('PLAN', 'planner'),
        });
        track('planner', planned.usage, planned.provider);
        plan = planned.data;
      } else {
        plan = {
          summary: spec.goal,
          steps: [{ id: '1', description: task.trim(), files: [] }],
          verifyCommands: [...stackInfo.autoAllowedCommands],
          acceptanceCriteria: spec.acceptanceCriteria,
          risks: [],
        };
        emit({ type: 'log', stage: 'PLAN', message: 'Bỏ qua Planner (vai trò đang tắt) → Dùng danh sách kiểm thử tự động của Stack' });
      }
      saveCheckpoint({ v: 1, stage: 'CODE', spec, plan: structuredClone(plan), workspaceMemoryText });
    }

    const verifyCommands = [];
    const pendingExtraCommands = [];
    const isTrustedAutopilot = autopilotMode === 'trusted' || autopilotMode === 'overnight';

    for (const command of plan.verifyCommands) {
      try {
        const parsed = await parseCommand(command, workspaceFs, stackInfo.unlockedSpecs);
        verifyCommands.push(parsed.display);
      } catch {
        const extra = classifyExtraCommand(command);
        if (extra.policy === 'block') {
          emit({ type: 'warn', stage: 'PLAN', role: 'planner', message: `Chặn lệnh ngoài danh sách an toàn: ${command}` });
          continue;
        }

        if (extra.policy === 'allow') {
          try {
            await verifySafeExtraPaths(extra);
          } catch (err) {
            emit({
              type: 'warn',
              stage: 'PLAN',
              role: 'planner',
              message: `Chặn lệnh chỉ-đọc có đường dẫn thoát workspace (${command}): ${err.message}`,
            });
            continue;
          }
          approvedExtraSpecs.set(extra.display, extra);
          verifyCommands.push(extra.display);
          emit({ type: 'log', stage: 'PLAN', message: `Cho phép lệnh kiểm tra chỉ-đọc: ${extra.display}` });
          continue;
        }

        // Check persistent per-workspace allowlist ("Always Allow for this Workspace") or Trusted Autopilot mode
        const remembered =
          store &&
          workspaceName &&
          typeof store.isCommandAllowedForWorkspace === 'function' &&
          store.isCommandAllowedForWorkspace(workspaceName, extra.display);

        if (remembered || isTrustedAutopilot) {
          approvedExtraSpecs.set(extra.display, extra);
          verifyCommands.push(extra.display);
          emit({
            type: 'log',
            stage: 'PLAN',
            message: remembered
              ? `Tự động cấp quyền lệnh đã lưu của Workspace: ${extra.display}`
              : `Autopilot (${autopilotMode}) tự động cho phép lệnh kiểm thử: ${extra.display}`,
          });
        } else if (smartGate) {
          pendingExtraCommands.push(extra);
        } else {
          emit({ type: 'warn', stage: 'PLAN', role: 'planner', message: `Bỏ qua lệnh ngoài danh sách an toàn: ${command}` });
        }
      }
    }

    if (pendingExtraCommands.length > 0 && smartGate) {
      const decision = await smartGate.requestApproval({
        runId,
        kind: 'risky_command',
        title: `Duyệt ${pendingExtraCommands.length} lệnh kiểm tra ngoài danh sách tự động`,
        details: {
          commands: pendingExtraCommands.map((c) => c.display),
          workspace: workspaceFs.root,
          workspaceName,
        },
        signal,
        onEmit: emit,
      });
      if (decision.approved) {
        for (const extra of pendingExtraCommands) {
          approvedExtraSpecs.set(extra.display, extra);
          verifyCommands.push(extra.display);
        }
      } else {
        emit({
          type: 'warn',
          stage: 'PLAN',
          message: 'Người dùng từ chối lệnh phụ — tiếp tục pipeline với các lệnh an toàn mặc định',
        });
      }
    }

    plan.verifyCommands = verifyCommands;
    emit({ type: 'log', stage: 'PLAN', role: 'planner', message: plan.summary, data: plan });

    // ---- CODE / TEST / DEBUG / REVIEW loop ----
    let feedback = null;
    let review = null;
    let tests = null;
    let status = 'rejected';
    let stopReason = '';
    let reviewRound = 0;
    const failedCommandsSeen = new Set();
    const pastReviewIssues = [];

    for (;;) {
      enterStage('CODE', feedback ? `Coder sửa vòng ${reviewRound}` : 'Coder đang triển khai code');
      const coded = await agents.code({
        spec,
        plan,
        feedback,
        stackInfo,
        workspaceMemoryText,
        workspaceDir: workspaceFs.root,
        signal,
        onEvent: agentListener('CODE', 'coder'),
      });
      track('coder', coded.usage, coded.provider);

      // ---- CUSTOM POST-CODE SPECIALISTS (e.g., QA Test Writer, Docs Updater, UI Polisher) ----
      for (const cr of activeCustomRoles.filter((r) => r.phase === 'post_code')) {
        if (typeof agents.runCustomSpecialist !== 'function') break;
        emit({ type: 'log', stage: 'CODE', role: cr.label, message: `Chuyên gia [${cr.label}] đang thực thi hậu xử lý sau Coder` });
        const postOut = await agents.runCustomSpecialist({
          customRole: cr,
          spec,
          plan,
          stackInfo,
          workspaceMemoryText,
          workspaceDir: workspaceFs.root,
          signal,
          onEvent: agentListener('CODE', cr.label),
        });
        track(cr.label, postOut.usage, postOut.provider);
      }

      enterStage('TEST', 'Đang chạy các lệnh kiểm thử tự động');
      tests = await verify(plan.verifyCommands);

      let debugRound = 0;
      while (!tests.passed && roleEnabled('debugger') && debugRound < limits.maxDebugRounds) {
        for (const r of tests.results) {
          if (!r.passed) failedCommandsSeen.add(r.command);
        }
        debugRound += 1;
        enterStage('DEBUG', `Debugger tự sửa lỗi vòng ${debugRound}/${limits.maxDebugRounds}`);
        const debugged = await agents.debug({
          spec,
          plan,
          tests,
          stackInfo,
          workspaceMemoryText,
          workspaceDir: workspaceFs.root,
          signal,
          onEvent: agentListener('DEBUG', 'debugger'),
        });
        track('debugger', debugged.usage, debugged.provider);
        enterStage('TEST', `Kiểm thử lại sau vòng debug ${debugRound}`);
        tests = await verify(plan.verifyCommands);
      }
      if (!tests.passed) {
        emit({ type: 'warn', stage: 'TEST', message: 'Test vẫn lỗi sau khi hết số vòng tự debug' });
      }

      const rawChanges = await workspaceFs.getChanges();

      // Smart Gate: check mass file deletions unless running inside an isolated branch under Trusted/Overnight Autopilot
      const skipMassDeleteGate = isTrustedAutopilot && Boolean(branchName);
      if (smartGate && !skipMassDeleteGate) {
        const changeRisk = assessChangesRisk(rawChanges, { maxAutoDeleteFiles: limits.maxAutoDeleteFiles ?? 3 });
        if (changeRisk.risky) {
          const decision = await smartGate.requestApproval({
            runId,
            kind: changeRisk.kind,
            title: changeRisk.title,
            details: { ...changeRisk.details, workspaceName },
            signal,
            onEmit: emit,
          });
          if (!decision.approved) {
            status = 'stopped';
            stopReason = 'Người dùng từ chối thay đổi nhạy cảm tại Smart Gate';
            review = {
              approved: false,
              summary: stopReason,
              issues: [],
            };
            break;
          }
        }
      }

      enterStage('REVIEW', `Reviewer đánh giá vòng ${reviewRound + 1}/${limits.maxReviewRounds + 1}`);
      if (roleEnabled('reviewer')) {
        const reviewed = await agents.review({
          spec,
          plan,
          changes: rawChanges,
          tests,
          workspaceDir: workspaceFs.root,
          signal,
          onEvent: agentListener('REVIEW', 'reviewer'),
        });
        track('reviewer', reviewed.usage, reviewed.provider);
        review = reviewed.data;
        emit({
          type: 'log',
          stage: 'REVIEW',
          role: 'reviewer',
          message: `${review.approved ? 'Approved' : 'Rejected'}: ${review.summary}`,
          data: review,
        });
      } else {
        review = {
          approved: Boolean(tests.passed),
          summary: tests.passed
            ? 'Tự động đạt chuẩn (Reviewer mặc định đang tắt & kiểm thử đã PASS)'
            : 'Kiểm thử thất bại (Reviewer mặc định đang tắt)',
          issues: [],
        };
        emit({ type: 'log', stage: 'REVIEW', message: review.summary });
      }

      // ---- CUSTOM SPECIALIST REVIEWERS (e.g., Security Auditor, Performance Critic) ----
      for (const cr of activeCustomRoles.filter((r) => r.phase === 'reviewer')) {
        if (typeof agents.runCustomSpecialist !== 'function') break;
        emit({ type: 'log', stage: 'REVIEW', role: cr.label, message: `Chuyên gia [${cr.label}] đang kiểm định chuyên sâu` });
        const spRev = await agents.runCustomSpecialist({
          customRole: cr,
          spec,
          plan,
          changes: rawChanges,
          tests,
          workspaceDir: workspaceFs.root,
          signal,
          onEvent: agentListener('REVIEW', cr.label),
        });
        track(cr.label, spRev.usage, spRev.provider);
        const spData = spRev.data;
        const taggedIssues = (spData.issues ?? []).map((iss) => ({
          ...iss,
          description: `[${cr.label}] ${iss.description}`,
        }));
        review = {
          approved: Boolean(review.approved && spData.approved && !hasBlockingIssues(spData)),
          summary: `${review.summary} | [${cr.label}] ${spData.summary}`,
          issues: [...(review.issues ?? []), ...taggedIssues],
        };
        emit({
          type: 'log',
          stage: 'REVIEW',
          role: cr.label,
          message: `${spData.approved ? 'Approved' : 'Rejected'}: ${spData.summary}`,
          data: spData,
        });
      }

      if (review.approved && !hasBlockingIssues(review) && tests.passed) {
        status = 'approved';
        break;
      }
      if (Array.isArray(review.issues)) {
        pastReviewIssues.push(...review.issues);
      }
      if (reviewRound >= limits.maxReviewRounds) {
        status = 'rejected';
        stopReason = 'Review round limit reached';
        break;
      }

      enterStage('DECIDE', 'Orchestrator đang quyết định bước tiếp theo');
      let decision;
      if (roleEnabled('orchestrator')) {
        const decided = await agents.decide({
          spec,
          review,
          tests,
          round: reviewRound,
          maxRounds: limits.maxReviewRounds,
          workspaceDir: workspaceFs.root,
          signal,
          onEvent: agentListener('DECIDE', 'orchestrator'),
        });
        track('orchestrator', decided.usage, decided.provider);
        decision = decided.data;
      } else {
        decision = {
          action: 'fix',
          reason: 'Tự động chuyển sang vòng sửa lỗi (Orchestrator đang tắt)',
          instructions: 'Khắc phục toàn bộ các lỗi critical/major trong danh sách Review & Test.',
        };
      }
      emit({ type: 'log', stage: 'DECIDE', role: 'orchestrator', message: `${decision.action}: ${decision.reason}`, data: decision });
      if (decision.action === 'stop') {
        status = 'stopped';
        stopReason = decision.reason;
        break;
      }
      reviewRound += 1;
      feedback = { instructions: decision.instructions, issues: review.issues, tests };
    }

    const rawFinalChanges = await workspaceFs.getChanges();
    capturedPatchDiff = buildUnifiedPatch(rawFinalChanges);

    const changes = rawFinalChanges.map((c) => ({
      path: c.path,
      status: c.status,
      after:
        c.after === null
          ? null
          : c.after.length > MAX_RESULT_FILE_CHARS
            ? `${c.after.slice(0, MAX_RESULT_FILE_CHARS)}\n...[truncated]`
            : c.after,
    }));

    // Auto-extract persistent workspace lessons when self-healing fixed real issues
    if (
      status === 'approved' &&
      store &&
      workspaceName &&
      typeof store.addWorkspaceMemory === 'function' &&
      (failedCommandsSeen.size > 0 || pastReviewIssues.length > 0)
    ) {
      const lessons = extractLessonsFromRun({
        resolvedIssues: pastReviewIssues,
        failedCommandsFixed: [...failedCommandsSeen],
      });
      for (const lesson of lessons) {
        store.addWorkspaceMemory({ workspace: workspaceName, lesson, sourceRunId: runId });
      }
      if (lessons.length > 0) {
        emit({
          type: 'log',
          stage: 'DONE',
          message: `Đã ghi nhớ tự động ${lessons.length} bài học kỹ thuật cho workspace ${workspaceName}`,
        });
      }
    }

    // Commit changes to isolated branch (especially critical for worktrees before removing the temp worktree folder)
    let gitSummary = { branchName, worktree: Boolean(worktreeInfo), committed: false, pushed: false, rolledBack: false };
    if (status === 'approved' && changes.length > 0 && (wantBranch || options.gitPush || Boolean(worktreeInfo))) {
      let allowPush = false;
      if (options.gitPush && smartGate) {
        const pushDecision = await smartGate.requestApproval({
          runId,
          kind: 'git_push',
          title: `Duyệt Git Commit & Push (${changes.length} file thay đổi${branchName ? ` lên nhánh ${branchName}` : ''})`,
          details: {
            branchName: branchName || 'HEAD',
            changedFiles: changes.map((c) => `${c.status}: ${c.path}`),
            workspaceName,
          },
          signal,
          onEmit: emit,
        });
        allowPush = pushDecision.approved;
      }
      try {
        const commitMsg = `feat(ai): ${spec.goal.slice(0, 72)}`;
        const gs = await commitAllAndOptionallyPush(workspaceFs.root, commitMsg, {
          push: allowPush,
          branchName,
          isWorktree: Boolean(worktreeInfo),
        });
        gitSummary = {
          branchName: gs.branch || branchName,
          worktree: Boolean(worktreeInfo),
          committed: gs.committed,
          pushed: gs.pushed,
          rolledBack: false,
        };
      } catch (err) {
        emit({ type: 'warn', stage: 'DONE', message: `Git commit/push gặp lỗi: ${err.message}` });
      }
    }

    if (status === 'approved') {
      succeeded = true;
    } else if (autoRollback) {
      // Failed / Rejected / Stopped -> preserve patchDiff & roll back partial workspace edits cleanly
      if (!worktreeInfo && rawFinalChanges.length > 0) {
        const rb = await workspaceFs.rollback();
        gitSummary.rolledBack = true;
        emit({
          type: 'log',
          stage: 'DONE',
          message: `Auto-Rollback đã khôi phục sạch workspace (${rb.restoredCount} phục hồi, ${rb.removedCount} xóa tạm; đã lưu bản .patch)`,
        });
      } else if (worktreeInfo) {
        gitSummary.rolledBack = true;
      }
    }

    const result = {
      status,
      stopReason,
      autopilotMode,
      branchName: gitSummary.branchName,
      git: gitSummary,
      patchDiff: capturedPatchDiff,
      spec,
      plan,
      review,
      tests: {
        passed: tests?.passed ?? false,
        skipped: tests?.skipped ?? true,
        results: (tests?.results ?? []).map((r) => ({
          command: r.command,
          passed: r.passed,
          exitCode: r.exitCode,
          timedOut: r.timedOut,
          output: r.output,
        })),
      },
      changes,
      reviewRounds: reviewRound + 1,
      models: agents.models,
      preset: agents.preset ?? 'hybrid',
      usage,
    };
    emit({ type: 'stage', stage: 'DONE', message: `Hoàn tất: ${status}` });
    return result;
  } catch (err) {
    // Capture partial patch & roll back if an exception or cancellation interrupted mid-flight
    try {
      const partialChanges = await workspaceFs.getChanges();
      if (!capturedPatchDiff && partialChanges.length > 0) {
        capturedPatchDiff = buildUnifiedPatch(partialChanges);
      }
      if (autoRollback && !worktreeInfo && partialChanges.length > 0) {
        await workspaceFs.rollback();
      }
    } catch {
      // ignore secondary cleanup errors
    }
    if (capturedPatchDiff && typeof err === 'object' && err !== null) {
      err.patchDiff = capturedPatchDiff;
    }
    throw err;
  } finally {
    if (worktreeInfo) {
      await removeWorktree(workspaceDir, worktreeInfo.worktreeDir);
      if (!succeeded && !worktreeInfo.reusedBranch && branchName) {
        await deleteBranch(workspaceDir, branchName).catch(() => {});
      }
    }
  }
}
