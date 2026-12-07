import { createHash } from 'node:crypto';

/** Conservative token estimate for mixed code/prose (Gemini averages ~4 chars/token on prose). */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 3.5);
}

export function truncate(text: string, maxChars: number, marker = '\n… [truncated]'): string {
  if (text.length <= maxChars) return text;
  return text.slice(0, Math.max(0, maxChars - marker.length)) + marker;
}

export function truncateToTokens(text: string, maxTokens: number, marker?: string): string {
  return truncate(text, Math.floor(maxTokens * 3.5), marker);
}

export function collapseWhitespace(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/** Returns a markdown code fence long enough that `content` cannot terminate it early. */
export function fenceFor(content: string): string {
  const runs = content.match(/`{3,}/g) ?? [];
  const longest = runs.reduce((max, run) => Math.max(max, run.length), 0);
  return '`'.repeat(Math.max(3, longest + 1));
}

export function codeBlock(content: string, lang = ''): string {
  const fence = fenceFor(content);
  return `${fence}${lang}\n${content.replace(/\n+$/, '')}\n${fence}`;
}

/** Renders lines [start, end] (1-based, inclusive) prefixed with their line numbers. */
export function numberedLines(content: string | string[], start: number, end: number): string {
  const lines = Array.isArray(content) ? content : content.split('\n');
  const from = Math.max(1, start);
  const to = Math.min(lines.length, end);
  const width = String(to).length;
  const out: string[] = [];
  for (let n = from; n <= to; n++) out.push(`${String(n).padStart(width)}| ${lines[n - 1] ?? ''}`);
  return out.join('\n');
}

/** Git blob object id (same value GitHub reports as a tree entry's `sha`). */
export function gitBlobSha(buf: Buffer): string {
  return createHash('sha1').update(`blob ${buf.length}\0`).update(buf).digest('hex');
}

/** Gemini free-tier daily quotas reset at midnight Pacific time. */
export function pacificDay(date = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Los_Angeles',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date);
}

export function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Pulls a leading file-level comment / docstring (licence headers excluded) for heuristic summaries.
 */
export function leadingComment(content: string, maxChars = 400): string {
  const lines = content.split('\n').slice(0, 40);
  const collected: string[] = [];
  let inBlock = false;
  let blockEnd = '';
  for (const raw of lines) {
    const line = raw.trim();
    if (!inBlock && collected.length === 0 && (line === '' || line.startsWith('#!') || line.startsWith('<?php') || /^['"]use (strict|client|server)['"];?$/.test(line))) continue;
    if (!inBlock) {
      const start = /^(\/\*\*?|"""|''')/.exec(line);
      if (start) {
        inBlock = true;
        blockEnd = start[1] === '"""' || start[1] === "'''" ? start[1] : '*/';
        const rest = line.slice(start[1]!.length);
        const endIdx = rest.indexOf(blockEnd);
        if (endIdx >= 0) {
          collected.push(rest.slice(0, endIdx));
          break;
        }
        collected.push(rest);
        continue;
      }
      const lineComment = /^(\/\/+|#+|--)\s?(.*)$/.exec(line);
      if (lineComment && !line.startsWith('#include') && !line.startsWith('#import') && !line.startsWith('#define')) {
        collected.push(lineComment[2] ?? '');
        continue;
      }
      break;
    }
    const endIdx = line.indexOf(blockEnd);
    if (endIdx >= 0) {
      collected.push(line.slice(0, endIdx));
      break;
    }
    collected.push(line.replace(/^\*\s?/, ''));
  }
  const text = collapseWhitespace(collected.join(' '));
  if (/copyright|licensed under|spdx-license/i.test(text)) return '';
  return truncate(text, maxChars, '…');
}
