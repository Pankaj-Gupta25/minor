import { getFileContent, type InstallationOctokit, type RepoTarget } from '../github/app.js';
import { enclosingSymbol, extractSymbols } from '../indexer/symbolExtractor.js';
import type { FileSymbols, SymbolDef, SymbolKind } from '../indexer/types.js';
import type { SearchHit, VectorStore } from '../indexer/vectorStore.js';
import { QuotaExhaustedError, type GeminiClient } from '../llm/gemini.js';
import type { Logger } from '../logger.js';
import { errorMessage, mapLimit } from '../utils/async.js';
import { fenceLanguage } from '../utils/languages.js';
import { codeBlock, collapseWhitespace, escapeRegExp, numberedLines, truncate } from '../utils/text.js';
import { touchedLines, type FileDiff } from './diffParser.js';
import type { ContextBlock } from './promptBuilder.js';

export interface Rulebook {
  path: string;
  content: string;
}

export interface ContextStats {
  changedSymbols: number;
  callers: number;
  callees: number;
  brokenReferences: number;
  related: number;
  notes: string[];
}

export interface AssembledContext {
  rulebook: Rulebook | null;
  blocks: ContextBlock[];
  fileSummaries: Map<string, string>;
  stats: ContextStats;
}

export interface AssembleInput {
  octokit: InstallationOctokit;
  target: RepoTarget;
  baseSha: string;
  headSha: string;
  prTitle: string;
  prBody: string;
  files: FileDiff[];
  indexReady: boolean;
}

export interface ChangedSymbol {
  path: string;
  symbol: SymbolDef;
  content: string;
  parsed: FileSymbols;
  oldSignature?: string;
  signatureChanged: boolean;
}

export const RULEBOOK_PATHS = ['.codereview.md', '.github/codereview.md', '.cursorrules'];

const ANALYSED_KINDS = new Set<SymbolKind>(['function', 'method', 'class', 'interface', 'type', 'enum', 'variable']);

/** Names too generic to match call sites by name alone (without an import relationship). */
const COMMON_NAMES = new Set([
  'get', 'set', 'run', 'init', 'main', 'handle', 'handler', 'create', 'update', 'delete', 'remove', 'add', 'find', 'load',
  'save', 'parse', 'render', 'start', 'stop', 'close', 'open', 'read', 'write', 'send', 'call', 'apply', 'process', 'execute',
  'validate', 'check', 'build', 'test', 'toString', 'constructor', 'default', 'index', 'map', 'filter', 'reduce', 'push', 'then',
  'catch', 'log', 'error', 'info', 'warn', 'debug', 'next', 'resolve', 'reject', 'emit', 'on', 'off', 'use', 'fetch', 'request',
  'query', 'format', 'toJSON', 'equals', 'hashCode', 'String', 'Error', 'New', 'Close', 'Get', 'Set', 'Run', 'Init', 'setUp',
]);

const MAX_ANALYSED_FILES = 25;
const MAX_SYMBOLS = 12;
const MAX_CALLERS_PER_SYMBOL = 4;
const MAX_CALLEES = 14;
const RELATED_K = 8;
const MAX_RELATED_DISTANCE = 0.65;

const normalizeSignature = (s: string) => collapseWhitespace(s).replace(/\s*([(),:<>{}=])\s*/g, '$1');

export class ContextAssembler {
  constructor(
    private readonly store: VectorStore,
    private readonly gemini: GeminiClient,
    private readonly logger: Logger,
  ) {}

  /** Loads `.codereview.md` / `.cursorrules` from the PR's BASE so a PR cannot rewrite its own rules. */
  async loadRulebook(octokit: InstallationOctokit, target: RepoTarget, ref: string): Promise<Rulebook | null> {
    const found: Rulebook[] = [];
    for (const path of RULEBOOK_PATHS) {
      const content = await getFileContent(octokit, target.owner, target.repo, path, ref).catch(() => null);
      if (content?.trim()) found.push({ path, content: truncate(content.trim(), 16_000) });
    }
    if (found.length === 0) return null;
    if (found.length === 1) return found[0]!;
    return {
      path: found.map((f) => f.path).join(' + '),
      content: found.map((f) => `## From ${f.path}\n${f.content}`).join('\n\n'),
    };
  }

  async assemble(input: AssembleInput): Promise<AssembledContext> {
    const stats: ContextStats = { changedSymbols: 0, callers: 0, callees: 0, brokenReferences: 0, related: 0, notes: [] };
    const blocks: ContextBlock[] = [];
    const { target } = input;
    const repoId = target.repoId;

    const rulebookPromise = this.loadRulebook(input.octokit, target, input.baseSha);
    const fileSummaries = new Map<string, string>();
    if (input.indexReady) {
      for (const f of input.files) {
        const stored = this.store.getFile(repoId, f.previousPath ?? f.path) ?? this.store.getFile(repoId, f.path);
        if (stored?.summary) fileSummaries.set(f.path, stored.summary);
      }
    } else {
      stats.notes.push('repository index not ready: cross-file context unavailable');
    }

    const changedPaths = new Set(input.files.flatMap((f) => [f.path, f.previousPath].filter((p): p is string => !!p)));
    const analysable = input.files.filter((f) => f.status !== 'removed' && !f.patchMissing && f.hunks.length > 0).slice(0, MAX_ANALYSED_FILES);
    const heads = await mapLimit(analysable, 5, async (file) => ({
      file,
      content: await getFileContent(input.octokit, target.owner, target.repo, file.path, input.headSha).catch((err) => {
        this.logger.debug({ path: file.path, err: errorMessage(err) }, 'Could not fetch head content');
        return null;
      }),
    }));

    // ---- 1. Which symbols did this PR change?
    const changed: ChangedSymbol[] = [];
    const removedExports: Array<{ path: string; names: string[]; reason: string }> = [];
    for (const { file, content } of heads) {
      if (!content) continue;
      const parsed = extractSymbols(file.path, content);
      const candidates = parsed.symbols.filter((s) => ANALYSED_KINDS.has(s.kind));
      const touchedSyms = new Map<string, SymbolDef>();
      for (const line of touchedLines(file)) {
        const s = enclosingSymbol(candidates, line);
        if (s) touchedSyms.set(s.qualifiedName, s);
      }
      const stored = input.indexReady ? this.store.getFile(repoId, file.previousPath ?? file.path) : undefined;
      const oldByName = new Map((stored ? this.store.getFileSymbols(stored.id) : []).map((s) => [s.qualifiedName, s]));
      for (const s of touchedSyms.values()) {
        const old = oldByName.get(s.qualifiedName);
        changed.push({
          path: file.path,
          symbol: s,
          content,
          parsed,
          oldSignature: old?.signature,
          signatureChanged: !!old && normalizeSignature(old.signature) !== normalizeSignature(s.signature),
        });
      }
      if (stored) {
        const nowExported = new Set(parsed.exports);
        const gone = stored.exports.filter((n) => n !== 'default' && !nowExported.has(n));
        if (gone.length) removedExports.push({ path: stored.path, names: gone, reason: 'no longer exported by this PR' });
      }
    }
    if (input.indexReady) {
      for (const f of input.files) {
        if (f.status === 'removed') {
          const stored = this.store.getFile(repoId, f.path);
          if (stored) removedExports.push({ path: f.path, names: stored.exports.filter((n) => n !== 'default'), reason: 'file deleted by this PR' });
        } else if (f.previousPath && f.previousPath !== f.path) {
          removedExports.push({ path: f.previousPath, names: [], reason: `file moved to ${f.path}` });
        }
      }
    }

    const prioritized = changed
      .map((c) => ({
        c,
        score: (c.signatureChanged ? 8 : 0) + (c.symbol.exported ? 4 : 0) + (c.symbol.kind === 'function' || c.symbol.kind === 'method' ? 2 : 0),
      }))
      .sort((a, b) => b.score - a.score)
      .map((x) => x.c)
      .slice(0, MAX_SYMBOLS);
    stats.changedSymbols = changed.length;

    if (input.indexReady) {
      // ---- 2. Callers / references of changed symbols
      prioritized.forEach((c, i) => {
        const block = this.callersBlock(repoId, c, changedPaths);
        if (block) {
          stats.callers += block.count;
          blocks.push({ section: 'call_graph', title: block.title, body: block.body, priority: (c.signatureChanged ? 0 : 10) + i });
        }
      });

      // ---- 3. Definitions the changed code calls
      const callees = this.calleesBlock(repoId, prioritized);
      if (callees) {
        stats.callees = callees.count;
        blocks.push({ section: 'call_graph', title: 'Definitions called by the changed code', body: callees.body, priority: 25 });
      }

      // ---- 4. Removed / renamed exports still referenced elsewhere
      const broken = this.brokenReferencesBlock(repoId, removedExports, changedPaths);
      if (broken) {
        stats.brokenReferences = broken.count;
        blocks.push({ section: 'call_graph', title: 'Removed, renamed or moved exports that other files still reference', body: broken.body, priority: 1 });
      }
    }

    // ---- 5. Full source of changed functions (head version) for reasoning beyond the hunk.
    prioritized
      .filter((c) => (c.symbol.kind === 'function' || c.symbol.kind === 'method') && c.symbol.endLine - c.symbol.startLine <= 150)
      .forEach((c, i) => {
        blocks.push({
          section: 'changed_functions',
          title: `Full source after change: \`${c.symbol.qualifiedName}\` — ${c.path}:${c.symbol.startLine}-${c.symbol.endLine}`,
          body: codeBlock(numberedLines(c.content, c.symbol.startLine, c.symbol.endLine), fenceLanguage(c.path)),
          priority: 40 + i,
        });
      });

    // ---- 6. Semantic neighbours via one batched embedding call.
    if (input.indexReady) {
      const queries = [truncate(`${input.prTitle}\n${input.prBody ?? ''}`.trim(), 1500)].filter((q) => q.length > 10);
      for (const f of analysable.slice(0, 10)) {
        const added = f.hunks.flatMap((h) => h.lines.filter((l) => l.type !== 'del').map((l) => l.text)).join('\n');
        if (added.trim()) queries.push(truncate(`${f.path}\n${added}`, 2000));
      }
      try {
        const hits = await this.relatedCode(repoId, queries, changedPaths, RELATED_K);
        stats.related = hits.length;
        hits.forEach((h, i) => blocks.push({ section: 'related_code', title: relatedTitle(h), body: relatedBody(h), priority: 60 + i }));
      } catch (err) {
        const note = err instanceof QuotaExhaustedError ? 'semantic search skipped: embedding quota exhausted' : `semantic search failed: ${errorMessage(err)}`;
        stats.notes.push(note);
        this.logger.warn({ err: errorMessage(err) }, 'Related-code retrieval failed; continuing without it');
      }
    }

    return { rulebook: await rulebookPromise, blocks, fileSummaries, stats };
  }

  /** Embeds `queries` in a single batched call and returns the best-matching chunks outside `exclude`. */
  async relatedCode(repoId: number, queries: string[], exclude: Set<string>, k: number): Promise<SearchHit[]> {
    if (queries.length === 0) return [];
    const vectors = await this.gemini.embed(queries.slice(0, 100), 'RETRIEVAL_QUERY');
    const best = new Map<number, SearchHit>();
    for (const v of vectors) {
      for (const hit of this.store.search(repoId, v, k + 6)) {
        if (exclude.has(hit.path)) continue;
        const prev = best.get(hit.chunkId);
        if (!prev || hit.distance < prev.distance) best.set(hit.chunkId, hit);
      }
    }
    return [...best.values()]
      .filter((h) => h.distance <= MAX_RELATED_DISTANCE)
      .sort((a, b) => a.distance - b.distance)
      .slice(0, k);
  }

  /** Callers (via call graph) and references (via import graph) of one changed symbol. */
  callersBlock(repoId: number, c: ChangedSymbol, changedPaths: Set<string>): { title: string; body: string; count: number } | null {
    const { symbol, path } = c;
    const importers = new Set(this.store.importersOf(repoId, path));
    const distinctive = symbol.name.length >= 4 && !COMMON_NAMES.has(symbol.name) && this.store.countDefinitions(repoId, symbol.name) <= 1;

    type Ref = { path: string; line: number; caller: string | null; fileId?: number; how: string };
    const refs: Ref[] = [];
    const seen = new Set<string>();
    const pushRef = (r: Ref) => {
      const key = `${r.path}:${r.line}`;
      if (seen.has(key)) return;
      seen.add(key);
      refs.push(r);
    };

    const sites = this.store
      .findCallSites(repoId, symbol.name, 300)
      .filter((s) => !(s.path === path && s.caller !== null && (s.caller === symbol.qualifiedName || s.caller.startsWith(`${symbol.qualifiedName}.`))))
      .map((s) => ({ ...s, rank: importers.has(s.path) ? 0 : s.path === path ? 1 : distinctive ? 2 : 9 }))
      .filter((s) => s.rank < 9)
      .sort((a, b) => a.rank - b.rank || a.path.localeCompare(b.path));
    for (const s of sites) {
      pushRef({ path: s.path, line: s.line, caller: s.caller, fileId: s.fileId, how: s.rank === 0 ? `imports ${path}` : s.rank === 1 ? 'same file' : 'name match' });
    }

    // Non-call references (types, constants, classes) in importing files.
    if (symbol.exported && refs.length < MAX_CALLERS_PER_SYMBOL) {
      const re = new RegExp(`\\b${escapeRegExp(symbol.name)}\\b`);
      for (const imp of [...importers].slice(0, 20)) {
        const stored = this.store.getFile(repoId, imp);
        if (!stored) continue;
        const lines = stored.content.split('\n');
        const idx = lines.findIndex((l) => re.test(l) && !/^\s*(import|from|export \{|export \*|#include|use |require)/.test(l));
        if (idx >= 0) pushRef({ path: imp, line: idx + 1, caller: null, fileId: stored.id, how: `imports ${path}` });
      }
    }

    if (refs.length === 0 && !c.signatureChanged) return null;
    const shown = refs.slice(0, MAX_CALLERS_PER_SYMBOL);
    const lines: string[] = [];
    if (c.signatureChanged && c.oldSignature) {
      lines.push('⚠ Signature differs from the indexed default-branch version:', `- before: \`${c.oldSignature}\``, `- after:  \`${symbol.signature}\``);
    } else {
      lines.push(`Signature: \`${symbol.signature}\``);
    }
    if (shown.length === 0) lines.push('No callers found in the index.');
    else lines.push(`Callers / references (${shown.length}${refs.length > shown.length ? ` of ${refs.length}` : ''}):`);
    for (const r of shown) {
      const content = r.fileId !== undefined ? this.store.getFileContentById(r.fileId) : undefined;
      const note = changedPaths.has(r.path) ? ', file also modified in this PR' : '';
      lines.push(`- ${r.path}:${r.line}${r.caller ? ` in \`${r.caller}\`` : ''} (${r.how}${note})`);
      if (content) lines.push(codeBlock(numberedLines(content, r.line - 3, r.line + 3), fenceLanguage(r.path)));
    }
    return {
      title: `\`${symbol.qualifiedName}\` (${symbol.kind}${symbol.exported ? ', exported' : ''}) changed in ${path}:${symbol.startLine}`,
      body: lines.join('\n'),
      count: shown.length,
    };
  }

  private calleesBlock(repoId: number, symbols: ChangedSymbol[]): { body: string; count: number } | null {
    const entries: string[] = [];
    const seen = new Set<string>();
    for (const c of symbols) {
      if (entries.length >= MAX_CALLEES) break;
      const importsOfFile = new Set(this.store.importsOf(repoId, c.path));
      const names = new Set(
        c.parsed.calls
          .filter((call) => call.caller === c.symbol.qualifiedName || call.caller?.startsWith(`${c.symbol.qualifiedName}.`))
          .map((call) => call.callee),
      );
      for (const name of names) {
        if (entries.length >= MAX_CALLEES || seen.has(name) || COMMON_NAMES.has(name)) continue;
        const defs = this.store.findDefinitions(repoId, name, 4).filter((d) => d.path !== c.path);
        const def = defs.find((d) => importsOfFile.has(d.path)) ?? (defs.length === 1 ? defs[0] : undefined);
        if (!def) continue;
        seen.add(name);
        entries.push(`- \`${def.qualifiedName}\` — ${def.path}:${def.startLine}-${def.endLine}: \`${def.signature}\``);
        if (def.endLine - def.startLine <= 25) {
          const content = this.store.getFileContentById(def.fileId);
          if (content) entries.push(codeBlock(numberedLines(content, def.startLine, def.endLine), fenceLanguage(def.path)));
        }
      }
    }
    return entries.length ? { body: entries.join('\n'), count: entries.filter((e) => e.startsWith('- ')).length } : null;
  }

  private brokenReferencesBlock(
    repoId: number,
    removed: Array<{ path: string; names: string[]; reason: string }>,
    changedPaths: Set<string>,
  ): { body: string; count: number } | null {
    const lines: string[] = [];
    let count = 0;
    for (const r of removed) {
      const importers = this.store.importersOf(repoId, r.path).filter((p) => !changedPaths.has(p)).slice(0, 6);
      if (importers.length === 0) continue;
      lines.push(`**${r.path}** — ${r.reason}${r.names.length ? `; affected exports: ${r.names.slice(0, 12).map((n) => `\`${n}\``).join(', ')}` : ''}`);
      const base = r.path.split('/').pop()!.replace(/\.[^.]+$/, '');
      const patterns = r.names.length ? r.names.slice(0, 12).map((n) => new RegExp(`\\b${escapeRegExp(n)}\\b`)) : [new RegExp(escapeRegExp(base))];
      for (const imp of importers) {
        const stored = this.store.getFile(repoId, imp);
        if (!stored) continue;
        const fileLines = stored.content.split('\n');
        const idx = fileLines.findIndex((l) => patterns.some((p) => p.test(l)));
        if (idx < 0) continue;
        count++;
        lines.push(`- still referenced by ${imp}:${idx + 1} (not modified in this PR)`);
        lines.push(codeBlock(numberedLines(fileLines, idx - 1, idx + 3), fenceLanguage(imp)));
      }
    }
    return count ? { body: lines.join('\n'), count } : null;
  }
}

function relatedTitle(h: SearchHit): string {
  const where = h.kind === 'symbol' && h.symbolName ? `\`${h.symbolName}\` — ${h.path}:${h.startLine}-${h.endLine}` : `${h.path} (file summary)`;
  return `${where} · similarity ${(1 - h.distance).toFixed(2)}`;
}

function relatedBody(h: SearchHit): string {
  if (h.kind === 'symbol') {
    const code = h.text.split('\n').slice(1).join('\n'); // first line is the "path :: symbol" header
    return codeBlock(code, fenceLanguage(h.path));
  }
  return h.text;
}
