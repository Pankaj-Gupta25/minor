import { posix } from 'node:path';

const EXTENSION_LANGUAGE: Record<string, string> = {
  ts: 'typescript',
  tsx: 'typescript',
  mts: 'typescript',
  cts: 'typescript',
  js: 'javascript',
  jsx: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  vue: 'vue',
  svelte: 'svelte',
  py: 'python',
  pyi: 'python',
  go: 'go',
  java: 'java',
  kt: 'kotlin',
  kts: 'kotlin',
  scala: 'scala',
  rb: 'ruby',
  rake: 'ruby',
  rs: 'rust',
  php: 'php',
  cs: 'csharp',
  c: 'c',
  h: 'c',
  cc: 'cpp',
  cpp: 'cpp',
  cxx: 'cpp',
  hpp: 'cpp',
  hh: 'cpp',
  hxx: 'cpp',
  swift: 'swift',
  dart: 'dart',
  ex: 'elixir',
  exs: 'elixir',
  sql: 'sql',
  sh: 'shell',
  bash: 'shell',
  zsh: 'shell',
  ps1: 'powershell',
  proto: 'protobuf',
  graphql: 'graphql',
  gql: 'graphql',
  tf: 'terraform',
  hcl: 'terraform',
  md: 'markdown',
  mdx: 'markdown',
  rst: 'rst',
  txt: 'text',
  json: 'json',
  yaml: 'yaml',
  yml: 'yaml',
  toml: 'toml',
  ini: 'ini',
  xml: 'xml',
  html: 'html',
  css: 'css',
  scss: 'scss',
  less: 'less',
};

const FILENAME_LANGUAGE: Record<string, string> = {
  dockerfile: 'dockerfile',
  makefile: 'makefile',
  gemfile: 'ruby',
  rakefile: 'ruby',
  jenkinsfile: 'groovy',
};

/** Languages that contain executable logic worth summarising with the LLM and parsing for symbols. */
export const CODE_LANGUAGES = new Set([
  'typescript',
  'javascript',
  'vue',
  'svelte',
  'python',
  'go',
  'java',
  'kotlin',
  'scala',
  'ruby',
  'rust',
  'php',
  'csharp',
  'c',
  'cpp',
  'swift',
  'dart',
  'elixir',
  'sql',
  'shell',
  'powershell',
  'terraform',
  'dockerfile',
  'graphql',
  'protobuf',
]);

export function languageForPath(path: string): string {
  const base = posix.basename(path).toLowerCase();
  if (FILENAME_LANGUAGE[base]) return FILENAME_LANGUAGE[base];
  if (base.startsWith('dockerfile')) return 'dockerfile';
  const ext = base.includes('.') ? base.slice(base.lastIndexOf('.') + 1) : '';
  return EXTENSION_LANGUAGE[ext] ?? 'text';
}

export function isCodePath(path: string): boolean {
  return CODE_LANGUAGES.has(languageForPath(path));
}

/** Language hint for markdown code fences. */
export function fenceLanguage(path: string): string {
  const lang = languageForPath(path);
  return lang === 'text' ? '' : lang;
}
