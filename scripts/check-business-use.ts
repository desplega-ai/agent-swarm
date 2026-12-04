#!/usr/bin/env bun
/** Check callback scope after TypeScript erases types, without executing application code. */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { listCodeFiles, ROOT } from "./storage-checks/scan";

function virtualProgram(files: Record<string, string>, options: ts.CompilerOptions): ts.Program {
  const host = ts.createCompilerHost(options);
  const read = host.getSourceFile.bind(host);
  host.getSourceFile = (file, languageVersion, onError, shouldCreateNewSourceFile) =>
    files[file] === undefined
      ? read(file, languageVersion, onError, shouldCreateNewSourceFile)
      : ts.createSourceFile(file, files[file], ts.ScriptTarget.Latest, true);
  return ts.createProgram(Object.keys(files), options, host);
}

/**
 * Inspect imports from the wrapper or SDK. Resolve aliases by symbol, so local functions named
 * ensure do not count. Options must be explicit, so spreads cannot hide serialized callbacks.
 * Check each emitted callback in its own ES module with standard ECMAScript globals only.
 */
export function checkBusinessUse(files: Record<string, string>): {
  failures: string[];
  callbacks: number;
} {
  const program = virtualProgram(files, { noResolve: true, noLib: true, types: [] });
  const checker = program.getTypeChecker();
  const failures: string[] = [];
  const serialized: Record<string, string> = {};
  const origins = new Map<string, string>();
  for (const file of Object.keys(files)) {
    // The wrapper forwards callbacks. Inspect its callers instead of its intentional options spread.
    if (file === "src/utils/business-use.ts") continue;
    const source = program.getSourceFile(file)!;
    const imports = new Set<ts.Symbol>();
    const namespaces = new Set<ts.Symbol>();
    for (const statement of source.statements) {
      if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier))
        continue;
      if (
        !/(^|\/)utils\/business-use(?:\.ts)?$/.test(statement.moduleSpecifier.text) &&
        statement.moduleSpecifier.text !== "@desplega.ai/business-use"
      )
        continue;
      const bindings = statement.importClause?.namedBindings;
      if (bindings && ts.isNamedImports(bindings)) {
        for (const binding of bindings.elements) {
          if ((binding.propertyName ?? binding.name).text !== "ensure") continue;
          const symbol = checker.getSymbolAtLocation(binding.name);
          if (symbol) imports.add(symbol);
        }
      } else if (bindings && ts.isNamespaceImport(bindings)) {
        const symbol = checker.getSymbolAtLocation(bindings.name);
        if (symbol) namespaces.add(symbol);
      }
    }
    const origin = (node: ts.Node) =>
      `${file}:${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1}`;
    const visit = (node: ts.Node) => {
      if (ts.isCallExpression(node)) {
        const callee = node.expression;
        const isEnsure = ts.isIdentifier(callee)
          ? imports.has(checker.getSymbolAtLocation(callee)!)
          : ts.isPropertyAccessExpression(callee) &&
            callee.name.text === "ensure" &&
            namespaces.has(checker.getSymbolAtLocation(callee.expression)!);
        if (isEnsure) {
          const options = node.arguments[0];
          if (!options || !ts.isObjectLiteralExpression(options)) {
            failures.push(
              `${origin(node)}: use explicit business-use options so the check can inspect callbacks.`,
            );
          } else
            for (const property of options.properties) {
              if (
                ts.isSpreadAssignment(property) ||
                (property.name && ts.isComputedPropertyName(property.name))
              ) {
                failures.push(
                  `${origin(property)}: use explicit business-use properties so the check can inspect callbacks.`,
                );
                continue;
              }
              const name = property.name;
              const kind =
                name && (ts.isIdentifier(name) || ts.isStringLiteral(name)) ? name.text : "";
              if (kind !== "validator" && kind !== "filter") continue;
              let callback: ts.Node | undefined = ts.isPropertyAssignment(property)
                ? property.initializer
                : ts.isShorthandPropertyAssignment(property)
                  ? property.name
                  : undefined;
              if (callback && ts.isIdentifier(callback)) {
                const symbol = ts.isShorthandPropertyAssignment(property)
                  ? checker.getShorthandAssignmentValueSymbol(property)
                  : checker.getSymbolAtLocation(callback);
                const declaration = symbol?.valueDeclaration;
                callback =
                  declaration && ts.isVariableDeclaration(declaration)
                    ? declaration.initializer
                    : declaration;
              }
              if (
                kind === "filter" &&
                callback &&
                (callback.kind === ts.SyntaxKind.TrueKeyword ||
                  callback.kind === ts.SyntaxKind.FalseKeyword)
              )
                continue;
              if (
                !callback ||
                !(
                  ts.isArrowFunction(callback) ||
                  ts.isFunctionExpression(callback) ||
                  ts.isFunctionDeclaration(callback)
                )
              ) {
                failures.push(
                  `${origin(property)}: use a local function for the business-use ${kind} so the check can inspect it.`,
                );
                continue;
              }
              const id = `/__business_use_callback_${origins.size}.js`;
              const location = `${origin(property)}: business-use ${kind}`;
              origins.set(id, location);
              // Preserve original bindings too. A module can shadow a standard global such as Math.
              const inspectBindings = (node: ts.Node) => {
                if (ts.isTypeNode(node)) return;
                if (ts.isIdentifier(node)) {
                  const symbol = ts.isShorthandPropertyAssignment(node.parent)
                    ? checker.getShorthandAssignmentValueSymbol(node.parent)
                    : checker.getSymbolAtLocation(node);
                  const declarations = symbol?.declarations ?? [];
                  if (
                    declarations.some(
                      (decl) =>
                        (ts.isVariableDeclaration(decl) ||
                          ts.isParameter(decl) ||
                          ts.isBindingElement(decl) ||
                          ts.isFunctionDeclaration(decl) ||
                          ts.isClassDeclaration(decl) ||
                          ts.isEnumDeclaration(decl) ||
                          ts.isImportSpecifier(decl) ||
                          ts.isNamespaceImport(decl) ||
                          ts.isImportClause(decl)) &&
                        (decl.pos < callback!.pos || decl.end > callback!.end),
                    )
                  ) {
                    failures.push(
                      `${location}: '${node.text}' is unavailable after serialization. Use callback parameters or locals.`,
                    );
                  }
                }
                ts.forEachChild(node, inspectBindings);
              };
              inspectBindings(callback);
              serialized[id] = ts.transpileModule(`export default (${callback.getText(source)});`, {
                compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext },
              }).outputText;
            }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  if (origins.size) {
    const isolated = virtualProgram(serialized, {
      target: ts.ScriptTarget.ESNext,
      module: ts.ModuleKind.ESNext,
      allowJs: true,
      checkJs: true,
      types: [],
      lib: ["lib.es2022.d.ts"],
    });
    // Missing names and shorthand captures. Ignore unrelated type diagnostics.
    for (const diagnostic of isolated.getSemanticDiagnostics()) {
      if (!diagnostic.file || ![2304, 2552, 18004].includes(diagnostic.code)) continue;
      const name = diagnostic.file.text.slice(
        diagnostic.start!,
        diagnostic.start! + diagnostic.length!,
      );
      failures.push(
        `${origins.get(diagnostic.file.fileName)}: '${name}' is unavailable after serialization. Use callback parameters or locals.`,
      );
    }
    for (const file of Object.keys(serialized)) {
      const source = isolated.getSourceFile(file)!;
      const visit = (node: ts.Node) => {
        if (node.kind === ts.SyntaxKind.ThisKeyword || node.kind === ts.SyntaxKind.SuperKeyword)
          failures.push(
            `${origins.get(file)}: ${node.getText(source)} depends on a receiver. Use callback parameters or locals.`,
          );
        ts.forEachChild(node, visit);
      };
      visit(source);
    }
  }
  return { failures: [...new Set(failures)], callbacks: origins.size };
}

if (import.meta.main) {
  const files = Object.fromEntries(
    listCodeFiles(["src"])
      .map((file) => [file, readFileSync(join(ROOT, file), "utf8")])
      .filter(([, text]) => text!.includes("business-use")),
  );
  const result = checkBusinessUse(files);
  for (const failure of result.failures) console.error(failure);
  if (result.failures.length) process.exitCode = 1;
  else
    console.log(`Business-use callback check passed (${result.callbacks} serialized callbacks).`);
}
