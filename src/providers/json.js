/** Parses a model reply as JSON, tolerating a surrounding ```json fence. */
export function extractJson(text) {
  const trimmed = (text ?? '').trim();
  const fenced = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  return JSON.parse(fenced ? fenced[1] : trimmed);
}

/**
 * Calls ask(prompt) until its text parses and validates with zodSchema.
 * ask must return { text, usage: { inputTokens, outputTokens } }.
 */
export async function askForJson({ ask, prompt, zodSchema, retries = 1 }) {
  const usage = { inputTokens: 0, outputTokens: 0 };
  let current = prompt;
  let lastError;

  for (let attempt = 0; attempt <= retries; attempt++) {
    const { text, usage: u } = await ask(current);
    usage.inputTokens += u?.inputTokens ?? 0;
    usage.outputTokens += u?.outputTokens ?? 0;

    let candidate;
    try {
      candidate = extractJson(text);
    } catch (err) {
      lastError = `Response was not valid JSON (${err.message}).`;
      current = `${prompt}\n\nYour previous answer was rejected: ${lastError} Return only valid JSON matching the required shape.`;
      continue;
    }
    const parsed = zodSchema.safeParse(candidate);
    if (parsed.success) return { data: parsed.data, usage };

    const issue = parsed.error.issues[0];
    lastError = `Field "${issue?.path.join('.')}": ${issue?.message}.`;
    current = `${prompt}\n\nYour previous answer was rejected: ${lastError} Return only valid JSON matching the required shape.`;
  }
  throw new Error(`Invalid JSON after ${retries + 1} attempts: ${lastError}`);
}
