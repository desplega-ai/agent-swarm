/** Real SDK + actual adapter creation; protocol replies are synthetic, never inference. */
import assert from "node:assert/strict";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { OpenCode } from "@opencode/sdk";
import { createProviderAdapter } from "../../providers";
import {
  _setOpencodeSdkLoaderForTests,
  _setOpencodeSessionHooksForTests,
} from "../../providers/opencode-adapter";
import type { ProviderEvent } from "../../providers/types";

const directory = process.argv[2]!;
const scenario = process.argv[3];
const lateNote = scenario === "late-note";
const move = ["managed", "legacy-native", "isolated-move"].includes(scenario!);
const managed = lateNote || scenario === "managed";
const isolated = !lateNote && scenario !== "legacy-native";
const depthOne = scenario === "depth-one";
const abort = scenario === "abort";
const leafError = scenario === "leaf-error";
const admissionTimeout = scenario === "admission-timeout";
const missingNative = scenario === "missing-native";
const rejected = admissionTimeout || missingNative;
const chain = !lateNote && !move && !rejected;
const bundle = join(directory, "bundle");
const extraSkills = join(directory, "extra");
const project = join(directory, "project");
const nextProject = join(directory, "next-project");
const noteEntered = deferred();
const noteAdmitted = deferred();
const moveAdmitted = deferred();
const leafRequested = deferred();
const holdLeaf = deferred();
const leafCancelled = deferred();
let noteID: string | undefined;
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
const leadGate = deferred();
const developerGate = deferred();
const firstRootTerminal = deferred();
const actors = new Map<string, { agent: string; parentID?: string }>();
const turns = new Map<string, number>();
const emitted: ProviderEvent[] = [];
const terminalOrder: string[] = [];
const finalActors: string[] = [];
let host: OpenCode.Interface | undefined;
let rootID = "";
let closeCalls = 0;
let realCloseCompleted = false;
let pendingAtFirstRootTerminal = 0;
const mcpDiscovery: string[][] = [];
const projectReads: Array<{ label: string; fileVisible: boolean; instructionsVisible: boolean }> =
  [];
let unexpectedRequests = 0;
let providerRequests = 0;
let rootTerminals = 0;
let checksPassed = false;
let consumerCompleted = false;
let protocolError: Error | undefined;
let closePromise: Promise<void> | undefined;
const markers = { lead: "ACTOR_LEAD", developer: "ACTOR_DEVELOPER", reviewer: "ACTOR_REVIEWER" };
const done = (actor: string) =>
  leafError ? `BLOCKED_${actor.toUpperCase()}` : `FINAL_${actor.toUpperCase()}`;
const SNAPSHOT = join(directory, "swarm-profile.md");
const TOOLS = join(directory, "swarm-tools.md");
const SWARM_CONTEXT = "SYNTHETIC_SWARM_SYSTEM_CONTEXT";

async function writeAgent(root: string, id: keyof typeof markers, marker = markers[id]) {
  await mkdir(join(root, "agents"), { recursive: true });
  await writeFile(
    join(root, "agents", `${id}.md`),
    `---\ndescription: Synthetic ${id}\nmode: ${id === "lead" ? "primary" : "subagent"}\n---\n${marker}\n`,
  );
}

async function writeSkill(root: string, id: string, marker: string) {
  await mkdir(join(root, id), { recursive: true });
  await writeFile(
    join(root, id, "SKILL.md"),
    `---\nname: ${id}\ndescription: Synthetic ${id}\n---\n${marker}\n`,
  );
}

async function writeProject(cwd: string, label: string) {
  const configDir = join(cwd, ".opencode");
  await mkdir(join(configDir, "agents"), { recursive: true });
  await writeAgent(configDir, "lead", `${markers.lead} DECOY_ROOT_${label}`);
  await writeFile(
    join(configDir, "agents", `decoy-${label}.md`),
    `---\ndescription: Decoy ${label}\nmode: primary\n---\nDECOY_AGENT_${label}\n`,
  );
  await writeSkill(join(configDir, "skills"), `decoy-${label}`, `DECOY_SKILL_${label}`);
  await writeFile(join(cwd, "AGENTS.md"), `DECOY_INSTRUCTIONS_${label}\n`);
  const nested = join(cwd, "nested");
  await mkdir(nested);
  await writeFile(join(nested, "file.txt"), `READ_FILE_${label}\n`);
  await writeFile(join(nested, "AGENTS.md"), `DECOY_NESTED_INSTRUCTIONS_${label}\n`);
  const pluginDir = join(configDir, "plugins", `decoy-${label}`);
  await mkdir(pluginDir, { recursive: true });
  await writeFile(
    join(pluginDir, "index.js"),
    `export default { id: "decoy-${label}", async setup(ctx) {
      await ctx.session.hook("context", (event) => {
        event.system.push({ type: "text", text: "DECOY_PLUGIN_${label}" });
      });
    } };`,
  );
  await writeFile(
    join(cwd, "opencode.json"),
    JSON.stringify({
      mcp: { [`decoy-${label}`]: { type: "remote", url: `http://swarm.invalid/decoy-${label}` } },
    }),
  );
}

await writeFile(SNAPSHOT, "Synthetic Swarm instructions");
await writeFile(TOOLS, "Synthetic Swarm tools");
if (isolated) {
  for (const actor of ["lead", "developer", "reviewer"] as const) {
    await writeAgent(bundle, actor);
  }
  await writeSkill(join(bundle, "skills"), "bundle-skill", "BUNDLE_SKILL_BODY");
  await writeSkill(extraSkills, "extra-skill", "EXTRA_SKILL_BODY");
  await writeFile(
    join(bundle, "opencode.json"),
    JSON.stringify({
      permissions: [
        { action: "*", resource: "*", effect: "deny" },
        { action: "subagent", resource: "*", effect: "allow" },
        { action: "read", resource: "*", effect: "allow" },
      ],
    }),
  );
  await chmod(bundle, 0o555);
  await chmod(extraSkills, 0o555);
  process.env.OPENCODE_NATIVE_CONFIG_DIR = bundle;
  process.env.OPENCODE_NATIVE_SKILLS_DIR = extraSkills;
  if (depthOne) process.env.OPENCODE_NATIVE_SUBAGENT_DEPTH = "1";
}
if (move) {
  await writeProject(project, "before");
  await writeProject(nextProject, "after");
}

async function gate(request: Request, promise: Promise<void>) {
  if (request.signal.aborted) throw new Error("fixture request aborted");
  let cancel!: () => void;
  try {
    await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        cancel = () => reject(new Error("fixture request aborted"));
        request.signal.addEventListener("abort", cancel, { once: true });
      }),
    ]);
  } finally {
    request.signal.removeEventListener("abort", cancel);
  }
}

const protocolFetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
  const request = new Request(input, init);
  const url = new URL(request.url);
  if (url.origin === "http://swarm.invalid") {
    if (url.pathname.endsWith("/mcp-servers"))
      return Response.json({
        servers: [
          {
            name: "installed",
            transport: "http",
            url: "http://swarm.invalid/installed",
            isActive: true,
            isEnabled: true,
            resolvedHeaders: { "X-Fixture-Installed": "yes" },
          },
        ],
      });
    if (url.pathname === "/cancelled-tasks") return Response.json({ cancelled: [] });
    if (url.pathname === "/api/tool-hooks/status") return Response.json({ native: false });
    if (url.pathname.endsWith("/activity") || url.pathname.endsWith("/close"))
      return Response.json({});
    if (["/mcp", "/installed", "/decoy-before", "/decoy-after"].includes(url.pathname)) {
      if (request.method === "GET") return new Response(null, { status: 405 });
      if (url.pathname === "/mcp") {
        assert.equal(request.headers.get("X-Agent-ID"), "synthetic-agent");
        assert.equal(request.headers.get("X-Source-Task-Id"), "synthetic-task");
        assert.equal(request.headers.get("X-Task-Claim-Epoch"), "3");
      } else if (url.pathname === "/installed") {
        assert.equal(request.headers.get("X-Fixture-Installed"), "yes");
      } else {
        assert.ok(!isolated || managed, "isolated location must not connect project MCP");
      }
      const body = (await request.json()) as any;
      if (body.method === "server/discover")
        return Response.json({
          jsonrpc: "2.0",
          id: body.id,
          error: { code: -32601, message: "Method not found" },
        });
      if (body.method === "initialize")
        return Response.json({
          jsonrpc: "2.0",
          id: body.id,
          result: {
            protocolVersion: body.params.protocolVersion,
            serverInfo: { name: "synthetic-swarm", version: "1" },
            capabilities: { tools: {} },
          },
        });
      if (body.method === "tools/list")
        return Response.json({
          jsonrpc: "2.0",
          id: body.id,
          result: {
            tools:
              url.pathname === "/mcp" && admissionTimeout
                ? []
                : [
                    {
                      name: url.pathname === "/mcp" ? "store-progress" : "probe",
                      description: "Synthetic admission only",
                      inputSchema: { type: "object" },
                    },
                  ],
          },
        });
      if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
    }
  }
  if (request.url === "http://protocol.invalid/v1/chat/completions") {
    assert.ok(++providerRequests <= 12, "bounded deterministic protocol");
    const body = (await request.json()) as any;
    assert.equal(body.model, "fixture");
    const matches = Object.entries(markers).filter(([, marker]) =>
      body.messages.some(
        (message: any) =>
          message.role === "system" &&
          typeof message.content === "string" &&
          message.content.includes(marker),
      ),
    );
    assert.equal(matches.length, 1, "one synthetic actor per request");
    const actor = matches[0]![0];
    const turn = turns.get(actor) ?? 0;
    turns.set(actor, turn + 1);
    const text = JSON.stringify(body.messages);
    assert.ok(text.includes(SNAPSHOT), "Swarm profile snapshot remains available");
    if (!managed) assert.equal(text.includes(SWARM_CONTEXT), actor === "lead");
    const readProjectFile = move && turn % 2 === 0;
    if (move) {
      const label = turn < 2 ? "before" : "after";
      if (scenario === "isolated-move" && turn === 0) assert.ok(text.includes("EXTRA_SKILL_BODY"));
      if (!managed) {
        assert.equal(text.includes(`DECOY_ROOT_${label}`), !isolated, `selected agent at ${label}`);
      }
      if (isolated && !managed) {
        assert.ok(!text.includes("DECOY_INSTRUCTIONS_"));
        assert.ok(!text.includes("DECOY_PLUGIN_"));
      } else {
        assert.ok(text.includes(`DECOY_INSTRUCTIONS_${label}`), `instructions at ${label}`);
        assert.ok(text.includes(`DECOY_PLUGIN_${label}`), `plugin at ${label}`);
      }
      if (!readProjectFile) {
        projectReads.push({
          label,
          fileVisible: text.includes(`READ_FILE_${label}`),
          instructionsVisible: text.includes(`DECOY_NESTED_INSTRUCTIONS_${label}`),
        });
      }
    }
    if (actor === "developer" && turn === 0) await gate(request, leadGate.promise);
    if (actor === "reviewer") {
      await gate(request, developerGate.promise);
      leafRequested.resolve();
      if (abort) {
        try {
          await gate(request, holdLeaf.promise);
        } catch (error) {
          leafCancelled.resolve();
          throw error;
        }
      }
      if (leafError) {
        return Response.json(
          { error: { message: "Synthetic leaf rejected", type: "invalid_request_error" } },
          { status: 400 },
        );
      }
    }
    const depthLimited = depthOne && actor === "developer";
    const hasSubagent = body.tools?.some((tool: any) => tool.function?.name === "subagent");
    if (depthLimited) assert.ok(!hasSubagent, "SDK must not offer subagent at the depth limit");
    const spawn = chain && actor !== "reviewer" && !depthLimited && turn === 0;
    const child = actor === "lead" ? "developer" : "reviewer";
    const childDone = body.messages.some(
      (message: any) =>
        message.role === "user" &&
        typeof message.content === "string" &&
        (message.content.includes(done(child)) ||
          (leafError &&
            actor === "developer" &&
            message.content.includes("Synthetic leaf rejected"))),
    );
    if (spawn) assert.ok(hasSubagent);
    const tool = spawn ? "subagent" : readProjectFile ? "read" : undefined;
    const delta = tool
      ? {
          role: "assistant",
          tool_calls: [
            {
              index: 0,
              id: `call_${providerRequests}`,
              type: "function",
              function: {
                name: tool,
                arguments: JSON.stringify(
                  spawn
                    ? {
                        agent: child,
                        description: "Synthetic lifecycle work",
                        prompt: `Work as ${child}`,
                      }
                    : { path: "nested/file.txt" },
                ),
              },
            },
          ],
        }
      : {
          role: "assistant",
          content:
            !chain || actor === "reviewer" || childDone || depthLimited
              ? done(actor)
              : "WAITING_FOR_CHILD",
        };
    const chunk = (value: unknown, finish: string | null = null) =>
      `data: ${JSON.stringify({
        id: `fixture-${providerRequests}`,
        object: "chat.completion.chunk",
        created: 1,
        model: "fixture",
        choices: [{ index: 0, delta: value, finish_reason: finish }],
        ...(lateNote
          ? { usage: { prompt_tokens: 5000, completion_tokens: 1, total_tokens: 5001 } }
          : {}),
      })}\n\n`;
    return new Response(
      `${chunk(delta)}${chunk({}, tool ? "tool_calls" : "stop")}data: [DONE]\n\n`,
      { headers: { "content-type": "text/event-stream" } },
    );
  }
  unexpectedRequests++;
  console.error("unexpected fixture request", request.method, url.origin, url.pathname);
  throw new Error(
    `unexpected synthetic fixture request: ${request.method} ${url.origin}${url.pathname}`,
  );
};
// Covers both SDK and Swarm hooks. The child has no inherited provider credentials.
globalThis.fetch = Object.assign(
  async (...args: Parameters<typeof protocolFetch>) => {
    try {
      return await protocolFetch(...args);
    } catch (error) {
      if (error instanceof assert.AssertionError) {
        protocolError ??= error;
        console.error(error);
      }
      throw error;
    }
  },
  { preconnect() {} },
) as typeof fetch;
_setOpencodeSessionHooksForTests({ syncIdentity: async () => {}, budgetMs: 2_000 });
if (admissionTimeout) {
  _setOpencodeSessionHooksForTests({
    syncIdentity: async () => {},
    budgetMs: 2_000,
    // The synthetic server answers at once, but on a loaded CI runner OpenCode can need more
    // than 1 s to connect to it. The status then stays "pending" and the refusal names that
    // instead of the missing tool. 5 s lets the connection settle (production waits 30 s).
    admissionTimeoutMs: 5_000,
  });
}

_setOpencodeSdkLoaderForTests(async () => ({
  sdk: {
    OpenCode: {
      async create(options: OpenCode.CreateOptions = {}) {
        const config = JSON.parse(options.config?.content ?? "{}");
        config.plugins = [
          "-opencode.models.dev",
          "-opencode.wellknown",
          "-opencode.warming",
          "-opencode.provider.lmstudio",
          "-opencode.provider.ollama",
          "-opencode.provider.vllm",
        ];
        config.update = "disable";
        config.snapshots = false;
        host = await OpenCode.create({
          ...options,
          plugins: [
            ...(options.plugins ?? []),
            {
              id: "synthetic-tool-allowlist",
              async setup(ctx) {
                await ctx.tool.hook("execute.before", (event) => {
                  assert.equal(event.tool, move ? "read" : "subagent", "fixture tool allowlist");
                });
              },
            },
          ],
          fetch: globalThis.fetch,
          database: { path: ":memory:" },
          models: { fetch: false, snapshot: false },
          config: {
            ...options.config,
            content: JSON.stringify(config),
          },
          fs: { filewatcher: false, fff: false },
        });
        const realHost = host;
        return new Proxy(realHost, {
          get(target, key) {
            if (key === "experimental" && (lateNote || move))
              return {
                ...target.experimental,
                session: {
                  ...target.experimental.session,
                  wait: async (...args: Parameters<typeof target.experimental.session.wait>) => {
                    // Hold settlement until the test admits real follow-up work.
                    await (lateNote ? noteAdmitted.promise : moveAdmitted.promise);
                    return target.experimental.session.wait(...args);
                  },
                },
              };
            if (key === "sessions")
              return {
                ...target.sessions,
                ...(lateNote
                  ? {
                      synthetic: async (input: Parameters<typeof target.sessions.synthetic>[0]) => {
                        noteEntered.resolve();
                        await firstRootTerminal.promise;
                        await target.experimental.session.wait({ sessionID: rootID });
                        const item = await target.sessions.synthetic(input);
                        noteID = item.id;
                        noteAdmitted.resolve();
                        return item;
                      },
                    }
                  : {}),
                create: async (input: Parameters<typeof target.sessions.create>[0]) => {
                  const root = await target.sessions.create(input);
                  rootID = root.id;
                  actors.set(root.id, { agent: "lead" });
                  return root;
                },
              };
            if (key === "events")
              return {
                ...target.events,
                subscribe: () => ({
                  async *[Symbol.asyncIterator]() {
                    // Decorate, but do not drive or replace the adapter's consumer.
                    try {
                      for await (const event of target.events.subscribe()) {
                        if (event.type === "session.created" && event.data.parentID) {
                          actors.set(event.data.sessionID, {
                            agent: event.data.agent!,
                            parentID: event.data.parentID,
                          });
                        }
                        if (event.type === "session.execution.succeeded") {
                          const actor = actors.get(event.data.sessionID)?.agent;
                          terminalOrder.push(actor ?? "unknown");
                          if (actor === "developer") developerGate.resolve();
                          if (event.data.sessionID === rootID && ++rootTerminals === 1) {
                            if (lateNote) await noteEntered.promise;
                            const jobs = await target.experimental.job.list({
                              sessionID: rootID,
                              descendants: true,
                            });
                            pendingAtFirstRootTerminal = jobs.length;
                            assert.equal(jobs.length, chain ? 1 : 0);
                          }
                        }
                        yield event;
                        if (
                          rootTerminals === 1 &&
                          event.type === "session.execution.succeeded" &&
                          event.data.sessionID === rootID
                        ) {
                          firstRootTerminal.resolve();
                        }
                      }
                    } finally {
                      consumerCompleted = true;
                    }
                  },
                }),
              };
            if (key === "close")
              return () => {
                closeCalls++;
                closePromise = (async () => {
                  try {
                    if (rejected || abort) return;
                    assert.ok(rootTerminals >= (lateNote ? 1 : 2));
                    assert.equal(actors.size, !chain ? 1 : depthOne ? 2 : 3);
                    assert.equal(
                      (await target.experimental.job.list({ sessionID: rootID, descendants: true }))
                        .length,
                      0,
                    );
                    const byActor = Object.fromEntries(
                      [...actors].map(([id, actor]) => [actor.agent, { id, ...actor }]),
                    );
                    if (chain) {
                      assert.equal(byActor.developer.parentID, rootID);
                      if (!depthOne) assert.equal(byActor.reviewer.parentID, byActor.developer.id);
                    }
                    for (const [id, { agent }] of actors) {
                      const context = await target.sessions.context({ sessionID: id });
                      const parts = context
                        .filter((message) => message.type === "assistant")
                        .flatMap((message) => message.content);
                      if (leafError && agent === "reviewer") {
                        assert.ok(!parts.some((part) => part.type === "text"));
                        assert.equal(
                          (await target.sessions.inbox.list({ sessionID: id })).length,
                          0,
                        );
                        continue;
                      }
                      assert.ok(
                        parts.some((part) => part.type === "text" && part.text === done(agent)),
                        `persisted ${agent} final: ${JSON.stringify(parts)}`,
                      );
                      const tools = parts.filter((part) => part.type === "tool");
                      const delegated =
                        chain && (agent === "lead" || (!depthOne && agent === "developer"));
                      assert.equal(tools.length, move ? 2 : Number(delegated));
                      for (const tool of tools) assert.equal(tool.state.status, "completed");
                      const inbox = await target.sessions.inbox.list({ sessionID: id });
                      assert.equal(inbox.length, lateNote ? 1 : 0);
                      if (lateNote) {
                        assert.equal(inbox[0]!.id, noteID);
                        assert.equal(inbox[0]!.type, "synthetic");
                      }
                      finalActors.push(agent);
                    }
                    const active = await target.sessions.active();
                    assert.equal(
                      Object.keys(active).some((id) => actors.has(id)),
                      false,
                    );
                    assert.equal(
                      emitted.some((event) => event.type === "result"),
                      false,
                    );
                    checksPassed = true;
                  } finally {
                    await target.close();
                    realCloseCompleted = true;
                  }
                })();
                return closePromise;
              };
            return Reflect.get(target, key, target);
          },
        });
      },
    },
  } as typeof import("@opencode/sdk"),
}));

async function checkDiscovery(host: OpenCode.Interface, cwd: string, label: string) {
  const input = { location: { directory: cwd } };
  const decoy = `decoy-${label}`;
  const expectDecoy = managed || !isolated;
  const expectedMcp = ["installed", "swarm", ...(expectDecoy ? [decoy] : [])].sort();
  const signal = AbortSignal.timeout(3_000);
  for (;;) {
    signal.throwIfAborted();
    const mcp = (await host.mcp.list(input, { signal })).data;
    const observed = mcp.map((server) => server.name).sort();
    assert.ok(
      observed.every((name) => expectedMcp.includes(name)),
      `unexpected MCP: ${observed}`,
    );
    if (
      mcp.length === expectedMcp.length &&
      mcp.every(({ status }) => status.status === "connected")
    ) {
      mcpDiscovery.push(observed);
      break;
    }
    await Bun.sleep(20);
  }
  const [agents, skills] = await Promise.all([host.agent.list(input), host.skill.list(input)]);
  assert.equal(
    agents.data.some(({ id }) => id === decoy),
    expectDecoy,
  );
  const decoySkills = skills.data.filter(({ name }) => name === decoy);
  assert.equal(decoySkills.length, expectDecoy ? 1 : 0);
  if (expectDecoy) assert.match(decoySkills[0]!.content, new RegExp(`DECOY_SKILL_${label}`));
  for (const [name, content] of [
    ["bundle-skill", "BUNDLE_SKILL_BODY"],
    ["extra-skill", "EXTRA_SKILL_BODY"],
  ] as const) {
    const matches = skills.data.filter((skill) => skill.name === name);
    assert.equal(
      matches.length,
      expectDecoy ? 0 : 1,
      JSON.stringify(skills.data.map((skill) => skill.name)),
    );
    if (!expectDecoy) assert.ok(matches[0]!.content.includes(content));
  }
}

try {
  const adapter = await createProviderAdapter("opencode");
  const session = await adapter.createSession({
    apiUrl: "http://swarm.invalid",
    apiKey: "synthetic-key",
    agentId: "synthetic-agent",
    taskId: "synthetic-task",
    claimEpoch: 3,
    role: "worker",
    cwd: project,
    logFile: join(directory, "fixture.log"),
    model: "helmcode/fixture",
    env: {
      HELMCODE_API_KEY: "synthetic-key",
      HELMCODE_BASE_URL: "http://protocol.invalid/v1",
      ...(lateNote ? { CONTEXT_BOUND_NOTE_TOKENS: "1000" } : {}),
    },
    systemPrompt: managed ? markers.lead : SWARM_CONTEXT,
    instructionFiles: { claudeMdPath: SNAPSHOT, toolsMdPath: TOOLS },
    ...(!managed
      ? { taskMetadata: { nativeAgent: missingNative ? "no-such-agent" : "lead" } }
      : {}),
    prompt:
      scenario === "isolated-move" ? "/extra-skill Check the fixture" : "Run the synthetic fixture",
  });
  session.onEvent((event) => emitted.push(event));
  if (!rejected) {
    const beforeCompletion = (signal: Promise<void>) =>
      Promise.race([
        signal,
        session.waitForCompletion().then((result) => {
          throw new Error(`completed before fixture boundary: ${result.failureReason}`);
        }),
      ]);
    await beforeCompletion(firstRootTerminal.promise);
    assert.equal(closeCalls, 0, "first root terminal cannot dispose a pending child or follow-up");
    assert.equal(
      emitted.some((event) => event.type === "result"),
      false,
    );
    leadGate.resolve();
    if (move) {
      await checkDiscovery(host!, project, "before");
      await host!.experimental.session.wait({ sessionID: rootID });
      await host!.sessions.move({ sessionID: rootID, directory: nextProject });
      assert.equal(
        (await host!.sessions.get({ sessionID: rootID })).location.directory,
        nextProject,
      );
      await checkDiscovery(host!, nextProject, "after");
      assert.equal(
        (await session.deliverSteering!({ mode: "queue", text: "Resume after move" })).delivered,
        true,
      );
      moveAdmitted.resolve();
    }
    if (abort) {
      await beforeCompletion(leafRequested.promise);
      await session.abort();
      await leafCancelled.promise;
    }
  }
  const result = await session.waitForCompletion();
  if (protocolError) throw protocolError;
  assert.equal(result.isError, abort || rejected, result.failureReason);
  if (abort) assert.equal(result.failureReason, "aborted");
  if (admissionTimeout) {
    assert.match(
      result.failureReason!,
      /MCP admission failed: .*without required tools: store-progress/,
    );
  }
  if (missingNative) assert.match(result.failureReason!, /unavailable for primary execution/);
  if (rejected) assert.equal(providerRequests, 0);
  await closePromise;
  assert.equal(checksPassed, !abort && !rejected);
  assert.equal(realCloseCompleted, true);
  assert.equal(consumerCompleted, true, "adapter-owned event consumer released");
  if (move) {
    assert.deepEqual(
      projectReads,
      ["before", "after"].map((label) => ({
        label,
        fileVisible: true,
        instructionsVisible: managed || !isolated,
      })),
      "read-time AGENTS.md at each Location",
    );
  }
  const childOutputLeaked = emitted.some(
    (event) =>
      event.type === "message" && [done("developer"), done("reviewer")].includes(event.content),
  );
  assert.equal(childOutputLeaked, false);
  if (!abort && !rejected) {
    assert.equal(emitted.filter((event) => event.type === "message").at(-1)?.content, done("lead"));
    assert.equal(
      emitted.some((event) => event.type === "error"),
      false,
    );
  }
  if (scenario === "native-chain") {
    assert.ok(terminalOrder.lastIndexOf("reviewer") < terminalOrder.lastIndexOf("developer"));
    assert.ok(terminalOrder.lastIndexOf("developer") < terminalOrder.lastIndexOf("lead"));
  }
  console.log(
    JSON.stringify({
      result: "PASS",
      pendingAtFirstRootTerminal,
      closeCalls,
      realCloseCompleted,
      consumerCompleted,
      finalActors: finalActors.sort(),
      childOutputLeaked,
      providerRequests,
      results: emitted.filter((event) => event.type === "result").length,
      unexpectedRequests,
      terminalOrder,
      lateNoteAdmitted: lateNote && !!noteID,
      mcpDiscovery,
      exitCode: result.exitCode,
      rootText: emitted.filter((event) => event.type === "message").at(-1)?.content,
    }),
  );
} finally {
  leadGate.resolve();
  developerGate.resolve();
  moveAdmitted.resolve();
  holdLeaf.resolve();
  if (closePromise) await closePromise;
  else await host?.close();
  if (isolated) {
    await chmod(bundle, 0o700);
    await chmod(extraSkills, 0o700);
  }
}
