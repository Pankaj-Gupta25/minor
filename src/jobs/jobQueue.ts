import type { Logger } from '../logger.js';

interface Job {
  id: string;
  key: string;
  name: string;
  run: () => Promise<unknown>;
  enqueuedAt: number;
}

export interface EnqueueResult {
  id: string;
  /** True when a pending job with the same key+name was replaced (e.g. several pushes in a row). */
  coalesced: boolean;
}

/**
 * In-process job queue:
 * - global concurrency limit,
 * - jobs sharing a `key` (e.g. one PR, one repo) never run concurrently,
 * - optional coalescing: a newer job replaces an older *pending* one with the same key+name, so a
 *   burst of `synchronize` events results in one review of the latest head.
 *
 * Webhook handlers only enqueue, so GitHub always gets a response within its 10s delivery timeout.
 */
export class JobQueue {
  private readonly pending: Job[] = [];
  private readonly runningKeys = new Set<string>();
  private running = 0;
  private seq = 0;
  private closed = false;
  private idleWaiters: Array<() => void> = [];

  constructor(
    private readonly concurrency: number,
    private readonly logger: Logger,
  ) {}

  enqueue(key: string, name: string, run: () => Promise<unknown>, opts: { coalesce?: boolean } = {}): EnqueueResult {
    if (this.closed) throw new Error('Job queue is shutting down');
    const id = `${name}#${++this.seq}`;
    if (opts.coalesce) {
      const idx = this.pending.findIndex((j) => j.key === key && j.name === name);
      if (idx >= 0) {
        const replaced = this.pending[idx]!;
        this.pending[idx] = { ...replaced, id, run };
        this.logger.debug({ key, name, replaced: replaced.id, by: id }, 'Coalesced pending job');
        return { id, coalesced: true };
      }
    }
    this.pending.push({ id, key, name, run, enqueuedAt: Date.now() });
    this.logger.debug({ id, key, pending: this.pending.length }, 'Job enqueued');
    this.pump();
    return { id, coalesced: false };
  }

  private pump(): void {
    while (this.running < this.concurrency) {
      const idx = this.pending.findIndex((j) => !this.runningKeys.has(j.key));
      if (idx < 0) break;
      const [job] = this.pending.splice(idx, 1);
      this.start(job!);
    }
    if (this.running === 0 && this.pending.length === 0) {
      for (const resolve of this.idleWaiters.splice(0)) resolve();
    }
  }

  private start(job: Job): void {
    this.running++;
    this.runningKeys.add(job.key);
    const started = Date.now();
    const log = this.logger.child({ job: job.id, key: job.key });
    log.info({ waitedMs: started - job.enqueuedAt }, 'Job started');
    Promise.resolve()
      .then(job.run)
      .then(
        () => log.info({ ms: Date.now() - started }, 'Job finished'),
        (err: unknown) => log.error({ err, ms: Date.now() - started }, 'Job failed'),
      )
      .finally(() => {
        this.running--;
        this.runningKeys.delete(job.key);
        this.pump();
      });
  }

  stats(): { running: number; pending: number; keys: string[] } {
    return { running: this.running, pending: this.pending.length, keys: [...this.runningKeys] };
  }

  /** Stops accepting jobs and waits (up to `timeoutMs`) for queued + running jobs to finish. */
  async drain(timeoutMs: number): Promise<boolean> {
    this.closed = true;
    if (this.running === 0 && this.pending.length === 0) return true;
    let timer: NodeJS.Timeout | undefined;
    const idle = new Promise<boolean>((resolve) => this.idleWaiters.push(() => resolve(true)));
    const timeout = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), timeoutMs);
    });
    const result = await Promise.race([idle, timeout]);
    clearTimeout(timer);
    return result;
  }
}
