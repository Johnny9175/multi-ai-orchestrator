import { runClaude } from '../providers/claude-cli.js';
import { CODING_TOOLS } from './coder.js';

const SYSTEM = `You are the debugger in a multi-agent pipeline. Verification commands failed.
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

export function createDebugger({ bin, model, maxTurns, timeoutMs }) {
  return async function debug({ spec, plan, tests, workspaceDir, signal, onEvent }) {
    const failing = tests.results.filter((r) => !r.passed);
    return runClaude({
      bin,
      prompt: [
        `## Task spec\n${JSON.stringify(spec, null, 2)}`,
        `## Plan\n${JSON.stringify(plan, null, 2)}`,
        `## Failing commands\n${failing
          .map((r) => `$ ${r.command}\nexit code: ${r.exitCode}${r.timedOut ? ' (timed out)' : ''}\n${r.output}`)
          .join('\n\n')}`,
      ].join('\n\n'),
      systemPrompt: SYSTEM,
      model,
      cwd: workspaceDir,
      allowedTools: CODING_TOOLS,
      maxTurns,
      timeoutMs,
      signal,
      onEvent,
    });
  };
}
