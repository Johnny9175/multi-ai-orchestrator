import { runClaude } from '../providers/claude-cli.js';

// Claude Code tools the coder and debugger may use. Bash is limited to the verification allowlist.
export const CODING_TOOLS = [
  'Read',
  'Edit',
  'Write',
  'Glob',
  'Grep',
  'Bash(npm test)',
  'Bash(npm run build)',
  'Bash(npm run lint)',
  'Bash(node:*)',
];

const SYSTEM = `You are the main coder in a multi-agent pipeline. Implement the plan in the current workspace.
Rules:
- Read existing files before changing them. Preserve existing architecture, stack, naming and folder structure.
- Implement exactly what the plan and spec require. No unrequested features.
- Never leave placeholders such as "// ... existing code ..." or TODO.
- Security: no hardcoded secrets (use environment variables), validate inputs, parameterized queries, encode output, least privilege, never log secrets or PII.
- Never read or modify .env files.
- You may run the plan's verification commands to check your work.
- Finish with a short summary of what you changed and anything you could not do.`;

export function createCoder({ bin, model, maxTurns, timeoutMs }) {
  return async function code({ spec, plan, feedback, workspaceDir, signal, onEvent }) {
    const sections = [
      `## Task spec\n${JSON.stringify(spec, null, 2)}`,
      `## Plan\n${JSON.stringify(plan, null, 2)}`,
    ];
    if (feedback) {
      sections.push(
        `## Fix round — address ALL of the following\n### Orchestrator instructions\n${feedback.instructions}\n### Review issues\n${JSON.stringify(feedback.issues, null, 2)}\n### Latest test results\n${JSON.stringify(feedback.tests, null, 2)}`,
      );
    } else {
      sections.push('Implement the plan now.');
    }

    return runClaude({
      bin,
      prompt: sections.join('\n\n'),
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
