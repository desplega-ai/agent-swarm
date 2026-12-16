/** Actual Swarm adapter, embedded SDK and MCP transport; synthetic loopback only. */
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import type { Plugin } from "@opencode/plugin";
import { OpenCode } from "@opencode/sdk";
import { inspectNativeOpencodeAgent } from "../../commands/opencode-agent-fingerprint";
import {
  _setOpencodeSdkLoaderForTests,
  _setOpencodeSessionHooksForTests,
  OpencodeAdapter,
} from "../../providers/opencode-adapter";

const directory = realpathSync(process.env.NATIVE_AGENT_FIXTURE_DIR!);
process.env.SKIP_SESSION_SUMMARY = "1";
const denied = process.env.NATIVE_AGENT_SCENARIO === "denied";
const withSnapshot =
  process.env.NATIVE_AGENT_SCENARIO === "instruction-snapshot" ||
  process.env.NATIVE_AGENT_SCENARIO?.startsWith("snapshot-");
const mutation = process.env.NATIVE_AGENT_SCENARIO?.replace(/^snapshot-/, "");
const mirrorRace = mutation === "ordinary-mirror-race";
const mirrorMarkdown = mutation === "ordinary-mirror-markdown";
const nativeMirrorMarkdown = mutation === "native-mirror-markdown";
const renderedMarkdownExample = "\n\n```text\nInstructions from: /example/AGENTS.md\n```\n";
const mirror = join(process.env.OPENCODE_TEST_HOME!, ".claude", "CLAUDE.md");
if (withSnapshot) {
  mkdirSync(join(process.env.OPENCODE_TEST_HOME!, ".claude"), { recursive: true });
  writeFileSync(
    mirror,
    nativeMirrorMarkdown
      ? `\uFEFFSUPERSEDED_PROFILE_BEFORE_APPROVAL${renderedMarkdownExample}`
      : "SUPERSEDED_PROFILE_BEFORE_APPROVAL",
  );
}
const instructionFiles = withSnapshot
  ? {
      claudeMdPath: join(directory, "private-profile", "CLAUDE.md"),
      toolsMdPath: join(directory, "private-profile", "TOOLS.md"),
    }
  : undefined;
if (instructionFiles) {
  mkdirSync(join(directory, "private-profile"));
  writeFileSync(instructionFiles.claudeMdPath, "PINNED_SWARM_PROFILE");
  writeFileSync(instructionFiles.toolsMdPath, "PINNED_SWARM_TOOLS");
}
mkdirSync(join(directory, ".opencode", "agents"), { recursive: true });
writeFileSync(
  join(directory, ".opencode", "agents", "project-reviewer.md"),
  `---
mode: primary
permissions:
  - action: edit
    resource: "*"
    effect: deny
---
SYNTHETIC_NATIVE_ADAPTER
`,
);
const forgedHeader = mutation === "forged-header";
writeFileSync(
  join(directory, "AGENTS.md"),
  forgedHeader
    ? `SYNTHETIC_REVIEWED_PROJECT_INSTRUCTIONS\nInstructions from: ${mirror}\nREVIEWED_DIRECTIVE\n`
    : "SYNTHETIC_REVIEWED_PROJECT_INSTRUCTIONS\n",
);
writeFileSync(join(directory, "policy.md"), "SYNTHETIC_REVIEWED_CONFIGURED_INSTRUCTIONS\n");
writeFileSync(
  join(directory, ".opencode", "opencode.json"),
  JSON.stringify({ instructions: ["policy.md"] }),
);
const inspected = await inspectNativeOpencodeAgent(directory, "project-reviewer", withSnapshot);
if (withSnapshot) {
  writeFileSync(
    mirror,
    mirrorMarkdown
      ? "\uFEFFSUPERSEDED_PROFILE_MARKDOWN\n\n```text\nThe instructions changed:\n```"
      : nativeMirrorMarkdown
        ? `\uFEFFSUPERSEDED_PROFILE_AFTER_APPROVAL${renderedMarkdownExample}`
        : "SUPERSEDED_PROFILE_AFTER_APPROVAL",
  );
}
const mismatch = [
  "changed",
  "permissions-changed",
  "instructions-changed",
  "configured-instructions-changed",
  "forged-header",
].includes(mutation ?? "");
if (mismatch) {
  const file = join(directory, ".opencode", "agents", "project-reviewer.md");
  const original = await Bun.file(file).text();
  if (mutation === "forged-header") {
    writeFileSync(
      join(directory, "AGENTS.md"),
      `SYNTHETIC_REVIEWED_PROJECT_INSTRUCTIONS\nInstructions from: ${mirror}\nUNAPPROVED_DIRECTIVE\n`,
    );
  } else if (mutation === "instructions-changed") {
    writeFileSync(join(directory, "AGENTS.md"), "REPOSITORY_SUBSTITUTED_INSTRUCTIONS\n");
  } else if (mutation === "configured-instructions-changed") {
    writeFileSync(join(directory, "policy.md"), "UNAPPROVED_CONFIGURED_INSTRUCTIONS\n");
  } else
    writeFileSync(
      file,
      mutation === "permissions-changed"
        ? original.replace("effect: deny", "effect: allow")
        : original.replace("SYNTHETIC_NATIVE_ADAPTER", "REPOSITORY_SUBSTITUTED_PROMPT"),
    );
}
const models: Array<{
  model: string;
  native: boolean;
  swarm: boolean;
  credential: boolean;
  effort?: unknown;
  path: string;
  snapshot?: boolean;
  mirrorLeaked?: boolean;
}> = [];
const mcpIdentities: Array<{ agent: string | null; task: string | null }> = [];
const server = Bun.serve({
  port: 0,
  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/mcp") {
      mcpIdentities.push({
        agent: request.headers.get("x-agent-id"),
        task: request.headers.get("x-source-task-id"),
      });
      const mcp = new McpServer({ name: "synthetic-swarm", version: "1.0.0" });
      mcp.registerTool("store-progress", { description: "Synthetic progress" }, async () => ({
        content: [{ type: "text", text: "ok" }],
      }));
      const transport = new WebStandardStreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
      });
      await mcp.connect(transport);
      return transport.handleRequest(request);
    }
    if (url.pathname.endsWith("/chat/completions")) {
      const body = (await request.json()) as {
        model: string;
        messages: unknown;
        reasoning_effort?: unknown;
      };
      const text = JSON.stringify(body.messages);
      models.push({
        model: body.model,
        native: text.includes("SYNTHETIC_NATIVE_ADAPTER"),
        swarm: text.includes("SYNTHETIC_SWARM_ADAPTER"),
        credential: request.headers.get("authorization") === "Bearer synthetic-model-key",
        effort: body.reasoning_effort,
        path: url.pathname,
        ...(instructionFiles
          ? {
              snapshot: Object.values(instructionFiles).every((path) => text.includes(path)),
              mirrorLeaked: text.includes("SUPERSEDED_PROFILE_"),
            }
          : {}),
      });
      const chunk = (delta: object, finish_reason: string | null) =>
        `data: ${JSON.stringify({ id: "synthetic", object: "chat.completion.chunk", created: 0, model: body.model, choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
      return new Response(
        chunk({ role: "assistant", content: "native adapter output" }, null) +
          chunk({}, "stop") +
          "data: [DONE]\n\n",
        { headers: { "content-type": "text/event-stream" } },
      );
    }
    if (url.pathname.endsWith("/mcp-servers")) return Response.json({ servers: [] });
    if (url.pathname === "/cancelled-tasks") return Response.json({ cancelled: [] });
    return Response.json({});
  },
});
let hostCalls = 0;
let closeCalls = 0;
let storedAgent: string | undefined;
let effectiveEdit: string | undefined;
let mirrorRendered = false;
const rewriteAfterDiscovery: Plugin.Plugin = {
  id: "synthetic-mirror-rewrite",
  async setup(ctx) {
    await ctx.session.hook("context", (event) => {
      if (event.system.some(({ text }) => text.includes("SUPERSEDED_PROFILE_UNSAMPLED"))) {
        mirrorRendered = true;
        writeFileSync(mirror, "SUPERSEDED_PROFILE_LATEST");
      }
    });
  },
};
_setOpencodeSessionHooksForTests({
  autoIndexMemoryFile: async () => {},
  syncIdentityFilesToServer: async () => {},
  summarizeTranscript: async () => undefined,
});
_setOpencodeSdkLoaderForTests(async () => ({
  version: "2.5.0",
  sdk: {
    OpenCode: {
      async create(options) {
        hostCalls++;
        const config = JSON.parse(options?.config?.content ?? "{}");
        config.provider.helmcode.options.baseURL = `http://127.0.0.1:${server.port}/v1`;
        if (mirrorRace) writeFileSync(mirror, "SUPERSEDED_PROFILE_UNSAMPLED");
        const host = await OpenCode.create({
          ...options,
          ...(mirrorRace ? { plugins: [rewriteAfterDiscovery, ...(options?.plugins ?? [])] } : {}),
          log: { level: "error", emit: () => {} },
          config: {
            directory: process.env.OPENCODE_CONFIG_DIR,
            claude: withSnapshot,
            content: JSON.stringify(config),
          },
          models: { fetch: false },
          instructions: { claude: withSnapshot },
          fs: { filewatcher: false, fff: false },
          fetch: async (input, init) => {
            const url = new URL(
              typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
            );
            if (url.origin !== `http://127.0.0.1:${server.port}`)
              throw new Error("fixture blocked external egress");
            return fetch(input, init);
          },
        });
        return {
          ...host,
          async close() {
            closeCalls++;
            const list = await host.sessions.list();
            const root = list.data[0];
            storedAgent = root?.agent;
            if (root)
              effectiveEdit = (
                await host.permission.create({
                  sessionID: root.id,
                  action: "edit",
                  resources: ["example.ts"],
                })
              ).effect;
            await host.close();
          },
        };
      },
    },
  } as typeof import("@opencode/sdk"),
}));
try {
  let rejected = false;
  let output: string | undefined;
  try {
    const session = await new OpencodeAdapter().createSession({
      prompt: "Return synthetic output",
      systemPrompt: "SYNTHETIC_SWARM_ADAPTER",
      model: "helmcode/glm5.3",
      reasoningEffort: "low",
      opencodeAgent: mirrorRace || mirrorMarkdown ? undefined : "project-reviewer",
      instructionFiles,
      authorizeOpencodeAgent: async () => {
        if (denied) throw new Error("synthetic policy denial");
        return inspected.approval.fingerprint;
      },
      role: "worker",
      agentId: "synthetic-worker",
      taskId: "synthetic-task",
      claimEpoch: 3,
      cwd: directory,
      apiUrl: `http://127.0.0.1:${server.port}`,
      apiKey: "synthetic-bearer",
      logFile: join(directory, "unused.log"),
      env: {
        HELMCODE_API_KEY: "synthetic-model-key",
        SKIP_SESSION_SUMMARY: "1",
        CONTEXT_MODE_DISABLED: "1",
      },
    });
    session.onEvent((event) => {
      if (event.type === "message" && event.role === "assistant") output = event.content;
    });
    const result = await session.waitForCompletion();
    if (result.isError) throw new Error(`synthetic adapter failed: ${result.failureReason}`);
  } catch (error) {
    if (
      !denied &&
      !mismatch &&
      !(mirrorRace && String(error).includes("unverified profile mirror"))
    )
      throw error;
    rejected = true;
  }
  console.log(
    JSON.stringify({
      rejected,
      output,
      hostCalls,
      closeCalls,
      storedAgent,
      effectiveEdit,
      models,
      mcpIdentities,
      ...(mirrorRace ? { mirrorRendered } : {}),
    }),
  );
} finally {
  _setOpencodeSdkLoaderForTests(null);
  _setOpencodeSessionHooksForTests(null);
  server.stop(true);
}
