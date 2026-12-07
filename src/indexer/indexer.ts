import type { AppConfig } from '../config.js';
import type { GitHubApp, RepoTarget } from '../github/app.js';
import { QuotaExhaustedError, type GeminiClient } from '../llm/gemini.js';
import type { Logger } from '../logger.js';
import { errorMessage, KeyedMutex } from '../utils/async.js';
import { languageForPath } from '../utils/languages.js';
import { truncate } from '../utils/text.js';
import { PathIndex, resolveImport } from './importResolver.js';
import { RepoWalker } from './repoWalker.js';
import { Summarizer, type SummaryInput } from './summarizer.js';
import { extractSymbols } from './symbolExtractor.js';
import type { FileSymbols } from './types.js';
import type { ChunkInput, VectorStore } from './vectorStore.js';

export interface IndexOptions {
  /** Commit to index; defaults to the head of the default branch. */
  commitSha?: string;
  /** Re-process every file even if its blob sha is unchanged. */
  force?: boolean;
  reason: string;
}

export interface IndexResult {
  status: 'indexed' | 'up-to-date';
  commitSha: string;
  filesTotal: number;
  filesChanged: number;
  filesDeleted: number;
  llmSummaries: number;
  chunksEmbedded: number;
  pendingEmbeddings: number;
  durationMs: number;
}

const MAX_FILE_CHUNK_CHARS = 3000;
const MAX_SYMBOL_CHUNK_CHARS = 2000;
const MAX_SYMBOL_CHUNK_LINES = 60;
const MAX_SYMBOL_CHUNKS_PER_FILE = 30;

export function buildFileChunkText(path: string, language: string, summary: string, symbols: FileSymbols): string {
  const lines = [`File: ${path}`, `Language: ${language}`, `Summary: ${summary}`];
  if (symbols.exports.length) lines.push(`Exports: ${symbols.exports.slice(0, 30).join(', ')}`);
  const defs = symbols.symbols.filter((s) => s.kind !== 'variable').slice(0, 40);
  if (defs.length) lines.push('Definitions:', ...defs.map((s) => `- ${s.signature}`));
  return truncate(lines.join('\n'), MAX_FILE_CHUNK_CHARS);
}

/** One chunk per file (summary + outline) and one per substantial function/method (code). */
export function buildChunks(
  path: string,
  language: string,
  content: string,
  summary: string,
  symbols: FileSymbols,
  withSymbolChunks: boolean,
): ChunkInput[] {
  const chunks: ChunkInput[] = [
    { kind: 'file', symbolName: null, startLine: null, endLine: null, text: buildFileChunkText(path, language, summary, symbols) },
  ];
  if (!withSymbolChunks) return chunks;
  const lines = content.split('\n');
  const candidates = symbols.symbols
    .filter((s) => (s.kind === 'function' || s.kind === 'method') && s.endLine - s.startLine >= 2)
    .sort((a, b) => Number(b.exported) - Number(a.exported) || a.startLine - b.startLine)
    .slice(0, MAX_SYMBOL_CHUNKS_PER_FILE);
  for (const s of candidates) {
    const end = Math.min(s.endLine, s.startLine + MAX_SYMBOL_CHUNK_LINES - 1);
    const body = lines.slice(s.startLine - 1, end).join('\n');
    chunks.push({
      kind: 'symbol',
      symbolName: s.qualifiedName,
      startLine: s.startLine,
      endLine: s.endLine,
      text: truncate(`${path} :: ${s.qualifiedName} (${s.kind}, lines ${s.startLine}-${s.endLine})\n${body}`, MAX_SYMBOL_CHUNK_CHARS),
    });
  }
  return chunks;
}

export class Indexer {
  private readonly mutex = new KeyedMutex();
  private readonly summarizer: Summarizer;

  constructor(
    private readonly deps: {
      config: AppConfig;
      app: GitHubApp;
      store: VectorStore;
      gemini: GeminiClient;
      logger: Logger;
    },
  ) {
    this.summarizer = new Summarizer(
      deps.gemini,
      {
        enabled: deps.config.INDEX_LLM_SUMMARIES,
        batchFiles: deps.config.SUMMARY_BATCH_FILES,
        batchTokens: deps.config.SUMMARY_BATCH_TOKENS,
      },
      deps.logger.child({ mod: 'summarizer' }),
    );
  }

  isIndexing(repoId: number): boolean {
    return this.mutex.isLocked(String(repoId));
  }

  /** Full or incremental (blob-sha diff) index of a repository at a commit. Serialised per repo. */
  indexRepository(target: RepoTarget, opts: IndexOptions): Promise<IndexResult> {
    return this.mutex.run(String(target.repoId), () => this.run(target, opts));
  }

  private async run(target: RepoTarget, opts: IndexOptions): Promise<IndexResult> {
    const { config, app, store, logger: baseLogger } = this.deps;
    const logger = baseLogger.child({ repo: target.fullName });
    const started = Date.now();
    const octokit = await app.getInstallationOctokit(target.installationId);
    const { data: repoInfo } = await octokit.rest.repos.get({ owner: target.owner, repo: target.repo });
    store.upsertRepo(target, repoInfo.default_branch);

    let commitSha = opts.commitSha;
    if (!commitSha) {
      const { data: branch } = await octokit.rest.repos.getBranch({ owner: target.owner, repo: target.repo, branch: repoInfo.default_branch });
      commitSha = branch.commit.sha;
    }

    const existing = store.getRepo(target.repoId);
    if (!opts.force && existing?.indexed_sha === commitSha && existing.index_status === 'ready' && store.countPendingChunks(target.repoId) === 0) {
      logger.debug({ commitSha }, 'Index already up to date');
      return {
        status: 'up-to-date',
        commitSha,
        filesTotal: 0,
        filesChanged: 0,
        filesDeleted: 0,
        llmSummaries: 0,
        chunksEmbedded: 0,
        pendingEmbeddings: 0,
        durationMs: Date.now() - started,
      };
    }

    logger.info({ commitSha, reason: opts.reason, force: !!opts.force }, 'Indexing repository');
    store.setRepoStatus(target.repoId, 'indexing');
    const walker = new RepoWalker(octokit, target.owner, target.repo, commitSha, {
      maxFileBytes: config.MAX_FILE_BYTES,
      maxFiles: config.MAX_INDEX_FILES,
      tarballThreshold: config.TARBALL_THRESHOLD,
      tmpDir: config.tmpDir,
      logger,
    });

    try {
      const listing = await walker.listIndexableFiles();
      const stored = store.getFileShas(target.repoId);
      const current = new Set(listing.files.map((f) => f.path));
      const changed = opts.force ? listing.files : listing.files.filter((f) => stored.get(f.path) !== f.sha);
      const deleted = [...stored.keys()].filter((p) => !current.has(p));

      const contents = await walker.readFiles(changed);
      // Previously indexed files that are now binary/unreadable are removed from the index.
      const unreadable = changed.filter((f) => !contents.has(f.path) && stored.has(f.path)).map((f) => f.path);
      store.deleteFiles(target.repoId, [...deleted, ...unreadable]);

      const parsed: Array<SummaryInput & { sha: string; size: number }> = [];
      for (const entry of changed) {
        const content = contents.get(entry.path);
        if (content === undefined) continue;
        parsed.push({ path: entry.path, language: languageForPath(entry.path), content, symbols: extractSymbols(entry.path, content), sha: entry.sha, size: entry.size });
      }

      // Summaries: changed files first, then upgrade older heuristic summaries with leftover budget.
      const summaryBudget = config.MAX_LLM_SUMMARIES_PER_RUN;
      const summaries = await this.summarizer.summarize(parsed, summaryBudget);
      let llmSummaries = [...summaries.values()].filter((s) => s.source === 'llm').length;

      for (const file of parsed) {
        const summary = summaries.get(file.path)!;
        store.saveFile(target.repoId, {
          path: file.path,
          blobSha: file.sha,
          language: file.language,
          size: file.size,
          content: file.content,
          summary: summary.summary,
          summarySource: summary.source,
          symbols: file.symbols,
          chunks: buildChunks(file.path, file.language, file.content, summary.summary, file.symbols, config.EMBED_SYMBOL_CHUNKS),
        });
      }

      const upgradeBudget = Math.max(0, summaryBudget - parsed.length);
      if (config.INDEX_LLM_SUMMARIES && upgradeBudget > 0) {
        llmSummaries += await this.upgradeHeuristicSummaries(target.repoId, upgradeBudget, new Set(parsed.map((p) => p.path)));
      }

      this.rebuildImportGraph(target.repoId);
      const { embedded, pending } = await this.embedPending(target.repoId, logger);

      const result: IndexResult = {
        status: 'indexed',
        commitSha,
        filesTotal: listing.files.length,
        filesChanged: parsed.length,
        filesDeleted: deleted.length + unreadable.length,
        llmSummaries,
        chunksEmbedded: embedded,
        pendingEmbeddings: pending,
        durationMs: Date.now() - started,
      };
      store.markIndexed(target.repoId, commitSha, { ...result, skipped: listing.skipped, source: listing.source });
      logger.info(result, 'Indexing complete');
      return result;
    } catch (err) {
      store.setRepoStatus(target.repoId, 'error', errorMessage(err).slice(0, 1000));
      logger.error({ err }, 'Indexing failed');
      throw err;
    } finally {
      await walker.dispose();
    }
  }

  private async upgradeHeuristicSummaries(repoId: number, budget: number, skip: Set<string>): Promise<number> {
    const rows = this.deps.store.listHeuristicFiles(repoId, budget + skip.size).filter((r) => !skip.has(r.path)).slice(0, budget);
    if (rows.length === 0) return 0;
    const inputs = rows.map((r) => ({ ...r, symbols: extractSymbols(r.path, r.content) }));
    const summaries = await this.summarizer.summarize(inputs, budget);
    let upgraded = 0;
    for (const input of inputs) {
      const s = summaries.get(input.path);
      if (s?.source !== 'llm') continue;
      this.deps.store.updateSummary(input.id, s.summary, 'llm', buildFileChunkText(input.path, input.language, s.summary, input.symbols));
      upgraded++;
    }
    return upgraded;
  }

  /** Re-resolves every file's import specifiers against the current path set (pure local work). */
  private rebuildImportGraph(repoId: number): void {
    const files = this.deps.store.listImportSpecs(repoId);
    const idx = new PathIndex(files.map((f) => f.path));
    const edges = files.map((f) => {
      const targets = new Set<string>();
      for (const spec of f.imports) for (const t of resolveImport(f.path, spec, f.language, idx)) if (t !== f.path) targets.add(t);
      return { fileId: f.id, targets: [...targets] };
    });
    this.deps.store.replaceImportEdges(repoId, edges);
  }

  /** Embeds all chunks lacking vectors; stops gracefully (resumable next run) on daily quota exhaustion. */
  private async embedPending(repoId: number, logger: Logger): Promise<{ embedded: number; pending: number }> {
    const { store, gemini, config } = this.deps;
    let embedded = 0;
    const pageSize = config.EMBED_BATCH_SIZE * 5;
    for (;;) {
      const batch = store.pendingChunks(repoId, pageSize);
      if (batch.length === 0) break;
      try {
        const vectors = await gemini.embed(batch.map((c) => c.text), 'RETRIEVAL_DOCUMENT');
        store.setEmbeddings(repoId, batch.map((c, i) => ({ id: c.id, vector: vectors[i]! })));
        embedded += batch.length;
      } catch (err) {
        if (err instanceof QuotaExhaustedError) {
          logger.warn({ embedded }, 'Embedding quota exhausted; remaining chunks will be embedded on the next index run');
          break;
        }
        throw err;
      }
    }
    return { embedded, pending: store.countPendingChunks(repoId) };
  }
}
