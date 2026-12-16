import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

async function runProbe(
  boundary: "prompt" | "setup",
  instanceScoped = false,
  scenario = "allowed",
  adapter = false,
) {
  const root = mkdtempSync(join(tmpdir(), "swarm-native-sdk-"));
  const directory = join(root, "project");
  const config = join(root, "config");
  mkdirSync(directory);
  mkdirSync(config);
  try {
    // Explicit minimal environment: no inherited provider keys, global plugins,
    // credentials, config-content overrides, or developer instruction files.
    const child = Bun.spawn(
      [
        process.execPath,
        join(
          import.meta.dir,
          adapter
            ? "fixtures/opencode-native-adapter-sdk.ts"
            : "fixtures/opencode-native-agent-sdk.ts",
        ),
      ],
      {
        env: {
          PATH: process.env.PATH ?? "",
          HOME: root,
          OPENCODE_TEST_HOME: root,
          OPENCODE_CONFIG_DIR: config,
          XDG_CONFIG_HOME: join(root, "xdg-config"),
          XDG_DATA_HOME: join(root, "data"),
          XDG_CACHE_HOME: join(root, "cache"),
          XDG_STATE_HOME: join(root, "state"),
          NATIVE_AGENT_FIXTURE_DIR: directory,
          NATIVE_AGENT_SNAPSHOT_BOUNDARY: boundary,
          NATIVE_AGENT_INSTANCE_SCOPED: String(instanceScoped),
          NATIVE_AGENT_SCENARIO: scenario,
        },
        cwd: directory,
        timeout: 45_000,
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    const unexpectedStderr = stderr
      .split("\n")
      .filter(
        (line) =>
          line && line !== "session_summary skipped (opencode): SKIP_SESSION_SUMMARY is set",
      )
      .join("\n");
    expect({ exitCode, stderr: unexpectedStderr }).toEqual({ exitCode: 0, stderr: "" });
    return JSON.parse(stdout.trim().split("\n").at(-1)!);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("actual Swarm adapter selects a native agent through the real embedded SDK and MCP", async () => {
  const result = await runProbe("prompt", false, "allowed", true);
  expect(result.output).toBe("native adapter output");
  expect(result.storedAgent).toBe("project-reviewer");
  expect(result.effectiveEdit).toBe("deny");
  expect(result.closeCalls).toBe(1);
  expect(result.models).toEqual([
    {
      model: "glm5.3",
      native: true,
      swarm: true,
      credential: true,
      effort: "low",
      path: "/v1/chat/completions",
    },
  ]);
  expect(result.mcpIdentities.length).toBeGreaterThan(0);
  expect(
    result.mcpIdentities.every(
      (identity: { agent: string; task: string }) =>
        identity.agent === "synthetic-worker" && identity.task === "synthetic-task",
    ),
  ).toBe(true);
}, 60_000);

test("actual adapter policy denial never constructs a host or requests a model", async () => {
  const result = await runProbe("prompt", false, "denied", true);
  expect(result.rejected).toBe(true);
  expect(result.hostCalls).toBe(0);
  expect(result.models).toEqual([]);
}, 60_000);

test.each([
  "instruction-snapshot",
  "snapshot-native-mirror-markdown",
])("native approval composes with per-task profile instruction snapshots (%s)", async (scenario) => {
  const result = await runProbe("prompt", false, scenario, true);
  expect(result.output).toBe("native adapter output");
  expect(result.storedAgent).toBe("project-reviewer");
  expect(result.effectiveEdit).toBe("deny");
  expect(result.models).toHaveLength(1);
  expect(result.models[0]).toMatchObject({
    native: true,
    swarm: true,
    snapshot: true,
    mirrorLeaked: false,
  });
  expect(result.closeCalls).toBe(1);
}, 60_000);

test("real SDK aborts an ordinary request when the shared mirror changes after discovery", async () => {
  const result = await runProbe("prompt", false, "snapshot-ordinary-mirror-race", true);
  expect(result).toMatchObject({ mirrorRendered: true, rejected: true, models: [], closeCalls: 1 });
}, 60_000);

test("real SDK filters an ordinary UTF-8 BOM mirror containing Markdown examples", async () => {
  const result = await runProbe("prompt", false, "snapshot-ordinary-mirror-markdown", true);
  expect(result).toMatchObject({ rejected: false, output: "native adapter output", closeCalls: 1 });
  expect(result.models).toHaveLength(1);
  expect(result.models[0]).toMatchObject({ swarm: true, snapshot: true, mirrorLeaked: false });
}, 60_000);

test("setup-time snapshot is a negative control: native config overrides it after reload", async () => {
  const result = await runProbe("setup");
  expect(result.requests).toEqual([
    { model: "glm5.3", nativeA: true, nativeB: false, swarmEnvelopeCount: 1 },
    { model: "glm5.3", nativeA: false, nativeB: true, swarmEnvelopeCount: 1 },
  ]);
  expect(result.currentEditAfterReload).toBe("allow");
}, 60_000);

test.each([
  "changed",
  "permissions-changed",
  "instructions-changed",
  "configured-instructions-changed",
  "snapshot-changed",
  "snapshot-permissions-changed",
  "snapshot-instructions-changed",
  "snapshot-configured-instructions-changed",
  "snapshot-forged-header",
])("repo substitution after operator inspection is denied before inference (%s)", async (scenario) => {
  const result = await runProbe("prompt", false, scenario, true);
  expect(result.models).toEqual([]);
  expect(result.closeCalls).toBe(1);
  expect(result.rejected).toBe(true);
}, 60_000);

for (const instanceScoped of [false, true]) {
  test(`prompt-boundary snapshot preserves the real native definition across reload (instances=${instanceScoped})`, async () => {
    const result = await runProbe("prompt", instanceScoped);
    expect(result.agent).toBe("team/project-reviewer");
    expect(result.nativeSystem).toBe("SYNTHETIC_NATIVE_REVIEWER_A");
    expect(result.setups).toBe(2);
    expect(result.initialEdit).toBe("deny");
    expect(result.initialShell).toBe("deny");
    expect(result.delegation).toBe("deny");
    expect(result.allowedDelegation).toBe("allow");
    expect(result.ask).toBe("ask");
    expect(result.currentEditAfterReload).toBe("deny");
    // An instance-scoped plugin does not protect the ordinary location
    // registry used by permission requests before that instance is reactivated.
    expect(result.editAfterReload).toBe(instanceScoped ? "allow" : "deny");
    expect(result.requestDefinitions).toEqual([
      { system: "SYNTHETIC_NATIVE_REVIEWER_A", edit: "deny" },
      { system: "SYNTHETIC_NATIVE_REVIEWER_A", edit: "deny" },
    ]);
    expect(result.requests).toHaveLength(2);
    expect(result.outputs).toEqual([
      "synthetic native reviewer output",
      "synthetic native reviewer output",
    ]);
    expect(result.requests).toEqual([
      { model: "glm5.3", nativeA: true, nativeB: false, swarmEnvelopeCount: 1 },
      { model: "glm5.3", nativeA: true, nativeB: false, swarmEnvelopeCount: 1 },
    ]);
  }, 60_000);
}

for (const scenario of ["missing", "disabled", "subagent"]) {
  test(`prompt-boundary preflight rejects ${scenario} native definition without a model request`, async () => {
    const result = await runProbe("prompt", false, scenario);
    expect(result).toEqual({ denied: true, requests: 0 });
  }, 60_000);
}

test("real SDK instruction-update history cannot bypass approval on the second turn", async () => {
  expect(await runProbe("prompt", false, "late-instructions")).toEqual({
    denied: true,
    requests: 1,
  });
}, 60_000);
