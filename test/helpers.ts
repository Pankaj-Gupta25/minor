import type { GoogleGenAI } from '@google/genai';
import { pino } from 'pino';
import { loadConfig, type AppConfig } from '../src/config.js';
import { GeminiClient } from '../src/llm/gemini.js';
import { InMemoryUsageStore, type UsageStore } from '../src/llm/rateLimiter.js';

export const silentLogger = pino({ level: 'silent' });

export const TEST_DIM = 64;

/** Deterministic bag-of-words embedding: texts sharing identifiers land close together. */
export function fakeEmbedding(text: string, dim = TEST_DIM): number[] {
  const v = new Array<number>(dim).fill(0);
  for (const token of text.toLowerCase().match(/[a-z_][a-z0-9_]{2,}/g) ?? []) {
    let h = 2166136261;
    for (const ch of token) h = Math.imul(h ^ ch.charCodeAt(0), 16777619);
    v[Math.abs(h) % dim]! += 1;
  }
  return v;
}

export interface FakeAiCalls {
  generate: Array<{ model: string; system: string; prompt: string }>;
  embed: Array<{ model: string; texts: string[] }>;
}

export interface FakeAiOptions {
  /** Return the JSON/text response for a generateContent call; throw to simulate API errors. */
  respond: (call: { model: string; system: string; prompt: string; index: number }) => unknown;
  embedError?: (index: number) => Error | undefined;
}

export function makeFakeAi(opts: FakeAiOptions): { ai: GoogleGenAI; calls: FakeAiCalls } {
  const calls: FakeAiCalls = { generate: [], embed: [] };
  const ai = {
    models: {
      generateContent: async (params: { model: string; contents: Array<{ parts: Array<{ text: string }> }>; config: { systemInstruction: string } }) => {
        const call = { model: params.model, system: String(params.config.systemInstruction), prompt: params.contents[0]!.parts[0]!.text };
        calls.generate.push(call);
        const out = opts.respond({ ...call, index: calls.generate.length - 1 });
        const text = typeof out === 'string' ? out : JSON.stringify(out);
        return { text, candidates: [{ finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 50 } };
      },
      embedContent: async (params: { model: string; contents: string[]; config: { outputDimensionality: number } }) => {
        calls.embed.push({ model: params.model, texts: params.contents });
        const err = opts.embedError?.(calls.embed.length - 1);
        if (err) throw err;
        return { embeddings: params.contents.map((t) => ({ values: fakeEmbedding(t, params.config.outputDimensionality) })) };
      },
      get: async ({ model }: { model: string }) => ({ name: model, displayName: model }),
    },
  };
  return { ai: ai as unknown as GoogleGenAI, calls };
}

export function makeGemini(ai: GoogleGenAI, usage: UsageStore = new InMemoryUsageStore(), overrides: { rpd?: number; maxRetries?: number } = {}): GeminiClient {
  const fast = { rpm: 600_000, tpm: 100_000_000, rpd: overrides.rpd ?? 0 };
  return new GeminiClient(
    {
      apiKey: 'test',
      models: { review: 'review-model', index: 'index-model', embedding: 'embed-model' },
      limits: { review: fast, index: fast, embedding: fast },
      embeddingDim: TEST_DIM,
      embedBatchSize: 100,
      retry: { maxRetries: overrides.maxRetries ?? 3, baseDelayMs: 1, maxDelayMs: 5 },
    },
    usage,
    silentLogger,
    ai,
  );
}

export function makeConfig(env: Record<string, string> = {}): AppConfig {
  return loadConfig({
    GITHUB_APP_ID: '1',
    GITHUB_PRIVATE_KEY: '-----BEGIN RSA PRIVATE KEY-----\\nMIIfake\\n-----END RSA PRIVATE KEY-----',
    GITHUB_WEBHOOK_SECRET: 'secret',
    GEMINI_API_KEY: 'key',
    DATA_DIR: '/tmp/ai-pr-reviewer-test',
    EMBEDDING_DIM: String(TEST_DIM),
    ...env,
  });
}
