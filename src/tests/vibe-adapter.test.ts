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
import type { ProviderSessionConfig } from "../providers/types";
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
  mode: "ok" | "out-of-allowance" | "no-session" | "home-gone",
): string {
  const agentPath = join(dir, "fake-vibe-agent.ts");
  writeFileSync(
    agentPath,
    `
import { chmodSync, existsSync, fstatSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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
  options: {},
};
const save = () => writeFileSync("capture.json", JSON.stringify(capture));
// vibe-acp 3.2.9 advertises these selects on session/new; \`thinking\` lists the current
// model's own levels, and a model pick resets it to that model's default.
const LEVELS = { "mistral-large-4-0": ["low", "medium", "high"], "mistral-medium-latest": ["off", "high"], "devstral-2": ["high"], "zai-glm-5-3": ["high"] };
let model = "mistral-large-4-0";
let thinking = "high";
const configOptions = () => [
  { id: "mode", name: "Session Mode", type: "select", currentValue: "accept-edits", options: [{ value: "accept-edits", name: "Accept Edits" }, { value: "auto-approve", name: "Auto Approve" }] },
  { id: "model", name: "Model", category: "model", type: "select", currentValue: model, options: Object.keys(LEVELS).map((value) => ({ value, name: value })) },
  { id: "thinking", name: "Thinking", category: "thought_level", type: "select", currentValue: thinking, options: LEVELS[model].map((value) => ({ value, name: value })) },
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
      configOptions: configOptions(),
    };
  }
  async setSessionConfigOption(params) {
    capture.options[params.configId] = params.value;
    save();
    if (params.configId === "model") {
      model = params.value;
      thinking = "high";
    }
    if (params.configId === "thinking") thinking = params.value;
    return { configOptions: configOptions() };
  }
  async prompt(params) {
    if (${JSON.stringify(mode)} === "out-of-allowance") {
      throw new RequestError(-31001, "You're out of Vibe allowance. It resets on December 1, 2026.", { reason: "usage_limit" });
    }
    await this.connection.sessionUpdate({ sessionId: params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "3 agents" } } });
    // The session's running totals, as vibe-acp 3.2.7 sent them in a live task.
    await this.connection.sessionUpdate({ sessionId: params.sessionId, update: { sessionUpdate: "usage_update", used: 29490, size: 400000, _meta: { steps: 6, promptTokens: 210289, completionTokens: 1434, cachedTokens: 182784, totalTokens: 211723, tokensPerSecond: 0, lastTurnDuration: 0, lastTurnTotalTokens: 29490 } } });
    return { stopReason: "end_turn" };
  }
  async cancel() {}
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
  test("is the vibe provider on the ACP client, with no steering", async () => {
    const adapter = await createProviderAdapter("vibe");
    expect(adapter).toBeInstanceOf(VibeAdapter);
    expect(adapter.name).toBe("vibe");
    expect(adapter.traits.steerModes).toEqual([]);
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
      expect(capture.configToml).toContain(join(home, ".claude", "skills"));
      expect(capture.options).toEqual({ mode: "auto-approve", model: "devstral-2" });
      // The per-session home is removed once the session ends, read-only dirs included.
      await waitFor(() => !existsSync(capture.vibeHome));
      expect(statSync(linkedDir).mode & 0o777).toBe(0o500);
    } finally {
      server.close();
    }
  });

  test.each([
    // The level goes to Vibe and comes back as the one that applied.
    ["mistral-medium-latest", "off", { thinking: "off" }, "off"],
    ["mistral-large-4-0", "medium", { thinking: "medium" }, "medium"],
    // Large 4 has no max, a custom id has no known levels, no pick keeps Vibe's default.
    ["mistral-large-4-0", "max", {}, null],
    ["devstral-2", "high", {}, null],
    ["mistral-large-4-0", undefined, {}, null],
    // The fake's GLM 5.3 lists only high: a level the live model dropped is not sent.
    ["zai-glm-5-3", "low", {}, null],
  ] as const)("effort on %s: %s", async (model, reasoningEffort, sent, applied) => {
    const { server, apiUrl } = await startTokenStub();
    try {
      const config = baseConfig({
        apiUrl,
        model,
        reasoningEffort,
        env: {
          PATH: process.env.PATH ?? "",
          HOME: makeTempDir(),
          VIBE_BINARY: writeFakeVibe(makeTempDir(), "ok"),
          MISTRAL_API_KEY: "mistral-test-key",
        },
      });
      const session = await new VibeAdapter().createSession(config);
      const result = await session.waitForCompletion();
      expect(result.appliedReasoningEffort).toBe(applied);
      const capture = JSON.parse(readFileSync(join(config.cwd, "capture.json"), "utf8"));
      expect(capture.options).toEqual({ mode: "auto-approve", model, ...sent });
      // `thinking` after `model`: the model pick resets the level.
      expect(Object.keys(capture.options).slice(0, 2)).toEqual(["mode", "model"]);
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
