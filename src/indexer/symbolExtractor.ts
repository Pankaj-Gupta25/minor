import { languageForPath } from '../utils/languages.js';
import { leadingComment } from '../utils/text.js';
import { extractWithRegex } from './extractors/generic.js';
import { extractTypeScript } from './extractors/typescript.js';
import type { FileSymbols, SymbolDef } from './types.js';

const TS_PARSABLE = /\.(?:[cm]?[jt]sx?)$/i;

/**
 * Extracts imports, exports, definitions (with line ranges + signatures) and call sites.
 * TS/JS use a real AST; other languages use the regex extractor. Never throws.
 */
export function extractSymbols(path: string, content: string): FileSymbols {
  const language = languageForPath(path);
  try {
    if (TS_PARSABLE.test(path)) return extractTypeScript(path, content, language);
    if (language === 'vue' || language === 'svelte') return extractEmbeddedScript(path, content, language);
    return extractWithRegex(language, content);
  } catch {
    try {
      return extractWithRegex(language, content);
    } catch {
      return { language, imports: [], exports: [], symbols: [], calls: [], docComment: leadingComment(content), parser: 'none' };
    }
  }
}

/** Parses the `<script>` block of a Vue/Svelte SFC with the TS parser, preserving line numbers. */
function extractEmbeddedScript(path: string, content: string, language: string): FileSymbols {
  const match = /<script\b[^>]*>([\s\S]*?)<\/script>/i.exec(content);
  if (!match) return extractWithRegex(language, content);
  const before = content.slice(0, match.index + match[0].indexOf('>') + 1);
  const offset = before.split('\n').length - 1;
  const isTs = /lang=["']ts["']/.test(match[0]);
  const result = extractTypeScript(`${path}.${isTs ? 'ts' : 'js'}`, match[1]!, language);
  const shift = (s: SymbolDef): SymbolDef => ({ ...s, startLine: s.startLine + offset, endLine: s.endLine + offset });
  return {
    ...result,
    symbols: result.symbols.map(shift),
    calls: result.calls.map((c) => ({ ...c, line: c.line + offset })),
  };
}

/** Innermost symbol whose range contains `line` (functions/methods preferred over containers). */
export function enclosingSymbol(symbols: SymbolDef[], line: number): SymbolDef | undefined {
  let best: SymbolDef | undefined;
  for (const s of symbols) {
    if (s.startLine <= line && line <= s.endLine) {
      if (!best || s.endLine - s.startLine < best.endLine - best.startLine) best = s;
    }
  }
  return best;
}
