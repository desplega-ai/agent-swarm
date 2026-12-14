/** Real SDK + actual adapter creation; protocol replies are synthetic, never inference. */
import assert from "node:assert/strict";
import { join } from "node:path";
import { OpenCode } from "@opencode/sdk";
import {
  _setOpencodeSdkLoaderForTests,
  _setOpencodeSessionHooksForTests,
  OpencodeAdapter,
} from "../../providers/opencode-adapter";
import type { ProviderEvent } from "../../providers/types";

const directory = process.argv[2]!;
const lateNote = process.argv[3] === "late-note";
const noteEntered = deferred();
const noteAdmitted = deferred();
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
let unexpectedRequests = 0;
let providerRequests = 0;
let rootTerminals = 0;
let checksPassed = false;
let consumerCompleted = false;
let closePromise: Promise<void> | undefined;
const markers = { lead: "ACTOR_LEAD", developer: "ACTOR_DEVELOPER", reviewer: "ACTOR_REVIEWER" };
const done = (actor: string) => `FINAL_${actor.toUpperCase()}`;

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
    if (url.pathname.endsWith("/mcp-servers")) return Response.json({ servers: [] });
    if (url.pathname === "/cancelled-tasks") return Response.json({ cancelled: [] });
    if (url.pathname === "/api/tool-hooks/status") return Response.json({ native: false });
    if (url.pathname.endsWith("/activity") || url.pathname.endsWith("/close"))
      return Response.json({});
    if (url.pathname === "/mcp") {
      if (request.method === "GET") return new Response(null, { status: 405 });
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
            tools: [
              {
                name: "store-progress",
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
    if (actor === "developer" && turn === 0) await gate(request, leadGate.promise);
    if (actor === "reviewer") await gate(request, developerGate.promise);
    const spawn = !lateNote && actor !== "reviewer" && turn === 0;
    const child = actor === "lead" ? "developer" : "reviewer";
    const childDone = body.messages.some(
      (message: any) =>
        message.role === "user" &&
        typeof message.content === "string" &&
        message.content.includes(done(child)),
    );
    if (spawn) assert.ok(body.tools.some((tool: any) => tool.function?.name === "subagent"));
    const delta = spawn
      ? {
          role: "assistant",
          tool_calls: [
            {
              index: 0,
              id: `call_${actor}`,
              type: "function",
              function: {
                name: "subagent",
                arguments: JSON.stringify({
                  agent: child,
                  description: "Synthetic lifecycle work",
                  prompt: `Work as ${child}`,
                }),
              },
            },
          ],
        }
      : {
          role: "assistant",
          content:
            lateNote || actor === "reviewer" || childDone ? done(actor) : "WAITING_FOR_CHILD",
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
      `${chunk(delta)}${chunk({}, spawn ? "tool_calls" : "stop")}data: [DONE]\n\n`,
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
globalThis.fetch = Object.assign(protocolFetch, { preconnect() {} }) as typeof fetch;
_setOpencodeSessionHooksForTests({ syncIdentity: async () => {}, budgetMs: 2_000 });

_setOpencodeSdkLoaderForTests(async () => ({
  version: "2.5.1",
  sdk: {
    OpenCode: {
      async create(options: OpenCode.CreateOptions = {}) {
        const config = JSON.parse(options.config?.content ?? "{}");
        config.agent.swarm.prompt = markers.lead;
        config.agent.developer = {
          mode: "all",
          prompt: markers.developer,
          description: "Synthetic developer",
        };
        config.agent.reviewer = {
          mode: "subagent",
          prompt: markers.reviewer,
          description: "Synthetic reviewer",
        };
        config.experimental = { subagent_depth: 2 };
        config.permissions = [
          { action: "*", resource: "*", effect: "deny" },
          { action: "subagent", resource: "*", effect: "allow" },
        ];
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
                  assert.equal(event.tool, "subagent", "only native subagent calls allowed");
                });
              },
            },
          ],
          fetch: globalThis.fetch,
          database: { path: ":memory:" },
          models: { fetch: false, snapshot: false },
          config: {
            directory: join(directory, "config"),
            project: false,
            claude: false,
            content: JSON.stringify(config),
          },
          instructions: { claude: false },
          fs: { filewatcher: false, fff: false },
        });
        const realHost = host;
        return new Proxy(realHost, {
          get(target, key) {
            if (key === "experimental" && lateNote)
              return {
                ...target.experimental,
                session: {
                  ...target.experimental.session,
                  wait: async (...args: Parameters<typeof target.experimental.session.wait>) => {
                    // Hold settlement until the real non-resuming inbox write lands.
                    await noteAdmitted.promise;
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
                            assert.equal(jobs.length, lateNote ? 0 : 1);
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
                    assert.equal(rootTerminals >= (lateNote ? 1 : 2), true);
                    assert.equal(actors.size, lateNote ? 1 : 3);
                    assert.equal(
                      (await target.experimental.job.list({ sessionID: rootID, descendants: true }))
                        .length,
                      0,
                    );
                    const byActor = Object.fromEntries(
                      [...actors].map(([id, actor]) => [actor.agent, { id, ...actor }]),
                    );
                    if (!lateNote) {
                      assert.equal(byActor.developer.parentID, rootID);
                      assert.equal(byActor.reviewer.parentID, byActor.developer.id);
                    }
                    for (const [id, { agent }] of actors) {
                      const context = await target.sessions.context({ sessionID: id });
                      const parts = context
                        .filter((message) => message.type === "assistant")
                        .flatMap((message) => message.content);
                      assert.ok(
                        parts.some((part) => part.type === "text" && part.text === done(agent)),
                        `persisted ${agent} final`,
                      );
                      const tools = parts.filter((part) => part.type === "tool");
                      assert.equal(tools.length, lateNote || agent === "reviewer" ? 0 : 1);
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

try {
  const session = await new OpencodeAdapter().createSession({
    apiUrl: "http://swarm.invalid",
    apiKey: "synthetic-key",
    agentId: "synthetic-agent",
    taskId: "synthetic-task",
    role: "worker",
    cwd: join(directory, "project"),
    logFile: join(directory, "fixture.log"),
    model: "helmcode/fixture",
    env: {
      HELMCODE_API_KEY: "synthetic-key",
      HELMCODE_BASE_URL: "http://protocol.invalid/v1",
      ...(lateNote ? { CONTEXT_BOUND_NOTE_TOKENS: "1000" } : {}),
    },
    systemPrompt: markers.lead,
    prompt: "Run the synthetic native chain",
  });
  session.onEvent((event) => emitted.push(event));
  await Promise.race([
    firstRootTerminal.promise,
    session.waitForCompletion().then((result) => {
      throw new Error(`completed before first native boundary: ${result.failureReason}`);
    }),
  ]);
  assert.equal(closeCalls, 0, "first root terminal cannot dispose a pending child");
  assert.equal(
    emitted.some((event) => event.type === "result"),
    false,
  );
  leadGate.resolve();
  const result = await session.waitForCompletion();
  assert.equal(result.isError, false, result.failureReason);
  await closePromise;
  assert.equal(checksPassed, true);
  assert.equal(realCloseCompleted, true);
  assert.equal(consumerCompleted, true, "adapter-owned event consumer released");
  const childOutputLeaked = emitted.some(
    (event) =>
      event.type === "message" && [done("developer"), done("reviewer")].includes(event.content),
  );
  assert.equal(childOutputLeaked, false);
  assert.equal(emitted.filter((event) => event.type === "message").at(-1)?.content, done("lead"));
  assert.equal(
    emitted.some((event) => event.type === "error"),
    false,
  );
  if (!lateNote) {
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
    }),
  );
} finally {
  leadGate.resolve();
  developerGate.resolve();
  if (closePromise) await closePromise;
  else await host?.close();
}
