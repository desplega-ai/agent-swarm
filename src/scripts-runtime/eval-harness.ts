import { buildCtx } from "./ctx";
import { DURABLE_OBJECT_RESERVED_METHODS } from "./durable-object-base";
import { patchFetchWithEgressSubstitution } from "./egress-secrets";
import { type SwarmConfigPayload, UNAWAITED_WORK_DRAIN_MS } from "./executors/types";
import { isHostValidationEquivalent } from "./host-validated-args";
import { ctxSignatureHintFor } from "./script-error-hints";
import { SwarmConfig } from "./swarm-config";

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing required env ${name}`);
  return value;
}

type StackFrame = { file: string; line: number; column: number; raw: string };
type StructuredError = {
  name: string;
  message: string;
  stack: string;
  userFrames: StackFrame[];
  userScriptLine?: number;
  userScriptColumn?: number;
  ctxSignatureHint?: string;
};

function buildStructuredError(err: unknown, userModulePath: string): StructuredError {
  const errObj = err instanceof Error ? err : new Error(String(err));
  const name = errObj.name || "Error";
  const message = errObj.message || String(err);
  const stack = errObj.stack || `${name}: ${message}`;

  const userScriptName = userModulePath.split("/").pop() ?? "user-script.ts";
  const userFrames: StackFrame[] = [];

  // Stack frames look like:
  //   "    at functionName (/tmp/.../user-script.ts:LINE:COL)"
  //   "    at /tmp/.../user-script.ts:LINE:COL"
  // We surface only frames inside the user's script. The userModulePath is the
  // exact tmpdir copy created above, so match either that absolute path or the
  // bare basename "user-script.ts".
  const frameRe = /\s+at\s+(?:[^\s]+\s+\()?([^\s()]+):(\d+):(\d+)\)?/g;
  for (const match of stack.matchAll(frameRe)) {
    const [, file, line, col] = match;
    if (!file || !line || !col) continue;
    if (file === userModulePath || file.endsWith(`/${userScriptName}`)) {
      userFrames.push({
        file: userScriptName,
        line: Number(line),
        column: Number(col),
        raw: match[0].trim(),
      });
    }
  }

  const ctxSignatureHint = ctxSignatureHintFor(message);

  return {
    name,
    message,
    stack,
    userFrames,
    userScriptLine: userFrames[0]?.line,
    userScriptColumn: userFrames[0]?.column,
    ...(ctxSignatureHint ? { ctxSignatureHint } : {}),
  };
}

// The user module lives in a subdirectory created at runtime, NOT directly in
// the tmpdir: the executor spawns this harness with cwd = tmpdir, and Bun
// (>= 1.3.12) snapshots the cwd's directory listing at startup — a file
// written into cwd after launch is invisible to the module resolver
// ("Cannot find module ... from ''"). A fresh subdir is never in that snapshot.
const userModulePath = `${requiredEnv("SWARM_SCRIPT_TMPDIR")}/user-module/user-script.ts`;
const errorFile = process.env.SWARM_SCRIPT_ERROR_FILE;
// Written immediately before user-authored code gets a chance to run (module
// import can execute top-level side effects; the exported function can do
// more). The executor checks this file's existence to tell "died before
// touching user code" (safe to retry) apart from "died after" (must not
// retry — see native.ts's classifyExit). Must stay the LAST framework
// statement before that boundary: any code added after this line other than
// the import/invocation itself narrows the retry-safety window it defines.
const startedFile = process.env.SWARM_SCRIPT_STARTED_FILE;

async function emitError(err: unknown): Promise<void> {
  const structured = buildStructuredError(err, userModulePath);
  const filtered = structured.userFrames.length
    ? `${structured.name}: ${structured.message}\n${structured.userFrames.map((f) => `    at ${f.file}:${f.line}:${f.column}`).join("\n")}`
    : structured.stack;
  console.error(filtered);
  if (errorFile) {
    try {
      await Bun.write(errorFile, JSON.stringify(structured));
    } catch {
      // Best-effort: if we can't write the structured error file, the stderr
      // text we already printed is the fallback.
    }
  }
}

try {
  const stdin = await Bun.stdin.text();
  if (!stdin.trim()) {
    await emitError(new Error("Swarm script config payload was empty"));
    process.exit(2);
  }

  const payload = JSON.parse(stdin) as SwarmConfigPayload;
  patchFetchWithEgressSubstitution(
    payload.egressSecrets ?? [],
    payload.failedBindings ?? [],
    payload.agentFs,
  );
  const swarmConfig = new SwarmConfig(payload);
  const rawArgs = JSON.parse(await Bun.file(requiredEnv("SWARM_SCRIPT_ARGS_FILE")).text());
  // Accept both shapes: callers may pass an already-serialized JSON string.
  const parsedArgs = typeof rawArgs === "string" ? JSON.parse(rawArgs) : rawArgs;
  const ctx = buildCtx({
    swarmConfig,
    apiConnections: payload.apiConnections,
    mcpConnections: payload.mcpConnections,
    agentFs: payload.agentFs,
    dbDialect: payload.db?.dialect,
    caller:
      payload.durable?.caller ??
      payload.caller ??
      (payload.system.agentId.value
        ? { kind: "agent", agentId: payload.system.agentId.value }
        : null),
  });

  const sourceFile = requiredEnv("SWARM_SCRIPT_SOURCE_FILE");
  if (sourceFile !== userModulePath) {
    const sourceText = await Bun.file(sourceFile).text();
    await Bun.write(userModulePath, sourceText);
  }

  if (startedFile) await Bun.write(startedFile, "1");
  // Bun >= 1.5 exits 13 when the top-level await can never settle (a script that
  // hangs on a bare promise), which read as eval_error. This ref'd timer keeps
  // the child alive until user code settles, so the executor's watchdog or abort
  // still ends the run as timeout or killed.
  const userCodeKeepAlive = setInterval(() => {}, 60_000);

  // Import via file:// URL, not the raw path: on macOS the tmpdir lives behind
  // the /var -> /private/var symlink, and Bun >= 1.3.12 fails to resolve a
  // dynamic absolute-path import through that symlink ("Cannot find module ...
  // from ''"). The URL form resolves identically on all supported versions.
  const mod = await import(Bun.pathToFileURL(userModulePath).href);
  const durable = payload.durable;
  if (durable && !mod.default?.__swarmDurable) {
    throw new Error("this script is not a DurableObject");
  }
  if (!durable && mod.default?.__swarmDurable) {
    throw new Error("this script is a DurableObject. Call it with object: { id, method }");
  }
  if (typeof mod.default !== "function") {
    throw new Error(
      "Swarm script must export a default function. Script must export default async function (args, ctx) — args FIRST, ctx second.",
    );
  }

  const hostValidatedArgs = process.env.SWARM_SCRIPT_HOST_VALIDATED_ARGS === "1";
  let validatedArgs = parsedArgs;
  if (
    mod.argsSchema &&
    typeof mod.argsSchema === "object" &&
    "parse" in mod.argsSchema &&
    !(hostValidatedArgs && isHostValidationEquivalent(mod.argsSchema, parsedArgs))
  ) {
    try {
      // biome-ignore lint/suspicious/noExplicitAny: argsSchema is a Zod schema at runtime
      validatedArgs = (mod.argsSchema as any).parse(parsedArgs);
    } catch (err) {
      // Format ZodError issues into a readable message
      if (
        err &&
        typeof err === "object" &&
        "issues" in err &&
        Array.isArray((err as { issues: unknown[] }).issues)
      ) {
        const issues = (
          err as { issues: Array<{ path: (string | number)[]; message: string }> }
        ).issues
          .map((i) => `  ${i.path.length ? i.path.join(".") : "(root)"}: ${i.message}`)
          .join("\n");
        throw new Error(`argsSchema validation failed:\n${issues}`);
      }
      throw err;
    }
  }

  let result: unknown;
  if (durable) {
    const obj = new mod.default(durable.id);
    obj.state = durable.state === undefined ? await obj.initialState() : durable.state;
    if (durable.storedCodeVersion < durable.codeVersion && typeof obj.migrate === "function") {
      obj.state = await obj.migrate(obj.state, durable.storedCodeVersion);
    }
    const method = durable.method;
    let prototype = mod.default.prototype;
    let descriptor: PropertyDescriptor | undefined;
    while (Object.getPrototypeOf(prototype)?.constructor?.__swarmDurable) {
      descriptor = Object.getOwnPropertyDescriptor(prototype, method);
      if (descriptor) break;
      prototype = Object.getPrototypeOf(prototype);
    }
    if (
      method.startsWith("_") ||
      DURABLE_OBJECT_RESERVED_METHODS.has(method) ||
      typeof descriptor?.value !== "function"
    ) {
      throw new Error(`DurableObject method "${method}" is not callable`);
    }
    result = {
      __swarmDurable: 1,
      result: (await obj[method](validatedArgs, ctx)) ?? null,
      state: obj.state,
      destroyed: Boolean(obj._destroyed),
      idleTtlSec: mod.default.idleTtlSec ?? null,
    };
  } else {
    result = await mod.default(validatedArgs, ctx);
  }
  await Bun.write(requiredEnv("SWARM_SCRIPT_RESULT_FILE"), JSON.stringify(result ?? null));
  clearInterval(userCodeKeepAlive);
  // The run settles once the entry function resolves. Bun would otherwise keep
  // the process alive while any call the script did not await is pending (a
  // nested script_run that lost a Promise.race, a fire-and-forget kv_set), so
  // the executor kept waiting until that call settled or the wall-clock
  // watchdog killed the run and discarded the result. The timer is unref'd:
  // with nothing pending the process exits at once, as before. Un-awaited work
  // gets this window to finish; whatever is still pending then is stopped.
  setTimeout(() => {
    console.error(
      `[swarm-script] the script returned, but un-awaited calls were still pending ${UNAWAITED_WORK_DRAIN_MS} ms later; they were stopped. Await every call whose effect must land.`,
    );
    process.exit(0);
  }, UNAWAITED_WORK_DRAIN_MS).unref();
} catch (error) {
  await emitError(error);
  process.exit(1);
}
