// CI gate: statement-position floating-promise checker via the TypeScript
// compiler API. Runs in the merge gate next to check-db-boundary.sh.
//
// Catches: `someAsyncFn();` as a bare statement (result discarded, not awaited),
// the regression class the async-DB refactor creates and that neither tsc nor
// biome (type-inference bails on src/be/db.ts) can see.
// Deliberately NOT flagged: `await f()`, `void f()` (explicit opt-out),
// `.then(...)/.catch(...)/.finally(...)` chains (pre-existing idiom).
import * as path from "node:path";
import ts from "typescript";
import { promiseAnalysis, repoRoot } from "./promise-analysis";

const { program, checker, isThenable } = promiseAnalysis();

const SKIP_TAIL = new Set(["then", "catch", "finally"]);

type Violation = { file: string; line: number; text: string; dbLayer: boolean };
const violations: Violation[] = [];

for (const sf of program.getSourceFiles()) {
  const rel = path.relative(repoRoot, sf.fileName);
  const inScope =
    (rel.startsWith("src/") && !rel.startsWith("src/tests/")) ||
    (rel.startsWith("packages/extensions/src/") &&
      !rel.startsWith("packages/extensions/src/tests/"));
  if (sf.isDeclarationFile || !inScope) continue;

  const visit = (node: ts.Node): void => {
    if (ts.isExpressionStatement(node) && ts.isCallExpression(node.expression)) {
      const call = node.expression;
      const callee = call.expression;
      const tailName = ts.isPropertyAccessExpression(callee) ? callee.name.text : undefined;
      if (!tailName || !SKIP_TAIL.has(tailName)) {
        const type = checker.getTypeAtLocation(call);
        if (isThenable(type)) {
          let dbLayer = false;
          const sig = checker.getResolvedSignature(call);
          const decl = sig?.getDeclaration();
          if (decl) {
            const declFile = path.relative(repoRoot, decl.getSourceFile().fileName);
            dbLayer =
              declFile.startsWith("src/be/") ||
              declFile.startsWith("src/http/") ||
              declFile === "src/be/db.ts";
          }
          const { line } = sf.getLineAndCharacterOfPosition(node.getStart());
          violations.push({
            file: rel,
            line: line + 1,
            text: node.getText().slice(0, 90).replace(/\n/g, " "),
            dbLayer,
          });
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
}

const dbOnes = violations.filter((v) => v.dbLayer);
console.log(
  `floating promise statements (non-test src/ and packages/extensions/src/): ${violations.length}`,
);
console.log(`  of which callee declared in src/be|src/http (db layer): ${dbOnes.length}`);
for (const v of violations.slice(0, 40)) {
  console.log(`${v.dbLayer ? "DB " : "   "}${v.file}:${v.line}  ${v.text}`);
}
if (violations.length > 40) console.log(`... and ${violations.length - 40} more`);
process.exitCode = violations.length > 0 ? 1 : 0;
