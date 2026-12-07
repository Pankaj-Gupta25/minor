/**
 * End-to-end: index a fake repository, then review PRs against it — with GitHub and Gemini faked at
 * the HTTP-client boundary so every internal component (walker, extractor, store, assembler, prompt
 * builder, publisher) runs for real.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import type { BotIdentity, GitHubApp } from '../src/github/app.js';
import { Indexer } from '../src/indexer/indexer.js';
import { VectorStore } from '../src/indexer/vectorStore.js';
import { ContextAssembler } from '../src/reviewer/contextAssembler.js';
import type { GitHubDiffFile } from '../src/reviewer/diffParser.js';
import { PullRequestReviewer } from '../src/reviewer/reviewer.js';
import { ReviewStateStore } from '../src/reviewer/reviewState.js';
import { openDatabase } from '../src/storage/database.js';
import { gitBlobSha } from '../src/utils/text.js';
import { makeConfig, makeFakeAi, makeGemini, silentLogger, TEST_DIM } from './helpers.js';

const MONEY_V1 = `export function toCents(amount: number): number {
  return Math.round(amount * 100);
}

export function formatMoney(cents: number): string {
  return \`$\${(cents / 100).toFixed(2)}\`;
}
`;
const BILLING = `import { toCents } from './money';

export function charge(user: string, amount: number) {
  const cents = toCents(amount);
  return capture(user, cents);
}

function capture(user: string, cents: number) {
  return { user, cents };
}
`;
const REPORT_V1 = `import { formatMoney } from './money.js';

export function renderTotal(total: number): string {
  return 'Total: ' + formatMoney(total);
}
`;
const MAIN_C1: Record<string, string> = {
  '.gitignore': 'secrets/\n',
  '.env': 'GEMINI_API_KEY=should-never-be-indexed',
  '.codereview.md': '# Rules\n- Money must be handled in integer cents.\n',
  'package-lock.json': '{}',
  'assets/logo.png': 'PNG',
  'secrets/key.ts': 'export const KEY = "x";',
  'src/money.ts': MONEY_V1,
  'src/billing.ts': BILLING,
  'src/report.ts': REPORT_V1,
};

const MONEY_HEAD_1 = `export function toCents(amount: number, currency: string): bigint {
  if (currency !== 'USD') throw new Error('unsupported');
  return BigInt(Math.round(amount * 100));
}
`;
const PATCH_FULL_1 = [
  '@@ -1,7 +1,4 @@',
  '-export function toCents(amount: number): number {',
  '-  return Math.round(amount * 100);',
  '+export function toCents(amount: number, currency: string): bigint {',
  "+  if (currency !== 'USD') throw new Error('unsupported');",
  '+  return BigInt(Math.round(amount * 100));',
  ' }',
  '-',
  '-export function formatMoney(cents: number): string {',
  '-  return `$${(cents / 100).toFixed(2)}`;',
  '-}',
].join('\n');

const MONEY_HEAD_2 = MONEY_HEAD_1.replace("new Error('unsupported')", 'new Error(`unsupported currency ${currency}`)');
const PATCH_INCREMENTAL_2 = [
  '@@ -1,4 +1,4 @@',
  ' export function toCents(amount: number, currency: string): bigint {',
  "-  if (currency !== 'USD') throw new Error('unsupported');",
  '+  if (currency !== \'USD\') throw new Error(`unsupported currency ${currency}`);',
  '   return BigInt(Math.round(amount * 100));',
  ' }',
].join('\n');
const PATCH_FULL_2 = PATCH_FULL_1.replace("+  if (currency !== 'USD') throw new Error('unsupported');", '+  if (currency !== \'USD\') throw new Error(`unsupported currency ${currency}`);');

const notFound = () => Object.assign(new Error('Not Found'), { status: 404 });

class FakeGitHub {
  commits = new Map<string, Record<string, string>>();
  blobs = new Map<string, string>();
  mainSha = 'c1';
  blobFetches = 0;
  pr = {
    number: 7,
    state: 'open',
    draft: false,
    labels: [] as Array<{ name: string }>,
    title: 'Support multiple currencies in toCents',
    body: 'Adds a currency argument.',
    user: { login: 'dev' },
    base: { sha: 'c1', ref: 'main' },
    head: { sha: 'h1', ref: 'feature/currency' },
  };
  prFiles: GitHubDiffFile[] = [];
  compareResult: { status: string; files?: GitHubDiffFile[] } = { status: 'ahead', files: [] };
  createdReviews: Array<{ body: string; commit_id: string; comments?: Array<{ path: string; line: number; body: string }> }> = [];
  reviewComments: Array<{ id: number; path: string; line: number; original_line: number; body: string; user: { login: string } }> = [];

  addCommit(sha: string, files: Record<string, string>) {
    this.commits.set(sha, files);
    for (const content of Object.values(files)) this.blobs.set(gitBlobSha(Buffer.from(content)), content);
  }

  app(): GitHubApp {
    const rest = {
      repos: {
        get: async () => ({ data: { id: 42, full_name: 'acme/api', default_branch: 'main' } }),
        getBranch: async () => ({ data: { commit: { sha: this.mainSha } } }),
        getContent: async ({ path, ref }: { path: string; ref: string }) => {
          const content = this.commits.get(ref)?.[path];
          if (content === undefined) throw notFound();
          return { data: content };
        },
        compareCommitsWithBasehead: async () => ({ data: this.compareResult }),
        downloadTarballArchive: async () => {
          throw new Error('tarball path not expected in this test');
        },
      },
      git: {
        getTree: async ({ tree_sha }: { tree_sha: string }) => ({
          data: {
            truncated: false,
            tree: Object.entries(this.commits.get(tree_sha) ?? {}).map(([path, c]) => ({
              path,
              type: 'blob',
              mode: '100644',
              sha: gitBlobSha(Buffer.from(c)),
              size: Buffer.byteLength(c),
            })),
          },
        }),
        getBlob: async ({ file_sha }: { file_sha: string }) => {
          this.blobFetches++;
          return { data: { content: Buffer.from(this.blobs.get(file_sha)!).toString('base64'), encoding: 'base64' } };
        },
      },
      pulls: {
        get: async () => ({ data: this.pr }),
        listFiles: async () => ({ data: this.prFiles }),
        listReviews: async () => ({ data: [] }),
        listReviewComments: async () => ({ data: this.reviewComments }),
        createReview: async (params: FakeGitHub['createdReviews'][number]) => {
          this.createdReviews.push(params);
          for (const c of params.comments ?? []) {
            this.reviewComments.push({ id: this.reviewComments.length + 1, path: c.path, line: c.line, original_line: c.line, body: c.body, user: { login: 'ai-reviewer[bot]' } });
          }
          return { data: { id: 1000 + this.createdReviews.length } };
        },
      },
      issues: { createComment: async () => ({ data: { id: 1 } }) },
    };
    const octokit = { rest, paginate: async (fn: (p: unknown) => Promise<{ data: unknown[] }>, params: unknown) => (await fn(params)).data };
    return { getInstallationOctokit: async () => octokit } as unknown as GitHubApp;
  }
}

describe('index → review pipeline', () => {
  const github = new FakeGitHub();
  github.addCommit('c1', MAIN_C1);
  github.addCommit('h1', { ...MAIN_C1, 'src/money.ts': MONEY_HEAD_1 });
  github.addCommit('h2', { ...MAIN_C1, 'src/money.ts': MONEY_HEAD_2 });

  const reviewResponses: unknown[] = [];
  const { ai, calls } = makeFakeAi({
    respond: ({ system, prompt }) => {
      if (system.includes('indexing a source-code repository')) {
        const paths = [...prompt.matchAll(/<file path="([^"]+)"/g)].map((m) => m[1]!);
        return { files: paths.map((p) => ({ path: p, summary: `LLM summary of ${p}: money helpers and billing.` })) };
      }
      return reviewResponses.shift();
    },
  });
  const config = makeConfig({ TARBALL_THRESHOLD: '1000', MIN_CONFIDENCE: '0.75' });
  const { db, vecEnabled } = openDatabase({ path: ':memory:', embeddingModel: 'embed-model', embeddingDim: TEST_DIM, logger: silentLogger });
  const store = new VectorStore(db, vecEnabled);
  const gemini = makeGemini(ai);
  const app = github.app();
  const identity: BotIdentity = { slug: 'ai-reviewer', login: 'ai-reviewer[bot]', handle: 'ai-reviewer' };
  const indexer = new Indexer({ config, app, store, gemini, logger: silentLogger });
  const reviewer = new PullRequestReviewer({
    config,
    app,
    store,
    reviewState: new ReviewStateStore(db),
    gemini,
    indexer,
    assembler: new ContextAssembler(store, gemini, silentLogger),
    identity,
    logger: silentLogger,
  });
  const target = { installationId: 1, repoId: 42, owner: 'acme', repo: 'api', fullName: 'acme/api' };

  beforeAll(async () => {
    const result = await indexer.indexRepository(target, { reason: 'test' });
    expect(result.status).toBe('indexed');
  });

  it('indexes source files only, with LLM summaries, import graph and embeddings', () => {
    const repo = store.getRepo(42)!;
    expect(repo.indexed_sha).toBe('c1');
    expect([...store.getFileShas(42).keys()].sort()).toEqual(['.codereview.md', 'src/billing.ts', 'src/money.ts', 'src/report.ts']);
    expect(store.getFile(42, '.env')).toBeUndefined();
    expect(store.getFile(42, 'secrets/key.ts')).toBeUndefined();
    expect(store.getFile(42, 'src/money.ts')!.summarySource).toBe('llm');
    expect(store.importersOf(42, 'src/money.ts').sort()).toEqual(['src/billing.ts', 'src/report.ts']);
    expect(store.countPendingChunks(42)).toBe(0);
    expect(calls.generate.filter((c) => c.model === 'index-model')).toHaveLength(1); // one batched summary call
  });

  it('re-indexes incrementally: only changed blobs are fetched and re-embedded', async () => {
    const report2 = REPORT_V1.replace("'Total: '", "'Grand total: '");
    github.addCommit('c2', { ...MAIN_C1, 'src/report.ts': report2 });
    const fetchesBefore = github.blobFetches;
    const embedsBefore = calls.embed.length;
    const r = await indexer.indexRepository(target, { commitSha: 'c2', reason: 'push' });
    expect(r).toMatchObject({ status: 'indexed', filesChanged: 1, filesDeleted: 0, pendingEmbeddings: 0 });
    expect(github.blobFetches - fetchesBefore).toBe(2); // .gitignore (for ignore rules) + src/report.ts
    const embedded = calls.embed.slice(embedsBefore).flatMap((c) => c.texts);
    expect(embedded.length).toBeGreaterThan(0);
    expect(embedded.every((t) => t.includes('src/report.ts'))).toBe(true);
    expect(store.getFile(42, 'src/report.ts')!.content).toContain('Grand total');
    // Restore main for the review tests.
    github.addCommit('c3', MAIN_C1);
    await indexer.indexRepository(target, { commitSha: 'c3', reason: 'push' });
  });

  it('runs a full single-pass review with cross-file context and posts one combined review', async () => {
    github.prFiles = [{ filename: 'src/money.ts', status: 'modified', additions: 3, deletions: 6, patch: PATCH_FULL_1 }];
    reviewResponses.push({
      summary: 'Adds a `currency` argument to `toCents`.\n\n### Walkthrough\n| Module | Changes |\n|---|---|\n| src/money.ts | new signature |',
      inline_comments: [
        {
          path: 'src/money.ts',
          line: 1,
          start_line: null,
          side: 'RIGHT',
          severity: 'CRITICAL',
          confidence: 0.95,
          title: 'Breaking signature change for toCents',
          body: '`src/billing.ts:4` still calls `toCents(amount)` and treats the result as a number.',
          suggestion_code: "export function toCents(amount: number, currency = 'USD'): bigint {",
        },
        { path: 'src/billing.ts', line: 4, side: 'RIGHT', severity: 'WARNING', confidence: 0.9, title: 'Caller not updated', body: 'Pass currency.', suggestion_code: '' },
        { path: 'src/money.ts', line: 2, side: 'RIGHT', severity: 'NITPICK', confidence: 0.4, title: 'Speculative', body: 'Maybe.', suggestion_code: '' },
      ],
      risk_score: 'high',
      risk_rationale: 'Breaks existing callers.',
    });
    const reviewCallsBefore = calls.generate.length;
    const embedCallsBefore = calls.embed.length;

    const outcome = await reviewer.review({ target, prNumber: 7, trigger: 'opened' });
    expect(outcome).toMatchObject({ status: 'reviewed', mode: 'full', inline: 1, outOfDiff: 1, llmCalls: 2 });
    expect(calls.generate.length - reviewCallsBefore).toBe(1);
    expect(calls.embed.length - embedCallsBefore).toBe(1);

    const prompt = calls.generate[calls.generate.length - 1]!.prompt;
    expect(prompt).toContain('<repository_rules source=".codereview.md">');
    expect(prompt).toContain('Signature differs from the indexed default-branch version');
    expect(prompt).toContain('src/billing.ts:4 in `charge` (imports src/money.ts)');
    expect(prompt).toContain('still referenced by src/report.ts:1');
    expect(prompt).toContain('     1 + export function toCents(amount: number, currency: string): bigint {');

    const review = github.createdReviews[0]!;
    expect(review.commit_id).toBe('h1');
    expect(review.comments).toHaveLength(1);
    expect(review.comments![0]).toMatchObject({ path: 'src/money.ts', line: 1, side: 'RIGHT' });
    expect(review.comments![0]!.body).toContain("```suggestion\nexport function toCents(amount: number, currency = 'USD'): bigint {\n```");
    expect(review.body).toContain('**Risk:** 🔴 High');
    expect(review.body).toContain('src/billing.ts:4');
    expect(review.body).toContain('1 below confidence threshold');
    expect(review.body).toContain('<!-- ai-pr-reviewer:sha=h1');
  });

  it('skips an already-reviewed head and reviews only new commits on synchronize, without duplicate comments', async () => {
    expect(await reviewer.review({ target, prNumber: 7, trigger: 'synchronize' })).toMatchObject({ status: 'skipped' });

    github.pr.head.sha = 'h2';
    github.prFiles = [{ filename: 'src/money.ts', status: 'modified', additions: 3, deletions: 6, patch: PATCH_FULL_2 }];
    github.compareResult = { status: 'ahead', files: [{ filename: 'src/money.ts', status: 'modified', additions: 1, deletions: 1, patch: PATCH_INCREMENTAL_2 }] };
    reviewResponses.push({
      summary: 'Improves the error message.',
      inline_comments: [
        {
          path: 'src/money.ts',
          line: 1,
          side: 'RIGHT',
          severity: 'CRITICAL',
          confidence: 0.95,
          title: 'Breaking signature change for toCents',
          body: 'Repeated finding.',
          suggestion_code: '',
        },
      ],
      risk_score: 'Medium',
      risk_rationale: 'Small follow-up.',
    });
    const outcome = await reviewer.review({ target, prNumber: 7, trigger: 'synchronize' });
    expect(outcome).toMatchObject({ status: 'reviewed', mode: 'incremental', inline: 0 });
    const prompt = calls.generate[calls.generate.length - 1]!.prompt;
    expect(prompt).toContain('INCREMENTAL review');
    expect(prompt).toContain('unsupported currency');
    expect(prompt).not.toContain('-export function formatMoney');
    const review = github.createdReviews[1]!;
    expect(review.body).toContain('AI Code Review (incremental)');
    expect(review.body).toContain('1 duplicate(s)');
  });

  it('falls back to a full review after a force-push', async () => {
    github.pr.head.sha = 'h1';
    github.prFiles = [{ filename: 'src/money.ts', status: 'modified', additions: 3, deletions: 6, patch: PATCH_FULL_1 }];
    github.compareResult = { status: 'diverged' };
    reviewResponses.push({ summary: 'ok', inline_comments: [], risk_score: 'Low', risk_rationale: 'fine' });
    const outcome = await reviewer.review({ target, prNumber: 7, trigger: 'synchronize' });
    expect(outcome).toMatchObject({ status: 'reviewed', mode: 'full', inline: 0 });
    expect(github.createdReviews[2]!.body).toContain('no issues found');
  });
});
