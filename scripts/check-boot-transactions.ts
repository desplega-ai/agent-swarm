#!/usr/bin/env bun
/** Check raw bun:sqlite transaction wrappers, including the SQLite boot package. */
import { join, relative } from "node:path";
import ts from "typescript";
import { listCodeFiles, ROOT } from "./storage-checks/scan";

type Violation = { line: number; owner: string; mode: string };

/** These shipped legacy repairs use the default mode. Do not change their runtime behavior here. */
const LEGACY_DEFAULTS = new Set([
  "packages/storage-sqlite/src/boot/legacy-data.ts:storeEncryptedOAuthSecrets",
  "packages/storage-sqlite/src/boot/legacy-data.ts:replaceCredentialBindingBlob",
  "packages/storage-sqlite/src/boot/legacy-data.ts:storeEncryptedSecretConfigs",
]);

function outerExpression(node: ts.Node): ts.Node {
  while (
    ts.isParenthesizedExpression(node.parent) ||
    ts.isAsExpression(node.parent) ||
    ts.isNonNullExpression(node.parent) ||
    ts.isSatisfiesExpression(node.parent)
  )
    node = node.parent;
  return node;
}

function sqliteTransaction(call: ts.CallExpression, checker: ts.TypeChecker): boolean {
  if (
    !ts.isPropertyAccessExpression(call.expression) ||
    call.expression.name.text !== "transaction"
  )
    return false;
  const decl = checker.getResolvedSignature(call)?.getDeclaration();
  if (!decl || !decl.name || decl.name.getText() !== "transaction") return false;
  if (!ts.isClassDeclaration(decl.parent) || decl.parent.name?.text !== "Database") return false;
  let node: ts.Node | undefined = decl.parent;
  while (node) {
    if (ts.isModuleDeclaration(node) && ts.isStringLiteral(node.name))
      return node.name.text === "bun:sqlite";
    node = node.parent;
  }
  return false;
}

/** Resolve the real SQLite method. Async storage transactions do not return a callable wrapper. */
export function bootTransactionViolations(
  source: ts.SourceFile,
  checker: ts.TypeChecker,
): { transactions: number; violations: Violation[] } {
  const violations: Violation[] = [];
  let transactions = 0;
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) && sqliteTransaction(node, checker)) {
      transactions++;
      let owner = "<module>";
      for (let parent = node.parent; parent; parent = parent.parent) {
        if (ts.isFunctionDeclaration(parent) && parent.name) {
          owner = parent.name.text;
          break;
        }
      }
      const reportUse = (use: ts.Node) => {
        const outer = outerExpression(use);
        const parent = outer.parent;
        if (
          ts.isPropertyAccessExpression(parent) &&
          parent.expression === outer &&
          parent.name.text === "immediate" &&
          ts.isCallExpression(parent.parent) &&
          parent.parent.expression === parent
        )
          return;
        const mode =
          ts.isCallExpression(parent) && parent.expression === outer
            ? "default"
            : "escape or other mode";
        violations.push({
          line: source.getLineAndCharacterOfPosition(use.getStart(source)).line + 1,
          owner,
          mode,
        });
      };
      const outer = outerExpression(node);
      if (
        ts.isVariableDeclaration(outer.parent) &&
        outer.parent.initializer === outer &&
        ts.isIdentifier(outer.parent.name)
      ) {
        const name = outer.parent.name;
        const symbol = checker.getSymbolAtLocation(name);
        let uses = 0;
        const references = (ref: ts.Node) => {
          if (ts.isIdentifier(ref) && ref !== name && checker.getSymbolAtLocation(ref) === symbol) {
            uses++;
            reportUse(ref);
          }
          ts.forEachChild(ref, references);
        };
        references(source);
        if (uses === 0) reportUse(node);
      } else reportUse(node);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return { transactions, violations };
}

export function applyBootBaseline(
  violations: readonly (Violation & { file: string })[],
  scanned: ReadonlySet<string>,
): { failures: string[]; exceptions: number } {
  const failures: string[] = [];
  const used = new Set<string>();
  for (const violation of violations) {
    const key = `${violation.file}:${violation.owner}`;
    if (LEGACY_DEFAULTS.has(key) && violation.mode === "default" && !used.has(key)) {
      used.add(key);
    } else
      failures.push(
        `${violation.file}:${violation.line}: invoke the raw SQLite transaction with .immediate().`,
      );
  }
  for (const key of LEGACY_DEFAULTS) {
    const file = key.slice(0, key.lastIndexOf(":"));
    if (scanned.has(file) && !used.has(key))
      failures.push(`${key}: remove the stale default-mode exception.`);
  }
  return { failures, exceptions: used.size };
}

if (import.meta.main) {
  const files = [
    ...new Set([...process.argv.slice(2), ...listCodeFiles(["packages/storage-sqlite/src/boot"])]),
  ];
  const config = ts.readConfigFile(join(ROOT, "tsconfig.json"), ts.sys.readFile);
  if (config.error)
    throw new Error(ts.flattenDiagnosticMessageText(config.error.messageText, "\n"));
  const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, ROOT);
  const program = ts.createProgram(
    files.map((file) => join(ROOT, file)),
    parsed.options,
  );
  const checker = program.getTypeChecker();
  const violations: (Violation & { file: string })[] = [];
  let transactions = 0;
  for (const file of files) {
    const source = program.getSourceFile(join(ROOT, file));
    if (!source) throw new Error(`Cannot read ${file}.`);
    const result = bootTransactionViolations(source, checker);
    transactions += result.transactions;
    violations.push(
      ...result.violations.map((violation) => ({
        ...violation,
        file: relative(ROOT, source.fileName),
      })),
    );
  }
  const result = applyBootBaseline(violations, new Set(files));
  for (const failure of result.failures) console.error(failure);
  if (result.failures.length) process.exitCode = 1;
  else
    console.log(
      `Boot transaction check passed (${transactions} raw transactions, ${result.exceptions} legacy default-mode exceptions).`,
    );
}
