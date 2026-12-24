// The type-checked program of the repo for check-floating-promises.ts and
// check-promise-sinks.ts. It takes most of their time, so CI runs both in one process:
// scripts/check-promises.ts.
import * as path from "node:path";
import ts from "typescript";

export const repoRoot = path.resolve(import.meta.dir, "..");
const configPath = path.join(repoRoot, process.argv[2] ?? "tsconfig.json");
const parsed = ts.getParsedCommandLineOfConfigFile(
  configPath,
  {},
  {
    ...ts.sys,
    onUnRecoverableConfigFileDiagnostic: (d) => {
      throw new Error(ts.flattenDiagnosticMessageText(d.messageText, "\n"));
    },
  },
);
if (!parsed) throw new Error("failed to parse tsconfig");

export const program = ts.createProgram(parsed.fileNames, parsed.options);
export const checker = program.getTypeChecker();

export function isThenable(type: ts.Type): boolean {
  if (type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) return false;
  const then = type.getProperty("then");
  if (!then) return false;
  const decl = then.valueDeclaration ?? then.declarations?.[0];
  if (!decl) return false;
  return checker.getTypeOfSymbolAtLocation(then, decl).getCallSignatures().length > 0;
}
