import { lstat, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join, posix, relative, sep } from 'node:path';
import { extract } from 'tar';
import type { InstallationOctokit } from '../github/app.js';
import type { Logger } from '../logger.js';
import { mapLimit } from '../utils/async.js';
import { isCodePath } from '../utils/languages.js';
import { gitBlobSha } from '../utils/text.js';
import { IgnoreMatcher, isBinaryContent } from './ignoreRules.js';
import type { RepoFileEntry } from './types.js';

export interface WalkerOptions {
  maxFileBytes: number;
  maxFiles: number;
  /** Fetch file contents via one tarball download instead of per-file blob calls above this count. */
  tarballThreshold: number;
  tmpDir: string;
  logger: Logger;
}

export interface ListResult {
  files: RepoFileEntry[];
  total: number;
  skipped: number;
  source: 'tree' | 'tarball';
  matcher: IgnoreMatcher;
}

/**
 * Lists and reads repository files at an exact commit through the GitHub API (no git binary needed).
 *
 * - Listing uses the recursive Git Trees API (1 request) which yields blob shas for change detection.
 * - Contents come from blob requests for small change sets, or a single tarball for large ones.
 * - Trees too large for the API (truncated) fall back to the tarball for listing as well.
 */
export class RepoWalker {
  private tarRoot: string | null = null;
  private workDir: string | null = null;

  constructor(
    private readonly octokit: InstallationOctokit,
    private readonly owner: string,
    private readonly repo: string,
    private readonly commitSha: string,
    private readonly opts: WalkerOptions,
  ) {}

  async listIndexableFiles(): Promise<ListResult> {
    let all: RepoFileEntry[];
    let source: ListResult['source'] = 'tree';
    const { data } = await this.octokit.rest.git.getTree({
      owner: this.owner,
      repo: this.repo,
      tree_sha: this.commitSha,
      recursive: 'true',
    });
    if (data.truncated) {
      this.opts.logger.info({ repo: `${this.owner}/${this.repo}` }, 'Git tree truncated by API; listing via tarball');
      await this.ensureTarball();
      all = await this.walkTarball();
      source = 'tarball';
    } else {
      all = data.tree
        .filter((e) => e.type === 'blob' && e.mode !== '120000' && e.path && e.sha)
        .map((e) => ({ path: e.path!, sha: e.sha!, size: e.size ?? 0 }));
    }

    const matcher = await this.buildMatcher(all);
    const files: RepoFileEntry[] = [];
    let skipped = 0;
    for (const entry of all) {
      if (entry.size > this.opts.maxFileBytes || entry.size === 0 || matcher.shouldSkip(entry.path)) {
        skipped++;
        continue;
      }
      files.push(entry);
    }
    if (files.length > this.opts.maxFiles) {
      // Prefer source code, then shallower paths (entry points / core modules) when capping.
      files.sort((a, b) => Number(isCodePath(b.path)) - Number(isCodePath(a.path)) || depth(a.path) - depth(b.path));
      skipped += files.length - this.opts.maxFiles;
      files.length = this.opts.maxFiles;
    }
    return { files, total: all.length, skipped, source, matcher };
  }

  private async buildMatcher(all: RepoFileEntry[]): Promise<IgnoreMatcher> {
    const matcher = new IgnoreMatcher();
    const ignoreFiles = all
      .filter((e) => posix.basename(e.path) === '.gitignore' || e.path === '.codereviewignore')
      .sort((a, b) => depth(a.path) - depth(b.path))
      .slice(0, 50);
    const contents = await this.readFiles(ignoreFiles, { preferBlobs: true });
    for (const entry of ignoreFiles) {
      const content = contents.get(entry.path);
      if (content === undefined) continue;
      if (entry.path === '.codereviewignore') matcher.addPatterns(content);
      else matcher.addGitignore(posix.dirname(entry.path) === '.' ? '' : posix.dirname(entry.path), content);
    }
    return matcher;
  }

  /** Reads UTF-8 contents for `entries`; binary files are silently dropped from the result. */
  async readFiles(entries: RepoFileEntry[], opts: { preferBlobs?: boolean } = {}): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    if (entries.length === 0) return out;
    const useTarball = this.tarRoot !== null || (!opts.preferBlobs && entries.length > this.opts.tarballThreshold);
    if (useTarball) {
      await this.ensureTarball();
      await mapLimit(entries, 16, async (entry) => {
        try {
          const buf = await readFile(join(this.tarRoot!, ...entry.path.split('/')));
          if (!isBinaryContent(buf)) out.set(entry.path, buf.toString('utf8'));
        } catch {
          // Filtered out during extraction (size/ignore rules) or vanished — skip.
        }
      });
      return out;
    }
    await mapLimit(entries, 6, async (entry) => {
      const { data } = await this.octokit.rest.git.getBlob({ owner: this.owner, repo: this.repo, file_sha: entry.sha });
      const buf = Buffer.from(data.content, data.encoding === 'base64' ? 'base64' : 'utf8');
      if (!isBinaryContent(buf)) out.set(entry.path, buf.toString('utf8'));
    });
    return out;
  }

  private async ensureTarball(): Promise<void> {
    if (this.tarRoot) return;
    await mkdir(this.opts.tmpDir, { recursive: true });
    this.workDir = await mkdtemp(join(this.opts.tmpDir, 'repo-'));
    const started = Date.now();
    const res = await this.octokit.rest.repos.downloadTarballArchive({ owner: this.owner, repo: this.repo, ref: this.commitSha });
    const archive = join(this.workDir, 'repo.tar.gz');
    await writeFile(archive, Buffer.from(res.data as ArrayBuffer));
    const root = join(this.workDir, 'src');
    await mkdir(root);
    const skipDirs = new IgnoreMatcher();
    await extract({
      file: archive,
      cwd: root,
      strip: 1,
      filter: (path, entry) => {
        const rel = path.split('/').slice(1).join('/');
        if (!rel) return true;
        if (skipDirs.ignores(rel)) return false;
        const size = 'size' in entry && typeof entry.size === 'number' ? entry.size : 0;
        return size <= this.opts.maxFileBytes;
      },
    });
    await rm(archive, { force: true });
    this.tarRoot = root;
    this.opts.logger.debug({ repo: `${this.owner}/${this.repo}`, ms: Date.now() - started }, 'Tarball downloaded and extracted');
  }

  /** Lists regular files under the extracted tarball, computing git blob shas locally. */
  private async walkTarball(): Promise<RepoFileEntry[]> {
    const root = this.tarRoot!;
    const out: RepoFileEntry[] = [];
    const walk = async (dir: string): Promise<void> => {
      for (const dirent of await readdir(dir, { withFileTypes: true })) {
        const abs = join(dir, dirent.name);
        if (dirent.isDirectory()) await walk(abs);
        else if (dirent.isFile()) {
          const stat = await lstat(abs);
          if (!stat.isFile()) continue;
          const buf = await readFile(abs);
          out.push({ path: relative(root, abs).split(sep).join('/'), sha: gitBlobSha(buf), size: buf.length });
        }
      }
    };
    await walk(root);
    return out;
  }

  async dispose(): Promise<void> {
    if (this.workDir) await rm(this.workDir, { recursive: true, force: true }).catch(() => undefined);
    this.workDir = null;
    this.tarRoot = null;
  }
}

function depth(path: string): number {
  return path.split('/').length;
}
