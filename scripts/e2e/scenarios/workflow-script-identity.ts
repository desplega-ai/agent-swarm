import { chmodSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { asRecord, expect, expectStatus, pollUntil } from "../http";
import type { Scenario, ScenarioContext } from "../run";
import { registerAgent } from "./script-helpers";

/** `nobody:nogroup`, the identity `resolveSandboxIdentity()` drops to. */
const UNPRIVILEGED_UID = 65534;

/** Runs a one-node bash workflow, created by `agentId` or by the operator, to its end. */
async function runScriptWorkflow(
  ctx: ScenarioContext,
  label: string,
  config: { script: string; cwd?: string },
  agentId?: string,
): Promise<{ status: string; text: string }> {
  const create = await ctx.api("POST", "/api/workflows", {
    agentId,
    body: {
      name: `e2e-script-identity-${label}-${ctx.nonce}`,
      definition: {
        nodes: [{ id: "probe", type: "script", config: { runtime: "bash", ...config } }],
      },
    },
  });
  expectStatus(create, [201], `create ${label} workflow`);
  const workflowId = asRecord(create.json).id;
  const trigger = await ctx.api("POST", `/api/workflows/${workflowId}/trigger`, { body: {} });
  expectStatus(trigger, [201], `trigger ${label} workflow`);
  const runId = asRecord(trigger.json).runId;

  let detail: Record<string, unknown> = {};
  const terminal = await pollUntil(async () => {
    const response = await ctx.api("GET", `/api/workflow-runs/${runId}`);
    expectStatus(response, [200], `read ${label} workflow run`);
    detail = asRecord(response.json);
    return ["completed", "failed", "cancelled", "skipped"].includes(
      String(asRecord(detail.run).status),
    );
  }, 60_000);
  expect(terminal, `${label} workflow run did not become terminal: ${await ctx.sutLog()}`);
  return { status: String(asRecord(detail.run).status), text: JSON.stringify(detail) };
}

/**
 * Flow `workflow-script-identity`: with WORKFLOW_SCRIPT_DROP_PRIVILEGES on, a root API with
 * setpriv runs `script` nodes as nobody and names a `cwd` that nobody cannot read. An API that
 * cannot switch users refuses the node of an agent's workflow before it spawns, and still runs an
 * operator's. With the variable off, an agent's node keeps the user of the API.
 */
export const workflowScriptIdentity: Scenario = {
  name: "workflow-script-identity",
  order: 441,
  async run(ctx) {
    const euid = process.geteuid?.() ?? -1;
    const canDrop = process.platform === "linux" && euid === 0 && Bun.which("setpriv") !== null;
    const agentId = await registerAgent(ctx, "workflow-script-identity");
    const dir = mkdtempSync(join(tmpdir(), "e2e-workflow-script-identity-"));
    try {
      const off = await runScriptWorkflow(ctx, "off", { script: "echo uid=$(id -u)=" }, agentId);
      expect(
        off.status === "completed" && off.text.includes(`uid=${euid}=`),
        `variable off: the node must keep the API user: ${off.text.slice(0, 500)}`,
      );

      await ctx.restartSut({ env: { WORKFLOW_SCRIPT_DROP_PRIVILEGES: "true" } });

      const operator = await runScriptWorkflow(ctx, "operator", { script: "echo uid=$(id -u)=" });
      const operatorUid = canDrop ? UNPRIVILEGED_UID : euid;
      expect(
        operator.status === "completed" && operator.text.includes(`uid=${operatorUid}=`),
        `an operator's node must run as uid ${operatorUid}: ${operator.text.slice(0, 500)}`,
      );

      const marker = join(dir, "spawned");
      const agent = await runScriptWorkflow(
        ctx,
        "agent",
        { script: `touch ${marker}; echo uid=$(id -u)=` },
        agentId,
      );
      if (!canDrop) {
        expect(
          agent.status === "failed" && agent.text.includes("WORKFLOW_SCRIPT_DROP_PRIVILEGES"),
          `an agent's node must be refused with the setting named: ${agent.text.slice(0, 500)}`,
        );
        expect(!existsSync(marker), "a refused node must not spawn");
        return;
      }
      expect(
        agent.status === "completed" && agent.text.includes(`uid=${UNPRIVILEGED_UID}=`),
        `an agent's node must run as nobody: ${agent.text.slice(0, 500)}`,
      );
      chmodSync(dir, 0o700);
      const cwd = await runScriptWorkflow(ctx, "cwd", { script: "echo ran", cwd: dir }, agentId);
      expect(
        cwd.status === "failed" && cwd.text.includes("cannot read the working directory"),
        `an unreadable cwd must fail and be named: ${cwd.text.slice(0, 500)}`,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
      // Later scenarios run workflow script nodes with the default setting.
      await ctx.restartSut();
    }
  },
};
