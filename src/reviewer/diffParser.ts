export type FileStatus = 'added' | 'removed' | 'modified' | 'renamed' | 'copied' | 'changed' | 'unchanged';

export interface DiffLine {
  type: 'add' | 'del' | 'context';
  oldLine: number | null;
  newLine: number | null;
  text: string;
}

export interface Hunk {
  header: string;
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  lines: DiffLine[];
}

export interface FileDiff {
  path: string;
  previousPath?: string;
  status: FileStatus;
  additions: number;
  deletions: number;
  hunks: Hunk[];
  /** True when GitHub omitted the patch (binary file or diff too large). */
  patchMissing: boolean;
}

/** Shape shared by `pulls.listFiles` and `repos.compareCommits` file entries. */
export interface GitHubDiffFile {
  filename: string;
  previous_filename?: string;
  status: string;
  additions: number;
  deletions: number;
  patch?: string;
}

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/;

/** Parses a unified-diff patch body (hunks only, as returned by the GitHub API). */
export function parsePatch(patch: string): Hunk[] {
  const hunks: Hunk[] = [];
  let current: Hunk | null = null;
  let oldNo = 0;
  let newNo = 0;
  for (const raw of patch.split('\n')) {
    const header = HUNK_HEADER.exec(raw);
    if (header) {
      current = {
        header: raw,
        oldStart: Number(header[1]),
        oldLines: header[2] === undefined ? 1 : Number(header[2]),
        newStart: Number(header[3]),
        newLines: header[4] === undefined ? 1 : Number(header[4]),
        lines: [],
      };
      hunks.push(current);
      oldNo = current.oldStart;
      newNo = current.newStart;
      continue;
    }
    if (!current || raw.startsWith('\\')) continue; // "\ No newline at end of file"
    const marker = raw[0];
    const text = raw.slice(1);
    if (marker === '+') current.lines.push({ type: 'add', oldLine: null, newLine: newNo++, text });
    else if (marker === '-') current.lines.push({ type: 'del', oldLine: oldNo++, newLine: null, text });
    else if (marker === ' ' || raw === '') current.lines.push({ type: 'context', oldLine: oldNo++, newLine: newNo++, text });
  }
  // Drop the phantom empty context line produced by a trailing newline in the patch text.
  for (const h of hunks) {
    const last = h.lines[h.lines.length - 1];
    const newCount = h.lines.filter((l) => l.type !== 'del').length;
    if (last && last.type === 'context' && last.text === '' && newCount > h.newLines) h.lines.pop();
  }
  return hunks;
}

export function toFileDiff(file: GitHubDiffFile): FileDiff {
  return {
    path: file.filename,
    previousPath: file.previous_filename,
    status: (file.status as FileStatus) ?? 'modified',
    additions: file.additions,
    deletions: file.deletions,
    hunks: file.patch ? parsePatch(file.patch) : [],
    patchMissing: !file.patch && file.status !== 'removed' && file.additions + file.deletions > 0,
  };
}

/** New-side line numbers that were added. */
export function addedLines(file: FileDiff): number[] {
  return file.hunks.flatMap((h) => h.lines.filter((l) => l.type === 'add').map((l) => l.newLine!));
}

/**
 * New-side lines "touched" by the change: added lines, plus the nearest new-side line around each
 * pure deletion (so a deleted guard clause still maps to its enclosing function).
 */
export function touchedLines(file: FileDiff): number[] {
  const out = new Set<number>();
  for (const h of file.hunks) {
    let lastNew = h.newStart;
    for (const l of h.lines) {
      if (l.newLine !== null) lastNew = l.newLine;
      if (l.type === 'add') out.add(l.newLine!);
      else if (l.type === 'del') out.add(lastNew);
    }
  }
  return [...out].sort((a, b) => a - b);
}

export interface CommentableFile {
  /** RIGHT-side lines GitHub accepts review comments on (added + context lines inside hunks). */
  lines: Set<number>;
  /** New-side ranges per hunk; multi-line comments must stay within one. */
  hunkRanges: Array<[number, number]>;
  /** Text of each RIGHT-side line (to detect no-op suggestions). */
  text: Map<number, string>;
}

export type CommentIndex = Map<string, CommentableFile>;

export function buildCommentIndex(files: FileDiff[]): CommentIndex {
  const index: CommentIndex = new Map();
  for (const f of files) {
    if (f.status === 'removed') continue;
    const entry: CommentableFile = { lines: new Set(), hunkRanges: [], text: new Map() };
    for (const h of f.hunks) {
      let min = Infinity;
      let max = -Infinity;
      for (const l of h.lines) {
        if (l.newLine === null) continue;
        entry.lines.add(l.newLine);
        entry.text.set(l.newLine, l.text);
        min = Math.min(min, l.newLine);
        max = Math.max(max, l.newLine);
      }
      if (min <= max) entry.hunkRanges.push([min, max]);
    }
    index.set(f.path, entry);
  }
  return index;
}

/**
 * Renders a file diff for the LLM with explicit new-file line numbers:
 *
 *   ### src/a.ts (modified, +3 -1)
 *   @@ -10,6 +10,8 @@ function foo()
 *     10    const a = 1;
 *     11 +  const b = 2;
 *        -  const c = 3;
 */
export function renderFileDiff(file: FileDiff, maxLines = Infinity): { text: string; truncated: boolean } {
  const label = file.previousPath && file.previousPath !== file.path ? `${file.status} from ${file.previousPath}` : file.status;
  const head = `### ${file.path} (${label}, +${file.additions} -${file.deletions})`;
  if (file.status === 'removed') return { text: `${head}\n(file deleted)`, truncated: false };
  if (file.patchMissing) return { text: `${head}\n(patch unavailable: binary file or diff too large to display)`, truncated: false };
  if (file.hunks.length === 0) return { text: `${head}\n(no textual changes)`, truncated: false };

  const out: string[] = [head];
  let emitted = 0;
  let truncated = false;
  outer: for (const h of file.hunks) {
    out.push(h.header);
    for (const l of h.lines) {
      if (emitted >= maxLines) {
        truncated = true;
        break outer;
      }
      const num = l.newLine === null ? '' : String(l.newLine);
      const marker = l.type === 'add' ? '+' : l.type === 'del' ? '-' : ' ';
      out.push(`${num.padStart(6)} ${marker} ${l.text}`);
      emitted++;
    }
  }
  if (truncated) out.push(`… [diff truncated: remaining lines of ${file.path} omitted for length — do not comment on them]`);
  return { text: out.join('\n'), truncated };
}
