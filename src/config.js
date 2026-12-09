import dotenv from 'dotenv';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
dotenv.config({ path: path.join(PROJECT_ROOT, '.env') });

const boolFromEnv = (def) =>
  z
    .string()
    .optional()
    .transform((v) => {
      if (v === undefined || v.trim() === '') return def;
      return !['0', 'false', 'no', 'off'].includes(v.trim().toLowerCase());
    });

const EnvSchema = z.object({
  GEMINI_API_KEY: z.string().optional().default(''),

  CLAUDE_BIN: z.string().min(1).default('claude'),
  AGY_BIN: z.string().min(1).default('agy'),
  AGY_MODEL: z.string().default(''),
  AGY_EFFORT: z.string().default('high'),

  DEFAULT_PRESET: z.enum(['hybrid', 'claude', 'agy']).default('hybrid'),
  DEFAULT_AUTOPILOT_MODE: z.enum(['guarded', 'trusted', 'overnight']).default('trusted'),
  AUTO_FALLBACK: boolFromEnv(true),
  CLAUDE_5H_WARN_TOKENS: z.coerce.number().int().min(0).default(3_500_000),

  ORCHESTRATOR_MODEL: z.string().min(1).default('opus'),
  CODER_MODEL: z.string().min(1).default('opus'),
  DEBUGGER_MODEL: z.string().min(1).default('sonnet'),
  GEMINI_MODEL: z.string().min(1).default('gemini-2.5-pro'),
  GEMINI_THINKING_LEVEL: z.string().default('HIGH'),

  MAX_CONCURRENT_RUNS: z.coerce.number().int().min(1).max(6).default(2),
  MAX_DEBUG_ROUNDS: z.coerce.number().int().min(0).max(10).default(3),
  MAX_REVIEW_ROUNDS: z.coerce.number().int().min(0).max(10).default(2),
  MAX_AGENT_TURNS: z.coerce.number().int().min(1).max(200).default(40),
  MAX_AUTO_DELETE_FILES: z.coerce.number().int().min(1).max(100).default(3),
  FALLBACK_WINDOW_RUNS: z.coerce.number().int().min(1).max(100).default(10),
  FALLBACK_ALERT_PCT: z.coerce.number().int().min(0).max(100).default(60),
  FALLBACK_MIN_RUNS: z.coerce.number().int().min(1).max(100).default(3),
  MAX_TOKENS_PER_RUN: z.coerce.number().int().min(0).default(0),
  MAX_RUNS_PER_DAY: z.coerce.number().int().min(0).default(0),
  AGENT_TIMEOUT_MS: z.coerce.number().int().min(10000).max(7200000).default(1800000),
  STALL_TIMEOUT_MS: z.coerce.number().int().min(5000).max(3600000).default(300000),
  COMMAND_TIMEOUT_MS: z.coerce.number().int().min(1000).max(1800000).default(120000),

  WORKSPACE_ROOT: z.string().optional(),
  UI_TOKEN: z.string().optional(),
  PORT: z.coerce.number().int().min(1).max(65535).default(8787),
  DB_PATH: z.string().optional(),
  INBOX_FILENAME: z.string().default('AI_TASKS.md'),
  MORNING_DIGEST_CRON: z.string().default('0 7 * * *'),

  TELEGRAM_BOT_TOKEN: z.string().optional().default(''),
  TELEGRAM_API_BASE: z.string().optional().default('https://api.telegram.org'),
  TELEGRAM_ALLOWED_CHAT_IDS: z.string().optional().default(''),
  TELEGRAM_CHAT_HISTORY_TURNS: z.coerce.number().int().min(1).max(50).default(10),
  TELEGRAM_CHAT_MAX_PER_DAY: z.coerce.number().int().min(0).default(100),
  TELEGRAM_CHAT_TIMEOUT_MS: z.coerce.number().int().min(5000).max(900000).default(120000),
  TELEGRAM_CHAT_MAX_INPUT_CHARS: z.coerce.number().int().min(100).max(20000).default(4000),
});

export function loadConfig() {
  const parsed = EnvSchema.safeParse(process.env);
  if (!parsed.success) {
    const problems = parsed.error.issues
      .map((i) => `  - ${i.path.join('.')}: ${i.message}`)
      .join('\n');
    throw new Error(`Invalid environment configuration:\n${problems}`);
  }
  const env = parsed.data;
  const allowedChats = env.TELEGRAM_ALLOWED_CHAT_IDS.split(/[,;\s]+/)
    .map((s) => s.trim())
    .filter(Boolean);

  return {
    projectRoot: PROJECT_ROOT,
    keys: {
      gemini: env.GEMINI_API_KEY.trim(),
    },
    claude: {
      bin: env.CLAUDE_BIN,
      warn5hTokens: env.CLAUDE_5H_WARN_TOKENS,
    },
    agy: {
      bin: env.AGY_BIN,
      model: env.AGY_MODEL.trim(),
      effort: env.AGY_EFFORT.trim(),
    },
    routing: {
      defaultPreset: env.DEFAULT_PRESET,
      defaultAutopilotMode: env.DEFAULT_AUTOPILOT_MODE,
      autoFallback: env.AUTO_FALLBACK,
    },
    models: {
      orchestrator: env.ORCHESTRATOR_MODEL,
      coder: env.CODER_MODEL,
      debugger: env.DEBUGGER_MODEL,
      gemini: env.GEMINI_MODEL,
      agy: env.AGY_MODEL.trim() || 'default',
    },
    gemini: {
      thinkingLevel: env.GEMINI_THINKING_LEVEL.trim(),
    },
    limits: {
      maxConcurrentRuns: env.MAX_CONCURRENT_RUNS,
      maxDebugRounds: env.MAX_DEBUG_ROUNDS,
      maxReviewRounds: env.MAX_REVIEW_ROUNDS,
      maxAgentTurns: env.MAX_AGENT_TURNS,
      maxAutoDeleteFiles: env.MAX_AUTO_DELETE_FILES,
      fallbackWindowRuns: env.FALLBACK_WINDOW_RUNS,
      fallbackAlertPct: env.FALLBACK_ALERT_PCT,
      fallbackMinRuns: env.FALLBACK_MIN_RUNS,
      maxTokensPerRun: env.MAX_TOKENS_PER_RUN,
      maxRunsPerDay: env.MAX_RUNS_PER_DAY,
      agentTimeoutMs: env.AGENT_TIMEOUT_MS,
      stallTimeoutMs: env.STALL_TIMEOUT_MS,
      commandTimeoutMs: env.COMMAND_TIMEOUT_MS,
    },
    server: {
      workspaceRoot: env.WORKSPACE_ROOT,
      uiToken: env.UI_TOKEN,
      port: env.PORT,
      dbPath: env.DB_PATH ? path.resolve(env.DB_PATH) : path.join(PROJECT_ROOT, 'data', 'orchestrator.db'),
      inboxFilename: env.INBOX_FILENAME.trim() || 'AI_TASKS.md',
      morningDigestCron: env.MORNING_DIGEST_CRON.trim() || '0 7 * * *',
    },
    telegram: {
      botToken: env.TELEGRAM_BOT_TOKEN.trim(),
      apiBaseUrl: env.TELEGRAM_API_BASE.trim().replace(/\/+$/, '') || 'https://api.telegram.org',
      allowedChatIds: allowedChats,
      chat: {
        historyTurns: env.TELEGRAM_CHAT_HISTORY_TURNS,
        maxPerDay: env.TELEGRAM_CHAT_MAX_PER_DAY,
        timeoutMs: env.TELEGRAM_CHAT_TIMEOUT_MS,
        maxInputChars: env.TELEGRAM_CHAT_MAX_INPUT_CHARS,
      },
    },
  };
}
