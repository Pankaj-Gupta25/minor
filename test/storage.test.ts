import { describe, expect, it } from 'vitest';
import { normalize } from '../src/llm/gemini.js';
import { extractSymbols } from '../src/indexer/symbolExtractor.js';
import { VectorStore } from '../src/indexer/vectorStore.js';
import { IgnoreMatcher } from '../src/indexer/ignoreRules.js';
import { JobQueue } from '../src/jobs/jobQueue.js';
import { openDatabase } from '../src/storage/database.js';
import { sleep } from '../src/utils/async.js';
import { fakeEmbedding, silentLogger, TEST_DIM } from './helpers.js';

const target = { installationId: 1, repoId: 42, owner: 'acme', repo: 'api', fullName: 'acme/api' };

function seed(store: VectorStore) {
  store.upsertRepo(target, 'main');
  const files = {
    'src/auth/session.ts': 'export function createSession(userId: string) { return signToken(userId); }',
    'src/auth/token.ts': 'export function signToken(sub: string) { return jwt.sign({ sub }, secret); }',
    'src/billing/invoice.ts': 'export function renderInvoice(total: number) { return formatCurrency(total); }',
  };
  for (const [path, content] of Object.entries(files)) {
    const symbols = extractSymbols(path, content);
    store.saveFile(42, {
      path,
      blobSha: path,
      language: 'typescript',
      size: content.length,
      content,
      summary: `summary of ${path}`,
      summarySource: 'heuristic',
      symbols,
      chunks: [{ kind: 'file', symbolName: null, startLine: null, endLine: null, text: content }],
    });
  }
  for (const c of store.pendingChunks(42, 100)) {
    store.setEmbeddings(42, [{ id: c.id, vector: normalize(Float32Array.from(fakeEmbedding(c.text))) }]);
  }
}

describe.each([
  ['sqlite-vec', true],
  ['brute-force fallback', false],
])('VectorStore (%s)', (_label, useVec) => {
  const open = () => {
    const opened = openDatabase({ path: ':memory:', embeddingModel: 'm', embeddingDim: TEST_DIM, logger: silentLogger });
    return new VectorStore(opened.db, opened.vecEnabled && useVec);
  };

  it('returns nearest chunks within the repo', () => {
    const store = open();
    seed(store);
    const q = normalize(Float32Array.from(fakeEmbedding('signToken jwt sign secret sub')));
    const hits = store.search(42, q, 2);
    expect(hits[0]!.path).toBe('src/auth/token.ts');
    expect(hits[0]!.distance).toBeLessThan(hits[1]!.distance);
    expect(store.search(999, q, 2)).toEqual([]);
  });

  it('removes vectors when files are deleted or replaced, and tracks call sites', () => {
    const store = open();
    seed(store);
    expect(store.findCallSites(42, 'signToken').map((c) => c.path)).toEqual(['src/auth/session.ts']);
    store.deleteFiles(42, ['src/auth/token.ts']);
    const q = normalize(Float32Array.from(fakeEmbedding('signToken jwt sign secret sub')));
    expect(store.search(42, q, 5).map((h) => h.path)).not.toContain('src/auth/token.ts');
    expect(store.countPendingChunks(42)).toBe(0);
    store.purgeRepo(42);
    expect(store.getRepo(42)).toBeUndefined();
    expect(store.search(42, q, 5)).toEqual([]);
  });
});

describe('IgnoreMatcher', () => {
  it('applies defaults, scoped .gitignore files and .codereviewignore', () => {
    const m = new IgnoreMatcher().addGitignore('', 'secrets/\n*.log').addGitignore('web', 'generated/').addPatterns('docs/legacy/**');
    expect(m.shouldSkip('node_modules/x/index.js')).toBe(true);
    expect(m.shouldSkip('package-lock.json')).toBe(true);
    expect(m.shouldSkip('assets/logo.png')).toBe(true);
    expect(m.shouldSkip('secrets/key.ts')).toBe(true);
    expect(m.shouldSkip('web/generated/api.ts')).toBe(true);
    expect(m.shouldSkip('generated/api.ts')).toBe(false);
    expect(m.shouldSkip('docs/legacy/old.md')).toBe(true);
    expect(m.shouldSkip('src/index.ts')).toBe(false);
  });
});

describe('JobQueue', () => {
  it('serialises jobs per key and coalesces pending duplicates', async () => {
    const queue = new JobQueue(4, silentLogger);
    const log: string[] = [];
    const job = (name: string, ms: number) => async () => {
      log.push(`start ${name}`);
      await sleep(ms);
      log.push(`end ${name}`);
    };
    queue.enqueue('pr:1', 'review', job('a', 30), { coalesce: true });
    queue.enqueue('pr:1', 'review', job('b', 5), { coalesce: true });
    const third = queue.enqueue('pr:1', 'review', job('c', 5), { coalesce: true }); // replaces pending "b"
    queue.enqueue('pr:2', 'review', job('x', 5), { coalesce: true }); // different key runs concurrently
    expect(third.coalesced).toBe(true);
    expect(await queue.drain(1000)).toBe(true);
    expect(log).not.toContain('start b');
    expect(log.indexOf('end a')).toBeLessThan(log.indexOf('start c'));
    expect(log.indexOf('start x')).toBeLessThan(log.indexOf('end a'));
  });
});
