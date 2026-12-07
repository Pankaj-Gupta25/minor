import { Type, type Schema } from '@google/genai';
import { z } from 'zod';
import { REVIEW_OUTPUT_REMINDER, REVIEW_SYSTEM_PROMPT } from '../prompts/reviewPrompt.js';
import { isCodePath } from '../utils/languages.js';
import { estimateTokens, truncateToTokens } from '../utils/text.js';
import { renderFileDiff, type FileDiff } from './diffParser.js';

export const SEVERITIES = ['CRITICAL', 'WARNING', 'NITPICK'] as const;
export type Severity = (typeof SEVERITIES)[number];
export const RISK_SCORES = ['Low', 'Medium', 'High'] as const;
export type RiskScore = (typeof RISK_SCORES)[number];

export interface ReviewFinding {
  path: string;
  line: number;
  start_line: number | null;
  side: 'RIGHT';
  severity: Severity;
  confidence: number;
  title: string;
  body: string;
  suggestion_code: string;
}

export interface ReviewResult {
  summary: string;
  risk_score: RiskScore;
  risk_rationale: string;
  inline_comments: ReviewFinding[];
  /** Comments dropped because they failed schema validation. */
  malformed: number;
}

/** Gemini structured-output schema (OpenAPI subset) for the single review call. */
export const REVIEW_RESPONSE_SCHEMA: Schema = {
  type: Type.OBJECT,
  properties: {
    summary: {
      type: Type.STRING,
      description: 'Markdown walkthrough: overview, "### Walkthrough" table grouped by module, optional "### Key risks".',
    },
    inline_comments: {
      type: Type.ARRAY,
      description: 'Line-anchored findings. Empty array if the PR has no real defects.',
      items: {
        type: Type.OBJECT,
        properties: {
          path: { type: Type.STRING, description: 'File path exactly as in the diff header.' },
          start_line: { type: Type.INTEGER, nullable: true, description: 'First line of a multi-line range, else null.' },
          line: { type: Type.INTEGER, description: 'NEW-file line number shown in the diff left column.' },
          side: { type: Type.STRING, enum: ['RIGHT'], format: 'enum' },
          severity: { type: Type.STRING, enum: [...SEVERITIES], format: 'enum' },
          confidence: { type: Type.NUMBER, minimum: 0, maximum: 1 },
          title: { type: Type.STRING, description: 'At most 10 words naming the defect.' },
          body: { type: Type.STRING, description: 'Problem, concrete failure scenario, fix. Markdown, max ~120 words.' },
          suggestion_code: { type: Type.STRING, description: 'Verbatim replacement lines, or empty string.' },
        },
        required: ['path', 'line', 'side', 'severity', 'confidence', 'title', 'body', 'suggestion_code'],
        propertyOrdering: ['path', 'start_line', 'line', 'side', 'severity', 'confidence', 'title', 'body', 'suggestion_code'],
      },
    },
    risk_score: { type: Type.STRING, enum: [...RISK_SCORES], format: 'enum' },
    risk_rationale: { type: Type.STRING, description: 'One sentence justifying the risk score.' },
  },
  required: ['summary', 'inline_comments', 'risk_score', 'risk_rationale'],
  propertyOrdering: ['summary', 'inline_comments', 'risk_score', 'risk_rationale'],
};

const FindingSchema = z.object({
  path: z.string().trim().min(1),
  line: z.coerce.number().int().positive(),
  start_line: z.coerce.number().int().positive().nullish().transform((v) => v ?? null),
  side: z.string().optional().transform(() => 'RIGHT' as const),
  severity: z.preprocess((v) => (typeof v === 'string' ? v.toUpperCase() : v), z.enum(SEVERITIES)).catch('WARNING'),
  confidence: z.coerce.number().min(0).max(1).catch(0),
  title: z.string().optional().default(''),
  body: z.string().trim().min(1),
  suggestion_code: z.string().nullish().transform((v) => v ?? ''),
});

const ResultSchema = z.object({
  summary: z.string().default(''),
  inline_comments: z.array(z.unknown()).default([]),
  risk_score: z
    .preprocess((v) => (typeof v === 'string' ? v.charAt(0).toUpperCase() + v.slice(1).toLowerCase() : v), z.enum(RISK_SCORES))
    .catch('Medium'),
  risk_rationale: z.string().default(''),
});

/** Validates model output; malformed individual comments are dropped rather than failing the review. */
export function parseReviewResult(raw: unknown): ReviewResult {
  const top = ResultSchema.parse(raw);
  const comments: ReviewFinding[] = [];
  let malformed = 0;
  for (const c of top.inline_comments) {
    const parsed = FindingSchema.safeParse(c);
    if (parsed.success) comments.push(parsed.data);
    else malformed++;
  }
  return { summary: top.summary, risk_score: top.risk_score, risk_rationale: top.risk_rationale, inline_comments: comments, malformed };
}

export interface ContextBlock {
  section: 'call_graph' | 'changed_functions' | 'related_code';
  title: string;
  body: string;
  /** Lower = more important; blocks are admitted in priority order until the budget is spent. */
  priority: number;
}

export interface ReviewPromptInput {
  pr: { number: number; title: string; body: string; author: string; baseRef: string; headRef: string };
  scope: { mode: 'full' | 'incremental'; fromSha: string; toSha: string };
  rulebook: { path: string; content: string } | null;
  files: FileDiff[];
  fileSummaries: Map<string, string>;
  skippedFiles: string[];
  blocks: ContextBlock[];
}

export interface PromptStats {
  estimatedTokens: number;
  diffFiles: number;
  truncatedFiles: string[];
  omittedFiles: string[];
  contextBlocksIncluded: number;
  contextBlocksDropped: number;
}

const SECTION_TAGS: Record<ContextBlock['section'], { tag: string; order: number }> = {
  call_graph: { tag: 'cross_file_context', order: 0 },
  changed_functions: { tag: 'cross_file_context', order: 1 },
  related_code: { tag: 'related_code', order: 2 },
};

/**
 * Assembles the single review prompt under a token budget. The diff gets up to ~60% of the budget
 * (whole files first, then truncated, then omitted); retrieved context fills the remainder by priority.
 */
export function buildReviewPrompt(input: ReviewPromptInput, maxPromptTokens: number): { prompt: string; stats: PromptStats } {
  const budget = maxPromptTokens - estimateTokens(REVIEW_SYSTEM_PROMPT) - 1500;
  const parts: string[] = [];

  const { pr, scope } = input;
  parts.push(
    [
      '<pull_request>',
      `Number: #${pr.number}`,
      `Title: ${pr.title}`,
      `Author: @${pr.author}`,
      `Branches: ${pr.headRef} → ${pr.baseRef}`,
      'Description:',
      truncateToTokens(pr.body?.trim() || '(no description provided)', 2000),
      '</pull_request>',
    ].join('\n'),
  );

  parts.push(
    scope.mode === 'incremental'
      ? `<review_scope>\nINCREMENTAL review: only the commits pushed since the last review (${scope.fromSha.slice(0, 7)}..${scope.toSha.slice(0, 7)}) are shown in <diff>. Earlier changes in this PR were already reviewed; do not re-report them.\n</review_scope>`
      : `<review_scope>\nFULL review of the pull request at ${scope.toSha.slice(0, 7)}.\n</review_scope>`,
  );

  if (input.rulebook) {
    parts.push(`<repository_rules source="${input.rulebook.path}">\n${truncateToTokens(input.rulebook.content, 4000)}\n</repository_rules>`);
  }

  const changedList = input.files.map((f) => {
    const summary = input.fileSummaries.get(f.previousPath ?? f.path) ?? input.fileSummaries.get(f.path);
    return `- ${f.path} (${f.status}, +${f.additions} -${f.deletions})${summary ? ` — ${summary}` : ''}`;
  });
  if (input.skippedFiles.length) {
    changedList.push(`- Not reviewed (generated, vendored, lockfile, binary or over limit): ${input.skippedFiles.slice(0, 30).join(', ')}${input.skippedFiles.length > 30 ? ', …' : ''}`);
  }
  parts.push(`<changed_files>\n${changedList.join('\n')}\n</changed_files>`);

  const fixedTokens = parts.reduce((sum, p) => sum + estimateTokens(p), 0) + estimateTokens(REVIEW_OUTPUT_REMINDER);
  const remaining = Math.max(2000, budget - fixedTokens);
  const diffBudget = Math.floor(remaining * 0.6);

  // ---- diff
  const ordered = [...input.files].sort(
    (a, b) => Number(isCodePath(b.path)) - Number(isCodePath(a.path)) || a.additions + a.deletions - (b.additions + b.deletions),
  );
  const rendered: Array<{ path: string; text: string }> = [];
  const truncatedFiles: string[] = [];
  const omittedFiles: string[] = [];
  let diffUsed = 0;
  for (const f of ordered) {
    const full = renderFileDiff(f);
    const cost = estimateTokens(full.text);
    if (diffUsed + cost <= diffBudget) {
      rendered.push({ path: f.path, text: full.text });
      diffUsed += cost;
      continue;
    }
    const left = diffBudget - diffUsed;
    const lineCount = Math.max(1, full.text.split('\n').length);
    const tokensPerLine = cost / lineCount;
    const maxLines = Math.floor(left / tokensPerLine) - 4;
    if (maxLines >= 30) {
      const partial = renderFileDiff(f, maxLines);
      rendered.push({ path: f.path, text: partial.text });
      diffUsed += estimateTokens(partial.text);
      truncatedFiles.push(f.path);
    } else {
      omittedFiles.push(f.path);
    }
  }
  // Present the diff in path order for readability.
  rendered.sort((a, b) => a.path.localeCompare(b.path));
  let diffText = rendered.map((r) => r.text).join('\n\n');
  if (omittedFiles.length) {
    diffText += `\n\n(Omitted for length — do not comment on these files: ${omittedFiles.join(', ')})`;
  }

  // ---- retrieved context
  let contextBudget = remaining - diffUsed;
  const admitted: ContextBlock[] = [];
  let dropped = 0;
  for (const block of [...input.blocks].sort((a, b) => a.priority - b.priority)) {
    const text = `#### ${block.title}\n${block.body}`;
    const cost = estimateTokens(text);
    if (cost <= contextBudget) {
      admitted.push(block);
      contextBudget -= cost;
    } else {
      dropped++;
    }
  }
  const bySection = new Map<string, ContextBlock[]>();
  for (const b of admitted.sort((x, y) => SECTION_TAGS[x.section].order - SECTION_TAGS[y.section].order || x.priority - y.priority)) {
    const tag = SECTION_TAGS[b.section].tag;
    bySection.set(tag, [...(bySection.get(tag) ?? []), b]);
  }
  for (const [tag, blocks] of bySection) {
    parts.push(`<${tag}>\n${blocks.map((b) => `#### ${b.title}\n${b.body}`).join('\n\n')}\n</${tag}>`);
  }

  parts.push(`<diff>\n${diffText}\n</diff>`);
  parts.push(REVIEW_OUTPUT_REMINDER);

  const prompt = parts.join('\n\n');
  return {
    prompt,
    stats: {
      estimatedTokens: estimateTokens(prompt) + estimateTokens(REVIEW_SYSTEM_PROMPT),
      diffFiles: rendered.length,
      truncatedFiles,
      omittedFiles,
      contextBlocksIncluded: admitted.length,
      contextBlocksDropped: dropped,
    },
  };
}
