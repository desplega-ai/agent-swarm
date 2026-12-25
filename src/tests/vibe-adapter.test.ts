import { afterEach, describe, expect, spyOn, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { classifyRateLimitOutcome } from "../commands/rate-limit-outcome";
import { advertisedModelId } from "../providers/acp-adapter";
import { vibeTargetProfile, vibeUpdateCost } from "../providers/acp-targets";
import { createProviderAdapter } from "../providers/index";
import type { ProviderEvent, ProviderSessionConfig, SteerDelivery } from "../providers/types";
import { buildVibeConfigToml, checkVibeCredentials, VibeAdapter } from "../providers/vibe-adapter";
import { ACP_SDK_PATH, serveFakeAcpAgent } from "./acp-fake-agent";

const tmpDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "agent-swarm-vibe-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function baseConfig(overrides: Partial<ProviderSessionConfig> = {}): ProviderSessionConfig {
  return {
    prompt: "how many agents?",
    systemPrompt: "You are a swarm worker.",
    model: "",
    role: "worker",
    agentId: "agent-1",
    taskId: "task-1",
    apiUrl: "http://swarm.example",
    apiKey: "api-key",
    cwd: makeTempDir(),
    logFile: "/tmp/vibe.log",
    env: { PATH: process.env.PATH ?? "", HOME: makeTempDir() },
    ...overrides,
  };
}

async function startTokenStub(): Promise<{ server: Server; apiUrl: string }> {
  const server = createServer((req, res) => {
    if (req.method === "POST" && req.url === "/api/sessions/tokens") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ tokenId: "tok-1", plaintext: "aseph_vibestubtoken1234567890" }));
    } else if (req.method === "DELETE") {
      res.writeHead(204);
      res.end();
    } else {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as import("node:net").AddressInfo;
  return { server, apiUrl: `http://127.0.0.1:${port}` };
}

/** The adapter removes VIBE_HOME after the session settles, not before. */
async function waitFor(check: () => boolean): Promise<void> {
  for (let i = 0; i < 100 && !check(); i++) await Bun.sleep(20);
  expect(check()).toBe(true);
}

/**
 * A fake `vibe-acp`: a shell wrapper around a bun ACP agent. Like the real
 * one, it exits at once when its stdout is a file. It records the
 * credential env, the files in VIBE_HOME and the config options it is given
 * into `capture.json` in its cwd, and leaves a read-only plugin checkout in
 * VIBE_HOME like vibe-acp 3.2.7 does. `out-of-allowance` fails the prompt the
 * way 3.2.7 reports a Mistral 402 (`UsageLimitError`, code -31001),
 * `no-session` fails `session/new`, and `home-gone` deletes VIBE_HOME itself.
 */
function writeFakeVibe(
  dir: string,
  mode: "ok" | "out-of-allowance" | "no-session" | "home-gone" | "script",
): string {
  const agentPath = join(dir, "fake-vibe-agent.ts");
  writeFileSync(
    agentPath,
    `
import { appendFileSync, chmodSync, existsSync, fstatSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import { PROTOCOL_VERSION, RequestError, agent, methods, ndJsonStream } from "${ACP_SDK_PATH}";
if (fstatSync(1).isFile()) process.exit(3);
const home = process.env.VIBE_HOME ?? "";
const read = (name) => (existsSync(join(home, name)) ? readFileSync(join(home, name), "utf8") : null);
const capture = {
  vibeHome: home,
  env: Object.fromEntries(Object.entries(process.env).filter(([k]) => /^(VIBE_|MISTRAL_|XAI_|OPENROUTER_|ANTHROPIC_|OPENAI_|CLAUDE_)/.test(k))),
  configToml: read("config.toml"),
  agentsMd: read("AGENTS.md"),
  hooksToml: read("hooks.toml"),
  options: {},
  received: [],
};
const save = () => writeFileSync("capture.json", JSON.stringify(capture));
// vibe-acp 3.2.7 advertises these two selects (plus \`thinking\`) on session/new.
const CONFIG_OPTIONS = [
  { id: "mode", name: "Session Mode", type: "select", currentValue: "accept-edits", options: [{ value: "accept-edits", name: "Accept Edits" }, { value: "auto-approve", name: "Auto Approve" }] },
  { id: "model", name: "Model", category: "model", type: "select", currentValue: "mistral-large-4-0", options: [{ value: "mistral-large-4-0", name: "Mistral Large 4" }, { value: "devstral-2", name: "Devstral 2" }] },
];
class FakeVibe {
  constructor(connection) { this.connection = connection; }
  async initialize() {
    return { protocolVersion: PROTOCOL_VERSION, agentCapabilities: { loadSession: true } };
  }
  async newSession() {
    save();
    if (${JSON.stringify(mode)} === "home-gone") {
      rmSync(home, { recursive: true });
    } else {
      const checkout = join(home, "logs/session/plugins/packages/0a");
      mkdirSync(join(checkout, "skills"), { recursive: true });
      writeFileSync(join(checkout, "skills", "SKILL.md"), "builtin");
      symlinkSync(process.cwd(), join(checkout, "cwd"));
      chmodSync(join(checkout, "skills"), 0o500);
      chmodSync(checkout, 0o500);
    }
    if (${JSON.stringify(mode)} === "no-session") throw new RequestError(-32000, "no session");
    return {
      sessionId: "vibe-session-1",
      configOptions: CONFIG_OPTIONS,
    };
  }
  async setSessionConfigOption(params) {
    capture.options[params.configId] = params.value;
    save();
    return { configOptions: CONFIG_OPTIONS };
  }
  async prompt(params) {
    if (${JSON.stringify(mode)} === "script") return this.runScript(params.sessionId);
    if (${JSON.stringify(mode)} === "out-of-allowance") {
      throw new RequestError(-31001, "You're out of Vibe allowance. It resets on December 1, 2026.", { reason: "usage_limit" });
    }
    await this.connection.sessionUpdate({ sessionId: params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "3 agents" } } });
    // The session's running totals, as vibe-acp 3.2.7 sent them in a live task.
    await this.connection.sessionUpdate({ sessionId: params.sessionId, update: { sessionUpdate: "usage_update", used: 29490, size: 400000, _meta: { steps: 6, promptTokens: 210289, completionTokens: 1434, cachedTokens: 182784, totalTokens: 211723, tokensPerSecond: 0, lastTurnDuration: 0, lastTurnTotalTokens: 29490 } } });
    return { stopReason: "end_turn" };
  }
  async cancel() {}
  // Plays script.json from the cwd: model output, hook runs and pauses the test releases.
  async runScript(sessionId) {
    const update = (u) => this.connection.sessionUpdate({ sessionId, update: u });
    for (const step of JSON.parse(readFileSync("script.json", "utf8"))) {
      if (step.update) await update(step.update);
      if (step.chunk) await update({ sessionUpdate: "agent_message_chunk", messageId: "assistant-1", content: { type: "text", text: step.chunk } });
      if (step.wait) {
        writeFileSync("waiting-" + step.wait, "");
        while (!existsSync(step.wait)) await Bun.sleep(10);
      }
      if (step.fail) throw new RequestError(-32603, "model call failed");
      if (step.compete) this.retry("post_llm", step.compete);
      if (step.hook) await this.runHook(step, update);
    }
    return { stopReason: "end_turn" };
  }
  retries = 0;
  // A retry the turn still has room for goes to the model and into the
  // transcript, as vibe-acp 3.2.9 does it. A later one is dropped.
  retry(hook, text) {
    const output = this.retries < 3 ? { feedback: [{ _meta: { "vibe.injected": true }, text, type: "text" }], type: "retry" } : { acceptance: { type: "candidate" }, type: "accept" };
    this.retries += 1;
    const journal = join(process.env.VIBE_HOME, "session", "journal");
    mkdirSync(journal, { recursive: true });
    appendFileSync(join(journal, "0000000000000001.jsonl"), JSON.stringify({ payload: { result: { hook, output } } }) + "\\n");
    return output.type === "retry";
  }
  // Runs the hooks.toml hook of one type the way vibe-acp 3.2.9 does: payload
  // on stdin, a deny asks for a retry, and a notice shows its system_message, or
  // the failure.
  async runHook(step, update) {
    const hook = Bun.TOML.parse(read("hooks.toml")).hooks.find((h) => h.type === step.hook);
    const proc = Bun.spawn(["sh", "-c", hook.command], { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    proc.stdin.write(JSON.stringify({ session_id: "vibe-session-1", hook_event_name: step.hook, agent_name: "default", turn_id: "turn-1", parent_session_id: step.parent ?? null, transcript_path: join(process.env.VIBE_HOME, "session") }));
    proc.stdin.end();
    const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    let notice = null;
    if (code !== 0) notice = err.trim() || out.trim() || "exited with code " + code;
    else if (out.trim()) {
      const parsed = JSON.parse(out);
      if (parsed.decision === "deny") {
        if (this.retry(step.hook, parsed.reason)) capture.received.push(parsed.reason);
        save();
        notice = parsed.system_message || "Asked the model to try again";
      }
    }
    if (notice) await update({ sessionUpdate: "agent_thought_chunk", messageId: "hook-notice-1", content: { type: "text", text: "[" + hook.name + "] " + notice } });
  }
}
${serveFakeAcpAgent("FakeVibe")}
`,
  );
  const binPath = join(dir, "vibe-acp");
  writeFileSync(binPath, `#!/bin/sh\nexec bun ${JSON.stringify(agentPath)} "$@"\n`);
  chmodSync(binPath, 0o755);
  return binPath;
}

describe("VibeAdapter", () => {
  test("is the vibe provider on the ACP client, steer only", async () => {
    const adapter = await createProviderAdapter("vibe");
    expect(adapter).toBeInstanceOf(VibeAdapter);
    expect(adapter.name).toBe("vibe");
    expect(adapter.traits.steerModes).toEqual(["steer"]);
    expect(await adapter.canResume("any")).toBe(false);
  });

  test("credential readiness needs MISTRAL_API_KEY", () => {
    expect(checkVibeCredentials({ MISTRAL_API_KEY: " " })).toMatchObject({
      ready: false,
      missing: ["MISTRAL_API_KEY"],
    });
    expect(checkVibeCredentials({ MISTRAL_API_KEY: "k" })).toMatchObject({ ready: true });
  });

  test("refuses to start without MISTRAL_API_KEY", async () => {
    const saved = process.env.MISTRAL_API_KEY;
    delete process.env.MISTRAL_API_KEY;
    try {
      await expect(new VibeAdapter().createSession(baseConfig())).rejects.toThrow(
        "vibe requires MISTRAL_API_KEY",
      );
    } finally {
      if (saved !== undefined) process.env.MISTRAL_API_KEY = saved;
    }
  });

  test("spawns vibe-acp on pipes with only the Mistral key, in a per-session VIBE_HOME", async () => {
    const dir = makeTempDir();
    const home = makeTempDir();
    const { server, apiUrl } = await startTokenStub();
    try {
      const config = baseConfig({
        apiUrl,
        model: "devstral-2",
        env: {
          PATH: process.env.PATH ?? "",
          HOME: home,
          VIBE_BINARY: writeFakeVibe(dir, "ok"),
          MISTRAL_API_KEY: "mistral-test-key",
          VIBE_AUTH_MECHANISM: "oidc",
          ANTHROPIC_API_KEY: "must-not-leak",
          CLAUDE_CODE_OAUTH_TOKEN: "must-not-leak",
          OPENAI_API_KEY: "must-not-leak",
          OPENROUTER_API_KEY: "must-not-leak",
          XAI_API_KEY: "must-not-leak",
        },
      });
      // The fake links its cwd into VIBE_HOME; cleanup must not reach through the link.
      const linkedDir = join(config.cwd, "read-only");
      mkdirSync(linkedDir, { mode: 0o500 });
      const session = await new VibeAdapter().createSession(config);
      const result = await session.waitForCompletion();

      // The fake exits with code 3 when stdout is a file, as vibe-acp refuses to start.
      expect(result.isError).toBe(false);
      expect(result.output).toBe("3 agents");
      // Token counts come from the last usage_update; promptTokens includes cache reads.
      expect(result.cost).toMatchObject({
        provider: "vibe",
        inputTokens: 210289 - 182784,
        cacheReadTokens: 182784,
        outputTokens: 1434,
        numTurns: 6,
      });

      const capture = JSON.parse(readFileSync(join(config.cwd, "capture.json"), "utf8"));
      expect(capture.env).toEqual({
        MISTRAL_API_KEY: "mistral-test-key",
        VIBE_AUTH_MECHANISM: "api_key",
        VIBE_HOME: capture.vibeHome,
      });
      expect(capture.agentsMd).toBe("You are a swarm worker.");
      expect(capture.configToml).toBe(buildVibeConfigToml(home));
      expect(capture.configToml).toContain("enable_telemetry = false");
      expect(capture.configToml).toContain("experimental_target_runtime = false");
      expect(capture.configToml).toContain(join(home, ".claude", "skills"));
      expect(capture.options).toEqual({ mode: "auto-approve", model: "devstral-2" });
      // The per-session home is removed once the session ends, read-only dirs included.
      await waitFor(() => !existsSync(capture.vibeHome));
      expect(statSync(linkedDir).mode & 0o777).toBe(0o500);
    } finally {
      server.close();
    }
  });

  test("a failed session/new reports its own error and removes the read-only VIBE_HOME", async () => {
    const { server, apiUrl } = await startTokenStub();
    try {
      const config = baseConfig({
        apiUrl,
        env: {
          PATH: process.env.PATH ?? "",
          HOME: makeTempDir(),
          VIBE_BINARY: writeFakeVibe(makeTempDir(), "no-session"),
          MISTRAL_API_KEY: "mistral-test-key",
        },
      });
      await expect(new VibeAdapter().createSession(config)).rejects.toThrow(
        "ACP target failed during startup: no session",
      );
      const capture = JSON.parse(readFileSync(join(config.cwd, "capture.json"), "utf8"));
      expect(existsSync(capture.vibeHome)).toBe(false);
    } finally {
      server.close();
    }
  });

  test("a failed VIBE_HOME cleanup is logged and never rejects", async () => {
    const { server, apiUrl } = await startTokenStub();
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const session = await new VibeAdapter().createSession(
        baseConfig({
          apiUrl,
          env: {
            PATH: process.env.PATH ?? "",
            HOME: makeTempDir(),
            VIBE_BINARY: writeFakeVibe(makeTempDir(), "home-gone"),
            MISTRAL_API_KEY: "mistral-test-key",
          },
        }),
      );
      expect((await session.waitForCompletion()).isError).toBe(false);
      await waitFor(() => warn.mock.calls.flat().join().includes("VIBE_HOME cleanup failed"));
    } finally {
      warn.mockRestore();
      server.close();
    }
  });

  test("a Vibe 402 fails the task with text the pool reads as a spend cap", async () => {
    const dir = makeTempDir();
    const { server, apiUrl } = await startTokenStub();
    try {
      const session = await new VibeAdapter().createSession(
        baseConfig({
          apiUrl,
          env: {
            PATH: process.env.PATH ?? "",
            HOME: makeTempDir(),
            VIBE_BINARY: writeFakeVibe(dir, "out-of-allowance"),
            MISTRAL_API_KEY: "mistral-test-key",
          },
        }),
      );
      const result = await session.waitForCompletion();
      expect(result.isError).toBe(true);
      expect(result.failureReason).toBe(
        "ACP prompt failed: You're out of Vibe allowance. It resets on December 1, 2026.",
      );
      const outcome = classifyRateLimitOutcome(
        {},
        result.failureReason,
        Date.parse("2026-11-20T00:00:00Z"),
      );
      expect(outcome).toMatchObject({
        kind: "key",
        rateLimitedUntil: "2026-12-01T00:00:00.000Z",
      });
    } finally {
      server.close();
    }
  });

  test("usage_update _meta becomes the swarm's token counts; other updates carry none", () => {
    expect(
      vibeUpdateCost({
        sessionUpdate: "usage_update",
        used: 100,
        size: 400000,
        _meta: { steps: 2, promptTokens: 1000, completionTokens: 50, cachedTokens: 800 },
      } as never),
    ).toEqual({ inputTokens: 200, cacheReadTokens: 800, outputTokens: 50, numTurns: 2 });
    expect(
      vibeUpdateCost({ sessionUpdate: "usage_update", used: 100, size: 400000 } as never),
    ).toBeUndefined();
    expect(
      vibeUpdateCost({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "hi" },
      } as never),
    ).toBeUndefined();
  });

  test("the target profile runs vibe-acp unless VIBE_BINARY names another executable", () => {
    const config = baseConfig();
    expect(vibeTargetProfile.command(config)).toEqual(["vibe-acp"]);
    expect(
      vibeTargetProfile.command(baseConfig({ env: { VIBE_BINARY: "/opt/vibe/vibe-acp" } })),
    ).toEqual(["/opt/vibe/vibe-acp"]);
  });

  test("a run with no model configured records the model Vibe ran, so it can be priced", async () => {
    const dir = makeTempDir();
    const { server, apiUrl } = await startTokenStub();
    try {
      const session = await new VibeAdapter().createSession(
        baseConfig({
          apiUrl,
          model: "",
          env: {
            PATH: process.env.PATH ?? "",
            HOME: makeTempDir(),
            VIBE_BINARY: writeFakeVibe(dir, "ok"),
            MISTRAL_API_KEY: "mistral-test-key",
          },
        }),
      );
      const result = await session.waitForCompletion();
      expect(result.cost).toMatchObject({ provider: "vibe", model: "mistral-large-4-0" });
    } finally {
      server.close();
    }
  });

  test("the cost model falls back to the model Vibe reports as current", () => {
    const options = [
      { id: "mode", type: "select", currentValue: "auto-approve" },
      { id: "model", category: "model", type: "select", currentValue: "mistral-large-4-0" },
    ];
    expect(advertisedModelId(options)).toBe("mistral-large-4-0");
    expect(
      advertisedModelId([{ id: "thinking", type: "select", currentValue: "high" }]),
    ).toBeUndefined();
    expect(advertisedModelId(undefined)).toBeUndefined();
  });
});

describe("Vibe live steering", () => {
  type Step =
    | { chunk: string }
    | { wait: string }
    | { hook: "post_llm" | "post_agent"; parent?: string }
    // Another hook's deny, which spends one of the turn's retries.
    | { compete: string }
    | { update: object }
    | { fail: true };

  /** A scripted session; `release(name)` lets the fake past `{ wait: name }`. */
  async function scriptedSession(steps: Step[]) {
    const dir = makeTempDir();
    const cwd = makeTempDir();
    writeFileSync(join(cwd, "script.json"), JSON.stringify(steps));
    const stub = await startTokenStub();
    const session = await new VibeAdapter().createSession(
      baseConfig({
        apiUrl: stub.apiUrl,
        cwd,
        env: {
          PATH: process.env.PATH ?? "",
          HOME: makeTempDir(),
          VIBE_BINARY: writeFakeVibe(dir, "script"),
          MISTRAL_API_KEY: "mistral-test-key",
        },
      }),
    );
    const steer = (text: string, claim?: SteerDelivery["claim"]) =>
      session.deliverSteering!({ mode: "steer", text, claim });
    const reached = (name: string) => waitFor(() => existsSync(join(cwd, `waiting-${name}`)));
    const release = async (name: string) => {
      await reached(name);
      writeFileSync(join(cwd, name), "");
    };
    const capture = () => JSON.parse(readFileSync(join(cwd, "capture.json"), "utf8"));
    const finish = async () => {
      const result = await session.waitForCompletion();
      // The session revokes its MCP token after it settles; let that land first.
      await Bun.sleep(50);
      stub.server.close();
      return result;
    };
    return { session, steer, reached, release, capture, finish };
  }

  /** Resolves to "open" when the promise has not settled within a moment. */
  async function settledYet<T>(promise: Promise<T>): Promise<T | "open"> {
    return Promise.race([promise, Bun.sleep(100).then(() => "open" as const)]);
  }

  test("installs main-agent post_llm and post_agent hooks in VIBE_HOME", async () => {
    const run = await scriptedSession([{ chunk: "done" }]);
    await run.finish();
    const hooks = Bun.TOML.parse(run.capture().hooksToml) as {
      hooks: { type: string; match: string; timeout: number }[];
    };
    expect(hooks.hooks.map((h) => [h.type, h.match, h.timeout])).toEqual([
      ["post_llm", "main", 5],
      ["post_agent", "main", 5],
    ]);
  });

  test("a message sent during a turn rides post_llm; delivered once the model answers", async () => {
    const run = await scriptedSession([
      { chunk: "draft" },
      { wait: "go" },
      { hook: "post_llm" },
      { wait: "answer" },
      { chunk: "redirected" },
      { hook: "post_llm" },
    ]);
    await run.reached("go");
    const delivery = run.steer("[steering m1] From user: stop and summarise");
    await run.release("go");
    await run.reached("answer");
    // Vibe took the hook's deny, but no model output proves the model read it yet.
    expect(await settledYet(delivery)).toBe("open");
    expect(run.capture().received).toEqual(["[steering m1] From user: stop and summarise"]);
    await run.release("answer");
    expect(await delivery).toEqual({ delivered: true, mode: "steer" });
    expect((await run.finish()).isError).toBe(false);
  });

  test("a message that arrives as the turn ends rides post_agent", async () => {
    const run = await scriptedSession([
      { chunk: "all done" },
      { hook: "post_llm" },
      { wait: "go" },
      { hook: "post_agent" },
      { chunk: "one more thing" },
      { hook: "post_llm" },
    ]);
    await run.reached("go");
    const delivery = run.steer("also update the docs");
    await run.release("go");
    expect(await delivery).toEqual({ delivered: true, mode: "steer" });
    expect(run.capture().received).toEqual(["also update the docs"]);
    await run.finish();
  });

  test("messages waiting together go in one delivery, in order", async () => {
    const run = await scriptedSession([
      { wait: "go" },
      { hook: "post_llm" },
      { chunk: "ok" },
      { hook: "post_llm" },
    ]);
    await run.reached("go");
    const texts = Array.from({ length: 12 }, (_, i) => `m${i + 1}`);
    const deliveries = texts.map((text) => run.steer(text));
    await run.release("go");
    expect(await Promise.all(deliveries)).toEqual(
      texts.map(() => ({ delivered: true, mode: "steer" })),
    );
    expect(run.capture().received).toEqual([texts.join("\n\n")]);
    await run.finish();
  });

  test("a message sent after a hook took another waits for its own delivery", async () => {
    const run = await scriptedSession([
      { wait: "go" },
      { hook: "post_llm" },
      { wait: "between" },
      { chunk: "answer 1" },
      { hook: "post_llm" },
      { wait: "next" },
      { chunk: "answer 2" },
      { hook: "post_llm" },
    ]);
    await run.reached("go");
    const first = run.steer("first");
    await run.release("go");
    await run.reached("between");
    const second = run.steer("second");
    await run.release("between");
    expect(await first).toEqual({ delivered: true, mode: "steer" });
    await run.reached("next");
    expect(await settledYet(second)).toBe("open");
    await run.release("next");
    expect(await second).toEqual({ delivered: true, mode: "steer" });
    expect(run.capture().received).toEqual(["first", "second"]);
    await run.finish();
  });

  test("identical text never confirms a message the hook did not take", async () => {
    const run = await scriptedSession([
      { wait: "go" },
      { hook: "post_llm" },
      { chunk: "answer" },
      { hook: "post_llm" },
      { wait: "end" },
      {
        update: {
          sessionUpdate: "user_message_chunk",
          messageId: "user-1",
          content: { type: "text", text: "same" },
        },
      },
      { chunk: "more" },
    ]);
    await run.reached("go");
    const first = run.steer("same");
    await run.release("go");
    expect(await first).toEqual({ delivered: true, mode: "steer" });
    await run.reached("end");
    const second = run.steer("same");
    await run.release("end");
    await run.finish();
    expect(await second).toMatchObject({ delivered: false });
  });

  test("the runner still gets session_init when it subscribes after createSession", async () => {
    const run = await scriptedSession([{ wait: "go" }, { chunk: "done" }]);
    await run.reached("go");
    const events: ProviderEvent[] = [];
    run.session.onEvent((event) => events.push(event));
    expect(events.find((event) => event.type === "session_init")).toMatchObject({
      sessionId: "vibe-session-1",
      provider: "vibe",
      providerMeta: { target: "vibe" },
    });
    await run.release("go");
    await run.finish();
  });

  // Vibe 3.2.9 fails the turn when a deny lands on its last model call (1000 by default).
  test("near Vibe's model call limit the hook stops delivering", async () => {
    const run = await scriptedSession([
      { wait: "go" },
      { hook: "post_llm" },
      { chunk: "answer" },
      { hook: "post_llm" },
      { wait: "limit" },
      { hook: "post_llm" },
      { hook: "post_agent" },
      { chunk: "finished" },
    ]);
    await run.reached("go");
    const turnFile = join(run.capture().vibeHome, "swarm-steering", "turn");
    const seed = (calls: number) =>
      writeFileSync(turnFile, JSON.stringify({ turn: "turn-1", calls, deliveries: 0 }));
    seed(987);
    const early = run.steer("still fits");
    await run.release("go");
    expect(await early).toEqual({ delivered: true, mode: "steer" });
    await run.reached("limit");
    expect(JSON.parse(readFileSync(turnFile, "utf8"))).toMatchObject({ calls: 989 });
    const late = run.steer("too close");
    await run.release("limit");
    expect((await run.finish()).isError).toBe(false);
    expect(await late).toMatchObject({ delivered: false });
    expect(run.capture().received).toEqual(["still fits"]);
  });

  test("a fourth delivery in one turn is never attempted; the message is promoted", async () => {
    const steps: Step[] = [];
    for (const n of [1, 2, 3, 4])
      steps.push(
        { wait: `go${n}` },
        { hook: "post_llm" },
        { chunk: `r${n}` },
        { hook: "post_llm" },
      );
    const run = await scriptedSession(steps);
    const results: Promise<unknown>[] = [];
    for (const n of [1, 2, 3, 4]) {
      await run.reached(`go${n}`);
      results.push(run.steer(`m${n}`));
      await run.release(`go${n}`);
    }
    expect((await run.finish()).isError).toBe(false);
    expect(await Promise.all(results)).toEqual([
      { delivered: true, mode: "steer" },
      { delivered: true, mode: "steer" },
      { delivered: true, mode: "steer" },
      {
        delivered: false,
        reason: "The Vibe turn ended before its hook delivered the steering message",
      },
    ]);
    expect(run.capture().received).toEqual(["m1", "m2", "m3"]);
  });

  test("a message the task's end already promoted never reaches the model", async () => {
    const run = await scriptedSession([
      { chunk: "all done" },
      { wait: "go" },
      { hook: "post_agent" },
      { wait: "end" },
    ]);
    await run.reached("go");
    const promoted = run.steer("promoted", async () => false);
    const claimed = run.steer("claimed", async () => true);
    await run.release("go");
    expect(await promoted).toEqual({
      delivered: false,
      reason: "The task ended first, so the message became a follow-up",
    });
    await run.release("end");
    await run.finish();
    expect(run.capture().received).toEqual(["claimed"]);
    await claimed;
  });

  test("a claim the API cannot answer leaves the message for the next hook run", async () => {
    const run = await scriptedSession([
      { wait: "go" },
      { hook: "post_llm" },
      { wait: "again" },
      { hook: "post_llm" },
      { chunk: "answer" },
      { hook: "post_llm" },
    ]);
    await run.reached("go");
    let claims = 0;
    const delivery = run.steer("redirect", async () => {
      claims += 1;
      if (claims === 1) throw new Error("Steering claim failed (HTTP 503)");
      return true;
    });
    await run.release("go");
    await run.reached("again");
    expect(run.capture().received).toEqual([]);
    const turn = join(run.capture().vibeHome, "swarm-steering", "turn");
    expect(JSON.parse(readFileSync(turn, "utf8"))).toMatchObject({ deliveries: 0 });
    await run.release("again");
    expect(await delivery).toEqual({ delivered: true, mode: "steer" });
    expect(run.capture().received).toEqual(["redirect"]);
    await run.finish();
  });

  // Vibe 3.2.9 shows our notice, drops the text and runs the kept response's tool call.
  test("a message dropped because another hook spent the retries is undelivered", async () => {
    const run = await scriptedSession([
      { compete: "one" },
      { compete: "two" },
      { compete: "three" },
      { chunk: "kept response" },
      { wait: "go" },
      { hook: "post_llm" },
      {
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "effect-1",
          title: "bash: ls",
          kind: "execute",
          status: "in_progress",
        },
      },
      { chunk: "next response" },
      { hook: "post_llm" },
      { wait: "end" },
    ]);
    await run.reached("go");
    const delivery = run.steer("redirect");
    await run.release("go");
    expect(await delivery).toEqual({
      delivered: false,
      reason: "Vibe dropped the steering message: another hook spent the turn's retries",
    });
    expect(run.capture().received).toEqual([]);
    await run.release("end");
    expect((await run.finish()).isError).toBe(false);
  });

  test("an earlier message with the same text does not prove a dropped one", async () => {
    const run = await scriptedSession([
      { wait: "go" },
      { hook: "post_llm" },
      { chunk: "answer" },
      { hook: "post_llm" },
      { compete: "one" },
      { compete: "two" },
      { wait: "again" },
      { hook: "post_llm" },
      { chunk: "next response" },
      { hook: "post_llm" },
    ]);
    await run.reached("go");
    const first = run.steer("same");
    await run.release("go");
    expect(await first).toEqual({ delivered: true, mode: "steer" });
    await run.reached("again");
    const second = run.steer("same");
    await run.release("again");
    expect(await second).toMatchObject({ delivered: false });
    await run.finish();
  });

  test("a session that ends with a message waiting reports it undelivered", async () => {
    const run = await scriptedSession([{ wait: "go" }, { chunk: "finished" }]);
    await run.reached("go");
    const delivery = run.steer("too late");
    await run.release("go");
    await run.finish();
    expect(await delivery).toEqual({
      delivered: false,
      reason: "The Vibe turn ended before its hook delivered the steering message",
    });
    // A finished session takes no more messages.
    expect(await run.steer("later")).toMatchObject({ delivered: false });
  });

  test("a turn that fails after the hook took a message reports it undelivered", async () => {
    const run = await scriptedSession([{ wait: "go" }, { hook: "post_llm" }, { fail: true }]);
    await run.reached("go");
    const delivery = run.steer("redirect");
    await run.release("go");
    expect((await run.finish()).isError).toBe(true);
    expect(await delivery).toEqual({
      delivered: false,
      reason: "The Vibe turn ended before the model answered the steering message",
    });
  });

  // Vibe shows the notice, then drops the text, when another hook spent the retry budget.
  test("a clean turn end after the notice is not evidence; the message is undelivered", async () => {
    const run = await scriptedSession([{ chunk: "done" }, { wait: "go" }, { hook: "post_agent" }]);
    await run.reached("go");
    const delivery = run.steer("redirect");
    await run.release("go");
    expect((await run.finish()).isError).toBe(false);
    expect(await delivery).toEqual({
      delivered: false,
      reason: "The Vibe turn ended before the model answered the steering message",
    });
  });

  test("Vibe's own compaction entry and warnings after the notice are not model output", async () => {
    const run = await scriptedSession([
      { wait: "go" },
      { hook: "post_llm" },
      {
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "checkpoint-1",
          title: "Compaction",
          kind: "think",
          status: "in_progress",
          _meta: { checkpoint_kind: "compaction" },
        },
      },
      {
        update: {
          sessionUpdate: "agent_message_chunk",
          messageId: "0b0e7a52-7a1f-4a53-9d0c-1f6f3c1c2f11",
          content: { type: "text", text: "MCP OAuth login is required" },
        },
      },
      { fail: true },
    ]);
    await run.reached("go");
    const delivery = run.steer("redirect");
    await run.release("go");
    await run.finish();
    expect(await delivery).toMatchObject({ delivered: false });
  });

  test("a subagent never takes a message", async () => {
    const run = await scriptedSession([
      { wait: "go" },
      { hook: "post_llm", parent: "vibe-session-1" },
      { hook: "post_agent", parent: "vibe-session-1" },
      { chunk: "subagent done" },
    ]);
    await run.reached("go");
    const delivery = run.steer("for the main agent");
    await run.release("go");
    await run.finish();
    expect(await delivery).toMatchObject({ delivered: false });
    expect(run.capture().received).toEqual([]);
  });

  test("a hook error never fails the task; the message is undelivered", async () => {
    const run = await scriptedSession([
      { wait: "go" },
      { hook: "post_llm" },
      { chunk: "carried on" },
    ]);
    await run.reached("go");
    // The hook cannot use the turn's counts, so it fails before it takes a message.
    mkdirSync(join(run.capture().vibeHome, "swarm-steering", "turn"));
    const delivery = run.steer("redirect");
    await run.release("go");
    expect((await run.finish()).isError).toBe(false);
    expect(await delivery).toMatchObject({ delivered: false });
    expect(run.capture().received).toEqual([]);
  });

  test("a hook that cannot read the turn's counts takes no message", async () => {
    const run = await scriptedSession([
      { wait: "go" },
      { hook: "post_llm" },
      { chunk: "carried on" },
    ]);
    await run.reached("go");
    // The calls so far are unknown, so a delivery could land on Vibe's last one.
    writeFileSync(join(run.capture().vibeHome, "swarm-steering", "turn"), '{"turn":"turn-1","ca');
    const delivery = run.steer("redirect");
    await run.release("go");
    expect((await run.finish()).isError).toBe(false);
    expect(await delivery).toMatchObject({ delivered: false });
    expect(run.capture().received).toEqual([]);
  });

  test("queue is refused: Vibe steers only", async () => {
    const run = await scriptedSession([{ wait: "go" }, { chunk: "ok" }]);
    await run.reached("go");
    expect(await run.session.deliverSteering!({ mode: "queue", text: "later" })).toEqual({
      delivered: false,
      reason: "vibe supports steer only, not queue",
    });
    await run.release("go");
    await run.finish();
  });
});
