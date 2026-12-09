import { runClaude } from '../providers/claude-cli.js';
import { askForJson } from '../providers/json.js';
import { TaskSpecSchema, TASK_SPEC_SHAPE, DecisionSchema, DECISION_SHAPE } from './schemas.js';

// Read-only: the orchestrator may look at the workspace but never change it.
const READ_ONLY_TOOLS = ['Read', 'Glob', 'Grep'];
const ORCHESTRATOR_MAX_TURNS = 10;

const DECOMPOSE_SYSTEM = `You are the orchestrator of a multi-agent coding pipeline. Do not edit any files.
Turn the user's request into a precise task specification for a planner.
Rules:
- Base everything on the request and the workspace. Do not invent requirements the user did not ask for.
- Preserve the existing stack, architecture, naming and folder structure.
- If the request is ambiguous, record the ambiguity as a constraint ("Assumption: ...") instead of guessing silently.
- Acceptance criteria must be objectively checkable.
Your final answer must be ONLY a JSON object (no prose, no code fence) with this shape:
${TASK_SPEC_SHAPE}`;

const DECIDE_SYSTEM = `You are the orchestrator of a multi-agent coding pipeline. Do not edit any files.
The reviewer rejected the current changes. Decide whether another fix round is worthwhile.
Choose "fix" when the issues are concrete and fixable within the task scope; write precise, ordered instructions for the coder.
Choose "stop" when issues are out of scope, contradictory, require information from the user, or repeat without progress.
Your final answer must be ONLY a JSON object (no prose, no code fence) with this shape:
${DECISION_SHAPE}`;

export function createOrchestratorAgent({ bin, model, timeoutMs }) {
  const ask = (systemPrompt, cwd, signal) => (prompt) =>
    runClaude({
      bin,
      prompt,
      systemPrompt,
      model,
      cwd,
      allowedTools: READ_ONLY_TOOLS,
      maxTurns: ORCHESTRATOR_MAX_TURNS,
      timeoutMs,
      signal,
    });

  async function decompose({ task, fileTree, workspaceDir, signal }) {
    return askForJson({
      ask: ask(DECOMPOSE_SYSTEM, workspaceDir, signal),
      prompt: `## User request\n${task}\n\n## Workspace file tree\n${fileTree}`,
      zodSchema: TaskSpecSchema,
    });
  }

  async function decide({ spec, review, tests, round, maxRounds, workspaceDir, signal }) {
    return askForJson({
      ask: ask(DECIDE_SYSTEM, workspaceDir, signal),
      prompt: [
        `## Task spec\n${JSON.stringify(spec, null, 2)}`,
        `## Review (round ${round + 1} of ${maxRounds + 1})\n${JSON.stringify(review, null, 2)}`,
        `## Test results\n${JSON.stringify(tests, null, 2)}`,
      ].join('\n\n'),
      zodSchema: DecisionSchema,
    });
  }

  return { decompose, decide };
}
