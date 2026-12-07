import { ApiError, GoogleGenAI, type GenerateContentConfig, type Schema, ThinkingLevel } from '@google/genai';
import type { AppConfig, ModelLimits } from '../config.js';
import type { Logger } from '../logger.js';
import { sleep, errorMessage, errorStatus } from '../utils/async.js';
import { estimateTokens } from '../utils/text.js';
import { backoffDelay, ModelRateLimiter, QuotaExhaustedError, type RetryPolicy, type UsageStore } from './rateLimiter.js';

export { QuotaExhaustedError };

export type ModelRole = 'review' | 'index' | 'embedding';

/** The model replied but the payload was empty, blocked, truncated or not valid JSON. */
export class LlmResponseError extends Error {
  constructor(message: string, readonly finishReason?: string) {
    super(message);
    this.name = 'LlmResponseError';
  }
}

export interface ErrorClassification {
  kind: 'daily-quota' | 'rate-limit' | 'transient' | 'fatal';
  retryAfterMs?: number;
}

/** Parses Google's RetryInfo (`"retryDelay": "37s"`) or "Please retry in 37.2s." hints. */
export function parseRetryDelayMs(message: string): number | undefined {
  const m = /"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)s"/.exec(message) ?? /retry in (\d+(?:\.\d+)?)\s*s/i.exec(message);
  return m ? Math.ceil(Number(m[1]) * 1000) + 250 : undefined;
}

export function classifyGeminiError(err: unknown): ErrorClassification {
  const status = err instanceof ApiError ? err.status : errorStatus(err);
  const message = errorMessage(err);
  if (status === 429 || /RESOURCE_EXHAUSTED/.test(message)) {
    // Free-tier daily quota ids look like "GenerateRequestsPerDayPerProjectPerModel-FreeTier".
    if (/PerDay|per[ _-]day|daily/i.test(message)) return { kind: 'daily-quota' };
    return { kind: 'rate-limit', retryAfterMs: parseRetryDelayMs(message) };
  }
  if (status !== undefined && [408, 500, 502, 503, 504].includes(status)) {
    return { kind: 'transient', retryAfterMs: parseRetryDelayMs(message) };
  }
  if (status === undefined && /fetch failed|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket hang up|network|timed? ?out|UND_ERR/i.test(message)) {
    return { kind: 'transient' };
  }
  return { kind: 'fatal' };
}

export interface GenerateJsonParams<T> {
  role: 'review' | 'index';
  systemInstruction: string;
  prompt: string;
  responseSchema: Schema;
  /** Validates/normalises the parsed JSON; throw to reject. */
  parse: (raw: unknown) => T;
  maxOutputTokens?: number;
  temperature?: number;
  thinkingLevel?: string;
}

export interface GenerateTextParams {
  role: 'review' | 'index';
  systemInstruction: string;
  prompt: string;
  maxOutputTokens?: number;
  temperature?: number;
  thinkingLevel?: string;
}

export interface LlmUsage {
  model: string;
  promptTokens?: number;
  outputTokens?: number;
  thoughtTokens?: number;
}

export interface GeminiClientOptions {
  apiKey: string;
  models: Record<ModelRole, string>;
  limits: Record<ModelRole, ModelLimits>;
  embeddingDim: number;
  embedBatchSize: number;
  retry: RetryPolicy;
}

export type EmbeddingTask = 'RETRIEVAL_DOCUMENT' | 'RETRIEVAL_QUERY';

export class GeminiClient {
  private readonly ai: GoogleGenAI;
  private readonly limiters: Record<ModelRole, ModelRateLimiter>;
  /** Number of API calls made (exposed for review footers and tests). */
  callCount = 0;

  constructor(
    private readonly opts: GeminiClientOptions,
    usage: UsageStore,
    private readonly logger: Logger,
    ai?: GoogleGenAI,
  ) {
    // SDK-level retries are disabled: retries are owned by the rate-limiter-aware loop below.
    this.ai = ai ?? new GoogleGenAI({ apiKey: opts.apiKey, httpOptions: { timeout: 300_000, retryOptions: { attempts: 1 } } });
    this.limiters = {
      review: new ModelRateLimiter(opts.models.review, opts.limits.review, usage),
      index: new ModelRateLimiter(opts.models.index, opts.limits.index, usage),
      embedding: new ModelRateLimiter(opts.models.embedding, opts.limits.embedding, usage),
    };
  }

  static fromConfig(config: AppConfig, usage: UsageStore, logger: Logger): GeminiClient {
    return new GeminiClient(
      {
        apiKey: config.GEMINI_API_KEY,
        models: { review: config.REVIEW_MODEL, index: config.INDEX_MODEL, embedding: config.EMBEDDING_MODEL },
        limits: config.limits,
        embeddingDim: config.EMBEDDING_DIM,
        embedBatchSize: Math.min(config.EMBED_BATCH_SIZE, 100),
        retry: { maxRetries: config.LLM_MAX_RETRIES, baseDelayMs: 2000, maxDelayMs: 90_000 },
      },
      usage,
      logger,
    );
  }

  modelFor(role: ModelRole): string {
    return this.opts.models[role];
  }

  remainingToday(role: ModelRole): number | null {
    return this.limiters[role].remainingToday();
  }

  /** Rate-limited call with exponential backoff on 429/5xx; daily-quota 429s fail fast. */
  private async call<T>(role: ModelRole, estimatedTokens: number, fn: () => Promise<T>): Promise<T> {
    const limiter = this.limiters[role];
    const model = this.opts.models[role];
    for (let attempt = 0; ; attempt++) {
      await limiter.acquire(estimatedTokens);
      try {
        this.callCount++;
        return await fn();
      } catch (err) {
        const info = classifyGeminiError(err);
        if (info.kind === 'daily-quota') {
          limiter.markExhaustedForToday();
          throw new QuotaExhaustedError(model, 'server-daily', `Gemini daily quota exhausted for ${model}: ${errorMessage(err).slice(0, 300)}`);
        }
        if (info.kind === 'fatal' || attempt >= this.opts.retry.maxRetries) throw err;
        const delay = Math.max(info.retryAfterMs ?? 0, backoffDelay(attempt, this.opts.retry));
        if (info.kind === 'rate-limit') limiter.penalize(delay);
        this.logger.warn(
          { model, attempt: attempt + 1, delayMs: delay, kind: info.kind, status: errorStatus(err) },
          'Gemini call failed; backing off',
        );
        await sleep(delay);
      }
    }
  }

  private buildConfig(p: GenerateTextParams, extra: Partial<GenerateContentConfig> = {}): GenerateContentConfig {
    const config: GenerateContentConfig = {
      systemInstruction: p.systemInstruction,
      temperature: p.temperature ?? 0.2,
      maxOutputTokens: p.maxOutputTokens ?? 8192,
      ...extra,
    };
    if (p.thinkingLevel) config.thinkingConfig = { thinkingLevel: p.thinkingLevel as ThinkingLevel };
    return config;
  }

  async generateJson<T>(p: GenerateJsonParams<T>): Promise<{ data: T; usage: LlmUsage }> {
    const model = this.opts.models[p.role];
    const est = estimateTokens(p.systemInstruction) + estimateTokens(p.prompt);
    const response = await this.call(p.role, est, () =>
      this.ai.models.generateContent({
        model,
        contents: [{ role: 'user', parts: [{ text: p.prompt }] }],
        config: this.buildConfig(p, { responseMimeType: 'application/json', responseSchema: p.responseSchema }),
      }),
    );
    const finishReason = response.candidates?.[0]?.finishReason;
    const text = response.text;
    if (!text) {
      throw new LlmResponseError(
        `Empty response from ${model} (finishReason=${finishReason ?? 'n/a'}, blockReason=${response.promptFeedback?.blockReason ?? 'n/a'})`,
        finishReason,
      );
    }
    let raw: unknown;
    try {
      raw = JSON.parse(stripJsonFences(text));
    } catch {
      throw new LlmResponseError(`Model ${model} returned invalid JSON (finishReason=${finishReason ?? 'n/a'})`, finishReason);
    }
    const usage: LlmUsage = {
      model,
      promptTokens: response.usageMetadata?.promptTokenCount,
      outputTokens: response.usageMetadata?.candidatesTokenCount,
      thoughtTokens: response.usageMetadata?.thoughtsTokenCount,
    };
    this.logger.debug({ ...usage, finishReason }, 'Gemini JSON generation complete');
    return { data: p.parse(raw), usage };
  }

  async generateText(p: GenerateTextParams): Promise<{ text: string; usage: LlmUsage }> {
    const model = this.opts.models[p.role];
    const est = estimateTokens(p.systemInstruction) + estimateTokens(p.prompt);
    const response = await this.call(p.role, est, () =>
      this.ai.models.generateContent({
        model,
        contents: [{ role: 'user', parts: [{ text: p.prompt }] }],
        config: this.buildConfig(p),
      }),
    );
    const text = response.text?.trim();
    if (!text) {
      const finishReason = response.candidates?.[0]?.finishReason;
      throw new LlmResponseError(`Empty response from ${model} (finishReason=${finishReason ?? 'n/a'})`, finishReason);
    }
    return {
      text,
      usage: { model, promptTokens: response.usageMetadata?.promptTokenCount, outputTokens: response.usageMetadata?.candidatesTokenCount },
    };
  }

  /**
   * Embeds texts in batches (one API call per `embedBatchSize` inputs). Vectors are L2-normalised,
   * which is required for truncated (Matryoshka) dimensions of gemini-embedding-* models.
   */
  async embed(texts: string[], taskType: EmbeddingTask): Promise<Float32Array[]> {
    const out: Float32Array[] = [];
    const model = this.opts.models.embedding;
    for (let i = 0; i < texts.length; i += this.opts.embedBatchSize) {
      const batch = texts.slice(i, i + this.opts.embedBatchSize);
      const est = batch.reduce((sum, t) => sum + estimateTokens(t), 0);
      const response = await this.call('embedding', est, () =>
        this.ai.models.embedContent({
          model,
          contents: batch,
          config: { taskType, outputDimensionality: this.opts.embeddingDim },
        }),
      );
      const embeddings = response.embeddings ?? [];
      if (embeddings.length !== batch.length) {
        throw new LlmResponseError(`Embedding count mismatch from ${model}: sent ${batch.length}, got ${embeddings.length}`);
      }
      for (const e of embeddings) {
        const values = e.values ?? [];
        if (values.length !== this.opts.embeddingDim) {
          throw new LlmResponseError(`Embedding dimension mismatch from ${model}: expected ${this.opts.embeddingDim}, got ${values.length}`);
        }
        out.push(normalize(Float32Array.from(values)));
      }
    }
    return out;
  }

  /** Checks that configured model ids exist so typos surface at boot rather than on the first PR. */
  async verifyModels(): Promise<void> {
    for (const role of ['review', 'index', 'embedding'] as const) {
      const model = this.opts.models[role];
      try {
        const info = await this.ai.models.get({ model });
        this.logger.info({ role, model, displayName: info.displayName }, 'Gemini model available');
      } catch (err) {
        this.logger.error(
          { role, model, status: errorStatus(err), err: errorMessage(err).slice(0, 300) },
          `Gemini model "${model}" could not be resolved; set ${role.toUpperCase()}_MODEL to a model listed in Google AI Studio`,
        );
      }
    }
  }
}

export function normalize(v: Float32Array): Float32Array {
  let norm = 0;
  for (const x of v) norm += x * x;
  norm = Math.sqrt(norm);
  if (norm > 0) for (let i = 0; i < v.length; i++) v[i] = v[i]! / norm;
  return v;
}

function stripJsonFences(text: string): string {
  const trimmed = text.trim();
  const fenced = /^```(?:json)?\s*\n([\s\S]*?)\n```$/i.exec(trimmed);
  return fenced ? fenced[1]! : trimmed;
}
