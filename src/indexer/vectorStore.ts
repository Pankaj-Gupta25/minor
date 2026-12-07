import type { RepoTarget } from '../github/app.js';
import type { DB } from '../storage/database.js';
import type { FileSymbols, SymbolDef, SymbolKind } from './types.js';

export interface RepoRow {
  id: number;
  full_name: string;
  installation_id: number;
  default_branch: string | null;
  indexed_sha: string | null;
  index_status: 'pending' | 'indexing' | 'ready' | 'error';
  index_error: string | null;
  indexed_at: string | null;
  stats: string | null;
}

export interface ChunkInput {
  kind: 'file' | 'symbol';
  symbolName: string | null;
  startLine: number | null;
  endLine: number | null;
  text: string;
}

export interface StoredFile {
  id: number;
  path: string;
  language: string;
  content: string;
  summary: string;
  summarySource: 'llm' | 'heuristic';
  exports: string[];
  imports: string[];
}

export interface SearchHit {
  chunkId: number;
  path: string;
  kind: 'file' | 'symbol';
  symbolName: string | null;
  startLine: number | null;
  endLine: number | null;
  text: string;
  /** Cosine distance in [0, 2]; lower is more similar. */
  distance: number;
}

export interface CallSiteRow {
  fileId: number;
  path: string;
  caller: string | null;
  line: number;
}

export interface DefinitionRow {
  fileId: number;
  path: string;
  name: string;
  qualifiedName: string;
  kind: SymbolKind;
  signature: string;
  startLine: number;
  endLine: number;
  exported: boolean;
}

export interface SaveFileInput {
  path: string;
  blobSha: string;
  language: string;
  size: number;
  content: string;
  summary: string;
  summarySource: 'llm' | 'heuristic';
  symbols: FileSymbols;
  chunks: ChunkInput[];
}

const toBlob = (v: Float32Array): Buffer => Buffer.from(v.buffer, v.byteOffset, v.byteLength);
const fromBlob = (b: Buffer): Float32Array => new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));

/**
 * Local code index: files, symbols, call sites, import edges and embedded chunks per repository,
 * stored in SQLite with vectors in a sqlite-vec `vec0` table partitioned by repo.
 */
export class VectorStore {
  constructor(
    private readonly db: DB,
    private readonly vecEnabled: boolean,
  ) {}

  // ---------------------------------------------------------------- repos

  upsertRepo(target: RepoTarget, defaultBranch?: string): void {
    this.db
      .prepare(
        `INSERT INTO repos (id, full_name, installation_id, default_branch) VALUES (?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET full_name = excluded.full_name, installation_id = excluded.installation_id,
           default_branch = COALESCE(excluded.default_branch, repos.default_branch), updated_at = datetime('now')`,
      )
      .run(target.repoId, target.fullName, target.installationId, defaultBranch ?? null);
  }

  getRepo(repoId: number): RepoRow | undefined {
    return this.db.prepare('SELECT * FROM repos WHERE id = ?').get(repoId) as RepoRow | undefined;
  }

  getRepoByName(fullName: string): RepoRow | undefined {
    return this.db.prepare('SELECT * FROM repos WHERE full_name = ? COLLATE NOCASE').get(fullName) as RepoRow | undefined;
  }

  setRepoStatus(repoId: number, status: RepoRow['index_status'], error: string | null = null): void {
    this.db
      .prepare(`UPDATE repos SET index_status = ?, index_error = ?, updated_at = datetime('now') WHERE id = ?`)
      .run(status, error, repoId);
  }

  markIndexed(repoId: number, sha: string, stats: object): void {
    this.db
      .prepare(
        `UPDATE repos SET indexed_sha = ?, index_status = 'ready', index_error = NULL, indexed_at = datetime('now'),
           stats = ?, updated_at = datetime('now') WHERE id = ?`,
      )
      .run(sha, JSON.stringify(stats), repoId);
  }

  /** Repos left in 'indexing' by a crash/restart go back to a consistent state. */
  resetStaleIndexing(): number {
    return this.db
      .prepare(`UPDATE repos SET index_status = CASE WHEN indexed_sha IS NULL THEN 'pending' ELSE 'ready' END WHERE index_status = 'indexing'`)
      .run().changes;
  }

  purgeRepo(repoId: number): void {
    this.db.transaction(() => {
      if (this.vecEnabled) {
        const ids = this.db.prepare('SELECT id FROM chunks WHERE repo_id = ? AND embedding IS NOT NULL').pluck().all(repoId) as number[];
        const del = this.db.prepare('DELETE FROM vec_chunks WHERE chunk_id = ?');
        for (const id of ids) del.run(BigInt(id));
      }
      this.db.prepare('DELETE FROM repos WHERE id = ?').run(repoId);
      this.db.prepare('DELETE FROM pr_reviews WHERE repo_id = ?').run(repoId);
    })();
  }

  // ---------------------------------------------------------------- files

  getFileShas(repoId: number): Map<string, string> {
    const rows = this.db.prepare('SELECT path, blob_sha FROM files WHERE repo_id = ?').all(repoId) as Array<{ path: string; blob_sha: string }>;
    return new Map(rows.map((r) => [r.path, r.blob_sha]));
  }

  private deleteVectorsForFile(fileId: number): void {
    if (!this.vecEnabled) return;
    const ids = this.db.prepare('SELECT id FROM chunks WHERE file_id = ? AND embedding IS NOT NULL').pluck().all(fileId) as number[];
    const del = this.db.prepare('DELETE FROM vec_chunks WHERE chunk_id = ?');
    for (const id of ids) del.run(BigInt(id));
  }

  deleteFiles(repoId: number, paths: string[]): void {
    const find = this.db.prepare('SELECT id FROM files WHERE repo_id = ? AND path = ?').pluck();
    const del = this.db.prepare('DELETE FROM files WHERE id = ?');
    this.db.transaction(() => {
      for (const path of paths) {
        const id = find.get(repoId, path) as number | undefined;
        if (id === undefined) continue;
        this.deleteVectorsForFile(id);
        del.run(id);
      }
    })();
  }

  /** Replaces a file and all derived rows (symbols, calls, chunks). Chunks start un-embedded. */
  saveFile(repoId: number, f: SaveFileInput): number {
    const existing = this.db.prepare('SELECT id FROM files WHERE repo_id = ? AND path = ?').pluck().get(repoId, f.path) as number | undefined;
    let fileId = 0;
    this.db.transaction(() => {
      if (existing !== undefined) {
        this.deleteVectorsForFile(existing);
        this.db.prepare('DELETE FROM files WHERE id = ?').run(existing);
      }
      const info = this.db
        .prepare(
          `INSERT INTO files (repo_id, path, blob_sha, language, size, content, summary, summary_source, imports, exports)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          repoId,
          f.path,
          f.blobSha,
          f.language,
          f.size,
          f.content,
          f.summary,
          f.summarySource,
          JSON.stringify(f.symbols.imports),
          JSON.stringify(f.symbols.exports),
        );
      fileId = Number(info.lastInsertRowid);
      const insSymbol = this.db.prepare(
        `INSERT INTO symbols (file_id, repo_id, name, qualified_name, kind, start_line, end_line, signature, exported)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const s of f.symbols.symbols) {
        insSymbol.run(fileId, repoId, s.name, s.qualifiedName, s.kind, s.startLine, s.endLine, s.signature, s.exported ? 1 : 0);
      }
      const insCall = this.db.prepare('INSERT INTO calls (file_id, repo_id, caller, callee, line) VALUES (?, ?, ?, ?, ?)');
      for (const c of f.symbols.calls) insCall.run(fileId, repoId, c.caller, c.callee, c.line);
      const insChunk = this.db.prepare(
        'INSERT INTO chunks (file_id, repo_id, kind, symbol_name, start_line, end_line, text) VALUES (?, ?, ?, ?, ?, ?, ?)',
      );
      for (const c of f.chunks) insChunk.run(fileId, repoId, c.kind, c.symbolName, c.startLine, c.endLine, c.text);
    })();
    return fileId;
  }

  getFile(repoId: number, path: string): StoredFile | undefined {
    const row = this.db
      .prepare('SELECT id, path, language, content, summary, summary_source, exports, imports FROM files WHERE repo_id = ? AND path = ?')
      .get(repoId, path) as
      | { id: number; path: string; language: string; content: string; summary: string; summary_source: string; exports: string; imports: string }
      | undefined;
    if (!row) return undefined;
    return {
      id: row.id,
      path: row.path,
      language: row.language,
      content: row.content,
      summary: row.summary,
      summarySource: row.summary_source === 'llm' ? 'llm' : 'heuristic',
      exports: JSON.parse(row.exports) as string[],
      imports: JSON.parse(row.imports) as string[],
    };
  }

  getFileContentById(fileId: number): string | undefined {
    return this.db.prepare('SELECT content FROM files WHERE id = ?').pluck().get(fileId) as string | undefined;
  }

  listHeuristicFiles(repoId: number, limit: number): Array<{ id: number; path: string; language: string; content: string }> {
    if (limit <= 0) return [];
    return this.db
      .prepare(`SELECT id, path, language, content FROM files WHERE repo_id = ? AND summary_source = 'heuristic' ORDER BY id LIMIT ?`)
      .all(repoId, limit) as Array<{ id: number; path: string; language: string; content: string }>;
  }

  /** Updates a file's summary and its file-level chunk text (which is then re-embedded). */
  updateSummary(fileId: number, summary: string, source: 'llm' | 'heuristic', fileChunkText: string): void {
    this.db.transaction(() => {
      this.db.prepare('UPDATE files SET summary = ?, summary_source = ? WHERE id = ?').run(summary, source, fileId);
      const chunkId = this.db.prepare(`SELECT id FROM chunks WHERE file_id = ? AND kind = 'file'`).pluck().get(fileId) as number | undefined;
      if (chunkId === undefined) return;
      if (this.vecEnabled) this.db.prepare('DELETE FROM vec_chunks WHERE chunk_id = ?').run(BigInt(chunkId));
      this.db.prepare('UPDATE chunks SET text = ?, embedding = NULL WHERE id = ?').run(fileChunkText, chunkId);
    })();
  }

  getFileSymbols(fileId: number): SymbolDef[] {
    const rows = this.db
      .prepare('SELECT name, qualified_name, kind, start_line, end_line, signature, exported FROM symbols WHERE file_id = ? ORDER BY start_line')
      .all(fileId) as Array<{ name: string; qualified_name: string; kind: SymbolKind; start_line: number; end_line: number; signature: string; exported: number }>;
    return rows.map((r) => ({
      name: r.name,
      qualifiedName: r.qualified_name,
      kind: r.kind,
      startLine: r.start_line,
      endLine: r.end_line,
      signature: r.signature,
      exported: r.exported === 1,
    }));
  }

  // ---------------------------------------------------------------- import graph

  listImportSpecs(repoId: number): Array<{ id: number; path: string; language: string; imports: string[] }> {
    const rows = this.db.prepare('SELECT id, path, language, imports FROM files WHERE repo_id = ?').all(repoId) as Array<{
      id: number;
      path: string;
      language: string;
      imports: string;
    }>;
    return rows.map((r) => ({ ...r, imports: JSON.parse(r.imports) as string[] }));
  }

  replaceImportEdges(repoId: number, edges: Array<{ fileId: number; targets: string[] }>): void {
    const ins = this.db.prepare('INSERT OR IGNORE INTO file_imports (file_id, repo_id, target_path) VALUES (?, ?, ?)');
    this.db.transaction(() => {
      this.db.prepare('DELETE FROM file_imports WHERE repo_id = ?').run(repoId);
      for (const e of edges) for (const t of e.targets) ins.run(e.fileId, repoId, t);
    })();
  }

  /** Files that import `path`. */
  importersOf(repoId: number, path: string): string[] {
    return this.db
      .prepare('SELECT f.path FROM file_imports i JOIN files f ON f.id = i.file_id WHERE i.repo_id = ? AND i.target_path = ? ORDER BY f.path')
      .pluck()
      .all(repoId, path) as string[];
  }

  /** Repository files imported by `path`. */
  importsOf(repoId: number, path: string): string[] {
    return this.db
      .prepare('SELECT i.target_path FROM file_imports i JOIN files f ON f.id = i.file_id WHERE f.repo_id = ? AND f.path = ?')
      .pluck()
      .all(repoId, path) as string[];
  }

  // ---------------------------------------------------------------- call graph

  findCallSites(repoId: number, callee: string, limit = 50): CallSiteRow[] {
    return this.db
      .prepare(
        `SELECT c.file_id AS fileId, f.path, c.caller, c.line FROM calls c JOIN files f ON f.id = c.file_id
         WHERE c.repo_id = ? AND c.callee = ? ORDER BY f.path, c.line LIMIT ?`,
      )
      .all(repoId, callee, limit) as CallSiteRow[];
  }

  findDefinitions(repoId: number, name: string, limit = 5): DefinitionRow[] {
    const rows = this.db
      .prepare(
        `SELECT s.file_id AS fileId, f.path, s.name, s.qualified_name AS qualifiedName, s.kind, s.signature,
                s.start_line AS startLine, s.end_line AS endLine, s.exported
         FROM symbols s JOIN files f ON f.id = s.file_id
         WHERE s.repo_id = ? AND s.name = ? AND s.kind IN ('function','method','class','interface','type','enum')
         ORDER BY s.exported DESC, f.path LIMIT ?`,
      )
      .all(repoId, name, limit) as Array<Omit<DefinitionRow, 'exported'> & { exported: number }>;
    return rows.map((r) => ({ ...r, exported: r.exported === 1 }));
  }

  countDefinitions(repoId: number, name: string): number {
    return this.db.prepare('SELECT count(*) FROM symbols WHERE repo_id = ? AND name = ?').pluck().get(repoId, name) as number;
  }

  // ---------------------------------------------------------------- embeddings

  pendingChunks(repoId: number, limit: number): Array<{ id: number; text: string }> {
    return this.db
      .prepare('SELECT id, text FROM chunks WHERE repo_id = ? AND embedding IS NULL ORDER BY id LIMIT ?')
      .all(repoId, limit) as Array<{ id: number; text: string }>;
  }

  countPendingChunks(repoId: number): number {
    return this.db.prepare('SELECT count(*) FROM chunks WHERE repo_id = ? AND embedding IS NULL').pluck().get(repoId) as number;
  }

  countChunks(repoId: number): number {
    return this.db.prepare('SELECT count(*) FROM chunks WHERE repo_id = ?').pluck().get(repoId) as number;
  }

  setEmbeddings(repoId: number, rows: Array<{ id: number; vector: Float32Array }>): void {
    const upd = this.db.prepare('UPDATE chunks SET embedding = ? WHERE id = ? AND repo_id = ?');
    const delVec = this.vecEnabled ? this.db.prepare('DELETE FROM vec_chunks WHERE chunk_id = ?') : null;
    const insVec = this.vecEnabled ? this.db.prepare('INSERT INTO vec_chunks (chunk_id, repo_id, embedding) VALUES (?, ?, ?)') : null;
    this.db.transaction(() => {
      for (const r of rows) {
        const blob = toBlob(r.vector);
        const changed = upd.run(blob, r.id, repoId).changes;
        if (!changed || !insVec || !delVec) continue; // chunk deleted concurrently, or no sqlite-vec
        delVec.run(BigInt(r.id));
        insVec.run(BigInt(r.id), BigInt(repoId), blob);
      }
    })();
  }

  /** k-nearest chunks within one repository. */
  search(repoId: number, query: Float32Array, k: number): SearchHit[] {
    let scored: Array<{ id: number; distance: number }>;
    if (this.vecEnabled) {
      scored = this.db
        .prepare('SELECT chunk_id AS id, distance FROM vec_chunks WHERE embedding MATCH ? AND k = ? AND repo_id = ? ORDER BY distance')
        .all(toBlob(query), k, repoId) as Array<{ id: number; distance: number }>;
    } else {
      scored = [];
      const iter = this.db.prepare('SELECT id, embedding FROM chunks WHERE repo_id = ? AND embedding IS NOT NULL').iterate(repoId) as Iterable<{
        id: number;
        embedding: Buffer;
      }>;
      for (const row of iter) {
        const v = fromBlob(row.embedding);
        let dot = 0;
        for (let i = 0; i < v.length && i < query.length; i++) dot += v[i]! * query[i]!;
        scored.push({ id: row.id, distance: 1 - dot });
      }
      scored.sort((a, b) => a.distance - b.distance);
      scored = scored.slice(0, k);
    }
    if (scored.length === 0) return [];
    const get = this.db.prepare(
      `SELECT c.id, f.path, c.kind, c.symbol_name, c.start_line, c.end_line, c.text FROM chunks c JOIN files f ON f.id = c.file_id WHERE c.id = ?`,
    );
    const hits: SearchHit[] = [];
    for (const s of scored) {
      const row = get.get(s.id) as
        | { id: number; path: string; kind: 'file' | 'symbol'; symbol_name: string | null; start_line: number | null; end_line: number | null; text: string }
        | undefined;
      if (!row) continue;
      hits.push({
        chunkId: row.id,
        path: row.path,
        kind: row.kind,
        symbolName: row.symbol_name,
        startLine: row.start_line,
        endLine: row.end_line,
        text: row.text,
        distance: s.distance,
      });
    }
    return hits;
  }
}
