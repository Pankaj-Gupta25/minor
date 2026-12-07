import type { ModelLimits } from '../config.js';
import { sleep } from '../utils/async.js';
import { pacificDay } from '../utils/text.js';

/** Thrown when a model's daily quota (local cap or Google's per-day 429) is exhausted. */
export class QuotaExhaustedError extends Error {
  constructor(
    readonly model: string,
    readonly scope: 'local-daily' | 'server-daily',
    message?: string,
  ) {
    super(message ?? `Daily quota exhausted for ${model} (${scope}); resets at midnight Pacific time`);
    this.name = 'QuotaExhaustedError';
  }
}

/** Classic token bucket: `capacity` tokens, refilled continuously at `refillPerSec`. */
export class TokenBucket {
  private tokens: number;
  private last: number;

  constructor(
    readonly capacity: number,
    readonly refillPerSec: number,
    private readonly now: () => number = Date.now,
  ) {
    this.tokens = capacity;
    this.last = now();
  }

  private refill(): void {
    const t = this.now();
    this.tokens = Math.min(this.capacity, this.tokens + ((t - this.last) / 1000) * this.refillPerSec);
    this.last = t;
  }

  /** Milliseconds until `n` tokens are available (requests larger than capacity wait for a full bucket). */
  waitTime(n: number): number {
    this.refill();
    const need = Math.min(n, this.capacity) - this.tokens;
    return need <= 0 ? 0 : Math.ceil((need / this.refillPerSec) * 1000);
  }

  take(n: number): void {
    this.refill();
    this.tokens -= Math.min(n, this.capacity);
  }

  /** Empties the bucket (used after a server-side 429 so queued callers back off too). */
  drain(): void {
    this.refill();
    this.tokens = Math.min(this.tokens, 0);
  }

  available(): number {
    this.refill();
    return this.tokens;
  }
}

export interface UsageStore {
  get(model: string, day: string): { requests: number; tokens: number };
  increment(model: string, day: string, tokens: number): void;
}

export class InMemoryUsageStore implements UsageStore {
  private readonly data = new Map<string, { requests: number; tokens: number }>();
  get(model: string, day: string) {
    return this.data.get(`${model}|${day}`) ?? { requests: 0, tokens: 0 };
  }
  increment(model: string, day: string, tokens: number): void {
    const cur = this.get(model, day);
    this.data.set(`${model}|${day}`, { requests: cur.requests + 1, tokens: cur.tokens + tokens });
  }
}

/**
 * Per-model limiter enforcing RPM and TPM with token buckets and RPD with a persisted daily counter.
 * Callers are served strictly FIFO so a large review prompt is never starved by small embedding calls.
 *
 * The request bucket has capacity 1, so requests are spaced evenly (60/RPM seconds apart) instead of
 * bursting — this is what keeps free-tier keys clear of 429s in practice.
 */
export class ModelRateLimiter {
  private readonly requests: TokenBucket;
  private readonly tokens: TokenBucket;
  private queue: Promise<void> = Promise.resolve();
  private pausedUntil = 0;
  private exhaustedDay: string | null = null;

  constructor(
    readonly model: string,
    private readonly limits: ModelLimits,
    private readonly usage: UsageStore,
    private readonly now: () => number = Date.now,
  ) {
    this.requests = new TokenBucket(1, limits.rpm / 60, now);
    this.tokens = new TokenBucket(limits.tpm, limits.tpm / 60, now);
  }

  /** Blocks until a request of ~`estimatedTokens` input tokens may be sent, then records it. */
  async acquire(estimatedTokens: number): Promise<void> {
    const previous = this.queue;
    let release!: () => void;
    this.queue = new Promise<void>((resolve) => (release = resolve));
    try {
      await previous;
      await this.waitForCapacity(Math.max(1, Math.round(estimatedTokens)));
    } finally {
      release();
    }
  }

  private assertDailyBudget(): void {
    const day = pacificDay(new Date(this.now()));
    if (this.exhaustedDay === day) throw new QuotaExhaustedError(this.model, 'server-daily');
    if (this.limits.rpd > 0 && this.usage.get(this.model, day).requests >= this.limits.rpd) {
      throw new QuotaExhaustedError(this.model, 'local-daily');
    }
  }

  private async waitForCapacity(tokens: number): Promise<void> {
    for (;;) {
      this.assertDailyBudget();
      const pause = this.pausedUntil - this.now();
      const wait = Math.max(pause, this.requests.waitTime(1), this.tokens.waitTime(tokens));
      if (wait <= 0) break;
      await sleep(Math.min(wait, 60_000));
    }
    this.requests.take(1);
    this.tokens.take(tokens);
    this.usage.increment(this.model, pacificDay(new Date(this.now())), tokens);
  }

  /** Pause all callers for `ms` (server told us to slow down). */
  penalize(ms: number): void {
    this.pausedUntil = Math.max(this.pausedUntil, this.now() + ms);
    this.requests.drain();
  }

  markExhaustedForToday(): void {
    this.exhaustedDay = pacificDay(new Date(this.now()));
  }

  remainingToday(): number | null {
    if (this.limits.rpd <= 0) return null;
    return Math.max(0, this.limits.rpd - this.usage.get(this.model, pacificDay(new Date(this.now()))).requests);
  }
}

export interface RetryPolicy {
  maxRetries: number;
  baseDelayMs: number;
  maxDelayMs: number;
}

/** Exponential backoff with "equal jitter": half deterministic, half random. */
export function backoffDelay(attempt: number, policy: Pick<RetryPolicy, 'baseDelayMs' | 'maxDelayMs'>, random = Math.random): number {
  const exp = Math.min(policy.maxDelayMs, policy.baseDelayMs * 2 ** attempt);
  return Math.round(exp / 2 + random() * (exp / 2));
}
