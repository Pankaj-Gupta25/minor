import ignore from 'ignore';
import { posix } from 'node:path';

type Ignore = ReturnType<typeof ignore>;

/** Paths never worth indexing or reviewing: dependencies, build output, lockfiles, generated code. */
export const DEFAULT_IGNORES = [
  '.git/',
  'node_modules/',
  'bower_components/',
  'jspm_packages/',
  'vendor/',
  'third_party/',
  'dist/',
  'build/',
  'out/',
  'target/',
  '.next/',
  '.nuxt/',
  '.svelte-kit/',
  '.turbo/',
  '.cache/',
  'coverage/',
  '__pycache__/',
  '.venv/',
  'venv/',
  '.tox/',
  '.mypy_cache/',
  '.pytest_cache/',
  '.gradle/',
  '.idea/',
  '.vscode/',
  '*.min.js',
  '*.min.css',
  '*.map',
  '*.lock',
  'package-lock.json',
  'npm-shrinkwrap.json',
  'yarn.lock',
  'pnpm-lock.yaml',
  'bun.lockb',
  'Cargo.lock',
  'poetry.lock',
  'Pipfile.lock',
  'composer.lock',
  'Gemfile.lock',
  'go.sum',
  'flake.lock',
  'packages.lock.json',
  '*.snap',
  '*.pb.go',
  '*_pb2.py',
  '*_pb2_grpc.py',
  '*.generated.*',
  '*_generated.*',
  '*.g.dart',
  '*.freezed.dart',
  '*.designer.cs',
  // Repo metadata (noise) and files that commonly hold secrets — never send these to the LLM.
  '.gitignore',
  '.gitattributes',
  '.codereviewignore',
  '.editorconfig',
  '.env',
  '.env.*',
  '!.env.example',
  '.npmrc',
  '.pypirc',
  '.netrc',
  '*.pem',
  '*.key',
  'id_rsa*',
  'id_ed25519*',
];

export const BINARY_EXTENSIONS = new Set([
  'png', 'jpg', 'jpeg', 'gif', 'webp', 'ico', 'bmp', 'tif', 'tiff', 'svg', 'avif', 'heic', 'psd', 'ai', 'sketch', 'fig',
  'pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'key', 'numbers', 'pages',
  'zip', 'gz', 'tgz', 'bz2', 'xz', '7z', 'rar', 'tar', 'zst', 'jar', 'war', 'ear', 'apk', 'aab', 'ipa', 'dmg', 'iso',
  'exe', 'dll', 'so', 'dylib', 'a', 'o', 'obj', 'lib', 'bin', 'class', 'pyc', 'pyo', 'wasm', 'node',
  'woff', 'woff2', 'ttf', 'otf', 'eot',
  'mp3', 'mp4', 'm4a', 'mov', 'avi', 'mkv', 'webm', 'wav', 'flac', 'ogg', 'aac',
  'db', 'sqlite', 'sqlite3', 'mdb', 'parquet', 'avro', 'orc', 'feather', 'arrow',
  'pkl', 'pickle', 'pt', 'pth', 'onnx', 'h5', 'hdf5', 'npy', 'npz', 'ckpt', 'safetensors', 'tflite', 'mlmodel',
  'keystore', 'jks', 'p12', 'pfx', 'der', 'crt', 'cer', 'pem',
]);

/** Text formats that are data rather than code; large and low-signal for review context. */
export const DATA_EXTENSIONS = new Set(['csv', 'tsv', 'jsonl', 'ndjson', 'log', 'dat', 'xsd', 'wsdl']);

function extensionOf(path: string): string {
  const base = posix.basename(path).toLowerCase();
  const dot = base.lastIndexOf('.');
  return dot >= 0 ? base.slice(dot + 1) : '';
}

export function isBinaryOrDataPath(path: string): boolean {
  const ext = extensionOf(path);
  return BINARY_EXTENSIONS.has(ext) || DATA_EXTENSIONS.has(ext);
}

/** Git's own heuristic: a NUL byte in the first 8000 bytes means binary. */
export function isBinaryContent(buf: Buffer): boolean {
  return buf.subarray(0, 8000).includes(0);
}

/**
 * Combines default ignores, every `.gitignore` in the tree (scoped to its directory, like git does)
 * and an optional root `.codereviewignore` for repo-specific exclusions.
 */
export class IgnoreMatcher {
  private readonly base: Ignore = ignore().add(DEFAULT_IGNORES);
  private readonly scoped: Array<{ dir: string; ig: Ignore }> = [];

  /** `dir` is the directory containing the .gitignore ('' for repo root). */
  addGitignore(dir: string, content: string): this {
    if (dir === '') this.base.add(content);
    else this.scoped.push({ dir: dir.replace(/\/$/, ''), ig: ignore().add(content) });
    return this;
  }

  addPatterns(content: string): this {
    this.base.add(content);
    return this;
  }

  ignores(path: string): boolean {
    const rel = path.replace(/^\.?\//, '');
    if (!rel) return false;
    try {
      if (this.base.ignores(rel)) return true;
      for (const { dir, ig } of this.scoped) {
        if (rel.startsWith(`${dir}/`) && ig.ignores(rel.slice(dir.length + 1))) return true;
      }
    } catch {
      return false; // `ignore` throws on paths it considers invalid (e.g. absolute); keep the file
    }
    return false;
  }

  /** True if the file should be skipped for indexing/review purposes. */
  shouldSkip(path: string): boolean {
    return isBinaryOrDataPath(path) || this.ignores(path);
  }
}
