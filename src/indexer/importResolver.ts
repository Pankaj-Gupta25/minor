import { posix } from 'node:path';

/** Lookup structure over all indexed repo paths for resolving import specifiers to files. */
export class PathIndex {
  readonly paths: Set<string>;
  private readonly bySuffix = new Map<string, string[]>();
  private readonly byDir = new Map<string, string[]>();

  constructor(paths: Iterable<string>) {
    this.paths = new Set(paths);
    for (const p of this.paths) {
      const segs = p.split('/');
      for (let k = 1; k <= Math.min(5, segs.length); k++) {
        const suffix = segs.slice(-k).join('/');
        const list = this.bySuffix.get(suffix);
        if (list) list.push(p);
        else this.bySuffix.set(suffix, [p]);
      }
      const dir = posix.dirname(p);
      const files = this.byDir.get(dir);
      if (files) files.push(p);
      else this.byDir.set(dir, [p]);
    }
  }

  has(path: string): boolean {
    return this.paths.has(path);
  }

  /** Paths ending with `suffix` (segment-aligned). */
  withSuffix(suffix: string): string[] {
    return this.bySuffix.get(suffix) ?? [];
  }

  filesInDir(dir: string): string[] {
    return this.byDir.get(dir) ?? [];
  }

  /** Directories whose path ends with `suffix` (segment-aligned). */
  dirsWithSuffix(suffix: string): string[] {
    const out: string[] = [];
    for (const dir of this.byDir.keys()) {
      if (dir === suffix || dir.endsWith(`/${suffix}`)) out.push(dir);
    }
    return out;
  }
}

const JS_EXTS = ['.ts', '.tsx', '.mts', '.cts', '.d.ts', '.js', '.jsx', '.mjs', '.cjs', '.vue', '.svelte', '.json'];
const MAX_AMBIGUITY = 3;

function firstExisting(idx: PathIndex, candidates: string[]): string[] {
  for (const c of candidates) if (idx.has(c)) return [c];
  return [];
}

function unique(idx: PathIndex, suffix: string): string[] {
  const hits = idx.withSuffix(suffix);
  return hits.length > 0 && hits.length <= MAX_AMBIGUITY ? hits : [];
}

function resolveJs(from: string, spec: string, idx: PathIndex): string[] {
  const bases: string[] = [];
  if (spec.startsWith('.')) bases.push(posix.normalize(posix.join(posix.dirname(from), spec)));
  else if (spec.startsWith('@/') || spec.startsWith('~/')) bases.push(`src/${spec.slice(2)}`, spec.slice(2));
  else if (spec.startsWith('/')) bases.push(spec.slice(1));
  else if (spec.startsWith('src/')) bases.push(spec);
  else return []; // bare package specifier (npm dependency)

  for (const base of bases) {
    const stripped = base.replace(/\.(?:[cm]?js|jsx)$/, '');
    const candidates = [
      base,
      ...JS_EXTS.map((ext) => stripped + ext),
      ...JS_EXTS.map((ext) => `${base}/index${ext}`),
    ];
    const hit = firstExisting(idx, candidates);
    if (hit.length) return hit;
  }
  return [];
}

function resolvePython(from: string, spec: string, idx: PathIndex): string[] {
  if (spec.startsWith('.')) {
    const dots = /^\.+/.exec(spec)![0].length;
    let dir = posix.dirname(from);
    for (let i = 1; i < dots; i++) dir = posix.dirname(dir);
    const rest = spec.slice(dots).replace(/\./g, '/');
    const base = rest ? posix.join(dir, rest) : dir;
    return firstExisting(idx, [`${base}.py`, `${base}/__init__.py`, `${base}.pyi`]);
  }
  const rel = spec.replace(/\./g, '/');
  const direct = firstExisting(idx, [`${rel}.py`, `${rel}/__init__.py`, `src/${rel}.py`, `src/${rel}/__init__.py`]);
  if (direct.length) return direct;
  const viaSuffix = unique(idx, `${rel}.py`);
  return viaSuffix.length ? viaSuffix : unique(idx, `${rel}/__init__.py`);
}

function resolveGo(spec: string, idx: PathIndex): string[] {
  const segs = spec.split('/');
  if (!segs[0]?.includes('.')) return []; // standard library
  for (let k = Math.min(segs.length - 1, 4); k >= 1; k--) {
    const dirs = idx.dirsWithSuffix(segs.slice(-k).join('/'));
    if (dirs.length === 1) {
      return idx
        .filesInDir(dirs[0]!)
        .filter((p) => p.endsWith('.go') && !p.endsWith('_test.go'))
        .slice(0, 30);
    }
    if (dirs.length > 1) break;
  }
  return [];
}

function resolveDotted(spec: string, idx: PathIndex, exts: string[]): string[] {
  if (spec.endsWith('.*')) return [];
  const segs = spec.split('.');
  // `com.acme.Foo` or static import `com.acme.Foo.bar`
  for (const drop of [0, 1]) {
    const parts = segs.slice(0, segs.length - drop);
    if (parts.length === 0) break;
    for (const ext of exts) {
      const hit = unique(idx, `${parts.slice(-4).join('/')}${ext}`);
      if (hit.length) return hit;
    }
  }
  return [];
}

function resolveRust(from: string, spec: string, idx: PathIndex): string[] {
  let segs = spec.split('::').filter(Boolean);
  if (['std', 'core', 'alloc'].includes(segs[0] ?? '')) return [];
  let baseDir: string | null = null;
  if (segs[0] === 'crate') segs = segs.slice(1);
  else if (segs[0] === 'self') {
    baseDir = posix.dirname(from);
    segs = segs.slice(1);
  } else if (segs[0] === 'super') {
    baseDir = posix.dirname(posix.dirname(from));
    segs = segs.slice(1);
  } else if (segs.length === 1) {
    // `mod foo;` declaration relative to the current file.
    baseDir = posix.dirname(from);
  }
  for (let k = segs.length; k >= 1; k--) {
    const rel = segs.slice(0, k).join('/');
    if (baseDir !== null) {
      const hit = firstExisting(idx, [posix.join(baseDir, `${rel}.rs`), posix.join(baseDir, rel, 'mod.rs')]);
      if (hit.length) return hit;
    } else {
      const hit = unique(idx, `${rel}.rs`);
      if (hit.length) return hit;
      const mod = unique(idx, `${rel}/mod.rs`);
      if (mod.length) return mod;
    }
  }
  return [];
}

function resolveRuby(from: string, spec: string, idx: PathIndex): string[] {
  const withExt = spec.endsWith('.rb') ? spec : `${spec}.rb`;
  if (spec.startsWith('.')) return firstExisting(idx, [posix.normalize(posix.join(posix.dirname(from), withExt))]);
  const direct = firstExisting(idx, [`lib/${withExt}`, withExt]);
  return direct.length ? direct : unique(idx, withExt);
}

function resolveC(from: string, spec: string, idx: PathIndex): string[] {
  const local = posix.normalize(posix.join(posix.dirname(from), spec));
  if (idx.has(local)) return [local];
  return unique(idx, spec);
}

function resolvePhp(from: string, spec: string, idx: PathIndex): string[] {
  if (spec.includes('/') || spec.endsWith('.php')) {
    const local = posix.normalize(posix.join(posix.dirname(from), spec));
    return idx.has(local) ? [local] : unique(idx, spec.replace(/^\.?\//, ''));
  }
  const segs = spec.split('\\').filter(Boolean);
  for (const k of [3, 2]) {
    if (segs.length < k) continue;
    const hit = unique(idx, `${segs.slice(-k).join('/')}.php`);
    if (hit.length) return hit;
  }
  return [];
}

/** Resolves an import specifier found in `from` to repository file paths (empty if external/unknown). */
export function resolveImport(from: string, spec: string, language: string, idx: PathIndex): string[] {
  if (!spec) return [];
  switch (language) {
    case 'typescript':
    case 'javascript':
    case 'vue':
    case 'svelte':
      return resolveJs(from, spec, idx);
    case 'python':
      return resolvePython(from, spec, idx);
    case 'go':
      return resolveGo(spec, idx);
    case 'java':
      return resolveDotted(spec, idx, ['.java']);
    case 'kotlin':
      return resolveDotted(spec, idx, ['.kt', '.java']);
    case 'scala':
      return resolveDotted(spec, idx, ['.scala', '.java']);
    case 'rust':
      return resolveRust(from, spec, idx);
    case 'ruby':
      return resolveRuby(from, spec, idx);
    case 'c':
    case 'cpp':
      return resolveC(from, spec, idx);
    case 'php':
      return resolvePhp(from, spec, idx);
    default:
      return [];
  }
}
