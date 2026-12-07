import { ApiError, Type } from '@google/genai';
import { describe, expect, it } from 'vitest';
import { classifyGeminiError, LlmResponseError, parseRetryDelayMs, QuotaExhaustedError } from '../src/llm/gemini.js';
import { backoffDelay, InMemoryUsageStore, ModelRateLimiter, TokenBucket } from '../src/llm/rateLimiter.js';
import { pacificDay } from '../src/utils/text.js';
import { makeFakeAi, makeGemini, TEST_DIM } from './helpers.js';

describe('TokenBucket', () => {
  it('refills continuously and reports wait times', () => {
    let now = 0;
    const bucket = new TokenBucket(10, 1, () => now); // 10 tokens, 1/s
    bucket.take(10);
    expect(bucket.waitTime(1)).toBe(1000);
    now = 2500;
    expect(bucket.available()).toBeCloseTo(2.5);
    expect(bucket.waitTime(5)).toBe(2500);
    // Requests larger than capacity wait for a full bucket instead of forever.
    expect(bucket.waitTime(50)).toBe(7500);
  });
});

describe('ModelRateLimiter', () => {
  it('enforces the local daily request cap', async () => {
    const usage = new InMemoryUsageStore();
    const limiter = new ModelRateLimiter('m', { rpm: 60_000, tpm: 10_000_000, rpd: 2 }, usage);
    await limiter.acquire(10);
    await limiter.acquire(10);
    expect(usage.get('m', pacificDay()).requests).toBe(2);
    await expect(limiter.acquire(10)).rejects.toBeInstanceOf(QuotaExhaustedError);
    expect(limiter.remainingToday()).toBe(0);
  });

  it('spaces requests according to RPM', async () => {
    const limiter = new ModelRateLimiter('m', { rpm: 600, tpm: 10_000_000, rpd: 0 }, new InMemoryUsageStore()); // 1 per 100ms
    const start = Date.now();
    await Promise.all([limiter.acquire(1), limiter.acquire(1), limiter.acquire(1)]);
    expect(Date.now() - start).toBeGreaterThanOrEqual(180);
  });
});

describe('error classification', () => {
  it('distinguishes per-minute rate limits, daily quotas, transient and fatal errors', () => {
    const perMinute = new ApiError({ status: 429, message: '{"error":{"status":"RESOURCE_EXHAUSTED","details":[{"retryDelay":"12s"}]}}' });
    expect(classifyGeminiError(perMinute)).toEqual({ kind: 'rate-limit', retryAfterMs: 12_250 });
    const daily = new ApiError({ status: 429, message: 'quotaId: GenerateRequestsPerDayPerProjectPerModel-FreeTier' });
    expect(classifyGeminiError(daily).kind).toBe('daily-quota');
    expect(classifyGeminiError(new ApiError({ status: 503, message: 'overloaded' })).kind).toBe('transient');
    expect(classifyGeminiError(new TypeError('fetch failed')).kind).toBe('transient');
    expect(classifyGeminiError(new ApiError({ status: 400, message: 'bad schema' })).kind).toBe('fatal');
    expect(parseRetryDelayMs('Please retry in 3.5s.')).toBe(3750);
  });

  it('computes bounded exponential backoff with jitter', () => {
    const policy = { baseDelayMs: 1000, maxDelayMs: 8000 };
    expect(backoffDelay(0, policy, () => 0)).toBe(500);
    expect(backoffDelay(0, policy, () => 1)).toBe(1000);
    expect(backoffDelay(10, policy, () => 1)).toBe(8000);
  });
});

describe('GeminiClient', () => {
  const schema = { type: Type.OBJECT, properties: { ok: { type: Type.BOOLEAN } } };

  it('retries 429s with backoff and then succeeds', async () => {
    const { ai, calls } = makeFakeAi({
      respond: ({ index }) => {
        if (index < 2) throw new ApiError({ status: 429, message: 'RESOURCE_EXHAUSTED per minute' });
        return { ok: true };
      },
    });
    const gemini = makeGemini(ai);
    const { data } = await gemini.generateJson({ role: 'review', systemInstruction: 's', prompt: 'p', responseSchema: schema, parse: (r) => r as { ok: boolean } });
    expect(data).toEqual({ ok: true });
    expect(calls.generate).toHaveLength(3);
  });

  it('fails fast on daily quota exhaustion and stays exhausted for the day', async () => {
    const { ai, calls } = makeFakeAi({
      respond: () => {
        throw new ApiError({ status: 429, message: 'GenerateRequestsPerDayPerProjectPerModel-FreeTier' });
      },
    });
    const gemini = makeGemini(ai);
    const call = () => gemini.generateText({ role: 'review', systemInstruction: 's', prompt: 'p' });
    await expect(call()).rejects.toBeInstanceOf(QuotaExhaustedError);
    await expect(call()).rejects.toBeInstanceOf(QuotaExhaustedError);
    expect(calls.generate).toHaveLength(1);
  });

  it('does not retry fatal errors and reports invalid JSON as LlmResponseError', async () => {
    const fatal = makeFakeAi({
      respond: () => {
        throw new ApiError({ status: 400, message: 'invalid argument' });
      },
    });
    await expect(makeGemini(fatal.ai).generateText({ role: 'review', systemInstruction: 's', prompt: 'p' })).rejects.toBeInstanceOf(ApiError);
    expect(fatal.calls.generate).toHaveLength(1);

    const broken = makeFakeAi({ respond: () => '{"summary": "trunc' });
    await expect(
      makeGemini(broken.ai).generateJson({ role: 'review', systemInstruction: 's', prompt: 'p', responseSchema: schema, parse: (r) => r }),
    ).rejects.toBeInstanceOf(LlmResponseError);
  });

  it('embeds in batches and L2-normalises vectors', async () => {
    const { ai, calls } = makeFakeAi({ respond: () => ({}) });
    const gemini = makeGemini(ai);
    const texts = Array.from({ length: 150 }, (_, i) => `function handler_${i} parse request`);
    const vectors = await gemini.embed(texts, 'RETRIEVAL_DOCUMENT');
    expect(calls.embed.map((c) => c.texts.length)).toEqual([100, 50]);
    expect(vectors).toHaveLength(150);
    expect(vectors[0]!.length).toBe(TEST_DIM);
    const norm = Math.sqrt(vectors[0]!.reduce((s, x) => s + x * x, 0));
    expect(norm).toBeCloseTo(1, 5);
  });
});
