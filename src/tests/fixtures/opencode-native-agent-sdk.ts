/** Credential-free capability probe; launched with isolated homes by its test. */
import { mkdirSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Plugin } from "@opencode/plugin";
import { OpenCode } from "@opencode/sdk";
import {
  fingerprintOpencodeAgent,
  nativeApprovalArtifact,
  nativeInstructionsFromRaw,
} from "../../providers/opencode-agent-fingerprint";
import { createOpencodeSwarmPlugin } from "../../providers/opencode-swarm-plugin";

const directory = realpathSync(process.env.NATIVE_AGENT_FIXTURE_DIR!);
const agentId = "team/project-reviewer";
const nativeMarker = "SYNTHETIC_NATIVE_REVIEWER_A";
const swarmMarker = "SYNTHETIC_SWARM_ENVELOPE";
const scenario = process.env.NATIVE_AGENT_SCENARIO ?? "allowed";
const agentFile = join(directory, ".opencode", "agents", "team", "project-reviewer.md");
mkdirSync(join(directory, ".opencode", "agents", "team"), { recursive: true });
const definition = (marker: string, effect: "deny" | "allow") => `---
description: Synthetic native reviewer
mode: primary
model: anthropic/unapproved-synthetic-model
permissions:
  - action: edit
    resource: "*"
    effect: ${effect}
  - action: shell
    resource: "*"
    effect: ${effect}
  - action: subagent
    resource: "*"
    effect: deny
  - action: subagent
    resource: synthetic-reader
    effect: allow
  - action: synthetic-ask
    resource: "*"
    effect: ask
---
${marker}
`;
writeFileSync(agentFile, definition(nativeMarker, "deny"));
if (scenario === "missing") unlinkSync(agentFile);
if (scenario === "subagent") {
  writeFileSync(
    agentFile,
    definition(nativeMarker, "deny").replace("mode: primary", "mode: subagent"),
  );
}
if (scenario === "disabled") {
  // Test an effective disabled definition, not a disable followed by a later
  // Markdown definition that can legitimately re-enable the same ID.
  unlinkSync(agentFile);
  writeFileSync(
    join(directory, ".opencode", "opencode.json"),
    JSON.stringify({
      agents: { [agentId]: { mode: "primary", system: nativeMarker, disabled: true } },
    }),
  );
}

const requests: Array<{ model: string; messages: unknown }> = [];
const server = Bun.serve({
  port: 0,
  async fetch(request) {
    if (request.method !== "POST" || !new URL(request.url).pathname.endsWith("/chat/completions")) {
      return Response.json({ cancelled: [], shouldBlockPolling: false });
    }
    const body = (await request.json()) as { model: string; messages: unknown; stream?: boolean };
    requests.push({ model: body.model, messages: body.messages });
    const chunk = (delta: object, finish_reason: string | null) =>
      `data: ${JSON.stringify({
        id: "chatcmpl-native-fixture",
        object: "chat.completion.chunk",
        created: 0,
        model: body.model,
        choices: [{ index: 0, delta, finish_reason }],
      })}\n\n`;
    return new Response(
      chunk({ role: "assistant", content: "synthetic native reviewer output" }, null) +
        chunk({}, "stop") +
        "data: [DONE]\n\n",
      { headers: { "content-type": "text/event-stream" } },
    );
  },
});

let rootId: string | undefined;
let snapshot: Awaited<ReturnType<Plugin.Context["agent"]["get"]>>["data"] | undefined;
let reloadAgents: (() => Promise<void>) | undefined;
let readAgent: (() => ReturnType<Plugin.Context["agent"]["get"]>) | undefined;
const boundary = process.env.NATIVE_AGENT_SNAPSHOT_BOUNDARY ?? "prompt";
const instanceScoped = process.env.NATIVE_AGENT_INSTANCE_SCOPED === "true";
let setups = 0;
const outputs: string[] = [];
const requestDefinitions: Array<{ system?: string; edit: string | undefined }> = [];
const snapshotPlugin: Plugin.Plugin = {
  id: "synthetic-swarm-context",
  async setup(ctx) {
    if (ctx.location.directory !== directory) return;
    setups++;
    reloadAgents = ctx.agent.reload;
    readAgent = () => ctx.agent.get({ agentID: agentId });
    let pinned = false;
    const pin = async () => {
      if (pinned) return;
      if (boundary === "prompt") {
        if (!snapshot) {
          const selected = await ctx.agent.get({ agentID: agentId }).catch(() => undefined);
          if (!selected || selected.data.mode === "subagent" || selected.data.hidden) {
            throw new Error("Native OpenCode agent is unavailable for primary execution");
          }
          snapshot = structuredClone(selected.data);
        }
      }
      await ctx.agent.transform((agents) => {
        const found = agents.get(agentId);
        if (boundary === "setup") {
          if (!found) return;
          snapshot ??= structuredClone(found);
        }
        agents.update(agentId, (agent) => {
          for (const key of Object.keys(agent))
            delete (agent as unknown as Record<string, unknown>)[key];
          Object.assign(agent, structuredClone(snapshot));
        });
      });
      pinned = true;
    };
    if (boundary === "setup") await pin();
    await ctx.session.hook("prompt", async (event) => {
      if (event.sessionID === rootId && (boundary === "setup" || instanceScoped)) await pin();
    });
    await ctx.session.hook("title", (event) => {
      event.result = "synthetic task";
    });
    await ctx.session.hook("context", async (event) => {
      if (event.sessionID !== rootId) return;
      const effective = (await ctx.agent.get({ agentID: event.agent })).data;
      requestDefinitions.push({
        system: effective.system,
        edit: effective.permissions.findLast((rule) => rule.action === "edit")?.effect,
      });
      if (boundary === "setup" || instanceScoped) {
        event.system.push({ type: "text", text: swarmMarker });
      }
    });
  },
};
const host = await OpenCode.create({
  database: { path: ":memory:" },
  config: {
    directory: process.env.OPENCODE_CONFIG_DIR,
    claude: false,
    content: JSON.stringify({
      model: "helmcode/glm5.3",
      provider: {
        helmcode: {
          env: [],
          npm: "@ai-sdk/openai-compatible",
          options: {
            apiKey: "synthetic-not-a-credential",
            baseURL: `http://127.0.0.1:${server.port}/v1`,
          },
          models: {
            "glm5.3": {
              name: "Synthetic model",
              tool_call: true,
              limit: { context: 32000, output: 1000 },
            },
          },
        },
      },
    }),
  },
  instructions: { claude: false },
  models: { fetch: false },
  fs: { filewatcher: false, fff: false },
  // All SDK HTTP egress must go to the deterministic loopback server.
  fetch: async (input, init) => {
    const url = new URL(
      typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
    );
    if (url.origin !== `http://127.0.0.1:${server.port}`) {
      throw new Error("Non-loopback egress blocked by native-agent fixture");
    }
    return fetch(input, init);
  },
  ...(instanceScoped
    ? {
        instances: {
          key: () => "synthetic-attempt-1",
          configure: () => ({ plugins: [snapshotPlugin] }),
        },
      }
    : {
        plugins: [
          snapshotPlugin,
          ...(boundary === "prompt"
            ? [
                createOpencodeSwarmPlugin(
                  {
                    apiUrl: `http://127.0.0.1:${server.port}`,
                    apiKey: "synthetic",
                    agentId: "synthetic-worker",
                    taskId: "synthetic-task",
                    isLead: false,
                  },
                  {
                    nativeAgent: {
                      id: agentId,
                      rootSessionId: () => rootId,
                      systemPrompt: swarmMarker,
                      authorize: async () => {
                        if (!readAgent) throw new Error("No agent for synthetic approval");
                        if (!rootId) throw new Error("No root for synthetic approval");
                        return fingerprintOpencodeAgent(
                          nativeApprovalArtifact(
                            (await readAgent()).data,
                            nativeInstructionsFromRaw(
                              await host.experimental.session.contextRaw({
                                sessionID: rootId,
                                includePrompt: true,
                              }),
                            ),
                          ),
                        );
                      },
                      readInstructions: async (sessionID) =>
                        nativeInstructionsFromRaw(
                          await host.experimental.session.contextRaw({
                            sessionID,
                            includePrompt: true,
                          }),
                        ),
                    },
                  },
                ),
              ]
            : []),
        ],
      }),
  log: { level: "error", emit: () => {} },
});

try {
  const location = { directory };
  const session = await host.sessions.create({
    location,
    agent: agentId,
    model: { providerID: "helmcode", id: "glm5.3" },
  });
  rootId = session.id;
  const toolDecision = async (action: string) =>
    host.permission.create({
      sessionID: session.id,
      action,
      resources: [action === "edit" ? "file.ts" : "echo synthetic"],
    });
  const prompt = async () => {
    const controller = new AbortController();
    const done = (async () => {
      for await (const event of host.events.subscribe({ signal: controller.signal })) {
        const data = event.data as { sessionID?: string; error?: unknown };
        if (data.sessionID !== session.id) continue;
        if (event.type === "session.text.ended") outputs.push(event.data.text);
        if (event.type === "session.execution.succeeded") return;
        if (event.type === "session.execution.failed")
          throw new Error(`Synthetic prompt failed: ${JSON.stringify(data.error)}`);
      }
      throw new Error("Synthetic event stream ended");
    })();
    try {
      await host.sessions.prompt({
        sessionID: session.id,
        text: "Return synthetic output",
        delivery: "queue",
      });
      await done;
    } finally {
      controller.abort();
      await done.catch(() => {});
    }
  };
  if (scenario === "late-instructions") {
    await prompt();
    await host.sessions.instructions.entry.put({
      sessionID: session.id,
      key: "late-source",
      value: "UNAPPROVED_LATE_INSTRUCTIONS",
    });
    let denied = false;
    try {
      await prompt();
    } catch {
      denied = true;
    }
    console.log(JSON.stringify({ denied, requests: requests.length }));
  } else if (scenario !== "allowed") {
    let denied = false;
    try {
      await prompt();
    } catch {
      denied = true;
    }
    console.log(JSON.stringify({ denied, requests: requests.length }));
  } else {
    await prompt();
    const resolved = (await readAgent!()).data;
    const initialEdit = await toolDecision("edit");
    const initialShell = await toolDecision("shell");
    const delegation = await host.permission.create({
      sessionID: session.id,
      action: "subagent",
      resources: ["synthetic-denied-child"],
    });
    const allowedDelegation = await host.permission.create({
      sessionID: session.id,
      action: "subagent",
      resources: ["synthetic-reader"],
    });
    const ask = await host.permission.create({
      sessionID: session.id,
      action: "synthetic-ask",
      resources: ["fixture"],
    });
    writeFileSync(agentFile, definition("SYNTHETIC_NATIVE_REVIEWER_B", "allow"));
    // Explicit reload is deterministic, rather than waiting for filesystem watchers.
    await host.location.reload();
    await reloadAgents?.();
    const afterReload = (await readAgent!()).data;
    const editAfterReload = await toolDecision("edit");
    await prompt();
    // Use the current session's instance after reactivation, not just stale
    // methods captured from an instance that existed before location.reload().
    const currentEditAfterReload = await toolDecision("edit");
    const persisted = await host.sessions.get({ sessionID: session.id });
    console.log(
      JSON.stringify({
        agent: persisted.agent,
        nativeSystem: resolved.system,
        afterReloadSystem: afterReload.system,
        initialEdit: initialEdit.effect,
        initialShell: initialShell.effect,
        delegation: delegation.effect,
        allowedDelegation: allowedDelegation.effect,
        ask: ask.effect,
        editAfterReload: editAfterReload.effect,
        currentEditAfterReload: currentEditAfterReload.effect,
        setups,
        outputs,
        requestDefinitions,
        requests: requests.map((request) => {
          const messages = JSON.stringify(request.messages);
          return {
            model: request.model,
            nativeA: messages.includes(nativeMarker),
            nativeB: messages.includes("SYNTHETIC_NATIVE_REVIEWER_B"),
            swarmEnvelopeCount: messages.match(/SYNTHETIC_SWARM_ENVELOPE/g)?.length ?? 0,
          };
        }),
      }),
    );
  }
} finally {
  await host.close();
  server.stop(true);
}
