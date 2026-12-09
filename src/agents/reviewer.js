import { generateJson } from '../providers/gemini.js';
import { ReviewSchema, REVIEW_SHAPE } from './schemas.js';

const MAX_FILE_CHARS = 60000;

const SYSTEM = `You are the final reviewer in a multi-agent coding pipeline. Nothing ships without your approval.
Review ALL changes against the task spec, the plan and the test results.
Check: correctness, every acceptance criterion met, no unrequested features, no placeholders/TODOs/omitted code,
consistency with existing conventions, and security (hardcoded secrets, injection, XSS, missing input validation,
sensitive data in logs or responses, vulnerable patterns).
Severity: "critical" = broken/insecure, "major" = criterion unmet or significant defect, "minor" = style/nit.
Set "approved": true only if there are no critical or major issues and the tests passed (or were not applicable).
Return only JSON with exactly this shape:
${REVIEW_SHAPE}`;

function clip(text) {
  if (text === null) return '(none)';
  return text.length > MAX_FILE_CHARS ? `${text.slice(0, MAX_FILE_CHARS)}\n...[truncated]` : text;
}

export function createReviewer({ client, model, thinkingLevel }) {
  return async function review({ spec, plan, changes, tests, signal }) {
    const changeText = changes.length
      ? changes
          .map(
            (c) =>
              `### ${c.path} (${c.status})\n#### Before\n\`\`\`\n${clip(c.before)}\n\`\`\`\n#### After\n\`\`\`\n${clip(c.after)}\n\`\`\``,
          )
          .join('\n\n')
      : '(no files were changed)';

    return generateJson({
      client,
      model,
      thinkingLevel,
      system: SYSTEM,
      prompt: [
        `## Task spec\n${JSON.stringify(spec, null, 2)}`,
        `## Plan\n${JSON.stringify(plan, null, 2)}`,
        `## Test results\n${JSON.stringify(tests, null, 2)}`,
        `## Changes\n${changeText}`,
      ].join('\n\n'),
      zodSchema: ReviewSchema,
      signal,
    });
  };
}
