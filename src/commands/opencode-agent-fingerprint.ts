import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import type { Plugin } from "@opencode/plugin";
import {
  fingerprintOpencodeAgent,
  nativeApprovalArtifact,
  nativeInstructionsFromRaw,
} from "../providers/opencode-agent-fingerprint";
import { supersededOpencodeInstructionPaths } from "../providers/opencode-instruction-sources";
import { resolveOpencodeSdkSpecifier } from "../providers/runtime-dependencies";
import { OpencodeAgentIdSchema } from "../tasks/opencode-agent";

/** Local operator inspection: preflight only, no inference, approval write or Swarm credential. */
export async function inspectNativeOpencodeAgent(
  directory: string,
  id: string,
  sessionInstructionSnapshots = true,
) {
  OpencodeAgentIdSchema.parse(id);
  const cwd = realpathSync(resolve(directory));
  const specifier = resolveOpencodeSdkSpecifier();
  const { OpenCode } = (await import(specifier)) as typeof import("@opencode/sdk");
  let rootSession: string | undefined;
  const inspected = Promise.withResolvers<ReturnType<typeof nativeApprovalArtifact>>();
  const host = await OpenCode.create({
    config: { directory: process.env.OPENCODE_CONFIG_DIR },
    models: { fetch: false },
    plugins: [
      {
        id: "swarm-native-approval-inspection",
        async setup(ctx) {
          if (realpathSync(ctx.location.directory) !== cwd) return;
          await ctx.session.hook("prompt", async (event) => {
            if (event.sessionID !== rootSession) return;
            try {
              const agent = (await ctx.agent.get({ agentID: id })).data;
              const raw = await host.experimental.session.contextRaw({
                sessionID: event.sessionID,
                includePrompt: true,
              });
              inspected.resolve(
                nativeApprovalArtifact(
                  agent,
                  nativeInstructionsFromRaw(
                    raw,
                    new Set(
                      sessionInstructionSnapshots ? supersededOpencodeInstructionPaths() : [],
                    ),
                  ),
                ),
              );
            } catch (error) {
              inspected.reject(error);
            }
            // Exact execution boundary used by the Swarm plugin. Deliberately
            // stop before any inference or tools, after native config activation.
            throw new Error("Operator fingerprint inspection completed; execution disabled");
          });
        },
      },
    ],
    log: { level: "error", emit: () => {} },
  });
  try {
    rootSession = (await host.sessions.create({ location: { directory: cwd }, agent: id })).id;
    void host.sessions
      .prompt({
        sessionID: rootSession,
        text: "Inspect approved definition only; execution disabled",
        delivery: "queue",
      })
      .catch((error) => inspected.reject(error));
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const definition = await Promise.race([
      inspected.promise,
      new Promise<never>((_, reject) => {
        timeout = setTimeout(
          () => reject(new Error("Native agent inspection timed out before preflight")),
          15000,
        );
      }),
    ]).finally(() => clearTimeout(timeout));
    const agent = definition.agent as Awaited<ReturnType<Plugin.Context["agent"]["get"]>>["data"];
    if (agent.id !== id || agent.hidden || agent.mode === "subagent") {
      throw new Error("Native OpenCode agent is unavailable for primary execution");
    }
    return { definition, approval: { id, fingerprint: fingerprintOpencodeAgent(definition) } };
  } finally {
    await host.close();
  }
}

export async function opencodeAgentFingerprintCommand(args: string[]): Promise<void> {
  const value = (name: string) => {
    const index = args.indexOf(name);
    return index < 0 ? undefined : args[index + 1];
  };
  const directory = value("--dir");
  const id = value("--agent");
  if (!directory || !id)
    throw new Error("Usage: agent-swarm opencode-agent-fingerprint --dir <checkout> --agent <id>");
  console.log(
    JSON.stringify(
      await inspectNativeOpencodeAgent(directory, id, !args.includes("--raw-instructions")),
      null,
      2,
    ),
  );
}
