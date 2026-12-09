import { createGeminiClient, generateJson } from '../providers/gemini.js';
import { runClaude } from '../providers/claude-cli.js';
import { runAgy } from '../providers/agy-cli.js';
import { askForJson } from '../providers/json.js';
import { isQuotaOrRateLimitError, parseQuotaResetAt } from '../services/quota-monitor.js';
import { redact } from '../logger.js';
import {
  TaskSpecSchema,
  TASK_SPEC_SHAPE,
  DecisionSchema,
  DECISION_SHAPE,
  PlanSchema,
  PLAN_SHAPE,
  ReviewSchema,
  REVIEW_SHAPE,
  GoalPlanSchema,
  GOAL_PLAN_SHAPE,
} from './schemas.js';
import { CODING_TOOLS } from './coder.js';
import { ALLOWED_COMMANDS_TEXT } from '../tools/exec-tool.js';

const READ_ONLY_TOOLS = ['Read', 'Glob', 'Grep'];
const ORCHESTRATOR_MAX_TURNS = 10;
const MAX_REVIEW_FILE_CHARS = 60000;

export const ROLES = ['orchestrator', 'planner', 'coder', 'debugger', 'reviewer'];
export const EFFORT_LEVELS = ['off', 'low', 'medium', 'high', 'xhigh', 'max'];

const DECOMPOSE_SYSTEM = `You are the orchestrator of a multi-agent coding pipeline. Do not edit any files.
Turn the user's request into a precise task specification for a planner.
Rules:
- Base everything on the request and the workspace. Do not invent requirements the user did not ask for.
- Preserve the existing stack, architecture, naming and folder structure.
- If the request is ambiguous, record the ambiguity as a constraint ("Assumption: ...") instead of guessing silently.
- Acceptance criteria must be objectively checkable.
Your final answer must be ONLY a JSON object (no prose, no code fence) with this shape:
${TASK_SPEC_SHAPE}`;

const DECOMPOSE_GOAL_SYSTEM = `You are the senior architect of an autonomous multi-agent coding system. Do not edit any files.
Break a large user goal/epic into 2 to 5 sequential, self-contained, verifiable coding subtasks that build cleanly on one another.
Rules:
- Keep each subtask small enough to implement, test, and commit cleanly in a single run.
- Order subtasks logically (e.g., schema/core -> service/API -> UI/tests).
- Do not invent scope beyond the user's goal.
Your final answer must be ONLY a JSON object (no prose, no code fence) with this shape:
${GOAL_PLAN_SHAPE}`;

const DECIDE_SYSTEM = `You are the orchestrator of a multi-agent coding pipeline. Do not edit any files.
The reviewer rejected the current changes. Decide whether another fix round is worthwhile.
Choose "fix" when the issues are concrete and fixable within the task scope; write precise, ordered instructions for the coder.
Choose "stop" when issues are out of scope, contradictory, require information from the user, or repeat without progress.
Your final answer must be ONLY a JSON object (no prose, no code fence) with this shape:
${DECISION_SHAPE}`;

const PLAN_SYSTEM = `You are the planner in a multi-agent coding pipeline. A separate coder will implement your plan.
Produce a concrete, minimal implementation plan for the task spec.
Rules:
- Only plan what the spec requires. No extra features.
- Respect the existing stack, architecture and conventions visible in the file tree.
- List the exact files each step creates or modifies (paths relative to the workspace root).
- verifyCommands: commands that prove the work is correct, preferring: ${ALLOWED_COMMANDS_TEXT}.
  Use only scripts that exist (or that your plan adds) in package.json. Use [] if nothing can be verified.
- Return only JSON with exactly this shape:
${PLAN_SHAPE}`;

const CODE_SYSTEM = `You are the main coder in a multi-agent pipeline. Implement the plan in the current workspace.
Rules:
- Read existing files before changing them. Preserve existing architecture, stack, naming and folder structure.
- Implement exactly what the plan and spec require. No unrequested features.
- Never leave placeholders such as "// ... existing code ..." or TODO.
- Security: no hardcoded secrets (use environment variables), validate inputs, parameterized queries, encode output, least privilege, never log secrets or PII.
- Never read or modify .env files.
- You may run the plan's verification commands to check your work.
- Finish with a short summary of what you changed and anything you could not do.`;

const DEBUG_SYSTEM = `You are the debugger in a multi-agent pipeline. Verification commands failed.
Process:
1. Read the failure output and the relevant files.
2. Identify the root cause before editing anything.
3. Apply the smallest fix that resolves the root cause. Do not refactor or add features.
4. Re-run the failing command to confirm.
Rules:
- Never leave placeholders.
- Never "fix" a test by weakening or deleting it unless the test itself is provably wrong; say so explicitly if you do.
- Keep the same security standards: no hardcoded secrets, no sensitive data in logs. Never read or modify .env files.
- Finish with: root cause, what you changed, and whether the command now passes.`;

const REVIEW_SYSTEM = `You are the final reviewer in a multi-agent coding pipeline. Nothing ships without your approval.
Review ALL changes against the task spec, the plan and the test results.
Check: correctness, every acceptance criterion met, no unrequested features, no placeholders/TODOs/omitted code,
consistency with existing conventions, and security (hardcoded secrets, injection, XSS, missing input validation,
sensitive data in logs or responses, vulnerable patterns).
Severity: "critical" = broken/insecure, "major" = criterion unmet or significant defect, "minor" = style/nit.
Set "approved": true only if there are no critical or major issues and the tests passed (or were not applicable).
Return only JSON with exactly this shape:
${REVIEW_SHAPE}`;

const PROVIDER_ERROR_MAX_CHARS = 160;
const PROVIDER_ERROR_SCAN_CHARS = 8000;

/** One-line, redacted, truncated description of a provider failure (no JSON bodies, no secrets). */
export function summarizeProviderError(err) {
  const raw = String(err?.message ?? err ?? 'unknown error');
  const redacted = redact(raw).slice(0, PROVIDER_ERROR_SCAN_CHARS);
  let depth = 0;
  let stripped = '';
  for (const ch of redacted) {
    if (ch === '{') depth += 1;
    else if (ch === '}' && depth > 0) {
      depth -= 1;
      if (depth === 0) stripped += ' ';
    } else if (depth === 0) stripped += ch;
  }
  const safe = stripped.replace(/\s+/g, ' ').trim() || 'unknown error';
  return safe.length > PROVIDER_ERROR_MAX_CHARS ? `${safe.slice(0, PROVIDER_ERROR_MAX_CHARS)}…` : safe;
}

function chainEntry(provider, err) {
  const quota = isQuotaOrRateLimitError(err);
  return {
    provider,
    quota,
    summary: summarizeProviderError(err),
    resetAt: quota ? parseQuotaResetAt(err?.message) : null,
  };
}

/**
 * Builds the error thrown when every provider tried for a role failed. Mentions each provider in order;
 * quota entries carry an explicit marker so isQuotaOrRateLimitError still matches after truncation.
 */
export function buildChainError(roleName, chain) {
  const parts = chain.map((c) => `${c.provider}: ${c.quota ? '[quota reached] ' : ''}${c.summary}`);
  const err = new Error(`Tất cả provider thất bại cho vai trò "${roleName}" — ${parts.join('; ')}`);
  err.code = 'ALL_PROVIDERS_FAILED';
  err.resetHints = chain.map((c) => c.resetAt).filter(Boolean);
  if (err.resetHints.length > 0) err.resetAt = err.resetHints.slice().sort()[0];
  return err;
}

// Single failure keeps the original error (annotated with the parsed reset time); several become a chain error.
function finalChainError(roleName, chain, lastErr) {
  if (chain.length > 1) return buildChainError(roleName, chain);
  const only = chain[0];
  if (lastErr && typeof lastErr === 'object' && only?.resetAt) {
    lastErr.resetAt = only.resetAt;
    lastErr.resetHints = [only.resetAt];
  }
  return lastErr;
}

function clip(text) {
  if (text === null) return '(none)';
  return text.length > MAX_REVIEW_FILE_CHARS ? `${text.slice(0, MAX_REVIEW_FILE_CHARS)}\n...[truncated]` : text;
}

function normEffort(val, fallback = 'high') {
  const s = String(val ?? '').trim().toLowerCase();
  if (EFFORT_LEVELS.includes(s)) return s;
  return fallback;
}

const MODEL_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/@\-[\]]{0,99}$/;
const MODEL_OVERRIDE_PROVIDERS = ['claude', 'agy'];

/**
 * Validates a per-provider model override ({ claude?, agy? }). Returns a cleaned object or null; throws on bad input.
 */
export function sanitizeModelOverride(input) {
  if (input === null || input === undefined) return null;
  if (typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('modelOverride phải là object { claude?, agy? }');
  }
  const out = {};
  for (const [key, value] of Object.entries(input)) {
    if (!MODEL_OVERRIDE_PROVIDERS.includes(key)) {
      throw new Error(`modelOverride.${key} không được hỗ trợ`);
    }
    if (value === null || value === undefined) continue;
    if (typeof value !== 'string') throw new Error(`modelOverride.${key} không hợp lệ`);
    const id = value.trim();
    if (!id) continue;
    if (!MODEL_ID_PATTERN.test(id)) throw new Error(`modelOverride.${key} không hợp lệ`);
    out[key] = id;
  }
  return Object.keys(out).length > 0 ? out : null;
}

/**
 * Builds baseline runtime protocol/model/thinking config from `.env` + preset.
 */
export function buildDefaultRuntimeConfig(config, presetOverride) {
  const preset = presetOverride ?? config.routing.defaultPreset ?? 'hybrid';
  const defaultEffort = normEffort(config.agy.effort || 'high', 'high');
  const defaultAutopilot = config.routing?.defaultAutopilotMode || 'trusted';
  const agyModel = config.agy.model || 'default';

  if (preset === 'agy') {
    return {
      preset: 'agy',
      autopilotMode: defaultAutopilot,
      autoFallback: config.routing.autoFallback,
      roles: {
        orchestrator: { provider: 'agy', model: agyModel, effort: defaultEffort, enabled: true },
        planner: { provider: 'agy', model: agyModel, effort: defaultEffort, enabled: true },
        coder: { provider: 'agy', model: agyModel, effort: defaultEffort, enabled: true },
        debugger: { provider: 'agy', model: agyModel, effort: defaultEffort, enabled: true },
        reviewer: { provider: 'agy', model: agyModel, effort: defaultEffort, enabled: true },
      },
    };
  }

  if (preset === 'claude') {
    return {
      preset: 'claude',
      autopilotMode: defaultAutopilot,
      autoFallback: config.routing.autoFallback,
      roles: {
        orchestrator: { provider: 'claude', model: config.models.orchestrator, effort: defaultEffort, enabled: true },
        planner: { provider: 'claude', model: config.models.orchestrator, effort: defaultEffort, enabled: true },
        coder: { provider: 'claude', model: config.models.coder, effort: defaultEffort, enabled: true },
        debugger: { provider: 'claude', model: config.models.debugger, effort: defaultEffort, enabled: true },
        reviewer: { provider: 'claude', model: config.models.orchestrator, effort: defaultEffort, enabled: true },
      },
    };
  }

  // Default: 'hybrid' — Claude Code CLI (Orchestrator / Coder / Debugger) + Antigravity CLI (Planner / Reviewer)
  return {
    preset: 'hybrid',
    autopilotMode: defaultAutopilot,
    autoFallback: config.routing.autoFallback,
    roles: {
      orchestrator: { provider: 'claude', model: config.models.orchestrator, effort: defaultEffort, enabled: true },
      planner: { provider: 'agy', model: agyModel, effort: defaultEffort, enabled: true },
      coder: { provider: 'claude', model: config.models.coder, effort: defaultEffort, enabled: true },
      debugger: { provider: 'claude', model: config.models.debugger, effort: 'medium', enabled: true },
      reviewer: { provider: 'agy', model: agyModel, effort: defaultEffort, enabled: true },
    },
  };
}

/**
 * Merges saved global runtime settings + optional per-run overrides safely.
 */
export function resolveRuntimeConfig(config, savedSettings = null, taskOverride = null, presetHint = undefined) {
  const effectivePreset =
    taskOverride?.preset ??
    presetHint ??
    savedSettings?.preset ??
    config.routing.defaultPreset ??
    'hybrid';

  const base = buildDefaultRuntimeConfig(config, effectivePreset === 'custom' ? 'hybrid' : effectivePreset);

  const applyLayer = (layer, allowRoleMerge) => {
    if (!layer || typeof layer !== 'object') return;
    if (typeof layer.preset === 'string') base.preset = layer.preset;
    if (typeof layer.autoFallback === 'boolean') base.autoFallback = layer.autoFallback;
    if (['guarded', 'trusted', 'overnight'].includes(layer.autopilotMode)) {
      base.autopilotMode = layer.autopilotMode;
    }

    // Global thinking/effort quick override across all roles
    if (typeof layer.thinkingLevel === 'string' && layer.thinkingLevel.trim()) {
      const eff = normEffort(layer.thinkingLevel, 'high');
      for (const r of ROLES) base.roles[r].effort = eff;
    }

    // Per-provider model quick override (ignored silently if invalid)
    if (layer.modelOverride !== undefined && layer.modelOverride !== null) {
      let override = null;
      try {
        override = sanitizeModelOverride(layer.modelOverride);
      } catch {
        override = null;
      }
      if (override) {
        for (const r of ROLES) {
          const picked = override[base.roles[r].provider];
          if (picked) base.roles[r].model = picked;
        }
      }
    }

    if (allowRoleMerge && layer.roles && typeof layer.roles === 'object') {
      for (const r of ROLES) {
        const spec = layer.roles[r];
        if (!spec || typeof spec !== 'object') continue;
        const isCodingRole = r === 'coder' || r === 'debugger';
        const allowedProviders = isCodingRole ? ['claude', 'agy'] : ['claude', 'agy', 'gemini'];
        if (spec.provider && allowedProviders.includes(spec.provider)) {
          base.roles[r].provider = spec.provider;
        }
        if (typeof spec.model === 'string' && MODEL_ID_PATTERN.test(spec.model.trim())) {
          base.roles[r].model = spec.model.trim();
        }
        if (typeof spec.effort === 'string' && spec.effort.trim()) {
          base.roles[r].effort = normEffort(spec.effort, base.roles[r].effort);
        }
        if (typeof spec.enabled === 'boolean') {
          // Coder is mandatory and always remains enabled
          base.roles[r].enabled = r === 'coder' ? true : spec.enabled;
        }
      }
    }
  };

  // Only merge saved role matrix if user hasn't explicitly switched to a standard preset for this task
  const keepSavedRoles =
    !presetHint || presetHint === savedSettings?.preset || presetHint === 'custom';
  applyLayer(savedSettings, keepSavedRoles);
  applyLayer(taskOverride, true);

  return base;
}

/**
 * Creates a multi-provider agent suite honoring per-role `{ provider, model, effort }` + Auto-Fallback.
 */
export function createAgents(
  config,
  {
    preset,
    savedSettings = null,
    runtimeConfig = null,
    quotaMonitor = null,
    claudeAvailable = true,
    agyAvailable = true,
    providerHealth = null,
  } = {},
) {
  const rt = resolveRuntimeConfig(config, savedSettings, runtimeConfig, preset);
  const autoFallback = rt.autoFallback;
  const gemini = config.keys.gemini ? createGeminiClient(config.keys.gemini) : null;
  const { maxAgentTurns, agentTimeoutMs, stallTimeoutMs = 300000 } = config.limits;

  async function withStallRetry(fn, roleName, onEvent) {
    try {
      return await fn();
    } catch (err) {
      if (err?.code === 'AGENT_STALLED') {
        onEvent?.({
          kind: 'fallback',
          message: `Phát hiện stream của ${roleName} bị treo không phản hồi → Tự động khởi chạy lại (1x retry)`,
        });
        return await fn();
      }
      throw err;
    }
  }

  const canUseClaude = () => {
    if (!claudeAvailable) return false;
    if (quotaMonitor?.shouldPreemptivelyFallbackClaude() && agyAvailable && autoFallback) {
      return false;
    }
    return true;
  };

  const toCliEffort = (eff) => (eff && eff !== 'off' ? eff : undefined);
  const toAgyModel = (m) => (!m || m === 'default' ? config.agy.model || undefined : m);

  async function runCodingRole({
    roleName,
    roleSpec = null,
    systemPrompt,
    prompt,
    workspaceDir,
    claudeAllowedTools,
    signal,
    onEvent,
  }) {
    const spec = roleSpec || rt.roles[roleName];
    const wantClaude = spec.provider === 'claude';
    const toolsList = Array.isArray(claudeAllowedTools) && claudeAllowedTools.length > 0 ? claudeAllowedTools : CODING_TOOLS;
    let triedClaude = false;
    const chain = [];

    if (wantClaude && canUseClaude()) {
      triedClaude = true;
      try {
        const res = await withStallRetry(
          () =>
            runClaude({
              bin: config.claude.bin,
              prompt,
              systemPrompt,
              model: spec.model || config.models[roleName] || 'opus',
              effort: toCliEffort(spec.effort),
              cwd: workspaceDir,
              allowedTools: toolsList,
              maxTurns: maxAgentTurns,
              timeoutMs: agentTimeoutMs,
              stallTimeoutMs,
              signal,
              onEvent,
            }),
          roleName,
          onEvent,
        );
        return { ...res, provider: `claude:${spec.model}(${spec.effort})` };
      } catch (err) {
        if (signal?.aborted) throw err;
        chain.push(chainEntry('claude', err));
        if (!autoFallback || !agyAvailable) throw finalChainError(roleName, chain, err);
        const reason = isQuotaOrRateLimitError(err) ? 'Claude chạm giới hạn quota' : err.message;
        onEvent?.({
          kind: 'fallback',
          message: `${reason} → Tự động chuyển vai trò ${roleName} sang Antigravity CLI (agy)`,
          resetAt: chain[chain.length - 1].resetAt ?? undefined,
        });
      }
    } else if (wantClaude && quotaMonitor?.shouldPreemptivelyFallbackClaude() && agyAvailable) {
      triedClaude = true;
      onEvent?.({
        kind: 'fallback',
        message: `Claude tiệm cận ngưỡng 5h → Chủ động chuyển ${roleName} sang Antigravity CLI (agy)`,
      });
    }

    if (agyAvailable && !providerHealth?.isDown('agy')) {
      const agyMod = spec.provider === 'agy' ? toAgyModel(spec.model) : toAgyModel('default');
      try {
        const res = await withStallRetry(
          () =>
            runAgy({
              bin: config.agy.bin,
              prompt,
              systemPrompt,
              model: agyMod,
              effort: toCliEffort(spec.effort),
              cwd: workspaceDir,
              readOnly: false,
              sandbox: true,
              timeoutMs: agentTimeoutMs,
              stallTimeoutMs,
              signal,
              onEvent,
            }),
          roleName,
          onEvent,
        );
        providerHealth?.markOk('agy');
        return { ...res, provider: `agy:${agyMod || 'default'}(${spec.effort})` };
      } catch (err) {
        if (signal?.aborted) throw err;
        providerHealth?.markFailure('agy', err);
        chain.push(chainEntry('agy', err));
        if (triedClaude || !autoFallback || !claudeAvailable) throw finalChainError(roleName, chain, err);
        onEvent?.({
          kind: 'fallback',
          message: `AGY gặp lỗi (${err.message}) → Tự động chuyển vai trò ${roleName} sang Claude Code CLI`,
          resetAt: chain[chain.length - 1].resetAt ?? undefined,
        });
      }
    }

    if (!triedClaude && claudeAvailable) {
      const fallbackMod = config.models[roleName] || 'sonnet';
      try {
        const res = await withStallRetry(
          () =>
            runClaude({
              bin: config.claude.bin,
              prompt,
              systemPrompt,
              model: fallbackMod,
              effort: toCliEffort(spec.effort),
              cwd: workspaceDir,
              allowedTools: toolsList,
              maxTurns: maxAgentTurns,
              timeoutMs: agentTimeoutMs,
              stallTimeoutMs,
              signal,
              onEvent,
            }),
          roleName,
          onEvent,
        );
        return { ...res, provider: `claude:${fallbackMod}(${spec.effort})` };
      } catch (err) {
        if (signal?.aborted) throw err;
        chain.push(chainEntry('claude', err));
        throw finalChainError(roleName, chain, err);
      }
    }

    throw new Error('Neither Claude Code CLI nor Antigravity CLI is available for coding role.');
  }

  async function runJsonRole({ roleName, roleSpec = null, systemPrompt, prompt, zodSchema, workspaceDir, signal, onEvent }) {
    const spec = roleSpec || rt.roles[roleName];
    const order = [spec.provider];
    if (autoFallback) {
      for (const p of ['agy', 'claude']) {
        if (!order.includes(p)) order.push(p);
      }
    }

    let lastErr = null;
    const chain = [];
    const skippedDown = new Set();
    for (let i = 0; i < order.length; i++) {
      const prov = order[i];
      if ((prov === 'agy' || prov === 'gemini') && providerHealth?.isDown(prov)) {
        lastErr ??= new Error(`${prov} đang bị tạm vô hiệu`);
        if (!skippedDown.has(prov)) {
          skippedDown.add(prov);
          chain.push({ provider: prov, quota: false, summary: 'đang bị tạm vô hiệu (lỗi cấu hình)', resetAt: null });
          onEvent?.({ kind: 'fallback', message: `${prov} đang bị tạm vô hiệu (lỗi cấu hình) → Bỏ qua cho vai trò ${roleName}` });
        }
        continue;
      }
      if (i > 0 && lastErr) {
        onEvent?.({
          kind: 'fallback',
          message: `${order[i - 1]} gặp lỗi (${lastErr.message}) → Chuyển ${roleName} sang ${prov}`,
          resetAt: chain.length > 0 ? (chain[chain.length - 1].resetAt ?? undefined) : undefined,
        });
      }

      if (prov === 'gemini' && gemini) {
        try {
          const gemModel = spec.provider === 'gemini' && spec.model ? spec.model : config.models.gemini;
          const out = await generateJson({
            client: gemini,
            model: gemModel,
            thinkingLevel: spec.effort,
            system: systemPrompt,
            prompt,
            zodSchema,
            signal,
          });
          providerHealth?.markOk('gemini');
          return { ...out, provider: `gemini:${gemModel}(${spec.effort})` };
        } catch (err) {
          if (signal?.aborted) throw err;
          providerHealth?.markFailure('gemini', err);
          chain.push(chainEntry('gemini', err));
          lastErr = err;
        }
      } else if (prov === 'claude' && canUseClaude()) {
        try {
          const clModel = spec.provider === 'claude' && spec.model ? spec.model : config.models.orchestrator;
          const out = await askForJson({
            ask: (p) =>
              withStallRetry(
                () =>
                  runClaude({
                    bin: config.claude.bin,
                    prompt: p,
                    systemPrompt,
                    model: clModel,
                    effort: toCliEffort(spec.effort),
                    cwd: workspaceDir,
                    allowedTools: READ_ONLY_TOOLS,
                    maxTurns: ORCHESTRATOR_MAX_TURNS,
                    timeoutMs: agentTimeoutMs,
                    stallTimeoutMs,
                    signal,
                  }),
                roleName,
                onEvent,
              ),
            prompt,
            zodSchema,
          });
          return { ...out, provider: `claude:${clModel}(${spec.effort})` };
        } catch (err) {
          if (signal?.aborted) throw err;
          chain.push(chainEntry('claude', err));
          lastErr = err;
        }
      } else if (prov === 'agy' && agyAvailable) {
        try {
          const agyMod = spec.provider === 'agy' ? toAgyModel(spec.model) : toAgyModel('default');
          const out = await askForJson({
            ask: (p) =>
              withStallRetry(
                () =>
                  runAgy({
                    bin: config.agy.bin,
                    prompt: p,
                    systemPrompt,
                    model: agyMod,
                    effort: toCliEffort(spec.effort),
                    cwd: workspaceDir,
                    readOnly: true,
                    sandbox: true,
                    timeoutMs: agentTimeoutMs,
                    stallTimeoutMs,
                    signal,
                    onEvent,
                  }),
                roleName,
                onEvent,
              ),
            prompt,
            zodSchema,
          });
          providerHealth?.markOk('agy');
          return { ...out, provider: `agy:${agyMod || 'default'}(${spec.effort})` };
        } catch (err) {
          if (signal?.aborted) throw err;
          providerHealth?.markFailure('agy', err);
          chain.push(chainEntry('agy', err));
          lastErr = err;
        }
      }
    }

    if (!lastErr) throw new Error(`No AI provider available for role "${roleName}".`);
    throw finalChainError(roleName, chain, lastErr);
  }

  return {
    preset: rt.preset,
    runtimeConfig: rt,
    models: Object.fromEntries(ROLES.map((r) => [r, `${rt.roles[r].provider}:${rt.roles[r].model}`])),
    isRoleEnabled: (roleKey) => (roleKey === 'coder' ? true : rt.roles[roleKey]?.enabled !== false),

    runCustomSpecialist: async ({
      customRole,
      spec,
      plan,
      changes = [],
      tests = null,
      fileTree = '',
      stackInfo = null,
      workspaceMemoryText = '',
      workspaceDir,
      signal,
      onEvent,
    }) => {
      const roleSpec = {
        provider: customRole.provider,
        model: customRole.model,
        effort: normEffort(customRole.effort, 'high'),
      };

      if (customRole.phase === 'pre_plan') {
        const advisorSys = `${customRole.systemPrompt}\n\nDo NOT edit files. Inspect the workspace if needed and return ONLY JSON: { "notes": "concise actionable architectural guidance for Planner & Coder" }`;
        const { z } = await import('zod');
        const out = await runJsonRole({
          roleName: customRole.label,
          roleSpec,
          systemPrompt: advisorSys,
          prompt: [
            `## Task spec\n${JSON.stringify(spec, null, 2)}`,
            workspaceMemoryText || '',
            `## Workspace file tree\n${fileTree}`,
          ]
            .filter(Boolean)
            .join('\n\n'),
          zodSchema: z.object({ notes: z.string() }),
          workspaceDir,
          signal,
          onEvent,
        });
        return { ...out, notes: out.data?.notes || '' };
      }

      if (customRole.phase === 'post_code') {
        if (customRole.mode === 'coding') {
          return runCodingRole({
            roleName: customRole.label,
            roleSpec,
            systemPrompt: `${customRole.systemPrompt}\n\nRules: Preserve existing architecture, never read/modify .env, never leave TODO placeholders.`,
            prompt: [
              `## Task spec\n${JSON.stringify(spec, null, 2)}`,
              `## Plan\n${JSON.stringify(plan, null, 2)}`,
              workspaceMemoryText || '',
              'Carry out your specialist post-code improvements in the workspace now.',
            ]
              .filter(Boolean)
              .join('\n\n'),
            workspaceDir,
            claudeAllowedTools: stackInfo?.claudeAllowedTools,
            signal,
            onEvent,
          });
        }
        const { z } = await import('zod');
        return runJsonRole({
          roleName: customRole.label,
          roleSpec,
          systemPrompt: `${customRole.systemPrompt}\n\nDo NOT edit files. Return ONLY JSON: { "notes": "short report" }`,
          prompt: `## Task spec\n${JSON.stringify(spec, null, 2)}\n\n## Plan\n${JSON.stringify(plan, null, 2)}`,
          zodSchema: z.object({ notes: z.string() }),
          workspaceDir,
          signal,
          onEvent,
        });
      }

      // Default: 'reviewer' specialist running alongside main Reviewer
      const changeText = changes.length
        ? changes
            .map(
              (c) =>
                `### ${c.path} (${c.status})\n#### Before\n\`\`\`\n${clip(c.before)}\n\`\`\`\n#### After\n\`\`\`\n${clip(c.after)}\n\`\`\``,
            )
            .join('\n\n')
        : '(no files were changed)';

      return runJsonRole({
        roleName: customRole.label,
        roleSpec,
        systemPrompt: `${customRole.systemPrompt}\n\nEvaluate ALL changes strictly within your specialist domain.\nSet "approved": true ONLY if there are no critical or major issues in your domain.\nReturn ONLY JSON with this exact shape:\n${REVIEW_SHAPE}`,
        prompt: [
          `## Task spec\n${JSON.stringify(spec, null, 2)}`,
          `## Plan\n${JSON.stringify(plan, null, 2)}`,
          `## Test results\n${JSON.stringify(tests, null, 2)}`,
          `## Changes\n${changeText}`,
        ].join('\n\n'),
        zodSchema: ReviewSchema,
        workspaceDir,
        signal,
        onEvent,
      });
    },

    decomposeGoal: ({ goal, fileTree, workspaceMemoryText = '', workspaceDir, signal, onEvent }) =>
      runJsonRole({
        roleName: 'orchestrator',
        systemPrompt: DECOMPOSE_GOAL_SYSTEM,
        prompt: [
          `## Epic / Large Goal\n${goal}`,
          workspaceMemoryText || '',
          `## Workspace file tree\n${fileTree}`,
        ]
          .filter(Boolean)
          .join('\n\n'),
        zodSchema: GoalPlanSchema,
        workspaceDir,
        signal,
        onEvent,
      }),

    decompose: ({ task, fileTree, workspaceMemoryText = '', workspaceDir, signal, onEvent }) =>
      runJsonRole({
        roleName: 'orchestrator',
        systemPrompt: DECOMPOSE_SYSTEM,
        prompt: [`## User request\n${task}`, workspaceMemoryText || '', `## Workspace file tree\n${fileTree}`]
          .filter(Boolean)
          .join('\n\n'),
        zodSchema: TaskSpecSchema,
        workspaceDir,
        signal,
        onEvent,
      }),

    decide: ({ spec, review, tests, round, maxRounds, workspaceDir, signal, onEvent }) =>
      runJsonRole({
        roleName: 'orchestrator',
        systemPrompt: DECIDE_SYSTEM,
        prompt: [
          `## Task spec\n${JSON.stringify(spec, null, 2)}`,
          `## Review (round ${round + 1} of ${maxRounds + 1})\n${JSON.stringify(review, null, 2)}`,
          `## Test results\n${JSON.stringify(tests, null, 2)}`,
        ].join('\n\n'),
        zodSchema: DecisionSchema,
        workspaceDir,
        signal,
        onEvent,
      }),

    plan: ({ spec, fileTree, stackInfo = null, workspaceMemoryText = '', workspaceDir, signal, onEvent }) => {
      const stackHint =
        stackInfo?.autoAllowedCommands?.length > 0
          ? `## Auto-detected project commands (zero-prompt unlocked)\n${stackInfo.autoAllowedCommands.join(' | ')}`
          : '';
      return runJsonRole({
        roleName: 'planner',
        systemPrompt: PLAN_SYSTEM,
        prompt: [
          `## Task spec\n${JSON.stringify(spec, null, 2)}`,
          stackHint,
          workspaceMemoryText || '',
          `## Workspace file tree\n${fileTree}`,
        ]
          .filter(Boolean)
          .join('\n\n'),
        zodSchema: PlanSchema,
        workspaceDir,
        signal,
        onEvent,
      });
    },

    code: ({ spec, plan, feedback, stackInfo = null, workspaceMemoryText = '', workspaceDir, signal, onEvent }) => {
      const sections = [
        `## Task spec\n${JSON.stringify(spec, null, 2)}`,
        `## Plan\n${JSON.stringify(plan, null, 2)}`,
      ];
      if (workspaceMemoryText) sections.push(workspaceMemoryText);
      if (feedback) {
        sections.push(
          `## Fix round — address ALL of the following\n### Orchestrator instructions\n${feedback.instructions}\n### Review issues\n${JSON.stringify(feedback.issues, null, 2)}\n### Latest test results\n${JSON.stringify(feedback.tests, null, 2)}`,
        );
      } else {
        sections.push('Implement the plan now.');
      }
      return runCodingRole({
        roleName: 'coder',
        systemPrompt: CODE_SYSTEM,
        prompt: sections.join('\n\n'),
        workspaceDir,
        claudeAllowedTools: stackInfo?.claudeAllowedTools,
        signal,
        onEvent,
      });
    },

    debug: ({ spec, plan, tests, stackInfo = null, workspaceMemoryText = '', workspaceDir, signal, onEvent }) => {
      const failing = tests.results.filter((r) => !r.passed);
      return runCodingRole({
        roleName: 'debugger',
        systemPrompt: DEBUG_SYSTEM,
        prompt: [
          `## Task spec\n${JSON.stringify(spec, null, 2)}`,
          `## Plan\n${JSON.stringify(plan, null, 2)}`,
          workspaceMemoryText || '',
          `## Failing commands\n${failing
            .map((r) => `$ ${r.command}\nexit code: ${r.exitCode}${r.timedOut ? ' (timed out)' : ''}\n${r.output}`)
            .join('\n\n')}`,
        ]
          .filter(Boolean)
          .join('\n\n'),
        workspaceDir,
        claudeAllowedTools: stackInfo?.claudeAllowedTools,
        signal,
        onEvent,
      });
    },

    review: ({ spec, plan, changes, tests, workspaceDir, signal, onEvent }) => {
      const changeText = changes.length
        ? changes
            .map(
              (c) =>
                `### ${c.path} (${c.status})\n#### Before\n\`\`\`\n${clip(c.before)}\n\`\`\`\n#### After\n\`\`\`\n${clip(c.after)}\n\`\`\``,
            )
            .join('\n\n')
        : '(no files were changed)';

      return runJsonRole({
        roleName: 'reviewer',
        systemPrompt: REVIEW_SYSTEM,
        prompt: [
          `## Task spec\n${JSON.stringify(spec, null, 2)}`,
          `## Plan\n${JSON.stringify(plan, null, 2)}`,
          `## Test results\n${JSON.stringify(tests, null, 2)}`,
          `## Changes\n${changeText}`,
        ].join('\n\n'),
        zodSchema: ReviewSchema,
        workspaceDir,
        signal,
        onEvent,
      });
    },
  };
}
