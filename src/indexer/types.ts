export type SymbolKind = 'function' | 'method' | 'class' | 'interface' | 'type' | 'enum' | 'variable' | 'module';

export interface SymbolDef {
  name: string;
  /** Dotted path including enclosing classes/functions, e.g. `UserService.create`. */
  qualifiedName: string;
  kind: SymbolKind;
  startLine: number;
  endLine: number;
  signature: string;
  exported: boolean;
}

export interface CallSite {
  /** Qualified name of the enclosing symbol, or null at module scope. */
  caller: string | null;
  /** Bare name of the called function/method/constructor. */
  callee: string;
  line: number;
}

export interface FileSymbols {
  language: string;
  imports: string[];
  exports: string[];
  symbols: SymbolDef[];
  calls: CallSite[];
  docComment: string;
  /** Which extractor produced this result. */
  parser: 'typescript-ast' | 'regex' | 'none';
}

export interface RepoFileEntry {
  path: string;
  /** Git blob sha — used to detect changed files for incremental indexing. */
  sha: string;
  size: number;
}
