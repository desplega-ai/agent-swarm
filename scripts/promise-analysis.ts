// Analyze every production module, including package files with no current host importer.
import * as path from "node:path";
import ts from "typescript";

function parseConfig(configPath: string): ts.ParsedCommandLine {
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
  if (!parsed) throw new Error(`failed to parse ${configPath}`);
  return parsed;
}

export const repoRoot = path.resolve(import.meta.dir, "..");
const rootConfigPath = path.join(repoRoot, "tsconfig.json");
export function promiseAnalysis(project = "tsconfig.json") {
  const configPath = path.resolve(repoRoot, project);
  const parsed = parseConfig(configPath);
  const extraFiles =
    configPath === rootConfigPath
      ? parseConfig(path.join(repoRoot, "packages/extensions/tsconfig.json")).fileNames.filter(
          (file) => path.relative(repoRoot, file).startsWith("packages/extensions/src/"),
        )
      : [];
  const fileNames = [...new Set([...parsed.fileNames, ...extraFiles])];

  const program = ts.createProgram(fileNames, parsed.options);
  const checker = program.getTypeChecker();

  function isThenable(type: ts.Type): boolean {
    if (type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) return false;
    const then = type.getProperty("then");
    if (!then) return false;
    const decl = then.valueDeclaration ?? then.declarations?.[0];
    if (!decl) return false;
    return checker.getTypeOfSymbolAtLocation(then, decl).getCallSignatures().length > 0;
  }

  return { program, checker, isThenable };
}
