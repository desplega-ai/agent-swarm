import { expect, test } from "bun:test";
import { dirname, relative, resolve } from "node:path";
import ts from "typescript";

const sourceRoot = import.meta.dir;

function forbiddenDependencies(file: string, text: string): string[] {
  const owner = relative(sourceRoot, file);
  const shared = /^(components\/(ui|shared)|hooks)\//.test(owner);
  if (!shared) return [];

  const dependencies: string[] = [];
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  function visit(node: ts.Node) {
    let specifier: ts.Node | undefined;
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      specifier = node.moduleSpecifier;
    } else if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference)
    ) {
      specifier = node.moduleReference.expression;
    } else if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === "require"))
    ) {
      specifier = node.arguments[0];
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
      specifier = node.argument.literal;
    }
    if (specifier && ts.isStringLiteralLike(specifier)) {
      const path = specifier.text;
      const target = path.startsWith("@/")
        ? resolve(sourceRoot, path.slice(2))
        : path.startsWith(".")
          ? resolve(dirname(file), path)
          : null;
      const local = target && relative(sourceRoot, target);
      if (
        local &&
        (local === "pages" ||
          local.startsWith("pages/") ||
          (owner.startsWith("components/") &&
            (local === "components/onboarding" || local.startsWith("components/onboarding/"))))
      ) {
        dependencies.push(path);
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return dependencies;
}

test("shared dashboard components and hooks obey dependency boundaries", async () => {
  const violations: string[] = [];
  let scanned = 0;
  for await (const path of new Bun.Glob("**/*.{ts,tsx}").scan(sourceRoot)) {
    if (!/^(components\/(ui|shared)|hooks)\//.test(path) || /\.(test|spec)\./.test(path)) continue;
    scanned++;
    const file = resolve(sourceRoot, path);
    for (const dependency of forbiddenDependencies(file, await Bun.file(file).text())) {
      violations.push(`${path}: ${dependency}`);
    }
  }
  expect(scanned).toBeGreaterThan(0);
  expect(violations).toEqual([]);
});

test("dependency checks include type imports, exports, dynamic imports and relative paths", () => {
  const component = resolve(sourceRoot, "components/shared/example.tsx");
  for (const text of [
    'import type { Props } from "@/pages/setup/types"',
    'export { Widget } from "../onboarding/widget"',
    'export * from "../onboarding"',
    'import * as pages from "@/pages"',
    'const page = import("../../pages/setup/page")',
    'const page = require("@/pages/setup/page")',
    'import page = require("@/pages/setup/page")',
    'type Page = import("@/pages/setup/page").Page',
  ]) {
    expect(forbiddenDependencies(component, text)).toHaveLength(1);
  }
  const hook = resolve(sourceRoot, "hooks/example.ts");
  expect(
    forbiddenDependencies(hook, 'import type { Props } from "../pages/setup/types"'),
  ).toHaveLength(1);
  expect(forbiddenDependencies(hook, 'import { x } from "@/components/onboarding/field"')).toEqual(
    [],
  );
  expect(
    forbiddenDependencies(component, 'import { Button } from "@/components/ui/button"'),
  ).toEqual([]);
  expect(forbiddenDependencies(component, '// import x from "@/pages/setup/page"')).toEqual([]);
  expect(
    forbiddenDependencies(resolve(sourceRoot, "pages/setup/page.tsx"), 'import x from "./step"'),
  ).toEqual([]);
});

// Without the alias in `apps/ui/tsconfig.json`, `bun test --changed` drops every
// `@/` import edge, so pull request CI skips the tests a change breaks.
test("bun resolves the @/ alias to the dashboard sources", () => {
  expect(Bun.resolveSync("@/lib/utils", sourceRoot)).toBe(resolve(sourceRoot, "lib/utils.ts"));
});
