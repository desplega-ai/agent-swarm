import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { classifyRateLimitOutcome } from "../commands/rate-limit-outcome";
import { vibeTargetProfile } from "../providers/acp-targets";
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

/**
 * A fake `vibe-acp`: a shell wrapper around a bun ACP agent. Like the real
 * one, it exits at once when its stdout is a file. It records the
 * credential env, the files in VIBE_HOME and the config options it is given
 * into `capture.json` in its cwd. `out-of-allowance` fails the prompt the
 * way vibe-acp 3.2.7 reports a Mistral 402 (`UsageLimitError`, code -31001).
 */
function writeFakeVibe(dir: string, mode: "ok" | "out-of-allowance"): string {
  const agentPath = join(dir, "fake-vibe-agent.ts");
  writeFileSync(
    agentPath,
    `
import { existsSync, fstatSync, readFileSync, writeFileSync } from "node:fs";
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
// vibe-acp 3.2.7 advertises these two selects (plus \`thinking\`) on session/new.
const CONFIG_OPTIONS = [
  { id: "mode", name: "Session Mode", type: "select", currentValue: "accept-edits", options: [{ value: "accept-edits", name: "Accept Edits" }, { value: "auto-approve", name: "Auto Approve" }] },
  { id: "model", name: "Model", type: "select", currentValue: "mistral-large-4-0", options: [{ value: "mistral-large-4-0", name: "Mistral Large 4" }, { value: "devstral-2", name: "Devstral 2" }] },
];
class FakeVibe {
  constructor(connection) { this.connection = connection; }
  async initialize() {
    return { protocolVersion: PROTOCOL_VERSION, agentCapabilities: { loadSession: true } };
  }
  async newSession() {
    save();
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
    if (${JSON.stringify(mode)} === "out-of-allowance") {
      throw new RequestError(-31001, "You're out of Vibe allowance. It resets on December 1, 2026.", { reason: "usage_limit" });
    }
    await this.connection.sessionUpdate({ sessionId: params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "3 agents" } } });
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
      const session = await new VibeAdapter().createSession(config);
      const result = await session.waitForCompletion();

      // The fake exits with code 3 when stdout is a file, as vibe-acp refuses to start.
      expect(result.isError).toBe(false);
      expect(result.output).toBe("3 agents");
      expect(result.cost).toMatchObject({ provider: "vibe" });

      const capture = JSON.parse(readFileSync(join(config.cwd, "capture.json"), "utf8"));
      expect(capture.env).toEqual({
        MISTRAL_API_KEY: "mistral-test-key",
        VIBE_AUTH_MECHANISM: "api_key",
        VIBE_HOME: capture.vibeHome,
      });
      expect(capture.agentsMd).toBe("You are a swarm worker.");
      expect(capture.configToml).toBe(buildVibeConfigToml(home));
      expect(capture.configToml).toContain(join(home, ".claude", "skills"));
      expect(capture.options).toEqual({ mode: "auto-approve", model: "devstral-2" });
      // The per-session home is removed once the session ends.
      await Bun.sleep(50);
      expect(existsSync(capture.vibeHome)).toBe(false);
    } finally {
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

  test("the target profile runs vibe-acp unless VIBE_BINARY names another executable", () => {
    const config = baseConfig();
    expect(vibeTargetProfile.command(config)).toEqual(["vibe-acp"]);
    expect(
      vibeTargetProfile.command(baseConfig({ env: { VIBE_BINARY: "/opt/vibe/vibe-acp" } })),
    ).toEqual(["/opt/vibe/vibe-acp"]);
  });
});
