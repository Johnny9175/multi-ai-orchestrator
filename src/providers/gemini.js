import { GoogleGenAI } from '@google/genai';
import { askForJson } from './json.js';

export function createGeminiClient(apiKey) {
  return new GoogleGenAI({ apiKey });
}

function normalizeGeminiThinking(level) {
  const raw = String(level ?? '').trim().toUpperCase();
  if (!raw || raw === 'OFF' || raw === 'NONE' || raw === 'DEFAULT') return '';
  if (raw === 'XHIGH' || raw === 'MAX') return 'HIGH';
  if (['LOW', 'MEDIUM', 'HIGH'].includes(raw)) return raw;
  return raw;
}

/**
 * Asks Gemini for JSON, validates it with zod, and retries once with the
 * validation error if the first answer does not match.
 * Automatically falls back without `thinkingConfig` if a selected Gemini model rejects thinkingLevel.
 */
export async function generateJson({ client, model, system, prompt, zodSchema, signal, thinkingLevel }) {
  const normalizedLevel = normalizeGeminiThinking(thinkingLevel);

  const callModel = async (contents, useThinking) => {
    const config = {
      systemInstruction: system,
      responseMimeType: 'application/json',
      abortSignal: signal,
    };
    if (useThinking && normalizedLevel) {
      config.thinkingConfig = { thinkingLevel: normalizedLevel };
    }
    return client.models.generateContent({ model, contents, config });
  };

  const ask = async (contents) => {
    if (signal?.aborted) throw new Error('Run cancelled');
    let res;
    try {
      res = await callModel(contents, Boolean(normalizedLevel));
    } catch (err) {
      const msg = String(err?.message ?? '');
      if (normalizedLevel && /thinking/i.test(msg)) {
        res = await callModel(contents, false);
      } else {
        throw err;
      }
    }
    return {
      text: res.text,
      usage: {
        inputTokens: res.usageMetadata?.promptTokenCount ?? 0,
        outputTokens: res.usageMetadata?.candidatesTokenCount ?? 0,
      },
    };
  };

  try {
    return await askForJson({ ask, prompt, zodSchema });
  } catch (err) {
    throw new Error(`Gemini (${model}): ${err.message}`);
  }
}
