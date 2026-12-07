import { describe, expect, it } from 'vitest';
import { toFileDiff } from '../src/reviewer/diffParser.js';
import { buildReviewPrompt, parseReviewResult, type ContextBlock } from '../src/reviewer/promptBuilder.js';

describe('parseReviewResult', () => {
  it('normalises enums and drops malformed comments instead of failing', () => {
    const r = parseReviewResult({
      summary: 'ok',
      risk_score: 'high',
      risk_rationale: 'x',
      inline_comments: [
        { path: 'a.ts', line: '12', side: 'RIGHT', severity: 'critical', confidence: '0.9', title: 't', body: 'b', suggestion_code: null },
        { path: 'a.ts', line: -1, body: 'bad line' },
        { line: 3, body: 'no path' },
      ],
    });
    expect(r.risk_score).toBe('High');
    expect(r.inline_comments).toEqual([
      { path: 'a.ts', line: 12, start_line: null, side: 'RIGHT', severity: 'CRITICAL', confidence: 0.9, title: 't', body: 'b', suggestion_code: '' },
    ]);
    expect(r.malformed).toBe(2);
  });
});

describe('buildReviewPrompt', () => {
  const bigPatch = ['@@ -1,1 +1,400 @@', ...Array.from({ length: 400 }, (_, i) => `+const value${i} = compute(${i}); // some padding text here`)].join('\n');
  const files = [
    toFileDiff({ filename: 'src/small.ts', status: 'modified', additions: 1, deletions: 0, patch: '@@ -1,1 +1,2 @@\n a\n+b' }),
    toFileDiff({ filename: 'src/big.ts', status: 'added', additions: 400, deletions: 0, patch: bigPatch }),
  ];
  const blocks: ContextBlock[] = [
    { section: 'related_code', title: 'related', body: 'R'.repeat(200), priority: 60 },
    { section: 'call_graph', title: 'callers of foo', body: 'C'.repeat(200), priority: 0 },
  ];
  const input = {
    pr: { number: 1, title: 'Add thing', body: 'desc', author: 'dev', baseRef: 'main', headRef: 'feat' },
    scope: { mode: 'full' as const, fromSha: 'a'.repeat(40), toSha: 'b'.repeat(40) },
    rulebook: { path: '.codereview.md', content: 'Never log tokens.' },
    files,
    fileSummaries: new Map([['src/small.ts', 'Small helper.']]),
    skippedFiles: ['package-lock.json'],
    blocks,
  };

  it('includes all sections with context ordered call graph before related code', () => {
    const { prompt, stats } = buildReviewPrompt(input, 120_000);
    expect(prompt).toContain('<repository_rules source=".codereview.md">');
    expect(prompt).toContain('- src/small.ts (modified, +1 -0) — Small helper.');
    expect(prompt).toContain('Not reviewed (generated, vendored, lockfile, binary or over limit): package-lock.json');
    expect(prompt.indexOf('callers of foo')).toBeLessThan(prompt.indexOf('<related_code>'));
    expect(prompt.indexOf('<diff>')).toBeGreaterThan(prompt.indexOf('<related_code>'));
    expect(stats.truncatedFiles).toEqual([]);
    expect(stats.contextBlocksIncluded).toBe(2);
  });

  it('truncates large diffs under a tight budget and keeps small files whole', () => {
    const { prompt, stats } = buildReviewPrompt(input, 9_000);
    expect(prompt).toContain('### src/small.ts');
    expect(stats.truncatedFiles.concat(stats.omittedFiles)).toContain('src/big.ts');
    expect(stats.estimatedTokens).toBeLessThan(9_000);
  });
});
