import { posix } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

/**
 * The synchronous TypeScript compile behind the script typecheck. It runs in
 * `typecheck-worker.ts`, because one cold check freezes its thread for over a
 * second. Keep it free of DB and API imports: it is bundled into the worker.
 */

/**
 * Structured diagnostic record returned to API callers when typecheck fails.
 *
 * Mirrors the most useful subset of the TypeScript compiler diagnostic — file
 * path + line/col, the diagnostic code, the offending identifier (when the
 * diagnostic is about a name lookup), and an optional `suggestion` for "did
 * you mean…" hints surfaced by the compiler.
 */
export type ScriptDiagnostic = {
  severity: "error" | "warning" | "suggestion" | "message";
  code: number;
  message: string;
  file: string;
  line: number;
  column: number;
  endLine?: number;
  endColumn?: number;
  identifier?: string;
  suggestion?: string;
};

export type ScriptTypecheckResult =
  | { ok: true; warnings?: string[] }
  | { ok: false; diagnostics: string[]; structured: ScriptDiagnostic[] };

/** Host directories the compile reads. Sent with each job, so the worker never uses a stale env. */
export type TypecheckPaths = { tsLibDir?: string; scriptTypesDir?: string };

export type TypecheckRequest = {
  source: string;
  modules: Record<string, string>;
  ambient?: Record<string, string>;
  checkFile: string;
};

export type TypecheckJob = TypecheckRequest & { runtimeGlobals: string; paths: TypecheckPaths };

const USER_FILE = "/virtual/user-script.ts";
const CHECK_FILE = "/virtual/check.ts";
const RUNTIME_GLOBALS_FILE = "/virtual/runtime-globals.d.ts";

/**
 * Directory whose `node_modules` holds the type declarations for the bare
 * imports on the script allowlist (today just `zod`).
 *
 * In dev this is the repo root — `node_modules/zod` exists, resolution just
 * works. In the `bun build --compile` binary `node_modules` is NOT shipped, so
 * the Dockerfile stages the zod declaration files under `SCRIPT_TYPES_DIR`
 * (mirroring how `TS_LIB_DIR` stages the TypeScript libs). When that env var is
 * set, resolve bare imports from there instead.
 */
function scriptTypesBase(dir: string | undefined): string {
  if (dir) return `${dir}/index.ts`;
  return fileURLToPath(new URL("../../index.ts", import.meta.url));
}

/**
 * Parsed declaration files (TypeScript libs, zod, the SDK and stdlib modules)
 * shared across typecheck programs. Every check re-reads the same few MB of
 * `.d.ts`, and parsing them dominated each call: seeding the scripts catalog on
 * a fresh database spent seconds re-parsing identical files. A hit requires the
 * same file name, parse options and text, so a changed SDK module (a new app or
 * connection) re-parses. The per-call user and check files are never cached.
 * Sharing a SourceFile across programs with the same compiler options is what
 * TypeScript's own DocumentRegistry does for the language service.
 */
const sharedSourceFiles = new Map<string, { text: string; sourceFile: ts.SourceFile }>();

function sourceFileCacheKey(
  fileName: string,
  languageVersion: ts.ScriptTarget | ts.CreateSourceFileOptions,
): string {
  if (typeof languageVersion === "number") return `${fileName}\0${languageVersion}`;
  return `${fileName}\0${languageVersion.languageVersion}\0${languageVersion.impliedNodeFormat}\0${languageVersion.jsDocParsingMode}`;
}

/**
 * The only host files a script typecheck may read: the TypeScript lib files and
 * the zod declarations (the Dockerfile stages exactly these). The script source
 * is untrusted, so `/// <reference path>`, `import("...")` type queries and
 * module resolution must not reach any other host path. Everything else reads
 * as missing, so diagnostics carry no host content and no existence signal.
 */
function createHostFileGate(
  libDir: string,
  projectBase: string,
): {
  allowsFile(fileName: string): boolean;
  allowsDirectory(dirName: string): boolean;
} {
  const lib = posix.resolve(libDir);
  // Bare imports resolve from `projectBase` upward, one node_modules per ancestor.
  const zodRoots: string[] = [];
  for (let dir = posix.dirname(projectBase); ; dir = posix.dirname(dir)) {
    const root = posix.join(dir, "node_modules", "zod");
    zodRoots.push(root);
    // A linked install (bun's isolated linker) resolves zod files under the real path.
    const real = ts.sys.directoryExists(root) ? ts.sys.realpath?.(root) : undefined;
    if (real && real !== root) zodRoots.push(real);
    if (dir === posix.dirname(dir)) break;
  }
  const roots = [lib, ...zodRoots];
  const inside = (path: string, root: string) => path === root || path.startsWith(`${root}/`);
  return {
    allowsFile(fileName) {
      const path = posix.resolve(fileName.replace(/\\/g, "/"));
      if (posix.dirname(path) === lib) return /^lib\.[^/]*\.d\.ts$/.test(posix.basename(path));
      return (
        zodRoots.some((root) => inside(path, root)) &&
        /(\.d\.ts|\.d\.cts|\/package\.json)$/.test(path)
      );
    },
    allowsDirectory(dirName) {
      const path = posix.resolve(dirName.replace(/\\/g, "/"));
      // Ancestors of a root must exist for node_modules lookup; they are fixed, not probed.
      return roots.some((root) => inside(path, root) || inside(root, path));
    },
  };
}

function createCompilerHost(
  files: Map<string, string>,
  options: ts.CompilerOptions,
  virtualModules: ReadonlyMap<string, string>,
  paths: TypecheckPaths,
): ts.CompilerHost {
  const host = ts.createCompilerHost(options, true);
  const originalGetSourceFile = host.getSourceFile.bind(host);
  // In compiled binary mode, TypeScript's lib .d.ts files live alongside
  // typescript.js in /$bunfs/ — but .d.ts files are not embedded in the binary.
  // Redirect lib lookups to TS_LIB_DIR where the Dockerfile copies real copies.
  const { tsLibDir } = paths;
  if (tsLibDir) {
    host.getDefaultLibLocation = () => tsLibDir;
  }
  const projectBase = scriptTypesBase(paths.scriptTypesDir);
  const gate = createHostFileGate(host.getDefaultLibLocation?.() ?? "", projectBase);
  const readHostFile = (fileName: string) =>
    gate.allowsFile(fileName) ? ts.sys.readFile(fileName) : undefined;

  host.getSourceFile = (fileName, languageVersion, onError, shouldCreateNewSourceFile) => {
    const normalized = fileName.replace(/\\/g, "/");
    const source = files.get(normalized);
    if (normalized === USER_FILE || normalized === CHECK_FILE) {
      if (source !== undefined) {
        return ts.createSourceFile(normalized, source, languageVersion, true, ts.ScriptKind.TS);
      }
    }
    if (source === undefined && !gate.allowsFile(fileName)) return undefined;
    const text = source ?? readHostFile(fileName);
    if (text === undefined || shouldCreateNewSourceFile) {
      if (source !== undefined) {
        return ts.createSourceFile(normalized, source, languageVersion, true, ts.ScriptKind.TS);
      }
      return originalGetSourceFile(fileName, languageVersion, onError, shouldCreateNewSourceFile);
    }
    const key = sourceFileCacheKey(normalized, languageVersion);
    const cached = sharedSourceFiles.get(key);
    if (cached && cached.text === text) return cached.sourceFile;
    const sourceFile =
      source !== undefined
        ? ts.createSourceFile(normalized, source, languageVersion, true, ts.ScriptKind.TS)
        : originalGetSourceFile(fileName, languageVersion, onError, shouldCreateNewSourceFile);
    if (sourceFile) sharedSourceFiles.set(key, { text, sourceFile });
    return sourceFile;
  };

  host.fileExists = (fileName) => {
    const normalized = fileName.replace(/\\/g, "/");
    return files.has(normalized) || (gate.allowsFile(fileName) && ts.sys.fileExists(fileName));
  };

  host.readFile = (fileName) => {
    const normalized = fileName.replace(/\\/g, "/");
    return files.get(normalized) ?? readHostFile(fileName);
  };

  host.directoryExists = (dirName) =>
    gate.allowsDirectory(dirName) && ts.sys.directoryExists(dirName);
  host.getDirectories = (dirName) =>
    gate.allowsDirectory(dirName) ? ts.sys.getDirectories(dirName) : [];
  host.realpath = (path) =>
    gate.allowsFile(path) || gate.allowsDirectory(path) ? (ts.sys.realpath?.(path) ?? path) : path;

  // Resolve external packages (e.g. "zod") from a real on-disk base rather than
  // the virtual path "/virtual/..." so TypeScript can find a real node_modules.
  host.resolveModuleNames = (moduleNames, containingFile) =>
    moduleNames.map((moduleName) => {
      if (moduleName === "./user-script") {
        return { resolvedFileName: USER_FILE, extension: ts.Extension.Ts };
      }
      const virtualModule = virtualModules.get(moduleName);
      if (virtualModule) {
        return { resolvedFileName: virtualModule, extension: ts.Extension.Dts };
      }
      // For external packages, resolve from project root so node_modules is found
      const base = containingFile.startsWith("/virtual/") ? projectBase : containingFile;
      return ts.resolveModuleName(moduleName, base, options, host).resolvedModule;
    });

  return host;
}

function flattenMessage(messageText: string | ts.DiagnosticMessageChain): string {
  return ts.flattenDiagnosticMessageText(messageText, "\n");
}

function diagnosticSeverity(diag: ts.Diagnostic): ScriptDiagnostic["severity"] {
  switch (diag.category) {
    case ts.DiagnosticCategory.Error:
      return "error";
    case ts.DiagnosticCategory.Warning:
      return "warning";
    case ts.DiagnosticCategory.Suggestion:
      return "suggestion";
    default:
      return "message";
  }
}

function extractIdentifier(diag: ts.Diagnostic): string | undefined {
  if (!diag.file || diag.start === undefined) return undefined;
  const text = diag.file.text;
  const len = diag.length ?? 0;
  if (len === 0) return undefined;
  const slice = text.slice(diag.start, diag.start + len);
  // Heuristic: only return the identifier when the underlined span looks like
  // a plain identifier (no whitespace, no punctuation past the first token).
  if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(slice)) return slice;
  return undefined;
}

function extractSuggestion(message: string): string | undefined {
  // The TypeScript compiler embeds suggestions like "Did you mean 'foo'?" in
  // diagnostic messages. Surface that fragment so clients can render it.
  const match = message.match(/Did you mean ['"]([^'"]+)['"]\?/);
  return match?.[1];
}

function toStructured(diag: ts.Diagnostic): ScriptDiagnostic {
  const message = flattenMessage(diag.messageText);
  const file = diag.file?.fileName.replace(/\\/g, "/") ?? "<unknown>";
  let line = 0;
  let column = 0;
  let endLine: number | undefined;
  let endColumn: number | undefined;
  if (diag.file && diag.start !== undefined) {
    const { line: l, character: c } = diag.file.getLineAndCharacterOfPosition(diag.start);
    line = l + 1;
    column = c + 1;
    if (diag.length) {
      const end = diag.file.getLineAndCharacterOfPosition(diag.start + diag.length);
      endLine = end.line + 1;
      endColumn = end.character + 1;
    }
  }
  return {
    severity: diagnosticSeverity(diag),
    code: diag.code,
    message,
    file,
    line,
    column,
    endLine,
    endColumn,
    identifier: extractIdentifier(diag),
    suggestion: extractSuggestion(message),
  };
}

export function compileTypecheck(args: TypecheckJob): ScriptTypecheckResult {
  const options: ts.CompilerOptions = {
    allowImportingTsExtensions: true,
    lib: ["lib.es2022.d.ts"],
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    noEmit: true,
    skipLibCheck: true,
    strict: true,
    target: ts.ScriptTarget.ES2022,
    types: [],
  };

  const files = new Map<string, string>([
    [USER_FILE, args.source],
    [RUNTIME_GLOBALS_FILE, args.runtimeGlobals],
    [CHECK_FILE, args.checkFile],
  ]);
  const virtualModules = new Map<string, string>();
  for (const [moduleName, source] of Object.entries(args.modules)) {
    const fileName = `/virtual/${moduleName.replace(/[^A-Za-z0-9_.-]/g, "_")}.d.ts`;
    files.set(fileName, source);
    virtualModules.set(moduleName, fileName);
  }
  for (const [name, source] of Object.entries(args.ambient ?? {})) {
    files.set(`/virtual/ambient-${name.replace(/[^A-Za-z0-9_.-]/g, "_")}.d.ts`, source);
  }

  const host = createCompilerHost(files, options, virtualModules, args.paths);
  const program = ts.createProgram([...files.keys()], options, host);
  const diagnostics = [
    ...program.getSyntacticDiagnostics(),
    ...program.getSemanticDiagnostics(),
  ].filter((diagnostic) => {
    const fileName = diagnostic.file?.fileName.replace(/\\/g, "/");
    return fileName === USER_FILE || fileName === CHECK_FILE;
  });

  if (diagnostics.length === 0) return { ok: true };

  const formatHost: ts.FormatDiagnosticsHost = {
    getCanonicalFileName: (fileName) => fileName,
    getCurrentDirectory: () => "/virtual",
    getNewLine: () => "\n",
  };

  return {
    ok: false,
    diagnostics: diagnostics.map((diagnostic) =>
      ts.formatDiagnosticsWithColorAndContext([diagnostic], formatHost).trimEnd(),
    ),
    structured: diagnostics.map(toStructured),
  };
}
