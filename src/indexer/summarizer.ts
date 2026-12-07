import { z } from 'zod';
import { QuotaExhaustedError, type GeminiClient } from '../llm/gemini.js';
import type { Logger } from '../logger.js';
import { errorMessage } from '../utils/async.js';
import { CODE_LANGUAGES } from '../utils/languages.js';
import { collapseWhitespace, estimateTokens, truncate } from '../utils/text.js';
import { buildSummarizePrompt, SUMMARIZE_RESPONSE_SCHEMA, SUMMARIZE_SYSTEM_PROMPT } from '../prompts/summarizePrompt.js';
import type { FileSymbols } from './types.js';

export interface SummaryInput {
  path: string;
  language: string;
  content: string;
  symbols: FileSymbols;
}

export interface FileSummary {
  summary: string;
  source: 'llm' | 'heuristic';
}

export interface SummarizerOptions {
  enabled: boolean;
  batchFiles: number;
  batchTokens: number;
}

const SummaryResponse = z.object({
  files: z.array(z.object({ path: z.string(), summary: z.string() })),
});

/** Deterministic fallback summary built from the symbol outline and leading doc comment. */
export function heuristicSummary(input: SummaryInput): string {
  const { symbols } = input;
  const parts: string[] = [];
  if (symbols.docComment) parts.push(symbols.docComment);
  const defs = symbols.symbols.filter((s) => s.kind !== 'variable' && s.qualifiedName === s.name).slice(0, 12);
  if (defs.length) parts.push(`Defines ${defs.map((s) => `${s.kind} ${s.name}`).join(', ')}.`);
  if (symbols.exports.length) parts.push(`Exports ${symbols.exports.slice(0, 12).join(', ')}.`);
  const imports = symbols.imports.slice(0, 8);
  if (imports.length) parts.push(`Imports ${imports.join(', ')}.`);
  if (parts.length === 0) {
    const firstLines = input.content.split('\n').filter((l) => l.trim()).slice(0, 3).join(' ');
    parts.push(`${input.language} file. ${firstLines}`);
  }
  return truncate(collapseWhitespace(parts.join(' ')), 600, '…');
}

export function outlineOf(symbols: FileSymbols, max = 40): string {
  return symbols.symbols
    .filter((s) => s.kind !== 'variable')
    .slice(0, max)
    .map((s) => `L${s.startLine}-${s.endLine} ${s.kind} ${s.qualifiedName}: ${s.signature}`)
    .join('\n');
}

/**
 * Batch-summarises many files per request with the fast model (one call per ~20 files),
 * degrading to heuristic summaries when disabled, out of quota, or on repeated failures.
 */
export class Summarizer {
  constructor(
    private readonly gemini: GeminiClient,
    private readonly opts: SummarizerOptions,
    private readonly logger: Logger,
  ) {}

  async summarize(inputs: SummaryInput[], maxLlmFiles: number): Promise<Map<string, FileSummary>> {
    const out = new Map<string, FileSummary>();
    for (const input of inputs) out.set(input.path, { summary: heuristicSummary(input), source: 'heuristic' });
    if (!this.opts.enabled || maxLlmFiles <= 0) return out;

    const eligible = inputs.filter((i) => CODE_LANGUAGES.has(i.language)).slice(0, maxLlmFiles);
    const perFileChars = Math.max(1500, Math.min(12_000, Math.floor((this.opts.batchTokens * 3.5) / this.opts.batchFiles)));
    const batches: SummaryInput[][] = [];
    let current: SummaryInput[] = [];
    let currentTokens = 0;
    for (const input of eligible) {
      const cost = estimateTokens(truncate(input.content, perFileChars)) + 200;
      if (current.length && (current.length >= this.opts.batchFiles || currentTokens + cost > this.opts.batchTokens)) {
        batches.push(current);
        current = [];
        currentTokens = 0;
      }
      current.push(input);
      currentTokens += cost;
    }
    if (current.length) batches.push(current);

    let consecutiveFailures = 0;
    for (const [i, batch] of batches.entries()) {
      try {
        const prompt = buildSummarizePrompt(
          batch.map((f) => ({
            path: f.path,
            language: f.language,
            outline: outlineOf(f.symbols),
            excerpt: truncate(f.content, perFileChars, '\n… [file truncated]'),
          })),
        );
        const { data } = await this.gemini.generateJson({
          role: 'index',
          systemInstruction: SUMMARIZE_SYSTEM_PROMPT,
          prompt,
          responseSchema: SUMMARIZE_RESPONSE_SCHEMA,
          parse: (raw) => SummaryResponse.parse(raw),
          maxOutputTokens: Math.min(16_384, 250 * batch.length + 2048),
          temperature: 0.1,
        });
        const wanted = new Set(batch.map((b) => b.path));
        for (const entry of data.files) {
          const summary = collapseWhitespace(entry.summary);
          if (wanted.has(entry.path) && summary.length > 10) out.set(entry.path, { summary: truncate(summary, 600, '…'), source: 'llm' });
        }
        consecutiveFailures = 0;
        this.logger.debug({ batch: i + 1, of: batches.length, files: batch.length }, 'Summarised batch');
      } catch (err) {
        if (err instanceof QuotaExhaustedError) {
          this.logger.warn({ remainingBatches: batches.length - i }, 'Summary model quota exhausted; using heuristic summaries for the rest');
          break;
        }
        consecutiveFailures++;
        this.logger.warn({ err: errorMessage(err), batch: i + 1 }, 'Summary batch failed; using heuristic summaries for it');
        if (consecutiveFailures >= 3) {
          this.logger.warn('Three consecutive summary failures; skipping LLM summaries for this run');
          break;
        }
      }
    }
    return out;
  }
}
