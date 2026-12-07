import { describe, expect, it } from 'vitest';
import { addedLines, buildCommentIndex, parsePatch, renderFileDiff, toFileDiff, touchedLines } from '../src/reviewer/diffParser.js';

const PATCH = [
  '@@ -10,6 +10,7 @@ export function charge(user, amount) {',
  '   const account = load(user);',
  '-  if (amount > 0) {',
  '+  if (amount >= 0) {',
  '+    audit(user, amount);',
  '     account.balance -= amount;',
  '   }',
  '   return account;',
  '@@ -40,3 +41,2 @@ function other() {',
  '   a();',
  '-  b();',
  '   c();',
].join('\n');

describe('diffParser', () => {
  it('parses hunks with correct old/new line numbers', () => {
    const hunks = parsePatch(PATCH);
    expect(hunks).toHaveLength(2);
    expect(hunks[0]!.newStart).toBe(10);
    const added = hunks[0]!.lines.filter((l) => l.type === 'add').map((l) => l.newLine);
    expect(added).toEqual([11, 12]);
    const removed = hunks[0]!.lines.find((l) => l.type === 'del')!;
    expect(removed.oldLine).toBe(11);
    expect(removed.newLine).toBeNull();
    expect(hunks[1]!.lines.map((l) => l.newLine)).toEqual([41, null, 42]);
  });

  it('builds the commentable RIGHT-side index per hunk', () => {
    const file = toFileDiff({ filename: 'src/pay.ts', status: 'modified', additions: 2, deletions: 2, patch: PATCH });
    const idx = buildCommentIndex([file]).get('src/pay.ts')!;
    expect([...idx.lines].sort((a, b) => a - b)).toEqual([10, 11, 12, 13, 14, 15, 41, 42]);
    expect(idx.hunkRanges).toEqual([
      [10, 15],
      [41, 42],
    ]);
    expect(idx.text.get(12)).toBe('    audit(user, amount);');
  });

  it('maps pure deletions to the nearest new-side line', () => {
    const file = toFileDiff({ filename: 'a.ts', status: 'modified', additions: 2, deletions: 2, patch: PATCH });
    expect(addedLines(file)).toEqual([11, 12]);
    expect(touchedLines(file)).toEqual([10, 11, 12, 41]);
  });

  it('renders new-file line numbers and truncates', () => {
    const file = toFileDiff({ filename: 'src/pay.ts', status: 'modified', additions: 2, deletions: 2, patch: PATCH });
    const { text } = renderFileDiff(file);
    expect(text).toContain('### src/pay.ts (modified, +2 -2)');
    expect(text).toContain('    11 +   if (amount >= 0) {');
    expect(text).toMatch(/^\s+-\s+ if \(amount > 0\) \{$/m);
    const partial = renderFileDiff(file, 3);
    expect(partial.truncated).toBe(true);
    expect(partial.text).toContain('diff truncated');
  });

  it('flags missing patches and deleted files', () => {
    const binary = toFileDiff({ filename: 'logo.png', status: 'modified', additions: 0, deletions: 0 });
    expect(binary.patchMissing).toBe(false);
    const huge = toFileDiff({ filename: 'big.sql', status: 'modified', additions: 9000, deletions: 1 });
    expect(huge.patchMissing).toBe(true);
    const removed = toFileDiff({ filename: 'old.ts', status: 'removed', additions: 0, deletions: 30 });
    expect(renderFileDiff(removed).text).toContain('(file deleted)');
    expect(buildCommentIndex([removed]).has('old.ts')).toBe(false);
  });
});
