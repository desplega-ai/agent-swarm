/**
 * Per-task secret injection (issue #3943) at the child process boundary of the ACP
 * family (the generic `acp` target, Grok and fx). Those targets spawn the agent with a
 * short allow-list of the session env, so a bound secret reached the runner's session
 * config and then never the agent: the task started without it. Here a real child
 * process (a fake ACP agent) reports what its own environment holds. Synthetic values.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ACPAdapter, acpChildEnv } from "../providers/acp-adapter";
import { fxTargetProfile, grokTargetProfile } from "../providers/acp-targets";
import type { ProviderSessionConfig } from "../providers/types";
import { ACP_SDK_PATH, serveFakeAcpAgent } from "./acp-fake-agent";

const SECRET_NAME = "REPORT_LABEL";
const SECRET_VALUE = "example-report-label-value-0001";
const tmpDirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "agent-swarm-secret-env-acp-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function config(overrides: Partial<ProviderSessionConfig> = {}): ProviderSessionConfig {
  return {
    prompt: "hello",
    systemPrompt: "system",
    model: "fake-model",
    role: "worker",
    agentId: "agent-1",
    taskId: "task-1",
    apiUrl: "http://swarm.example",
    apiKey: "api-key",
    cwd: tempDir(),
    logFile: "/tmp/task-secret-env-acp.log",
    env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "" },
    ...overrides,
  };
}

/** The swarm API stub the adapter mints and revokes its session token against. */
async function tokenStub(): Promise<{ apiUrl: string; close: () => Promise<void> }> {
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    if (req.method === "POST" && req.url === "/api/sessions/tokens") {
      res
        .writeHead(200, { "Content-Type": "application/json" })
        .end(JSON.stringify({ tokenId: "stub-token-id", plaintext: "aseph_stubtoken1234567890" }));
    } else if (req.method === "DELETE") {
      res.writeHead(204).end();
    } else {
      res.writeHead(404).end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as import("node:net").AddressInfo;
  return {
    apiUrl: `http://127.0.0.1:${address.port}`,
    close: async () => {
      // The adapter revokes its token fire-and-forget; let the DELETE land first.
      await Bun.sleep(200);
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/** Writes a fake ACP agent that records what its own process env holds, then ends the turn. */
async function writeFakeAgent(dir: string, captureFile: string): Promise<string> {
  const agentPath = join(dir, "fake-env-agent.ts");
  await Bun.write(
    agentPath,
    `
import { Readable, Writable } from "node:stream";
import { PROTOCOL_VERSION, agent, methods, ndJsonStream } from "${ACP_SDK_PATH}";
class FakeAgent {
  constructor(connection) { this.connection = connection; }
  async initialize() {
    return { protocolVersion: PROTOCOL_VERSION, agentCapabilities: {}, agentInfo: { name: "fake", version: "1.0.0" } };
  }
  async newSession() {
    await Bun.write(${JSON.stringify(captureFile)}, JSON.stringify({
      bound: process.env.${SECRET_NAME} ?? null,
      unbound: process.env.UNBOUND_SETTING ?? null,
    }));
    return { sessionId: "env-session-1" };
  }
  async prompt() { return { stopReason: "end_turn" }; }
  async cancel() {}
}
${serveFakeAcpAgent("FakeAgent")}
`,
  );
  return agentPath;
}

async function runAgent(
  overrides: Partial<ProviderSessionConfig>,
): Promise<{ captured: { bound: string | null; unbound: string | null } | null }> {
  const dir = tempDir();
  mkdirSync(join(dir, "cwd"));
  const captureFile = join(dir, "env.json");
  const agentPath = await writeFakeAgent(dir, captureFile);
  const stub = await tokenStub();
  try {
    const session = await new ACPAdapter().createSession(
      config({
        cwd: join(dir, "cwd"),
        apiUrl: stub.apiUrl,
        ...overrides,
        env: {
          PATH: process.env.PATH ?? "",
          HOME: process.env.HOME ?? "",
          ACP_TARGET_COMMAND: "bun",
          ACP_TARGET_ARGS: JSON.stringify([agentPath]),
          // Present in the session env, so only the allow-list can keep it out of the child.
          UNBOUND_SETTING: "example-unbound-setting",
          ...overrides.env,
        },
      }),
    );
    await session.waitForCompletion();
    return {
      captured: existsSync(captureFile) ? JSON.parse(await Bun.file(captureFile).text()) : null,
    };
  } finally {
    await stub.close();
  }
}

describe("a bound secret reaches the ACP child process", () => {
  test("the agent's own environment holds the declared names and nothing else from the session", async () => {
    const { captured } = await runAgent({
      env: { [SECRET_NAME]: SECRET_VALUE },
      taskSecretEnvNames: [SECRET_NAME],
    });
    expect(captured).toEqual({ bound: SECRET_VALUE, unbound: null });
  });

  test("without a declared name the allow-list still keeps it out (the isolation is real)", async () => {
    const { captured } = await runAgent({ env: { [SECRET_NAME]: SECRET_VALUE } });
    expect(captured).toEqual({ bound: null, unbound: null });
  });
});

describe("a bound secret the child cannot receive refuses before the spawn", () => {
  test("a declared name missing from the session env never starts the agent", async () => {
    const dir = tempDir();
    const captureFile = join(dir, "env.json");
    const agentPath = await writeFakeAgent(dir, captureFile);
    const stub = await tokenStub();
    try {
      const attempt = new ACPAdapter().createSession(
        config({
          apiUrl: stub.apiUrl,
          taskSecretEnvNames: [SECRET_NAME],
          env: {
            PATH: process.env.PATH ?? "",
            HOME: process.env.HOME ?? "",
            ACP_TARGET_COMMAND: "bun",
            ACP_TARGET_ARGS: JSON.stringify([agentPath]),
          },
        }),
      );
      await expect(attempt).rejects.toThrow(`${SECRET_NAME} is missing from the session env`);
      await Bun.sleep(300);
      expect(existsSync(captureFile)).toBe(false);
    } finally {
      await stub.close();
    }
  });

  test("a name the target sets itself is refused, not overridden or dropped", () => {
    const refused = () =>
      acpChildEnv(
        fxTargetProfile,
        config({
          model: "openrouter/vendor/model",
          env: { OPENROUTER_API_KEY: "example-key", FX_PROVIDER: SECRET_VALUE },
          taskSecretEnvNames: ["FX_PROVIDER"],
        }),
      );
    expect(refused).toThrow("collides with the fx harness env");
    expect(refused).not.toThrow(SECRET_VALUE);
  });
});

describe("Grok and fx build their child env from the same helper", () => {
  test("the declared names are added to the route's own allow-list, and only those", () => {
    const grok = acpChildEnv(
      grokTargetProfile,
      config({
        model: "grok-4",
        env: { XAI_API_KEY: "example-xai-key", [SECRET_NAME]: SECRET_VALUE, OTHER_NAME: "x" },
        taskSecretEnvNames: [SECRET_NAME],
      }),
    );
    expect(grok[SECRET_NAME]).toBe(SECRET_VALUE);
    expect(grok.XAI_API_KEY).toBe("example-xai-key");
    expect(grok.OTHER_NAME).toBeUndefined();

    const fx = acpChildEnv(
      fxTargetProfile,
      config({
        model: "openrouter/vendor/model",
        env: { OPENROUTER_API_KEY: "example-key", [SECRET_NAME]: SECRET_VALUE, OTHER_NAME: "x" },
        taskSecretEnvNames: [SECRET_NAME],
      }),
    );
    expect(fx[SECRET_NAME]).toBe(SECRET_VALUE);
    expect(fx.OTHER_NAME).toBeUndefined();
    // Without a declared name the value never reaches either child.
    expect(
      acpChildEnv(grokTargetProfile, config({ model: "grok-4", env: { [SECRET_NAME]: "x" } }))[
        SECRET_NAME
      ],
    ).toBeUndefined();
  });
});
