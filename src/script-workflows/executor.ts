import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { chown, mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { type RunDirFileCheck, readRunDirFile } from "../scripts-runtime/executors/native";
import { SCRIPT_SDK_RESPONSE_LIMIT_BYTES } from "../scripts-runtime/response-limit";
import type { ScriptRun } from "../types";
import {
  detachedProcessGroup,
  forceTerminateProcessGroup,
  registerProcessGroup,
  signalProcessGroup,
  terminateProcessGroup,
} from "../utils/process-group";
import {
  buildSandboxedCommand,
  DEFAULT_SANDBOX_LIMITS,
  readStreamCapped,
  resolveSandboxIdentity,
  sandboxSpawnEnv,
} from "../utils/sandboxed-process";
import { handleCapabilityRequest, MAX_PENDING_CAPABILITY_CALLS } from "./capability-bridge";
import { scriptRunMaxWallMs } from "./limits";
import { isWorkflowSwarmCapabilityAllowed } from "./swarm-capabilities";
import {
  type BuiltWorkflowCtx,
  buildWorkflowCtx,
  durableToolCallKey,
  type SwarmCapabilityOptions,
} from "./workflow-ctx";

/** Matches the inline scripts-runtime cap (src/scripts-runtime/executors/types.ts). */
const MAX_STDERR_BYTES = 1_048_576;
const MAX_CAPABILITY_REQUESTS_PER_TURN = 4;
// Keeps broker HTTP concurrency finite without throttling long-lived durable steps.
export const MAX_ACTIVE_CAPABILITY_DISPATCHES = 8;

export type ScriptExecutionResult = {
  exitCode: number | null;
  stderr: string;
  terminated?: boolean;
};

export type ScriptExecutionHandle = {
  pid: number | null;
  tmpdir: string;
  startedAtMs: number;
  exited: Promise<ScriptExecutionResult>;
  terminate(signal?: NodeJS.Signals): Promise<void>;
  cleanup(): Promise<void>;
};

export type StartScriptExecutionInput = {
  run: ScriptRun;
  baseUrl: string;
  apiKey: string;
};

export interface ScriptExecutor {
  start(input: StartScriptExecutionInput): Promise<ScriptExecutionHandle>;
  isRunning(pid: number): boolean;
  terminatePid(pid: number, signal?: NodeJS.Signals): Promise<void>;
}

export function getScriptWorkflowHarnessPath(): string {
  const runtimeDir = process.env.SCRIPT_WORKFLOW_RUNTIME_DIR;
  if (!runtimeDir) return fileURLToPath(new URL("./harness.ts", import.meta.url));

  const bundledHarness = `${resolve(runtimeDir)}/harness.bundle.js`;
  if (!existsSync(bundledHarness)) {
    throw new Error(
      `Script workflow harness bundle not found at ${bundledHarness}. ` +
        "Build/copy harness.bundle.js and set SCRIPT_WORKFLOW_RUNTIME_DIR to its directory.",
    );
  }
  return bundledHarness;
}

function stringifyResult(value: unknown): string {
  return JSON.stringify(value ?? null);
}

export async function dispatchCapability(
  built: BuiltWorkflowCtx,
  path: string,
  argsJson: string,
): Promise<string> {
  const args = JSON.parse(argsJson) as unknown;

  if (path.startsWith("swarm.")) {
    const method = path.slice("swarm.".length);
    if (!method || method.includes(".")) throw new Error(`Invalid swarm capability path: ${path}`);
    if (!isWorkflowSwarmCapabilityAllowed(method)) {
      throw new Error(`Workflow swarm capability '${method}' is not allowlisted`);
    }
    const capability = built.ctx.swarm[method];
    if (!capability) throw new Error(`Unknown workflow capability: ${path}`);
    // The guest sends `[args, options]`; tool args are always an object, so a
    // bare value is a caller without options.
    if (!Array.isArray(args)) return stringifyResult(await capability(args));
    const [toolArgs, options] = args as [unknown, SwarmCapabilityOptions | undefined];
    const idempotencyKey =
      options && "idempotencyKey" in options && typeof options.idempotencyKey === "string"
        ? options.idempotencyKey
        : options && "ordinal" in options && Number.isSafeInteger(options.ordinal)
          ? durableToolCallKey(built.ctx.run.id, method, options.ordinal)
          : undefined;
    return stringifyResult(
      await capability(toolArgs, idempotencyKey ? { idempotencyKey } : undefined),
    );
  }

  if (path === "step.humanInTheLoop") {
    return stringifyResult(await built.ctx.step.humanInTheLoop());
  }

  if (!Array.isArray(args) || args.length !== 2 || typeof args[0] !== "string") {
    throw new Error(`Invalid arguments for capability ${path}`);
  }
  const [label, config] = args;
  switch (path) {
    case "step.rawLlm":
      return stringifyResult(
        await built.ctx.step.rawLlm(label, config as Parameters<typeof built.ctx.step.rawLlm>[1]),
      );
    case "step.agentTask":
      return stringifyResult(
        await built.ctx.step.agentTask(
          label,
          config as Parameters<typeof built.ctx.step.agentTask>[1],
        ),
      );
    case "step.swarmScript":
      return stringifyResult(
        await built.ctx.step.swarmScript(
          label,
          config as Parameters<typeof built.ctx.step.swarmScript>[1],
        ),
      );
    default:
      throw new Error(`Unknown workflow capability: ${path}`);
  }
}

async function postStatus(
  run: ScriptRun,
  baseUrl: string,
  apiKey: string,
  body: Record<string, unknown>,
): Promise<void> {
  const res = await fetch(`${baseUrl}/api/internal/script-runs/${run.id}/status`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "X-Agent-ID": run.agentId,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    throw new Error(`status callback failed with ${res.status}: ${await res.text()}`);
  }
}

function listen(server: Server, socketPath: string): Promise<void> {
  return new Promise((resolveListen, reject) => {
    const onError = (error: Error) => reject(error);
    server.once("error", onError);
    server.listen(socketPath, () => {
      server.off("error", onError);
      resolveListen();
    });
  });
}

function closeServer(server: Server): Promise<void> {
  if (!server.listening) return Promise.resolve();
  return new Promise((resolveClose) => server.close(() => resolveClose()));
}

function appendError(stderr: string, error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return stderr ? `${stderr.trimEnd()}\n${message}` : message;
}

export class LocalProcessScriptExecutor implements ScriptExecutor {
  async start(input: StartScriptExecutionInput): Promise<ScriptExecutionHandle> {
    const { run, apiKey } = input;
    const baseUrl = input.baseUrl.replace(/\/$/, "");
    const harnessPath = getScriptWorkflowHarnessPath();
    // Same identity as the native script executor: nobody:nogroup on a root API.
    const runAs = resolveSandboxIdentity();
    const tmpdir = await mkdtemp(join(process.env.TMPDIR ?? "/tmp", `script-workflow-${run.id}-`));
    const sourceFile = `${tmpdir}/source.ts`;
    const argsFile = `${tmpdir}/args.json`;
    const resultFile = `${tmpdir}/result.json`;
    const errorFile = `${tmpdir}/error.json`;
    const socketPath = `${tmpdir}/capability.sock`;
    const capabilityToken = randomUUID();
    await Bun.write(sourceFile, run.source);
    await Bun.write(argsFile, JSON.stringify(run.args ?? null));

    // The executor is the trusted broker. It alone holds the bearer and
    // turns guest JSON capability calls into authenticated HTTP requests.
    const built = buildWorkflowCtx({
      runId: run.id,
      agentId: run.agentId,
      apiKey,
      baseUrl,
      args: run.args,
      runStartedAt: run.startedAt,
      runMaxWallMs: scriptRunMaxWallMs(),
    });
    let proc: Bun.Subprocess<"ignore", "ignore", "pipe"> | undefined;
    let capabilitySocket: Socket | undefined;
    let protocolFailure: Error | undefined;
    let terminated = false;
    const sockets = new Set<Socket>();
    const server = createServer((socket) => {
      sockets.add(socket);
      socket.once("close", () => sockets.delete(socket));
      const failProtocol = (error: unknown) => {
        protocolFailure ??=
          error instanceof Error ? error : new Error(`Capability protocol failed: ${error}`);
        built.abortInFlightSteps(protocolFailure);
        socket.destroy();
        proc?.kill();
      };
      // Failed writes also emit an error event, even with a write callback.
      // Unauthenticated connections must not terminate the active workflow.
      socket.on("error", (error) => {
        if (socket === capabilitySocket) failProtocol(error);
        else socket.destroy();
      });
      // The harness authenticates before it imports user code. Reject later
      // connections once that handshake has claimed the bridge.
      if (capabilitySocket) {
        socket.destroy();
        return;
      }
      socket.setEncoding("utf8");
      let buffered = "";
      let authenticated = false;
      let queuedResponseBytes = 0;
      let processingScheduled = false;
      let outstandingRequests = 0;
      let activeDispatches = 0;
      const dispatchWaiters: Array<() => void> = [];
      const handshakeTimeout = setTimeout(() => {
        if (!authenticated) socket.destroy();
      }, 2_000);
      handshakeTimeout.unref?.();
      socket.once("close", () => clearTimeout(handshakeTimeout));

      const writeResponse = (response: string): Promise<void> => {
        const framed = `${response}\n`;
        const bytes = Buffer.byteLength(framed);
        if (queuedResponseBytes + bytes > SCRIPT_SDK_RESPONSE_LIMIT_BYTES) {
          return Promise.reject(
            new Error("Workflow capability response queue exceeded the 64 MiB limit"),
          );
        }
        queuedResponseBytes += bytes;
        return new Promise((resolveWrite, reject) => {
          socket.write(framed, (error) => {
            queuedResponseBytes -= bytes;
            if (error) reject(error);
            else resolveWrite();
          });
        });
      };

      const dispatchWithActiveLimit = async (path: string, argsJson: string): Promise<string> => {
        if (!path.startsWith("swarm.")) return dispatchCapability(built, path, argsJson);

        if (activeDispatches >= MAX_ACTIVE_CAPABILITY_DISPATCHES) {
          await new Promise<void>((resolve) => dispatchWaiters.push(resolve));
        } else {
          activeDispatches += 1;
        }
        try {
          return await dispatchCapability(built, path, argsJson);
        } finally {
          const next = dispatchWaiters.shift();
          if (next) next();
          else activeDispatches -= 1;
        }
      };

      const respondToRequest = async (message: string): Promise<void> => {
        if (outstandingRequests >= MAX_PENDING_CAPABILITY_CALLS) {
          const response = await handleCapabilityRequest(message, async () => {
            throw new Error(
              `Capability pending call limit of ${MAX_PENDING_CAPABILITY_CALLS} exceeded`,
            );
          });
          await writeResponse(response);
          return;
        }

        outstandingRequests += 1;
        try {
          const response = await handleCapabilityRequest(message, dispatchWithActiveLimit);
          await writeResponse(response);
        } finally {
          outstandingRequests -= 1;
        }
      };

      const processBuffered = () => {
        if (socket.destroyed) return;
        let processed = 0;
        while (processed < MAX_CAPABILITY_REQUESTS_PER_TURN) {
          const newline = buffered.indexOf("\n");
          if (newline < 0) break;
          const message = buffered.slice(0, newline);
          buffered = buffered.slice(newline + 1);
          if (!message) continue;
          if (!authenticated) {
            let hello: unknown;
            try {
              hello = JSON.parse(message);
            } catch {
              socket.destroy();
              return;
            }
            if (
              !hello ||
              typeof hello !== "object" ||
              (hello as { type?: unknown }).type !== "hello" ||
              (hello as { token?: unknown }).token !== capabilityToken
            ) {
              socket.destroy();
              return;
            }
            if (capabilitySocket) {
              socket.destroy();
              return;
            }
            capabilitySocket = socket;
            authenticated = true;
            clearTimeout(handshakeTimeout);
            continue;
          }
          processed += 1;
          void respondToRequest(message).catch(failProtocol);
        }
        if (buffered.includes("\n") && !processingScheduled) {
          processingScheduled = true;
          queueMicrotask(() => {
            processingScheduled = false;
            processBuffered();
          });
        }
      };

      socket.on("data", (chunk) => {
        buffered += chunk;
        if (Buffer.byteLength(buffered) > SCRIPT_SDK_RESPONSE_LIMIT_BYTES) {
          const error = new Error("Workflow capability request exceeded the 64 MiB limit");
          if (authenticated) failProtocol(error);
          else socket.destroy();
          return;
        }
        processBuffered();
      });
    });

    try {
      await listen(server, socketPath);
    } catch (error) {
      await rm(tmpdir, { recursive: true, force: true });
      throw error;
    }

    // This is the only sandboxed process and the only realm that imports
    // user source. Its exact env contains the Unix socket path but no bearer
    // or API base URL; status, heartbeat, and ctx.swarm HTTP stay above it.
    const harnessEnv = {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      // The dropped identity cannot use the API's HOME.
      HOME: runAs ? tmpdir : (process.env.HOME ?? "/tmp"),
      LANG: process.env.LANG ?? "C.UTF-8",
      LC_ALL: process.env.LC_ALL ?? "C.UTF-8",
      TMPDIR: tmpdir,
      SCRIPT_RUN_ID: run.id,
      SCRIPT_RUN_AGENT_ID: run.agentId,
      SCRIPT_RUN_TMPDIR: tmpdir,
      SCRIPT_RUN_SOURCE_FILE: sourceFile,
      SCRIPT_RUN_ARGS_FILE: argsFile,
      SCRIPT_RUN_RESULT_FILE: resultFile,
      SCRIPT_RUN_ERROR_FILE: errorFile,
      SCRIPT_RUN_CAPABILITY_SOCKET: socketPath,
      SCRIPT_RUN_CAPABILITY_TOKEN: capabilityToken,
    };

    try {
      if (runAs) {
        // The guest writes its user module and result files into the run dir
        // and connects to the capability socket.
        await Promise.all(
          [tmpdir, sourceFile, argsFile, socketPath].map((path) =>
            chown(path, runAs.uid, runAs.gid),
          ),
        );
      }
      const command = buildSandboxedCommand(
        ["bun", "run", harnessPath],
        harnessEnv,
        DEFAULT_SANDBOX_LIMITS,
        "inline",
        runAs,
      );
      proc = registerProcessGroup(
        Bun.spawn(command, {
          cwd: tmpdir,
          detached: detachedProcessGroup,
          // On POSIX, Bun.spawn only needs PATH itself to find the `sh` binary
          // — the sandboxed command's `env -i` prelude scrubs the child down
          // to `harnessEnv` above, so no secret rides on this outer env
          // either. On win32 there is no such prelude, so `sandboxSpawnEnv`
          // passes `harnessEnv` through directly instead — see
          // `buildSandboxedCommand`'s win32 doc comment.
          env: sandboxSpawnEnv(harnessEnv),
          stdin: "ignore",
          stdout: "ignore",
          stderr: "pipe",
        }),
      );
    } catch (error) {
      for (const socket of sockets) socket.destroy();
      await closeServer(server);
      await rm(tmpdir, { recursive: true, force: true });
      throw error;
    }

    const heartbeat = setInterval(() => {
      fetch(`${baseUrl}/api/internal/script-runs/${run.id}/heartbeat`, {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}`, "X-Agent-ID": run.agentId },
      }).catch(() => {});
    }, 10_000);
    heartbeat.unref?.();

    const stderrPromise = readStreamCapped(proc.stderr, MAX_STDERR_BYTES).then(
      ({ text, truncated }) => (truncated ? `${text}\n…[stderr truncated]` : text),
      () => "",
    );
    const spawned = proc;
    // The guest owns the run dir: read its files only through the checked reader.
    const runDirCheck: RunDirFileCheck = {
      // ulimit -f already bounds what the guest can write.
      maxBytes: DEFAULT_SANDBOX_LIMITS.maxFileKb * 1024,
      ...(runAs ? { ownerUid: runAs.uid } : {}),
    };
    const exited = spawned.exited.then(async (processExitCode) => {
      clearInterval(heartbeat);
      await terminateProcessGroup(spawned.pid);
      let stderr = await stderrPromise;
      // The caller owns the status for pause/cancel/limits. On API shutdown,
      // leaving it running lets the next supervisor replay the durable journal.
      if (terminated) return { exitCode: processExitCode, stderr, terminated: true };
      try {
        if (protocolFailure) throw protocolFailure;
        if (processExitCode !== 0) {
          const errorText = await readRunDirFile(errorFile, runDirCheck);
          const failure =
            errorText === undefined ? undefined : (JSON.parse(errorText) as { message?: unknown });
          const message =
            typeof failure?.message === "string"
              ? failure.message
              : `guest exited with ${processExitCode}`;
          throw new Error(message);
        }
        const resultText = await readRunDirFile(resultFile, runDirCheck);
        if (resultText === undefined) throw new Error("guest wrote no readable result file");
        const output = JSON.parse(resultText);
        await postStatus(run, baseUrl, apiKey, { status: "completed", output });
        return { exitCode: 0, stderr };
      } catch (error) {
        await built.drainInFlightSteps().catch(() => {});
        built.abortInFlightSteps();
        stderr = appendError(stderr, error);
        try {
          await postStatus(run, baseUrl, apiKey, {
            status: "failed",
            error: error instanceof Error ? error.message : String(error),
          });
        } catch (statusError) {
          stderr = appendError(stderr, statusError);
        }
        return { exitCode: processExitCode || 1, stderr };
      }
    });

    return {
      pid: spawned.pid,
      tmpdir,
      startedAtMs: Date.now(),
      exited,
      terminate: async (signal = "SIGTERM") => {
        terminated = true;
        built.abortInFlightSteps();
        if (signal === "SIGTERM") await terminateProcessGroup(spawned.pid);
        else if (signal === "SIGKILL") forceTerminateProcessGroup(spawned.pid);
        else signalProcessGroup(spawned.pid, signal);
      },
      cleanup: async () => {
        clearInterval(heartbeat);
        built.abortInFlightSteps();
        for (const socket of sockets) socket.destroy();
        await closeServer(server);
        await rm(tmpdir, { recursive: true, force: true });
      },
    };
  }

  isRunning(pid: number): boolean {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      // EPERM means the process exists, though this UID cannot signal it (e.g. dropped to nobody without CAP_KILL).
      return (error as NodeJS.ErrnoException).code === "EPERM";
    }
  }

  async terminatePid(pid: number, signal: NodeJS.Signals = "SIGTERM"): Promise<void> {
    if (signal === "SIGTERM") await terminateProcessGroup(pid);
    else if (signal === "SIGKILL") forceTerminateProcessGroup(pid);
    else signalProcessGroup(pid, signal);
  }
}

export const localProcessScriptExecutor = new LocalProcessScriptExecutor();
