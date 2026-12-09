import { generateJson } from '../providers/gemini.js';
import { PlanSchema, PLAN_SHAPE } from './schemas.js';
import { ALLOWED_COMMANDS_TEXT } from '../tools/exec-tool.js';

const SYSTEM = `You are the planner in a multi-agent coding pipeline. A separate coder will implement your plan.
Produce a concrete, minimal implementation plan for the task spec.
Rules:
- Only plan what the spec requires. No extra features.
- Respect the existing stack, architecture and conventions visible in the file tree.
- List the exact files each step creates or modifies (paths relative to the workspace root).
- verifyCommands: commands that prove the work is correct, chosen ONLY from: ${ALLOWED_COMMANDS_TEXT}.
  Use only scripts that exist (or that your plan adds) in package.json. Use [] if nothing can be verified.
- Return only JSON with exactly this shape:
${PLAN_SHAPE}`;

export function createPlanner({ client, model, thinkingLevel }) {
  return async function plan({ spec, fileTree, signal }) {
    return generateJson({
      client,
      model,
      thinkingLevel,
      system: SYSTEM,
      prompt: `## Task spec\n${JSON.stringify(spec, null, 2)}\n\n## Workspace file tree\n${fileTree}`,
      zodSchema: PlanSchema,
      signal,
    });
  };
}
