import type { InstallationOctokit } from '../github/app.js';
import type { Logger } from '../logger.js';
import { errorMessage, errorStatus } from '../utils/async.js';
import { codeBlock, collapseWhitespace, fenceFor, truncate } from '../utils/text.js';
import type { CommentIndex } from './diffParser.js';
import type { ReviewFinding, ReviewResult, RiskScore, Severity } from './promptBuilder.js';

export interface ReviewCommentPayload {
  path: string;
  line: number;
  side: 'RIGHT';
  start_line?: number;
  start_side?: 'RIGHT';
  body: string;
}

export interface SelectedComments {
  inline: Array<{ finding: ReviewFinding; comment: ReviewCommentPayload }>;
  /** Valid findings that could not be anchored inline (line outside diff or over the cap). */
  outOfDiff: ReviewFinding[];
  filtered: { lowConfidence: number; duplicates: number; overLimit: number };
}

export interface SelectOptions {
  minConfidence: number;
  maxInline: number;
  /** Fingerprints of comments the bot already posted on this PR. */
  existingFingerprints?: Set<string>;
}

const SEVERITY_RANK: Record<Severity, number> = { CRITICAL: 0, WARNING: 1, NITPICK: 2 };
const SEVERITY_BADGE: Record<Severity, string> = { CRITICAL: '🔴 **Critical**', WARNING: '🟡 **Warning**', NITPICK: '🔵 **Nitpick**' };
const RISK_BADGE: Record<RiskScore, string> = { Low: '🟢 Low', Medium: '🟡 Medium', High: '🔴 High' };

export const MARKER_PREFIX = 'ai-pr-reviewer';
export const reviewMarker = (sha: string): string => `<!-- ${MARKER_PREFIX}:sha=${sha} -->`;
export const REVIEW_MARKER_RE = new RegExp(`<!-- ${MARKER_PREFIX}:sha=([0-9a-f]{40}) -->`);

/** Stable identity for a comment so re-reviews don't repost the same finding on the same line. */
export function fingerprint(path: string, line: number, title: string): string {
  return `${path}:${line}:${collapseWhitespace(title).toLowerCase().replace(/[^a-z0-9 ]/g, '').slice(0, 60)}`;
}

export function fingerprintFromBody(path: string, line: number, body: string): string {
  // Inline bodies start with "<badge> · <title>" (see formatInlineBody).
  const first = body.split('\n')[0] ?? '';
  const title = first.includes('·') ? first.slice(first.indexOf('·') + 1) : first;
  return fingerprint(path, line, title);
}

/** Title shown on the first line of an inline comment (also the dedupe key). */
export function displayTitle(f: Pick<ReviewFinding, 'title' | 'body'>): string {
  return f.title?.trim() || truncate(collapseWhitespace(f.body), 80, '…');
}

function normalizePath(path: string): string {
  return path.trim().replace(/^(?:\.\/|a\/|b\/)/, '');
}

/** Strips accidental markdown fences / diff markers the model may wrap around suggestion code. */
export function cleanSuggestion(code: string): string {
  let s = code.replace(/\r\n/g, '\n');
  const fenced = /^\s*```[\w-]*\n([\s\S]*?)\n```\s*$/.exec(s);
  if (fenced) s = fenced[1]!;
  return s.replace(/\n+$/, '');
}

/**
 * Applies the confidence floor, validates anchors against the PR's commentable lines, de-duplicates,
 * ranks by severity/confidence and caps the number of inline comments.
 */
export function selectComments(findings: ReviewFinding[], index: CommentIndex, opts: SelectOptions): SelectedComments {
  const result: SelectedComments = { inline: [], outOfDiff: [], filtered: { lowConfidence: 0, duplicates: 0, overLimit: 0 } };
  const seen = new Set<string>(opts.existingFingerprints ?? []);
  const ranked = findings
    .map((f) => ({ ...f, path: index.has(f.path.trim()) ? f.path.trim() : normalizePath(f.path) }))
    .filter((f) => {
      if (f.confidence >= opts.minConfidence) return true;
      result.filtered.lowConfidence++;
      return false;
    })
    .sort((a, b) => SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] || b.confidence - a.confidence);

  for (const f of ranked) {
    const fp = fingerprint(f.path, f.line, displayTitle(f));
    if (seen.has(fp)) {
      result.filtered.duplicates++;
      continue;
    }
    seen.add(fp);

    const file = index.get(f.path);
    if (!file || !file.lines.has(f.line)) {
      result.outOfDiff.push(f);
      continue;
    }
    if (result.inline.length >= opts.maxInline) {
      result.filtered.overLimit++;
      result.outOfDiff.push(f);
      continue;
    }

    // Multi-line range must lie within a single hunk and be fully commentable.
    let start: number | undefined;
    let suggestionAllowed = true;
    if (f.start_line !== null && f.start_line < f.line) {
      const hunk = file.hunkRanges.find(([lo, hi]) => lo <= f.start_line! && f.line <= hi);
      let contiguous = !!hunk;
      for (let n = f.start_line; contiguous && n <= f.line; n++) contiguous = file.lines.has(n);
      if (contiguous) start = f.start_line;
      else suggestionAllowed = false; // replacing a range we can't anchor would corrupt the file
    }

    const suggestion = cleanSuggestion(f.suggestion_code);
    const isNoop = start === undefined && suggestion !== '' && file.text.get(f.line) === suggestion;
    const body = formatInlineBody(f, { suggestion: suggestion && !isNoop ? suggestion : '', asSuggestion: suggestionAllowed });
    const comment: ReviewCommentPayload = { path: f.path, line: f.line, side: 'RIGHT', body };
    if (start !== undefined) {
      comment.start_line = start;
      comment.start_side = 'RIGHT';
    }
    result.inline.push({ finding: f, comment });
  }
  return result;
}

export function formatInlineBody(f: ReviewFinding, opts: { suggestion: string; asSuggestion: boolean }): string {
  const title = displayTitle(f);
  const parts = [`${SEVERITY_BADGE[f.severity]} · ${title}`, '', f.body.trim()];
  if (opts.suggestion) {
    if (opts.asSuggestion) {
      const fence = fenceFor(opts.suggestion);
      parts.push('', `${fence}suggestion\n${opts.suggestion}\n${fence}`);
    } else {
      parts.push('', 'Suggested change (apply manually):', codeBlock(opts.suggestion));
    }
  }
  parts.push('', `<sub>AI review · confidence ${Math.round(f.confidence * 100)}%</sub>`);
  return parts.join('\n');
}

export interface ReviewBodyInput {
  result: ReviewResult;
  selected: SelectedComments;
  headSha: string;
  scope: { mode: 'full' | 'incremental'; fromSha: string; toSha: string };
  stats: {
    filesReviewed: number;
    filesSkipped: number;
    truncatedFiles: string[];
    omittedFiles: string[];
    callers: number;
    callees: number;
    brokenReferences: number;
    related: number;
    rulebook: string | null;
    notes: string[];
  };
  model: string;
  llmCalls: number;
  botHandle: string;
}

export function renderReviewBody(input: ReviewBodyInput): string {
  const { result, selected, scope, stats } = input;
  const lines: string[] = [];
  const counts = { CRITICAL: 0, WARNING: 0, NITPICK: 0 };
  for (const { finding } of selected.inline) counts[finding.severity]++;
  for (const f of selected.outOfDiff) counts[f.severity]++;

  lines.push(`## 🤖 AI Code Review${scope.mode === 'incremental' ? ' (incremental)' : ''}`);
  lines.push('');
  lines.push(`**Risk:** ${RISK_BADGE[result.risk_score]}${result.risk_rationale ? ` — ${result.risk_rationale.trim()}` : ''}`);
  const findingParts = [
    counts.CRITICAL && `${counts.CRITICAL} critical`,
    counts.WARNING && `${counts.WARNING} warning${counts.WARNING > 1 ? 's' : ''}`,
    counts.NITPICK && `${counts.NITPICK} nitpick${counts.NITPICK > 1 ? 's' : ''}`,
  ].filter(Boolean);
  lines.push(`**Findings:** ${findingParts.length ? findingParts.join(' · ') : 'no issues found ✅'}`);
  lines.push('');
  lines.push(result.summary.trim() || '_No summary produced._');

  if (selected.outOfDiff.length) {
    lines.push('', '### Additional findings', '_These could not be attached to a changed line in the diff:_', '');
    for (const f of selected.outOfDiff.slice(0, 15)) {
      const title = displayTitle(f);
      lines.push(`<details><summary>${SEVERITY_BADGE[f.severity]} · <code>${f.path}:${f.line}</code> — ${escapeHtml(title)}</summary>`, '', f.body.trim());
      const suggestion = cleanSuggestion(f.suggestion_code);
      if (suggestion) lines.push('', codeBlock(suggestion));
      lines.push('', '</details>');
    }
    if (selected.outOfDiff.length > 15) lines.push(`…and ${selected.outOfDiff.length - 15} more.`);
  }

  const scopeLine =
    scope.mode === 'incremental'
      ? `Incremental: \`${scope.fromSha.slice(0, 7)}..${scope.toSha.slice(0, 7)}\``
      : `Full review at \`${scope.toSha.slice(0, 7)}\``;
  const details = [
    `- **Scope:** ${scopeLine} · ${stats.filesReviewed} file(s) reviewed${stats.filesSkipped ? `, ${stats.filesSkipped} skipped (generated/vendored/binary/ignored)` : ''}`,
    `- **Context:** ${stats.callers} caller reference(s), ${stats.callees} callee definition(s), ${stats.brokenReferences} broken-import reference(s), ${stats.related} related snippet(s)${stats.rulebook ? `, rules from \`${stats.rulebook}\`` : ''}`,
    `- **Filtered:** ${selected.filtered.lowConfidence} below confidence threshold, ${selected.filtered.duplicates} duplicate(s)${selected.filtered.overLimit ? `, ${selected.filtered.overLimit} over inline limit` : ''}`,
  ];
  if (stats.truncatedFiles.length) details.push(`- **Truncated diffs:** ${stats.truncatedFiles.map((p) => `\`${p}\``).join(', ')}`);
  if (stats.omittedFiles.length) details.push(`- **Not reviewed (prompt budget):** ${stats.omittedFiles.map((p) => `\`${p}\``).join(', ')}`);
  for (const note of stats.notes) details.push(`- **Note:** ${note}`);
  lines.push('', '<details><summary>Review details</summary>', '', ...details, '', '</details>');

  lines.push(
    '',
    `<sub>Model: \`${input.model}\` · ${input.llmCalls} Gemini call(s) · Mention @${input.botHandle} in a review thread to ask a follow-up, or comment \`@${input.botHandle} review\` to re-run a full review.</sub>`,
  );
  lines.push(reviewMarker(input.headSha));
  return truncate(lines.join('\n'), 60_000, `\n…[truncated]\n${reviewMarker(input.headSha)}`);
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export interface PublishParams {
  owner: string;
  repo: string;
  pullNumber: number;
  commitId: string;
  body: string;
  comments: ReviewCommentPayload[];
}

/**
 * Posts one combined review (summary + inline comments). If GitHub rejects the inline anchors (422),
 * retries once with the comments folded into the review body so the review is never lost.
 */
export async function publishReview(
  octokit: InstallationOctokit,
  p: PublishParams,
  logger: Logger,
): Promise<{ reviewId: number; inlinePosted: number; fallback: boolean }> {
  try {
    const { data } = await octokit.rest.pulls.createReview({
      owner: p.owner,
      repo: p.repo,
      pull_number: p.pullNumber,
      commit_id: p.commitId,
      event: 'COMMENT',
      body: p.body,
      comments: p.comments,
    });
    return { reviewId: Number(data.id), inlinePosted: p.comments.length, fallback: false };
  } catch (err) {
    if (errorStatus(err) !== 422 || p.comments.length === 0) throw err;
    logger.warn({ err: errorMessage(err), comments: p.comments.length }, 'GitHub rejected inline comments; folding them into the review body');
    const folded = p.comments
      .map((c) => `<details><summary><code>${c.path}:${c.start_line ? `${c.start_line}-` : ''}${c.line}</code></summary>\n\n${c.body}\n\n</details>`)
      .join('\n');
    const marker = REVIEW_MARKER_RE.exec(p.body)?.[0] ?? '';
    const body = truncate(`${p.body.replace(marker, '')}\n\n### Inline findings\n${folded}\n${marker}`, 65_000);
    const { data } = await octokit.rest.pulls.createReview({
      owner: p.owner,
      repo: p.repo,
      pull_number: p.pullNumber,
      commit_id: p.commitId,
      event: 'COMMENT',
      body,
    });
    return { reviewId: Number(data.id), inlinePosted: 0, fallback: true };
  }
}
