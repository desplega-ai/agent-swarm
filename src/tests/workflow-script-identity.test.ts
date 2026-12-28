import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  closeDb,
  createAgent,
  createWorkflow,
  createWorkflowRun,
  getDbClient,
  initDb,
  moveAssetKey,
} from "../be/db";
import {
  buildSandboxedCommand,
  DEFAULT_SANDBOX_LIMITS,
  JAVASCRIPT_RUNTIME_SANDBOX_MAX_PROCS,
  resolveSandboxIdentity,
  sandboxSpawnEnv,
  UNPRIVILEGED_SANDBOX_IDENTITY,
} from "../utils/sandboxed-process";
import type { ExecutorDependencies } from "../workflows/executors/base";
import { buildScriptNodeSpawn, ScriptExecutor } from "../workflows/executors/script";
import {
  canSwitchUser,
  enterCwdCommand,
  isAgentAuthoredRun,
  resolveWorkflowScriptIdentity,
  WORKFLOW_SCRIPT_IDENTITY_UNAVAILABLE,
} from "../workflows/script-identity";
import { snapshotAndUpdateWorkflow } from "../workflows/version";
import { SKIP_SANDBOX_SPAWN_TESTS } from "./sandbox-spawn-test-helpers";
import { runChild } from "./test-proc";

const TEST_DB_PATH = "./test-workflow-script-identity.sqlite";
const FLAG = "WORKFLOW_SCRIPT_DROP_PRIVILEGES";
const DEFINITION = {
  nodes: [{ id: "s", type: "script", config: { runtime: "bash", script: "id -u" } }],
};

const canSwitch = resolveSandboxIdentity() !== undefined;
const spawnTest = test.skipIf(SKIP_SANDBOX_SPAWN_TESTS || process.platform === "win32");
/** Needs an API process that cannot switch users, as on a developer machine and in CI. */
const sameUserTest = test.skipIf(
  SKIP_SANDBOX_SPAWN_TESTS || process.platform === "win32" || canSwitch,
);
/** Needs root with setpriv, as in the API image. */
const rootTest = test.skipIf(SKIP_SANDBOX_SPAWN_TESTS || !canSwitch);

let savedFlag: string | undefined;
let agentId: string;
const dirs: string[] = [];

beforeAll(async () => {
  rmSync(TEST_DB_PATH, { force: true });
  initDb(TEST_DB_PATH);
  agentId = (await createAgent({ name: "script-identity", isLead: false, status: "idle" })).id;
});

afterAll(() => {
  closeDb();
  for (const suffix of ["", "-wal", "-shm"]) rmSync(TEST_DB_PATH + suffix, { force: true });
});

beforeEach(() => {
  savedFlag = process.env[FLAG];
  delete process.env[FLAG];
});

afterEach(() => {
  if (savedFlag === undefined) delete process.env[FLAG];
  else process.env[FLAG] = savedFlag;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "workflow-script-identity-")));
  dirs.push(dir);
  return dir;
}

/** A workflow of `createdByAgentId` (none: an operator or a person) and one run of it. */
async function workflowRun(createdByAgentId?: string) {
  const workflow = await createWorkflow({
    name: `script-identity-${crypto.randomUUID()}`,
    definition: DEFINITION,
    createdByAgentId,
  });
  return { workflow, runId: await startRun(workflow.id) };
}

async function startRun(workflowId: string): Promise<string> {
  const run = await createWorkflowRun({ id: crypto.randomUUID(), workflowId, triggerData: {} });
  return run.id;
}

const edit = (workflowId: string, changedByAgentId?: string) =>
  snapshotAndUpdateWorkflow(workflowId, { description: "edited" }, { changedByAgentId });

function runNode(runId: string, config: Record<string, unknown>) {
  return new ScriptExecutor({} as ExecutorDependencies).run({
    config,
    context: {},
    meta: {
      runId,
      stepId: crypto.randomUUID(),
      nodeId: "s",
      workflowId: crypto.randomUUID(),
      dryRun: false,
    },
  });
}

describe("user of a script node", () => {
  const nobody = UNPRIVILEGED_SANDBOX_IDENTITY;

  test.each([
    // setting, the API is root with setpriv, it has the capabilities, expected
    [undefined, true, true, { runAs: nobody, refuseAgents: false }],
    ["", true, true, { runAs: nobody, refuseAgents: false }],
    [undefined, true, false, { refuseAgents: false }],
    [undefined, false, true, { refuseAgents: false }],
    ["true", true, true, { runAs: nobody, refuseAgents: false }],
    ["true", false, true, { runAs: undefined, refuseAgents: true }],
    ["false", true, true, { refuseAgents: false }],
    ["false", false, true, { refuseAgents: false }],
  ] as const)("setting %p, root %p, capabilities %p", (setting, root, capable, expected) => {
    if (setting !== undefined) process.env[FLAG] = setting;
    expect(
      resolveWorkflowScriptIdentity(
        () => (root ? nobody : undefined),
        () => capable,
      ),
    ).toEqual(expected);
  });

  test("a root API without a capability for the switch cannot switch users", () => {
    const withCapabilities = (mask: string) => () => `Name:\tapi\nCapEff:\t${mask}\nCapBnd:\t0\n`;
    // The default set of a Docker container, then the same set without SETUID.
    expect(canSwitchUser(withCapabilities("00000000a80425fb"))).toBe(true);
    expect(canSwitchUser(withCapabilities("00000000a804257b"))).toBe(false);
    expect(canSwitchUser(withCapabilities("0000000000000000"))).toBe(false);
  });
});

describe("script node command", () => {
  const cmd = ["bun", "-e", "1", "--", "a"];
  const baseEnv = (dir: string) => ({
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: process.env.HOME ?? "/tmp",
    LANG: process.env.LANG ?? "C.UTF-8",
    LC_ALL: process.env.LC_ALL ?? "C.UTF-8",
    TMPDIR: dir,
  });

  test("without the reduced identity the command, cwd and env are the ones from before", () => {
    for (const dirsOf of [{ scopedTmpdir: "/tmp/scoped" }, { cwd: "/srv/data" }]) {
      const dir = dirsOf.cwd ?? dirsOf.scopedTmpdir ?? "";
      const env = baseEnv(dir);
      expect(buildScriptNodeSpawn(cmd, dirsOf)).toEqual({
        command: buildSandboxedCommand(cmd, env, DEFAULT_SANDBOX_LIMITS, "inline"),
        cwd: dir,
        env: sandboxSpawnEnv(env),
      });
      const withEnv = { ...env, NAME: "value" };
      expect(buildScriptNodeSpawn(cmd, { ...dirsOf, configEnv: { NAME: "value" } })).toEqual({
        command: buildSandboxedCommand(cmd, withEnv, DEFAULT_SANDBOX_LIMITS, "spawn"),
        cwd: dir,
        env: withEnv,
      });
    }
  });

  test("with the reduced identity the command matches the other script types", () => {
    const runAs = resolveSandboxIdentity(0, () => true);
    const spawn = buildScriptNodeSpawn(cmd, { scopedTmpdir: "/tmp/scoped", runAs });
    const env = { ...baseEnv("/tmp/scoped"), HOME: "/tmp/scoped" };
    expect(spawn.command).toEqual(
      buildSandboxedCommand(cmd, env, DEFAULT_SANDBOX_LIMITS, "inline", runAs),
    );
    expect(spawn.command.join(" ")).toContain("setpriv --reuid=65534 --regid=65534");
    expect(spawn.cwd).toBe("/tmp/scoped");
    // The process limit counts all scripts of that user, so no runtime gets the small one.
    const python = buildScriptNodeSpawn(["python3", "-c", "1"], {
      scopedTmpdir: "/tmp/scoped",
      runAs,
    });
    expect(python.command.join(" ")).toContain(
      `ulimit -u ${JAVASCRIPT_RUNTIME_SANDBOX_MAX_PROCS} `,
    );
  });

  test("with the reduced identity the script user enters cwd, and HOME and TMPDIR stay scoped", () => {
    const runAs = UNPRIVILEGED_SANDBOX_IDENTITY;
    const options = { cwd: "/srv/data", scopedTmpdir: "/tmp/scoped", runAs };
    const spawn = buildScriptNodeSpawn(cmd, { ...options, configEnv: { NAME: "value" } });
    const line = spawn.command.join(" ");
    expect(spawn.cwd).toBe("/tmp/scoped");
    expect(spawn.env).toMatchObject({ HOME: "/tmp/scoped", TMPDIR: "/tmp/scoped", NAME: "value" });
    expect(line.indexOf("setpriv")).toBeLessThan(line.indexOf("cd --"));
    expect(line).toContain("'/srv/data' 'bun' '--no-orphans' '-e'");
  });
});

describe("enterCwdCommand", () => {
  spawnTest("runs the command inside a readable folder with its arguments", async () => {
    const dir = join(tempDir(), "with space");
    mkdirSync(dir);
    const out = await runChild(
      enterCwdCommand(dir, ["bash", "-c", 'echo "$PWD|$0|$1"; env', "a", "b c"]),
    );
    expect(out.exitCode, out.stderr).toBe(0);
    expect(out.stdout).toContain(`${dir}|a|b c`);
    expect(out.stdout).not.toContain("OLDPWD=");
  });

  spawnTest("a missing folder fails with an error that names it", async () => {
    const dir = join(tempDir(), "missing");
    const out = await runChild(enterCwdCommand(dir, ["echo", "ran"]));
    expect(out.exitCode).toBe(126);
    expect(out.stdout).toBe("");
    expect(out.stderr).toContain(`cannot read the working directory "${dir}"`);
  });
});

describe("author of a workflow run", () => {
  test("a workflow that an agent created is an agent's, also after an operator edit", async () => {
    const { workflow, runId } = await workflowRun(agentId);
    expect(await isAgentAuthoredRun(runId)).toBe(true);
    await edit(workflow.id);
    expect(await isAgentAuthoredRun(await startRun(workflow.id))).toBe(true);
  });

  test("a workflow without an agent is not an agent's, also after an operator edit", async () => {
    const { workflow, runId } = await workflowRun();
    expect(await isAgentAuthoredRun(runId)).toBe(false);
    await edit(workflow.id);
    expect(await isAgentAuthoredRun(runId)).toBe(false);
  });

  test("the last edit decides for a workflow that an operator created", async () => {
    const { workflow } = await workflowRun();
    await edit(workflow.id, agentId);
    const agentRun = await startRun(workflow.id);
    expect(await isAgentAuthoredRun(agentRun)).toBe(true);

    // Moving the key records a new editor but keeps the definition.
    await moveAssetKey({ entityType: "workflow", id: workflow.id, key: "shared/moved" });
    expect(await isAgentAuthoredRun(agentRun)).toBe(true);

    // A run keeps the definition it started with; a later run gets the operator's.
    await edit(workflow.id);
    expect(await isAgentAuthoredRun(agentRun)).toBe(true);
    await getDbClient().run(
      "UPDATE workflow_versions SET createdAt = datetime('now', '-1 hour') WHERE workflowId = ?",
      [workflow.id],
    );
    expect(await isAgentAuthoredRun(await startRun(workflow.id))).toBe(false);
  });

  test("a run that is gone counts as an agent's", async () => {
    expect(await isAgentAuthoredRun(crypto.randomUUID())).toBe(true);
  });
});

describe("script node runs", () => {
  const script = { runtime: "bash", script: "id -u" };

  spawnTest(
    "with the flag false, workflows of agents and operators run as the API user",
    async () => {
      process.env[FLAG] = "false";
      for (const creator of [agentId, undefined]) {
        const { runId } = await workflowRun(creator);
        const result = await runNode(runId, script);
        expect(result).toMatchObject({
          status: "success",
          output: { stdout: String(process.getuid?.()) },
        });
      }
    },
  );

  sameUserTest(
    "with the flag on and one user only, an agent's workflow does not start",
    async () => {
      process.env[FLAG] = "true";
      const { runId } = await workflowRun(agentId);
      expect(await runNode(runId, script)).toMatchObject({
        status: "failed",
        error: WORKFLOW_SCRIPT_IDENTITY_UNAVAILABLE,
        retryable: false,
      });
    },
  );

  sameUserTest("without the flag and one user only, an agent's workflow runs", async () => {
    const { runId } = await workflowRun(agentId);
    expect(await runNode(runId, script)).toMatchObject({
      status: "success",
      output: { stdout: String(process.getuid?.()) },
    });
  });

  sameUserTest("with the flag on and one user only, an operator's workflow runs", async () => {
    process.env[FLAG] = "true";
    const { runId } = await workflowRun();
    const dir = tempDir();
    const result = await runNode(runId, { runtime: "bash", script: "pwd; id -u", cwd: dir });
    expect(result).toMatchObject({
      status: "success",
      output: { stdout: `${dir}\n${process.getuid?.()}` },
    });
  });

  rootTest("without the flag, a file of the API user stays closed to the script", async () => {
    const file = join(tempDir(), "private");
    writeFileSync(file, "dummy", { mode: 0o600 });
    chmodSync(join(file, ".."), 0o755);
    const probe = { runtime: "bash", script: `id -u; cat ${file} 2>/dev/null || echo closed` };
    for (const creator of [agentId, undefined]) {
      const { runId } = await workflowRun(creator);
      expect(await runNode(runId, probe)).toMatchObject({
        status: "success",
        output: { stdout: `${UNPRIVILEGED_SANDBOX_IDENTITY.uid}\nclosed` },
      });
    }
  });

  rootTest("without the flag, each runtime runs as the reduced user and can write", async () => {
    const { runId } = await workflowRun(agentId);
    const uid = UNPRIVILEGED_SANDBOX_IDENTITY.uid;
    const bash = await runNode(runId, {
      runtime: "bash",
      script: 'echo x > file && echo y > "$TMPDIR/file2" && echo z > "$HOME/file3" && id -u',
    });
    expect(bash).toMatchObject({ status: "success", output: { stdout: String(uid) } });
    const ts = await runNode(runId, {
      runtime: "ts",
      script: "console.log(process.getuid(), process.env.NAME)",
      env: { NAME: "value" },
    });
    expect(ts).toMatchObject({ status: "success", output: { stdout: `${uid} value` } });
    const python = await runNode(runId, {
      runtime: "python",
      script: "import os; open('file', 'w').write('x'); print(os.getuid())",
    });
    expect(python).toMatchObject({ status: "success", output: { stdout: String(uid) } });
  });

  rootTest("with the flag on, cwd works when readable and names the folder when not", async () => {
    process.env[FLAG] = "true";
    const { runId } = await workflowRun(agentId);
    const dir = tempDir();
    const config = { runtime: "ts", script: "console.log(process.cwd(), process.getuid())" };
    chmodSync(dir, 0o755);
    expect(await runNode(runId, { ...config, cwd: dir })).toMatchObject({
      status: "success",
      output: { stdout: `${dir} ${UNPRIVILEGED_SANDBOX_IDENTITY.uid}` },
    });
    chmodSync(dir, 0o700);
    const refused = await runNode(runId, { ...config, cwd: dir });
    expect(refused.status).toBe("failed");
    expect(refused.error).toContain(`cannot read the working directory "${dir}"`);
  });
});
