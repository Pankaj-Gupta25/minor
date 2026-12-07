import 'dotenv/config';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { z } from 'zod';

/** Treat empty strings in the environment as "unset" so defaults apply. */
function cleanEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined && value.trim() !== '') out[key] = value.trim();
  }
  return out;
}

const bool = (def: boolean) =>
  z
    .string()
    .optional()
    .transform((v) => (v === undefined ? def : /^(1|true|yes|on)$/i.test(v)));
const int = (def: number, min = 0) => z.coerce.number().int().min(min).default(def);
const num = (def: number, min = 0, max = Number.MAX_SAFE_INTEGER) =>
  z.coerce.number().min(min).max(max).default(def);
const required = (name: string, hint: string) => z.string({ error: `${name} is required (${hint})` }).min(1, `${name} is required (${hint})`);

const EnvSchema = z.object({
  NODE_ENV: z.string().default('development'),
  PORT: int(3000, 1),
  HOST: z.string().default('0.0.0.0'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),
  DATA_DIR: z.string().default('./data'),
  WEBHOOK_PATH: z.string().startsWith('/').default('/api/github/webhooks'),
  ADMIN_API_TOKEN: z.string().min(16, 'ADMIN_API_TOKEN must be at least 16 characters').optional(),

  // GitHub App
  GITHUB_APP_ID: required('GITHUB_APP_ID', 'GitHub App settings → App ID'),
  GITHUB_PRIVATE_KEY: z.string().optional(),
  GITHUB_PRIVATE_KEY_PATH: z.string().optional(),
  GITHUB_WEBHOOK_SECRET: required('GITHUB_WEBHOOK_SECRET', 'the secret you set on the GitHub App webhook'),
  BOT_HANDLE: z.string().optional(),

  // Gemini
  GEMINI_API_KEY: required('GEMINI_API_KEY', 'create one at https://aistudio.google.com/apikey'),
  REVIEW_MODEL: z.string().default('gemini-3.8-flash'),
  INDEX_MODEL: z.string().default('gemini-3.5-flash-lite'),
  EMBEDDING_MODEL: z.string().default('gemini-embedding-001'),
  EMBEDDING_DIM: int(768, 64),
  REVIEW_THINKING_LEVEL: z.enum(['MINIMAL', 'LOW', 'MEDIUM', 'HIGH']).optional(),
  REVIEW_MAX_OUTPUT_TOKENS: int(16384, 1024),
  REVIEW_TEMPERATURE: num(0.2, 0, 2),
  VERIFY_MODELS_ON_START: bool(true),

  // Free-tier rate limits (set these to the numbers shown in your AI Studio rate-limit page).
  // RPD = 0 disables the local daily cap (server-side 429s are still honoured).
  REVIEW_RPM: int(5, 1),
  REVIEW_TPM: int(250_000, 1000),
  REVIEW_RPD: int(100, 0),
  INDEX_RPM: int(15, 1),
  INDEX_TPM: int(250_000, 1000),
  INDEX_RPD: int(1000, 0),
  EMBEDDING_RPM: int(100, 1),
  EMBEDDING_TPM: int(30_000, 1000),
  EMBEDDING_RPD: int(1000, 0),
  LLM_MAX_RETRIES: int(5, 0),
  EMBED_BATCH_SIZE: int(100, 1),

  // Review behaviour
  MIN_CONFIDENCE: num(0.75, 0, 1),
  MAX_INLINE_COMMENTS: int(20, 1),
  MAX_PROMPT_TOKENS: int(120_000, 8000),
  MAX_REVIEW_FILES: int(60, 1),
  REVIEW_DRAFTS: bool(false),
  SKIP_LABEL: z.string().default('skip-ai-review'),
  INDEX_WAIT_TIMEOUT_MS: int(600_000, 0),

  // Indexing behaviour
  INDEX_ON_INSTALL: bool(true),
  INDEX_LLM_SUMMARIES: bool(true),
  MAX_LLM_SUMMARIES_PER_RUN: int(400, 0),
  SUMMARY_BATCH_FILES: int(20, 1),
  SUMMARY_BATCH_TOKENS: int(48_000, 2000),
  EMBED_SYMBOL_CHUNKS: bool(true),
  MAX_INDEX_FILES: int(5000, 1),
  MAX_FILE_BYTES: int(262_144, 1024),
  TARBALL_THRESHOLD: int(50, 0),

  JOB_CONCURRENCY: int(2, 1),
});

export type Env = z.infer<typeof EnvSchema>;

export interface ModelLimits {
  rpm: number;
  tpm: number;
  rpd: number;
}

export interface AppConfig extends Env {
  privateKey: string;
  dataDir: string;
  dbPath: string;
  tmpDir: string;
  limits: { review: ModelLimits; index: ModelLimits; embedding: ModelLimits };
}

/**
 * Accepts the PEM key inline (with real or escaped `\n` newlines), base64-encoded,
 * or from a file path.
 */
function normalizePrivateKey(env: Env): string {
  let key = env.GITHUB_PRIVATE_KEY;
  if (!key && env.GITHUB_PRIVATE_KEY_PATH) {
    key = readFileSync(resolve(env.GITHUB_PRIVATE_KEY_PATH), 'utf8');
  }
  if (!key) {
    throw new Error('Either GITHUB_PRIVATE_KEY or GITHUB_PRIVATE_KEY_PATH must be set');
  }
  key = key.replace(/^["']|["']$/g, '');
  if (!key.includes('-----BEGIN')) {
    const decoded = Buffer.from(key, 'base64').toString('utf8');
    if (decoded.includes('-----BEGIN')) key = decoded;
  }
  key = key.replace(/\\n/g, '\n');
  if (!key.includes('-----BEGIN')) {
    throw new Error('GITHUB_PRIVATE_KEY does not look like a PEM private key');
  }
  return key;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = EnvSchema.safeParse(cleanEnv(env));
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `  - ${i.path.join('.')}: ${i.message}`).join('\n');
    throw new Error(`Invalid configuration:\n${issues}`);
  }
  const e = parsed.data;
  const dataDir = resolve(e.DATA_DIR);
  return {
    ...e,
    privateKey: normalizePrivateKey(e),
    dataDir,
    dbPath: resolve(dataDir, 'reviewer.db'),
    tmpDir: resolve(dataDir, 'tmp'),
    limits: {
      review: { rpm: e.REVIEW_RPM, tpm: e.REVIEW_TPM, rpd: e.REVIEW_RPD },
      index: { rpm: e.INDEX_RPM, tpm: e.INDEX_TPM, rpd: e.INDEX_RPD },
      embedding: { rpm: e.EMBEDDING_RPM, tpm: e.EMBEDDING_TPM, rpd: e.EMBEDDING_RPD },
    },
  };
}
