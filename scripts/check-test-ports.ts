import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import ts from "typescript";
import { isTestFile } from "./check-unit-test-allowlist";

function fixedPortInCall(node: ts.Node): node is ts.CallExpression {
  if (!ts.isCallExpression(node)) return false;
  const callee = node.expression;
  const method = ts.isPropertyAccessExpression(callee) ? callee.name : callee;
  if (!ts.isIdentifier(method) || !["serve", "listen"].includes(method.text)) return false;
  const first = node.arguments[0];
  if (!first) return false;
  if (ts.isNumericLiteral(first)) return method.text === "listen" && Number(first.text) > 0;
  if (!ts.isObjectLiteralExpression(first)) return false;
  return first.properties.some((p) => {
    if (!ts.isPropertyAssignment(p) || !(ts.isIdentifier(p.name) || ts.isStringLiteral(p.name))) {
      return false;
    }
    const value = p.initializer;
    return (
      p.name.text === "port" &&
      (ts.isNumericLiteral(value) || ts.isStringLiteral(value)) &&
      Number(value.text) > 0
    );
  });
}

function candidates(source: ts.SourceFile): ts.CallExpression[] {
  const calls: ts.CallExpression[] = [];
  function visit(node: ts.Node) {
    if (fixedPortInCall(node)) calls.push(node);
    ts.forEachChild(node, visit);
  }
  visit(source);
  return calls;
}

const root = resolve(import.meta.dir, "..");
const names = process.argv.slice(2);
const files = names.length
  ? names
  : (
      await Bun.$`git ls-files -co --exclude-standard -z -- src apps packages scripts`
        .cwd(root)
        .text()
    )
      .split("\0")
      .filter(isTestFile);
const inputs = files
  .map((f) => resolve(root, f))
  .filter((f) => {
    if (!ts.sys.fileExists(f)) return false;
    const text = readFileSync(f, "utf8");
    if (!/\b(?:serve|listen)\b/.test(text)) return false;
    return candidates(ts.createSourceFile(f, text, ts.ScriptTarget.Latest, true)).length > 0;
  });
if (inputs.length) {
  const config = ts.readConfigFile(resolve(root, "tsconfig.json"), ts.sys.readFile);
  if (config.error) throw Error(ts.flattenDiagnosticMessageText(config.error.messageText, "\n"));
  const { options } = ts.parseJsonConfigFileContent(config.config, ts.sys, root);
  const program = ts.createProgram(inputs, { ...options, allowJs: true });
  const checker = program.getTypeChecker();
  for (const file of inputs) {
    const source = program.getSourceFile(file)!;
    for (const call of candidates(source)) {
      const decl = checker.getResolvedSignature(call)?.declaration?.getSourceFile().fileName;
      if (
        !decl ||
        !/\/node_modules\/(?:bun-types\/|@types\/node\/(?:net|http\d?|https)\.d\.ts$)/.test(decl)
      )
        continue;
      const { line } = source.getLineAndCharacterOfPosition(call.getStart(source));
      console.error(
        `${file}:${line + 1}: request an available test port with port 0 or the test-net helpers.`,
      );
      process.exitCode = 1;
    }
  }
}
