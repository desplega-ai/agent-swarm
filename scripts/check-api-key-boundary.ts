import ts from "typescript";

const API_KEYS = new Set(["API_KEY", "AGENT_SWARM_API_KEY"]);

function member(node: ts.Node): { object: ts.Expression; key: string } | undefined {
  if (ts.isPropertyAccessExpression(node)) {
    return { object: node.expression, key: node.name.text };
  }
  if (
    ts.isElementAccessExpression(node) &&
    node.argumentExpression &&
    (ts.isStringLiteral(node.argumentExpression) ||
      ts.isNoSubstitutionTemplateLiteral(node.argumentExpression))
  ) {
    return { object: node.expression, key: node.argumentExpression.text };
  }
}

function isProcessEnv(node: ts.Node): boolean {
  const access = member(node);
  return (
    access?.key === "env" && ts.isIdentifier(access.object) && access.object.text === "process"
  );
}

/** Detect direct access. This check does not trace aliases or computed key values. */
export function apiKeyAccesses(file: string, text: string): string[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const failures: string[] = [];
  const report = (node: ts.Node) => {
    const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
    failures.push(`${file}:${line}: use getApiKey() or setApiKey() for the swarm API key.`);
  };
  const visit = (node: ts.Node) => {
    const access = member(node);
    if (access && API_KEYS.has(access.key) && isProcessEnv(access.object)) report(node);
    if (
      ts.isVariableDeclaration(node) &&
      node.initializer &&
      isProcessEnv(node.initializer) &&
      ts.isObjectBindingPattern(node.name)
    ) {
      for (const binding of node.name.elements) {
        const key = binding.propertyName ?? binding.name;
        const name = ts.isComputedPropertyName(key) ? key.expression : key;
        if (
          (ts.isIdentifier(name) ||
            ts.isStringLiteral(name) ||
            ts.isNoSubstitutionTemplateLiteral(name)) &&
          API_KEYS.has(name.text)
        )
          report(binding);
      }
    }
    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      isProcessEnv(node.right) &&
      ts.isObjectLiteralExpression(node.left)
    ) {
      for (const property of node.left.properties) {
        const key = property.name;
        const name = key && (ts.isComputedPropertyName(key) ? key.expression : key);
        if (
          name &&
          (ts.isIdentifier(name) ||
            ts.isStringLiteral(name) ||
            ts.isNoSubstitutionTemplateLiteral(name)) &&
          API_KEYS.has(name.text)
        ) {
          report(property);
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return failures;
}

if (import.meta.main) {
  const failures: string[] = [];
  for await (const file of new Bun.Glob("src/**/*.{ts,tsx}").scan(".")) {
    if (file.startsWith("src/tests/") || file === "src/utils/api-key.ts") continue;
    failures.push(...apiKeyAccesses(file, await Bun.file(file).text()));
  }
  if (failures.length > 0) {
    console.error("ERROR: Direct API_KEY env access detected outside src/utils/api-key.ts.");
    console.error(
      "Use getApiKey() / setApiKey() to preserve AGENT_SWARM_API_KEY > API_KEY precedence.",
    );
    for (const failure of failures.sort()) console.error(failure);
    process.exit(1);
  }
  console.log("API_KEY boundary check passed.");
}
