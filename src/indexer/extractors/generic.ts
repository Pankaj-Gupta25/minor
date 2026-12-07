import { collapseWhitespace, leadingComment } from '../../utils/text.js';
import type { CallSite, FileSymbols, SymbolDef, SymbolKind } from '../types.js';

/**
 * Regex + block-matching symbol extractor for languages without a bundled AST parser.
 * Accuracy is "good enough for retrieval": definitions, ranges, imports and call names.
 */

interface DefPattern {
  re: RegExp; // must define a named group `name`; optional `recv` for receiver/owner type
  kind: SymbolKind;
  reject?: RegExp;
}

interface LangSpec {
  defs: DefPattern[];
  imports: RegExp[]; // global+multiline, capture group 1 = module specifier
  block: 'brace' | 'indent' | 'end';
  isExported: (name: string, line: string) => boolean;
  lineComment: string[];
  extraImports?: (content: string) => string[];
  /** Python-style `import a, b` lists. */
  splitImports?: boolean;
}

const KEYWORDS = new Set([
  'if', 'else', 'elif', 'for', 'foreach', 'while', 'do', 'switch', 'case', 'catch', 'try', 'except', 'finally', 'return',
  'function', 'def', 'fn', 'func', 'fun', 'class', 'struct', 'enum', 'interface', 'trait', 'impl', 'type', 'new', 'delete',
  'typeof', 'sizeof', 'alignof', 'decltype', 'instanceof', 'with', 'assert', 'lambda', 'match', 'yield', 'await', 'async',
  'not', 'and', 'or', 'in', 'is', 'raise', 'throw', 'throws', 'import', 'from', 'using', 'unless', 'until', 'when', 'guard',
  'select', 'go', 'defer', 'var', 'let', 'const', 'static', 'public', 'private', 'protected', 'internal', 'super', 'this',
  'self', 'print', 'require', 'include', 'elseif', 'loop', 'where', 'synchronized', 'lock', 'checked', 'unchecked',
  'fixed', 'nameof', 'default', 'begin', 'rescue', 'ensure', 'then', 'echo', 'isset', 'empty', 'unset', 'list', 'array',
  'char', 'int', 'long', 'short', 'float', 'double', 'bool', 'void', 'string', 'auto', 'operator', 'template', 'typename',
]);

/** Tokens that can look like a definition name to the regexes but never are one. */
const NOT_DEFINITIONS = new Set(['if', 'else', 'for', 'foreach', 'while', 'do', 'switch', 'case', 'catch', 'try', 'return', 'new', 'throw', 'function', 'with', 'await', 'yield']);

const JS_LIKE: LangSpec = {
  block: 'brace',
  defs: [
    { re: /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s*(?<name>[A-Za-z_$][\w$]*)\s*\(/, kind: 'function' },
    {
      re: /^\s*(?:export\s+)?(?:const|let|var)\s+(?<name>[A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s+)?(?:function\b|\([^)]*\)\s*(?::[^=]+)?=>|[A-Za-z_$][\w$]*\s*=>)/,
      kind: 'function',
    },
    { re: /^\s*(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+(?<name>[A-Za-z_$][\w$]*)/, kind: 'class' },
  ],
  imports: [
    /\bfrom\s+['"]([^'"]+)['"]/gm,
    /^\s*import\s+['"]([^'"]+)['"]/gm,
    /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/gm,
    /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/gm,
  ],
  isExported: (_n, line) => /^\s*export\b/.test(line),
  lineComment: ['//'],
};

const SPECS: Record<string, LangSpec> = {
  javascript: JS_LIKE,
  typescript: JS_LIKE,
  vue: JS_LIKE,
  svelte: JS_LIKE,
  python: {
    block: 'indent',
    defs: [
      { re: /^\s*(?:async\s+)?def\s+(?<name>[A-Za-z_]\w*)\s*\(/, kind: 'function' },
      { re: /^\s*class\s+(?<name>[A-Za-z_]\w*)/, kind: 'class' },
    ],
    imports: [/^\s*from\s+([.\w]+)\s+import\b/gm, /^\s*import\s+([\w.]+(?:\s*,\s*[\w.]+)*)/gm],
    splitImports: true,
    isExported: (name) => !name.startsWith('_'),
    lineComment: ['#'],
  },
  go: {
    block: 'brace',
    defs: [
      { re: /^func\s+\(\s*\w*\s*\*?\s*(?<recv>[A-Za-z_]\w*)(?:\[[^\]]*\])?\s*\)\s*(?<name>[A-Za-z_]\w*)\s*[[(]/, kind: 'method' },
      { re: /^func\s+(?<name>[A-Za-z_]\w*)\s*[[(]/, kind: 'function' },
      { re: /^type\s+(?<name>[A-Za-z_]\w*)(?:\[[^\]]*\])?\s+struct\b/, kind: 'class' },
      { re: /^type\s+(?<name>[A-Za-z_]\w*)(?:\[[^\]]*\])?\s+interface\b/, kind: 'interface' },
      { re: /^type\s+(?<name>[A-Za-z_]\w*)\s+(?!struct\b|interface\b)\S/, kind: 'type' },
    ],
    imports: [/^import\s+(?:[\w.]+\s+)?"([^"]+)"/gm],
    extraImports: (content) => {
      const out: string[] = [];
      for (const block of content.matchAll(/^import\s*\(([\s\S]*?)^\)/gm)) {
        for (const m of block[1]!.matchAll(/"([^"]+)"/g)) out.push(m[1]!);
      }
      return out;
    },
    isExported: (name) => /^[A-Z]/.test(name),
    lineComment: ['//'],
  },
  java: {
    block: 'brace',
    defs: [
      {
        re: /^\s*(?:@\w+(?:\([^)]*\))?\s+)*(?:(?:public|protected|private|static|final|abstract|sealed|non-sealed|strictfp)\s+)*(?:class|interface|enum|record|@interface)\s+(?<name>[A-Za-z_$][\w$]*)/,
        kind: 'class',
      },
      {
        re: /^\s*(?:(?:public|protected|private|static|final|abstract|synchronized|native|default|strictfp)\s+)*(?:<[^>]+>\s+)?[\w$.]+(?:<[^()]*?>)?(?:\[\])*\s+(?<name>[A-Za-z_$][\w$]*)\s*\(/,
        kind: 'method',
        reject: /^\s*(?:return|new|throw|else|case|package|import)\b|=/,
      },
    ],
    imports: [/^\s*import\s+(?:static\s+)?([\w.]+)\s*;/gm],
    isExported: (_n, line) => !/\bprivate\b/.test(line),
    lineComment: ['//'],
  },
  kotlin: {
    block: 'brace',
    defs: [
      {
        re: /^\s*(?:(?:public|private|protected|internal|abstract|open|sealed|data|enum|annotation|inner|value|final)\s+)*(?:class|interface|object)\s+(?<name>[A-Za-z_]\w*)/,
        kind: 'class',
      },
      {
        re: /^\s*(?:(?:public|private|protected|internal|abstract|open|override|suspend|inline|operator|infix|tailrec|external|final)\s+)*fun\s+(?:<[^>]+>\s*)?(?:[\w.<>?]+\.)?(?<name>[A-Za-z_]\w*)\s*\(/,
        kind: 'function',
      },
    ],
    imports: [/^\s*import\s+([\w.]+)/gm],
    isExported: (_n, line) => !/\b(private|internal)\b/.test(line),
    lineComment: ['//'],
  },
  scala: {
    block: 'brace',
    defs: [
      { re: /^\s*(?:(?:private|protected|final|sealed|abstract|implicit|case|lazy)\s+)*(?:class|object|trait)\s+(?<name>\w+)/, kind: 'class' },
      { re: /^\s*(?:(?:private|protected|final|override|implicit|lazy)(?:\[[^\]]*\])?\s+)*def\s+(?<name>[\w$]+)/, kind: 'function' },
    ],
    imports: [/^\s*import\s+([\w.]+)/gm],
    isExported: (_n, line) => !/\bprivate\b/.test(line),
    lineComment: ['//'],
  },
  swift: {
    block: 'brace',
    defs: [
      { re: /^\s*(?:(?:public|private|fileprivate|internal|open|final)\s+)*(?:class|struct|enum|protocol|extension|actor)\s+(?<name>\w+)/, kind: 'class' },
      { re: /^\s*(?:@\w+\s+)*(?:(?:public|private|fileprivate|internal|open|final|static|class|override|mutating|nonisolated)\s+)*func\s+(?<name>\w+)/, kind: 'function' },
    ],
    imports: [/^\s*import\s+(\w+)/gm],
    isExported: (_n, line) => !/\b(private|fileprivate)\b/.test(line),
    lineComment: ['//'],
  },
  rust: {
    block: 'brace',
    defs: [
      {
        re: /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:default\s+)?(?:const\s+)?(?:async\s+)?(?:unsafe\s+)?(?:extern\s+"[^"]*"\s+)?fn\s+(?<name>\w+)/,
        kind: 'function',
      },
      { re: /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:struct|enum|union)\s+(?<name>\w+)/, kind: 'class' },
      { re: /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:unsafe\s+)?trait\s+(?<name>\w+)/, kind: 'interface' },
      { re: /^\s*(?:unsafe\s+)?impl(?:<[^>]*>)?\s+(?:[\w:<>, ]+\s+for\s+)?(?<name>\w+)/, kind: 'class' },
      { re: /^\s*(?:pub(?:\([^)]*\))?\s+)?mod\s+(?<name>\w+)\s*\{/, kind: 'module' },
    ],
    imports: [/^\s*(?:pub(?:\([^)]*\))?\s+)?use\s+([\w:]+)/gm, /^\s*(?:pub(?:\([^)]*\))?\s+)?mod\s+(\w+)\s*;/gm],
    isExported: (_n, line) => /^\s*pub\b/.test(line),
    lineComment: ['//'],
  },
  php: {
    block: 'brace',
    defs: [
      { re: /^\s*(?:(?:final|abstract|readonly)\s+)*(?:class|interface|trait|enum)\s+(?<name>\w+)/, kind: 'class' },
      { re: /^\s*(?:(?:public|private|protected|static|final|abstract)\s+)*function\s+&?(?<name>\w+)\s*\(/, kind: 'function' },
    ],
    imports: [/^\s*use\s+([\w\\]+)/gm, /\b(?:require|include)(?:_once)?\s*\(?\s*['"]([^'"]+)['"]/gm],
    isExported: (_n, line) => !/\bprivate\b/.test(line),
    lineComment: ['//', '#'],
  },
  csharp: {
    block: 'brace',
    defs: [
      {
        re: /^\s*(?:\[[^\]]*\]\s*)*(?:(?:public|private|protected|internal|static|sealed|abstract|partial|readonly|unsafe|file|ref)\s+)*(?:class|interface|struct|enum|record)\s+(?<name>\w+)/,
        kind: 'class',
      },
      {
        re: /^\s*(?:(?:public|private|protected|internal|static|virtual|override|abstract|async|sealed|extern|unsafe|partial|new|readonly)\s+)+[\w<>[\],.? ]+?\s+(?<name>[A-Za-z_]\w*)\s*(?:<[^>]*>)?\s*\(/,
        kind: 'method',
        reject: /^\s*(?:return|new|throw|else)\b|=/,
      },
    ],
    imports: [/^\s*using\s+(?:static\s+)?([\w.]+)\s*;/gm],
    isExported: (_n, line) => /\b(public|internal|protected)\b/.test(line),
    lineComment: ['//'],
  },
  ruby: {
    block: 'end',
    defs: [
      { re: /^\s*def\s+(?:self\.)?(?<name>[A-Za-z_]\w*[?!=]?)/, kind: 'function' },
      { re: /^\s*(?:class|module)\s+(?<name>[A-Z]\w*(?:::\w+)*)/, kind: 'class' },
    ],
    imports: [/^\s*require\s*\(?\s*['"]([^'"]+)['"]/gm],
    extraImports: (content) => [...content.matchAll(/^\s*require_relative\s*\(?\s*['"]([^'"]+)['"]/gm)].map((m) => `./${m[1]!.replace(/^\.\//, '')}`),
    isExported: (name) => !name.startsWith('_'),
    lineComment: ['#'],
  },
};

const C_LIKE: LangSpec = {
  block: 'brace',
  defs: [
    { re: /^\s*(?:template\s*<[^>]*>\s*)?(?:class|struct)\s+(?<name>[A-Za-z_]\w*)[^;]*$/, kind: 'class' },
    {
      re: /^(?:[A-Za-z_][\w:<>,*&\s]*?[\s*&])(?<name>[A-Za-z_~][\w:~]*)\s*\([^;]*$/,
      kind: 'function',
      reject: /^\s|^(?:return|else|if|while|for|switch|typedef|#)|=|;\s*$/,
    },
  ],
  imports: [/^\s*#\s*include\s*[<"]([^>"]+)[>"]/gm],
  isExported: (_n, line) => !/\bstatic\b/.test(line),
  lineComment: ['//'],
};
SPECS.c = C_LIKE;
SPECS.cpp = C_LIKE;

export function hasRegexSpec(language: string): boolean {
  return language in SPECS;
}

const indentOf = (line: string): number => line.length - line.trimStart().length;

function findBraceEnd(lines: string[], start: number, isDefLine: (i: number) => boolean): number {
  let depth = 0;
  let opened = false;
  let inBlockComment = false;
  const limit = Math.min(lines.length, start + 5000);
  for (let i = start; i < limit; i++) {
    if (!opened && i > start && (isDefLine(i) || i - start > 8)) return start;
    const line = lines[i]!;
    let quote: string | null = null;
    for (let j = 0; j < line.length; j++) {
      const ch = line[j]!;
      const next = line[j + 1];
      if (inBlockComment) {
        if (ch === '*' && next === '/') {
          inBlockComment = false;
          j++;
        }
        continue;
      }
      if (quote) {
        if (ch === '\\') j++;
        else if (ch === quote) quote = null;
        continue;
      }
      if (ch === '/' && next === '/') break;
      if (ch === '/' && next === '*') {
        inBlockComment = true;
        j++;
        continue;
      }
      if (ch === '"' || ch === '`') {
        quote = ch;
        continue;
      }
      if (ch === "'") {
        // Char literal ('x' / '\n'); otherwise an apostrophe or Rust lifetime — ignore.
        if (line[j + 2] === "'") j += 2;
        else if (next === '\\' && line[j + 3] === "'") j += 3;
        continue;
      }
      if (ch === '{') {
        depth++;
        opened = true;
      } else if (ch === '}') {
        depth--;
        if (opened && depth <= 0) return i;
      } else if (ch === ';' && !opened && depth === 0) {
        return i; // declaration without a body (prototype / abstract / interface method)
      }
    }
  }
  return opened ? limit - 1 : start;
}

function findIndentEnd(lines: string[], start: number): number {
  const indent = indentOf(lines[start]!);
  let bodyStart = start;
  for (let i = start; i < Math.min(lines.length, start + 12); i++) {
    if (/:\s*(#.*)?$/.test(lines[i]!)) {
      bodyStart = i;
      break;
    }
  }
  let end = bodyStart;
  for (let i = bodyStart + 1; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.trim() === '') continue;
    if (indentOf(line) <= indent) break;
    end = i;
  }
  return end;
}

function findEndKeyword(lines: string[], start: number): number {
  if (/\bend\s*$/.test(lines[start]!)) return start;
  const indent = indentOf(lines[start]!);
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.trim() === '') continue;
    if (indentOf(line) === indent && /^\s*end\b/.test(line)) return i;
    if (indentOf(line) < indent) return i - 1;
  }
  return lines.length - 1;
}

function stripStringsAndComments(line: string, lineComment: string[]): string {
  let s = line.replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`/g, '""');
  for (const token of lineComment) {
    const idx = s.indexOf(token);
    if (idx >= 0) s = s.slice(0, idx);
  }
  return s;
}

function signatureFrom(lines: string[], start: number, block: LangSpec['block']): string {
  const parts: string[] = [];
  for (let i = start; i < Math.min(lines.length, start + 6); i++) {
    const line = lines[i]!;
    if (block === 'brace') {
      const brace = line.indexOf('{');
      if (brace >= 0) {
        parts.push(line.slice(0, brace));
        break;
      }
      parts.push(line);
      if (/[;)]\s*$/.test(line) && i > start) break;
    } else {
      parts.push(line);
      if (block === 'end' || /:\s*(#.*)?$/.test(line)) break;
    }
  }
  return collapseWhitespace(parts.join(' ')).replace(/:\s*$/, '').slice(0, 240);
}

interface RawDef extends SymbolDef {
  recv?: string;
}

const CONTAINER_KINDS = new Set<SymbolKind>(['class', 'interface', 'module']);

export function extractWithRegex(language: string, content: string): FileSymbols {
  const spec = SPECS[language];
  const docComment = leadingComment(content);
  if (!spec) return { language, imports: [], exports: [], symbols: [], calls: [], docComment, parser: 'none' };

  const lines = content.split('\n');
  const matches: Array<{ line: number; name: string; recv?: string; kind: SymbolKind }> = [];
  for (let i = 0; i < lines.length; i++) {
    const text = lines[i]!;
    if (text.length > 400) continue;
    for (const p of spec.defs) {
      const m = p.re.exec(text);
      let name = m?.groups?.name;
      if (!m || !name || NOT_DEFINITIONS.has(name) || p.reject?.test(text)) continue;
      let recv = m.groups?.recv;
      if (name.includes('::')) {
        const parts = name.split('::');
        name = parts.pop()!;
        recv = parts.join('.') || recv;
      }
      matches.push({ line: i, name, recv, kind: p.kind });
      break;
    }
  }
  const defLines = new Set(matches.map((m) => m.line));

  const defs: RawDef[] = matches.map((m) => {
    const end =
      spec.block === 'brace'
        ? findBraceEnd(lines, m.line, (i) => defLines.has(i))
        : spec.block === 'indent'
          ? findIndentEnd(lines, m.line)
          : findEndKeyword(lines, m.line);
    return {
      name: m.name,
      qualifiedName: m.name,
      kind: m.kind,
      startLine: m.line + 1,
      endLine: Math.max(m.line, end) + 1,
      signature: signatureFrom(lines, m.line, spec.block),
      exported: spec.isExported(m.name, lines[m.line]!),
      recv: m.recv,
    };
  });

  // Qualify names by containment (Class.method, outer.inner) or receiver type (Go / C++).
  const bySize = [...defs].sort((a, b) => a.endLine - a.startLine - (b.endLine - b.startLine));
  for (const d of defs) {
    if (d.recv) {
      d.qualifiedName = `${d.recv}.${d.name}`;
      if (d.kind === 'function') d.kind = 'method';
      continue;
    }
    const chain: RawDef[] = [];
    let child: RawDef = d;
    for (;;) {
      const parent = bySize.find(
        (p) => p !== child && p.startLine <= child.startLine && p.endLine >= child.endLine && p.startLine < child.startLine && p.endLine > p.startLine,
      );
      if (!parent || chain.includes(parent)) break;
      chain.unshift(parent);
      child = parent;
    }
    if (chain.length) {
      d.qualifiedName = [...chain.map((c) => c.name), d.name].join('.');
      if (d.kind === 'function' && CONTAINER_KINDS.has(chain[chain.length - 1]!.kind)) d.kind = 'method';
    }
  }

  // Innermost enclosing definition per line, for attributing call sites.
  const owner: Array<RawDef | undefined> = new Array(lines.length);
  for (const d of [...bySize].reverse()) {
    for (let l = d.startLine; l <= d.endLine; l++) owner[l - 1] = d;
  }

  const calls: CallSite[] = [];
  const seen = new Set<string>();
  const defNameAt = new Map(matches.map((m) => [m.line, m.name]));
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]!;
    if (raw.length > 2000) continue;
    const code = stripStringsAndComments(raw, spec.lineComment);
    for (const m of code.matchAll(/\b([A-Za-z_]\w*[?!]?)\s*\(/g)) {
      const name = m[1]!;
      if (KEYWORDS.has(name) || defNameAt.get(i) === name) continue;
      const caller = owner[i]?.qualifiedName ?? null;
      const key = `${caller}|${name}`;
      if (seen.has(key)) continue;
      seen.add(key);
      calls.push({ caller, callee: name, line: i + 1 });
    }
  }

  const imports = new Set<string>();
  for (const re of spec.imports) {
    for (const m of content.matchAll(re)) {
      const value = m[1]!;
      if (spec.splitImports) for (const part of value.split(',')) imports.add(part.trim());
      else imports.add(value.trim());
    }
  }
  for (const extra of spec.extraImports?.(content) ?? []) imports.add(extra);

  const symbols: SymbolDef[] = defs.map(({ recv: _recv, ...rest }) => rest);
  const exports = symbols.filter((s) => s.exported && (s.qualifiedName === s.name || language === 'go')).map((s) => s.name);

  return {
    language,
    imports: [...imports].filter(Boolean),
    exports: [...new Set(exports)],
    symbols,
    calls,
    docComment,
    parser: 'regex',
  };
}
