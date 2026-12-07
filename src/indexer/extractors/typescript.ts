import ts from 'typescript';
import { collapseWhitespace, leadingComment } from '../../utils/text.js';
import type { CallSite, FileSymbols, SymbolDef, SymbolKind } from '../types.js';

const MAX_SIGNATURE = 240;

function scriptKindFor(path: string): ts.ScriptKind {
  if (/\.tsx$/i.test(path)) return ts.ScriptKind.TSX;
  if (/\.jsx$/i.test(path)) return ts.ScriptKind.JSX;
  if (/\.[cm]?js$/i.test(path)) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

/**
 * Full AST extraction for TypeScript/JavaScript using the TypeScript compiler's parser
 * (syntax only — no type checking, so it is fast and works on any single file).
 */
export function extractTypeScript(path: string, content: string, language: string): FileSymbols {
  const sf = ts.createSourceFile(path, content, ts.ScriptTarget.Latest, true, scriptKindFor(path));
  const symbols: SymbolDef[] = [];
  const calls: CallSite[] = [];
  const seenCalls = new Set<string>();
  const imports = new Set<string>();
  const exports = new Set<string>();
  const scope: string[] = [];

  const lineAt = (pos: number) => sf.getLineAndCharacterOfPosition(pos).line + 1;

  const hasExport = (node: ts.Node): boolean =>
    ts.canHaveModifiers(node) && (ts.getModifiers(node) ?? []).some((m) => m.kind === ts.SyntaxKind.ExportKeyword);

  const signature = (node: ts.Node, endPos?: number): string => {
    const start = node.getStart(sf);
    const end = endPos !== undefined && endPos > start ? endPos : node.getEnd();
    return collapseWhitespace(content.slice(start, end)).slice(0, MAX_SIGNATURE);
  };

  const add = (name: string, kind: SymbolKind, node: ts.Node, sigEnd: number | undefined, exported: boolean): void => {
    symbols.push({
      name,
      qualifiedName: [...scope, name].join('.'),
      kind,
      startLine: lineAt(node.getStart(sf)),
      endLine: lineAt(node.getEnd()),
      signature: signature(node, sigEnd),
      exported,
    });
    if (exported) exports.add(name);
  };

  const propertyName = (n: ts.PropertyName): string | null =>
    ts.isIdentifier(n) || ts.isPrivateIdentifier(n) || ts.isStringLiteral(n) || ts.isNumericLiteral(n) ? n.text : null;

  const calleeName = (expr: ts.Expression): string | null => {
    if (ts.isIdentifier(expr)) return expr.text;
    if (ts.isPropertyAccessExpression(expr)) return expr.name.text;
    if (ts.isParenthesizedExpression(expr) || ts.isNonNullExpression(expr)) return calleeName(expr.expression);
    return null;
  };

  const recordCall = (name: string, node: ts.Node): void => {
    const caller = scope.length ? scope.join('.') : null;
    const key = `${caller}|${name}`;
    if (seenCalls.has(key)) return;
    seenCalls.add(key);
    calls.push({ caller, callee: name, line: lineAt(node.getStart(sf)) });
  };

  const isFunctionInit = (e: ts.Expression | undefined): e is ts.ArrowFunction | ts.FunctionExpression =>
    !!e && (ts.isArrowFunction(e) || ts.isFunctionExpression(e));

  const visit = (node: ts.Node): void => {
    let pushed: string | null = null;

    if (ts.isImportDeclaration(node)) {
      if (ts.isStringLiteral(node.moduleSpecifier)) imports.add(node.moduleSpecifier.text);
    } else if (ts.isImportEqualsDeclaration(node)) {
      const ref = node.moduleReference;
      if (ts.isExternalModuleReference(ref) && ts.isStringLiteral(ref.expression)) imports.add(ref.expression.text);
    } else if (ts.isExportDeclaration(node)) {
      if (node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) imports.add(node.moduleSpecifier.text);
      if (node.exportClause && ts.isNamedExports(node.exportClause)) {
        for (const el of node.exportClause.elements) exports.add(el.name.text);
      }
    } else if (ts.isExportAssignment(node)) {
      exports.add('default');
      if (ts.isIdentifier(node.expression)) exports.add(node.expression.text);
    } else if (ts.isCallExpression(node)) {
      const isImportCall = node.expression.kind === ts.SyntaxKind.ImportKeyword;
      const isRequire = ts.isIdentifier(node.expression) && node.expression.text === 'require';
      if (isImportCall || isRequire) {
        const arg = node.arguments[0];
        if (arg && ts.isStringLiteralLike(arg)) imports.add(arg.text);
      } else {
        const name = calleeName(node.expression);
        if (name) recordCall(name, node);
      }
    } else if (ts.isNewExpression(node)) {
      const name = calleeName(node.expression);
      if (name) recordCall(name, node);
    } else if (ts.isFunctionDeclaration(node)) {
      const name = node.name?.text ?? (hasExport(node) ? 'default' : null);
      if (name) {
        add(name, 'function', node, node.body?.getStart(sf), hasExport(node));
        pushed = name;
      }
    } else if (ts.isClassDeclaration(node) || ts.isClassExpression(node)) {
      const name = node.name?.text ?? (ts.isClassDeclaration(node) ? 'default' : null);
      if (name) {
        add(name, 'class', node, node.members.pos - 1, ts.isClassDeclaration(node) && hasExport(node));
        pushed = name;
      }
    } else if (ts.isMethodDeclaration(node) || ts.isGetAccessorDeclaration(node) || ts.isSetAccessorDeclaration(node)) {
      const name = propertyName(node.name);
      if (name) {
        add(name, scope.length ? 'method' : 'function', node, node.body?.getStart(sf), false);
        pushed = name;
      }
    } else if (ts.isConstructorDeclaration(node)) {
      add('constructor', 'method', node, node.body?.getStart(sf), false);
      pushed = 'constructor';
    } else if (ts.isPropertyDeclaration(node) && isFunctionInit(node.initializer)) {
      const name = propertyName(node.name);
      if (name) {
        add(name, 'method', node, node.initializer.body.getStart(sf), false);
        pushed = name;
      }
    } else if (ts.isInterfaceDeclaration(node)) {
      add(node.name.text, 'interface', node, node.members.pos - 1, hasExport(node));
    } else if (ts.isTypeAliasDeclaration(node)) {
      add(node.name.text, 'type', node, undefined, hasExport(node));
    } else if (ts.isEnumDeclaration(node)) {
      add(node.name.text, 'enum', node, node.members.pos - 1, hasExport(node));
    } else if (ts.isModuleDeclaration(node) && ts.isIdentifier(node.name)) {
      add(node.name.text, 'module', node, node.body?.getStart(sf), hasExport(node));
      pushed = node.name.text;
    } else if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
      const statement = node.parent?.parent;
      const exported = !!statement && ts.isVariableStatement(statement) && hasExport(statement);
      if (isFunctionInit(node.initializer)) {
        add(node.name.text, 'function', node, node.initializer.body.getStart(sf), exported);
        pushed = node.name.text;
      } else if (exported) {
        add(node.name.text, 'variable', node, undefined, true);
      }
    }

    if (pushed !== null) scope.push(pushed);
    ts.forEachChild(node, visit);
    if (pushed !== null) scope.pop();
  };

  visit(sf);

  // `export { foo }` / `export default foo` after the declaration.
  for (const s of symbols) {
    if (!s.exported && s.qualifiedName === s.name && exports.has(s.name)) s.exported = true;
  }

  return {
    language,
    imports: [...imports],
    exports: [...exports],
    symbols,
    calls,
    docComment: leadingComment(content),
    parser: 'typescript-ast',
  };
}
