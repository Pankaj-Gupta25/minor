import { describe, expect, it } from 'vitest';
import { buildCommentIndex, toFileDiff } from '../src/reviewer/diffParser.js';
import type { ReviewFinding } from '../src/reviewer/promptBuilder.js';
import { fingerprintFromBody, formatInlineBody, renderReviewBody, REVIEW_MARKER_RE, selectComments } from '../src/reviewer/publisher.js';

const index = buildCommentIndex([
  toFileDiff({
    filename: 'src/a.ts',
    status: 'modified',
    additions: 3,
    deletions: 0,
    patch: ['@@ -1,2 +1,5 @@', ' const x = 1;', '+const y = 2;', '+const z = y * 2;', '+export { z };', ' export { x };', '@@ -20,2 +23,2 @@', ' a();', ' b();'].join('\n'),
  }),
]);

const finding = (over: Partial<ReviewFinding>): ReviewFinding => ({
  path: 'src/a.ts',
  line: 2,
  start_line: null,
  side: 'RIGHT',
  severity: 'WARNING',
  confidence: 0.9,
  title: 'Something is wrong',
  body: 'Explain the bug.',
  suggestion_code: '',
  ...over,
});

describe('selectComments', () => {
  it('drops low-confidence findings and orders by severity then confidence', () => {
    const r = selectComments(
      [
        finding({ line: 2, confidence: 0.5, title: 'weak' }),
        finding({ line: 3, severity: 'NITPICK', confidence: 0.99, title: 'nit' }),
        finding({ line: 4, severity: 'CRITICAL', confidence: 0.8, title: 'crit' }),
      ],
      index,
      { minConfidence: 0.75, maxInline: 10 },
    );
    expect(r.filtered.lowConfidence).toBe(1);
    expect(r.inline.map((i) => i.finding.title)).toEqual(['crit', 'nit']);
  });

  it('moves findings on lines outside the diff into the body bucket', () => {
    const r = selectComments([finding({ line: 99 }), finding({ path: 'src/other.ts' })], index, { minConfidence: 0.75, maxInline: 10 });
    expect(r.inline).toHaveLength(0);
    expect(r.outOfDiff).toHaveLength(2);
  });

  it('accepts multi-line ranges within a hunk and degrades suggestions on invalid ranges', () => {
    const ok = selectComments([finding({ start_line: 2, line: 3, suggestion_code: 'const y = 3;\nconst z = y * 3;' })], index, { minConfidence: 0.75, maxInline: 10 });
    expect(ok.inline[0]!.comment).toMatchObject({ start_line: 2, line: 3, start_side: 'RIGHT' });
    expect(ok.inline[0]!.comment.body).toContain('```suggestion\nconst y = 3;\nconst z = y * 3;\n```');

    // Range crosses hunks (5 → 23): must not become a one-click suggestion on a single line.
    const bad = selectComments([finding({ start_line: 5, line: 23, suggestion_code: 'x();' })], index, { minConfidence: 0.75, maxInline: 10 });
    expect(bad.inline[0]!.comment.start_line).toBeUndefined();
    expect(bad.inline[0]!.comment.body).not.toContain('```suggestion');
    expect(bad.inline[0]!.comment.body).toContain('apply manually');
  });

  it('strips accidental fences, drops no-op suggestions and de-duplicates against existing comments', () => {
    const fenced = selectComments([finding({ suggestion_code: '```ts\nconst y = 3;\n```' })], index, { minConfidence: 0.75, maxInline: 10 });
    expect(fenced.inline[0]!.comment.body).toContain('```suggestion\nconst y = 3;\n```');

    const noop = selectComments([finding({ suggestion_code: 'const y = 2;' })], index, { minConfidence: 0.75, maxInline: 10 });
    expect(noop.inline[0]!.comment.body).not.toContain('suggestion');

    const existingBody = formatInlineBody(finding({}), { suggestion: '', asSuggestion: true });
    const dup = selectComments([finding({})], index, {
      minConfidence: 0.75,
      maxInline: 10,
      existingFingerprints: new Set([fingerprintFromBody('src/a.ts', 2, existingBody)]),
    });
    expect(dup.filtered.duplicates).toBe(1);
    expect(dup.inline).toHaveLength(0);
  });

  it('uses a longer fence when the suggestion itself contains backticks', () => {
    const body = formatInlineBody(finding({}), { suggestion: 'const md = "```";', asSuggestion: true });
    expect(body).toContain('````suggestion\nconst md = "```";\n````');
  });

  it('caps inline comments and keeps overflow in the body', () => {
    const many = [2, 3, 4, 5].map((line) => finding({ line, title: `t${line}` }));
    const r = selectComments(many, index, { minConfidence: 0.75, maxInline: 2 });
    expect(r.inline).toHaveLength(2);
    expect(r.filtered.overLimit).toBe(2);
    expect(r.outOfDiff).toHaveLength(2);
  });
});

describe('renderReviewBody', () => {
  it('includes risk, summary, findings and a recoverable SHA marker', () => {
    const sha = 'a'.repeat(40);
    const selected = selectComments([finding({ severity: 'CRITICAL' }), finding({ line: 99 })], index, { minConfidence: 0.75, maxInline: 10 });
    const body = renderReviewBody({
      result: { summary: '### Walkthrough\n| Module | Changes |', risk_score: 'High', risk_rationale: 'Touches billing.', inline_comments: [], malformed: 0 },
      selected,
      headSha: sha,
      scope: { mode: 'incremental', fromSha: 'b'.repeat(40), toSha: sha },
      stats: { filesReviewed: 1, filesSkipped: 0, truncatedFiles: [], omittedFiles: [], callers: 2, callees: 1, brokenReferences: 0, related: 3, rulebook: '.codereview.md', notes: [] },
      model: 'gemini-test',
      llmCalls: 2,
      botHandle: 'reviewer',
    });
    expect(body).toContain('**Risk:** 🔴 High — Touches billing.');
    expect(body).toContain('1 critical · 1 warning');
    expect(body).toContain('Additional findings');
    expect(body).toContain('Incremental: `bbbbbbb..aaaaaaa`');
    expect(REVIEW_MARKER_RE.exec(body)?.[1]).toBe(sha);
  });
});

describe('path normalisation', () => {
  it('keeps real paths that start with a/ and strips diff prefixes otherwise', () => {
    const idx = buildCommentIndex([
      toFileDiff({ filename: 'a/handler.ts', status: 'modified', additions: 1, deletions: 0, patch: '@@ -1,1 +1,2 @@\n x\n+y' }),
      toFileDiff({ filename: 'src/b.ts', status: 'modified', additions: 1, deletions: 0, patch: '@@ -1,1 +1,2 @@\n x\n+y' }),
    ]);
    const r = selectComments(
      [finding({ path: 'a/handler.ts', line: 2, title: 'one' }), finding({ path: 'b/src/b.ts', line: 2, title: 'two' })],
      idx,
      { minConfidence: 0.75, maxInline: 10 },
    );
    expect(r.inline.map((i) => i.comment.path)).toEqual(['a/handler.ts', 'src/b.ts']);
  });
});
