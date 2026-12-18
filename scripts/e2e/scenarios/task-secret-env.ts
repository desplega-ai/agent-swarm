// Per-task secret injection: a task, an agent-task workflow node and ctx.step.agentTask
// carry `secretEnv` (env var name to swarm config key). Only references are stored. The
// requester must be a user who may read secrets, checked at creation and again when the
// assigned worker fetches the values (GET /api/tasks/{id}/secret-env, in_progress only).
// Every refusal fails closed and leaves an audit row; no row, response or log carries a
// value. Dummy values only.
import { sql } from "../db";
import { asRecord, asString, expect, expectStatus, pollUntil } from "../http";
import type { Scenario, ScenarioContext } from "../run";
import {
  cancelQuietly,
  claimTask,
  createUser,
  expectToolError,
  registerWorker,
  retireAgent,
} from "./core-helpers";
import { getLead } from "./script-helpers";
import {
  callToolErr,
  deleteWorkflowQuietly,
  expectRunStatus,
  setGlobalConfig,
  triggerWorkflow,
  type WorkflowNodeDef,
} from "./workflow-helpers";

const DENIED = "config.read.secrets";

export const taskSecretEnv: Scenario = {
  name: "task-secret-env",
  order: 363,
  async run(ctx) {
    const nonce = ctx.nonce;
    const gitKey = `release.git.token.${nonce}`;
    const deployKey = `release.deploy.key.${nonce}`;
    const gitValue = `example-git-secret-${nonce}`;
    const deployValue = `example-deploy-secret-${nonce}`;
    const binding = { GIT_TOKEN: gitKey };

    const drops = [
      await setGlobalConfig(ctx, gitKey, gitValue, true),
      await setGlobalConfig(ctx, deployKey, deployValue, true),
    ];
    const workers: string[] = [];
    const newWorker = async (label: string): Promise<string> => {
      const id = await registerWorker(ctx, `secret-env-${label}`);
      workers.push(id);
      return id;
    };
    const worker = await newWorker("worker");
    const otherWorker = await newWorker("other");
    // A worker holds one task at a time, so each claimed task gets its own.
    const freshWorker = newWorker;
    const reader = await createUser(ctx, "secret reader");
    const plain = await createUser(ctx, "plain requester");
    // A second admin, so demoting the reader never removes the last one.
    const keeper = await createUser(ctx, "admin keeper");
    for (const [id, roles] of [
      [reader, ["admin"]],
      [plain, ["requester"]],
      [keeper, ["admin"]],
    ] as const) {
      expectStatus(
        await ctx.api("PUT", `/api/users/${id}/roles`, { body: { roles } }),
        [200],
        `set roles of ${id}`,
      );
    }
    const mint = async (userId: string): Promise<string> => {
      const minted = await ctx.api("POST", `/api/users/${userId}/mcp-tokens`, { body: {} });
      expectStatus(minted, [200], "mint a user token");
      return asString(asRecord(minted.json).plaintext, "user token");
    };
    const plainToken = await mint(plain);
    const readerToken = await mint(reader);

    const taskIds: string[] = [];
    const workflowIds: string[] = [];
    const taskBody = (extra: Record<string, unknown>) => ({
      task: `secret env check ${nonce}`,
      agentId: worker,
      routingReason: "human_pinned",
      source: "api",
      ...extra,
    });
    const create = async (body: Record<string, unknown>, options: { apiKey?: string } = {}) =>
      ctx.api("POST", "/api/tasks", { body: taskBody(body), ...options });
    const taskCount = () =>
      ctx.db.get<{ n: number }>(sql`SELECT COUNT(*) AS n FROM agent_tasks`)?.n;
    const fetchEnv = (taskId: string, options: Parameters<ScenarioContext["api"]>[2] = {}) =>
      ctx.api("GET", `/api/tasks/${taskId}/secret-env`, options);
    const auditRows = (taskId: string, eventType: string) =>
      ctx.db.query<{ metadata: string | null }>(
        sql`SELECT metadata FROM agent_log WHERE "taskId" = ${taskId} AND "eventType" = ${eventType}`,
      );
    type StoredTask = { id: string; secretEnv: string | null; requestedByUserId: string | null };
    /** Polls the read-only handle for the one task a dispatch created. */
    const waitForTask = async (
      query: Parameters<ScenarioContext["db"]["get"]>[0],
      describeFailure: () => Promise<string>,
    ): Promise<StoredTask> => {
      let found: StoredTask | undefined;
      const seen = await pollUntil(() => {
        found = ctx.db.get<StoredTask>(query) ?? undefined;
        return found !== undefined;
      }, 30_000);
      expect(seen, await describeFailure());
      return found as unknown as StoredTask;
    };
    const createBound = async (extra: Record<string, unknown> = {}): Promise<string> => {
      const created = await create({ requestedByUserId: reader, secretEnv: binding, ...extra });
      expectStatus(created, [201], "create a task that binds a secret");
      const id = asString(asRecord(created.json).id, "task id");
      taskIds.push(id);
      return id;
    };

    try {
      // ── Creation: references only, and a requester who may read secrets ────────────────
      const before = taskCount();
      const noRequester = await create({ secretEnv: binding });
      expectStatus(noRequester, [403], "no requester");
      expect(
        asString(asRecord(noRequester.json).error, "error").includes("requester"),
        "the refusal does not say a requester is required",
      );
      const plainRequester = await create({ requestedByUserId: plain, secretEnv: binding });
      expectStatus(plainRequester, [403], "requester without config.read.secrets");
      expect(
        asString(asRecord(plainRequester.json).error, "error").includes(DENIED),
        "the refusal does not name config.read.secrets",
      );
      const plainCaller = await create({ secretEnv: binding }, { apiKey: plainToken });
      expectStatus(plainCaller, [403], "caller without config.read.secrets");
      for (const [label, secretEnv] of [
        ["a harness credential name", { ANTHROPIC_API_KEY: gitKey }],
        ["a provider alias credential name", { OPENAI_API_KEY: gitKey }],
        ["a process control name", { NODE_OPTIONS: gitKey }],
        ["a reserved config key", { GIT_TOKEN: "API_KEY" }],
        ["a name that is not an env var", { "NOT A NAME": gitKey }],
      ] as const) {
        expectStatus(
          await create({ requestedByUserId: reader, secretEnv }),
          [400],
          `secretEnv with ${label}`,
        );
      }
      expect(taskCount() === before, "a refused task was inserted");

      const taskId = await createBound();
      const stored = asRecord((await ctx.api("GET", `/api/tasks/${taskId}`)).json);
      expect(
        JSON.stringify(stored.secretEnv) === JSON.stringify(binding),
        "the task does not carry the references it was created with",
      );
      const row = ctx.db.get<{ secretEnv: string | null }>(
        sql`SELECT "secretEnv" FROM agent_tasks WHERE id = ${taskId}`,
      );
      expect(
        row?.secretEnv !== null &&
          !String(row?.secretEnv).includes(gitValue) &&
          String(row?.secretEnv).includes(gitKey),
        "the row must hold the config key and never the value",
      );

      // ── Fetch: assigned worker, in_progress, the claim it started under ─────────────────
      expectStatus(await fetchEnv(taskId, { agentId: worker }), [409], "task still pending");
      await claimTask(ctx, worker, taskId);
      const refused: Array<[string, string, Parameters<ScenarioContext["api"]>[2], number]> = [
        ["another agent", "", { agentId: otherWorker }, 403],
        ["the operator key with no agent", "", {}, 403],
        ["a user token", "", { apiKey: plainToken }, 403],
        ["a stale claim", "?claimEpoch=999999", { agentId: worker }, 409],
      ];
      for (const [label, query, options, status] of refused) {
        const response = await ctx.api("GET", `/api/tasks/${taskId}/secret-env${query}`, options);
        expectStatus(response, [status], `fetch by ${label}`);
        expect(!response.text.includes(gitValue), `the refusal for ${label} leaked the value`);
      }
      const deniedRows = auditRows(taskId, "task_secret_env_denied");
      expect(
        deniedRows.some((row) => String(row.metadata).includes("not_assigned_worker")) &&
          deniedRows.some((row) => String(row.metadata).includes("stale_claim")),
        "the refused fetches left no audit rows with their reasons",
      );

      const granted = await fetchEnv(taskId, { agentId: worker });
      expectStatus(granted, [200], "the assigned worker fetches the values");
      expect(
        granted.headers.get("cache-control") === "no-store",
        "the values must not be cacheable",
      );
      const env = asRecord(asRecord(granted.json).env);
      expect(
        Object.keys(env).join() === "GIT_TOKEN" && env.GIT_TOKEN === gitValue,
        "the worker did not get exactly the bound value",
      );
      const resolved = auditRows(taskId, "task_secret_env_resolved");
      expect(resolved.length === 1, `expected one resolved audit row, got ${resolved.length}`);
      expect(
        String(resolved[0]?.metadata).includes(gitKey) &&
          String(resolved[0]?.metadata).includes(reader),
        "the resolved audit row lacks the config key or the requester",
      );
      const everyAuditRow = JSON.stringify(
        ctx.db.query(sql`SELECT * FROM agent_log WHERE "taskId" = ${taskId}`),
      );
      expect(!everyAuditRow.includes(gitValue), "the audit log holds a secret value");
      expect(!(await ctx.sutLog()).includes(gitValue), "the API log holds a secret value");

      // ── A task that binds nothing, a missing key and an empty one ───────────────────────
      const noBindingWorker = await freshWorker("none");
      const plainTask = await ctx.api("POST", "/api/tasks", {
        body: taskBody({ agentId: noBindingWorker }),
      });
      expectStatus(plainTask, [201], "create a task with no secretEnv");
      const plainTaskId = asString(asRecord(plainTask.json).id, "plain task id");
      taskIds.push(plainTaskId);
      await claimTask(ctx, noBindingWorker, plainTaskId);
      expectStatus(
        await fetchEnv(plainTaskId, { agentId: noBindingWorker }),
        [404],
        "nothing bound",
      );

      const missingWorker = await freshWorker("missing");
      const missingId = await createBound({
        agentId: missingWorker,
        secretEnv: { ...binding, OTHER: `release.absent.${nonce}` },
      });
      await claimTask(ctx, missingWorker, missingId);
      const missing = await fetchEnv(missingId, { agentId: missingWorker });
      expectStatus(missing, [422], "a bound key that does not exist");
      expect(!missing.text.includes(gitValue), "a partial fetch leaked the value that did resolve");

      // ── The requester loses the right after the task was created ────────────────────────
      const lateWorker = await freshWorker("late");
      const lateId = await createBound({ agentId: lateWorker });
      await claimTask(ctx, lateWorker, lateId);
      expectStatus(
        await ctx.api("PUT", `/api/users/${reader}/roles`, { body: { roles: ["requester"] } }),
        [200],
        "demote the requester",
      );
      const late = await fetchEnv(lateId, { agentId: lateWorker });
      expectStatus(late, [403], "requester lost config.read.secrets");
      expect(!late.text.includes(gitValue), "the refusal leaked the value");
      expect(
        auditRows(lateId, "task_secret_env_denied").some((row) =>
          String(row.metadata).includes("requester_cannot_read_secrets"),
        ),
        "no audit row says the requester lost the right",
      );
      expect(
        auditRows(lateId, "task_secret_env_resolved").length === 0,
        "a resolved row exists for a fetch that was refused",
      );
      expectStatus(
        await ctx.api("PUT", `/api/users/${reader}/roles`, { body: { roles: ["admin"] } }),
        [200],
        "restore the requester",
      );

      // ── Workflows: saving a definition that binds secrets needs the right ──────────────
      const secretNode: WorkflowNodeDef = {
        id: "work",
        type: "agent-task",
        config: { template: "use the secret", agentId: worker, secretEnv: binding },
      };
      const plainNode: WorkflowNodeDef = {
        id: "work",
        type: "agent-task",
        config: { template: "no secret", agentId: worker },
      };
      // A user token other than an admin's never reaches the workflow routes (admission), so
      // the HTTP gate is exercised as the worker's own agent token, as workflow-input-refs does.
      const minted = await ctx.api("POST", `/api/agents/${worker}/token`, { body: {} });
      expectStatus(minted, [200], "mint the worker token");
      const workerToken = asString(asRecord(minted.json).plaintext, "worker token");
      const asWorker = (method: "POST" | "PUT", path: string, body: unknown) =>
        ctx.api(method, path, { apiKey: workerToken, body });
      const refusedSave = await asWorker("POST", "/api/workflows", {
        name: `secret-env-worker-http-${nonce}`,
        definition: { nodes: [secretNode] },
      });
      expectStatus(refusedSave, [403], "a worker saves a binding");
      expect(
        asString(asRecord(refusedSave.json).error, "error").includes(DENIED),
        `the refused save does not name config.read.secrets: ${refusedSave.text.slice(0, 200)}`,
      );

      const operatorFlow = await ctx.api("POST", "/api/workflows", {
        body: { name: `secret-env-operator-${nonce}`, definition: { nodes: [secretNode] } },
      });
      expectStatus(operatorFlow, [201], "the operator key saves a binding");
      const flowId = asString(asRecord(operatorFlow.json).id, "workflow id");
      workflowIds.push(flowId);
      expectStatus(
        await asWorker("PUT", `/api/workflows/${flowId}`, { definition: { nodes: [plainNode] } }),
        [403],
        "a worker rewrites a workflow that binds secrets",
      );

      const connection = await ctx.connectMcp(worker);
      try {
        await callToolErr(
          connection,
          "create-workflow",
          { name: `secret-env-worker-${nonce}`, definition: { nodes: [secretNode] } },
          DENIED,
        );
        await callToolErr(
          connection,
          "patch-workflow-node",
          { id: flowId, nodeId: "work", config: plainNode.config },
          DENIED,
        );
        await expectToolError(
          connection,
          "send-task",
          {
            task: `secret env via mcp ${nonce}`,
            agentId: otherWorker,
            routingReason: "human_pinned",
            routingNote: "pinned by the secretEnv scenario",
            secretEnv: binding,
          },
          DENIED,
        );
      } finally {
        await connection.close();
      }

      // ── Offers and pool tasks: the values are fetched by the assigned worker while the task
      //    is in_progress, so a task that binds secrets cannot be an offer (an offer is first
      //    `reviewing`, where the fetch is refused and the runner hands it back) ─────────────
      const lead = await getLead(ctx);
      const tasksBeforeOffer = taskCount();
      const offerOverHttp = await create({
        requestedByUserId: reader,
        secretEnv: binding,
        offeredTo: otherWorker,
      });
      expectStatus(offerOverHttp, [400], "an offer that binds secrets over HTTP");
      expect(
        asString(asRecord(offerOverHttp.json).error, "error").includes("assigned to an agent"),
        `the offer refusal does not say why: ${offerOverHttp.text.slice(0, 200)}`,
      );
      const leadConnection = await ctx.connectMcp(lead);
      try {
        await expectToolError(
          leadConnection,
          "send-task",
          {
            task: `secret env offer ${nonce}`,
            agentId: otherWorker,
            offerMode: true,
            routingReason: "human_pinned",
            routingNote: "pinned by the secretEnv scenario",
            requestedByUserId: reader,
            secretEnv: binding,
          },
          "assigned to an agent",
        );
      } finally {
        await leadConnection.close();
      }
      expect(taskCount() === tasksBeforeOffer, "a refused offer was inserted");

      // ── Dispatch that works: the child task stores the references, nothing else ────────
      // The run acts as the workflow's creator, a lead, and as the requester who triggers it
      // (an admin): both may read secrets, so the node dispatches.
      const dispatchFlow = await ctx.api("POST", "/api/workflows", {
        agentId: lead,
        body: {
          name: `secret-env-dispatch-${nonce}`,
          definition: { nodes: [secretNode] },
        },
      });
      expectStatus(dispatchFlow, [201], "a lead saves a binding");
      const dispatchFlowId = asString(asRecord(dispatchFlow.json).id, "dispatch workflow id");
      workflowIds.push(dispatchFlowId);
      const dispatched = await ctx.api("POST", `/api/workflows/${dispatchFlowId}/trigger`, {
        apiKey: readerToken,
        body: {},
      });
      expectStatus(dispatched, [201], "an admin triggers the workflow");
      const dispatchedRunId = asString(asRecord(dispatched.json).runId, "dispatched run id");
      const nodeTask = await waitForTask(
        sql`SELECT id, "secretEnv", "requestedByUserId" FROM agent_tasks WHERE "workflowRunId" = ${dispatchedRunId}`,
        async () =>
          `the workflow node never created its task: ${JSON.stringify(
            asRecord((await ctx.api("GET", `/api/workflow-runs/${dispatchedRunId}`)).json).run,
          ).slice(0, 400)}`,
      );
      taskIds.push(nodeTask.id);
      expect(
        nodeTask.secretEnv === JSON.stringify(binding) && nodeTask.requestedByUserId === reader,
        `the node's child task stores ${nodeTask.secretEnv} for ${nodeTask.requestedByUserId}`,
      );
      const nodeApi = asRecord((await ctx.api("GET", `/api/tasks/${nodeTask.id}`)).json);
      expect(
        JSON.stringify(nodeApi.secretEnv) === JSON.stringify(binding),
        "the node's child task does not expose the declared references",
      );

      // The same for a durable script step. `waitForCompletion: false` journals the dispatch.
      const stepSource = `export default async function (args: any, ctx: any) {
  return await ctx.step.agentTask("work", {
    task: "use the secret",
    agentId: args.workerId,
    requestedByUserId: args.reader,
    secretEnv: { GIT_TOKEN: args.key },
    waitForCompletion: false,
  });
}\n`;
      const stepRun = await ctx.api("POST", "/api/script-runs", {
        agentId: lead,
        body: {
          source: stepSource,
          args: { workerId: worker, reader, key: gitKey },
          scriptName: `e2e-secret-env-step-${nonce}`,
        },
      });
      expectStatus(stepRun, [201], "launch a durable run with a binding");
      const stepRunId = asString(asRecord(stepRun.json).id, "script run id");
      const stepTask = await waitForTask(
        sql`SELECT id, "secretEnv", "requestedByUserId" FROM agent_tasks WHERE "contextKey" = ${`script-run:${stepRunId}:work`}`,
        async () => `the script step never created its task: ${await ctx.sutLog()}`,
      );
      taskIds.push(stepTask.id);
      expect(
        stepTask.secretEnv === JSON.stringify(binding) && stepTask.requestedByUserId === reader,
        `the step's task stores ${stepTask.secretEnv} for ${stepTask.requestedByUserId}`,
      );
      const stepDetail = JSON.stringify(
        (await ctx.api("GET", `/api/script-runs/${stepRunId}`)).json,
      );
      expect(!stepDetail.includes(gitValue), "the script run journal holds a secret value");
      for (const id of [nodeTask.id, stepTask.id]) {
        const rows = JSON.stringify(ctx.db.query(sql`SELECT * FROM agent_tasks WHERE id = ${id}`));
        expect(!rows.includes(gitValue), "a dispatched task row holds a secret value");
      }
      expect(!(await ctx.sutLog()).includes(gitValue), "the API log holds a secret value");

      // ── Dispatch: a run with no requester starts no task and injects nothing ────────────
      const tasksBeforeRun = taskCount();
      const { runId } = await triggerWorkflow(ctx, flowId);
      const failed = await expectRunStatus(ctx, runId, "failed");
      expect(
        JSON.stringify(failed).includes("secretEnv refused"),
        "the run did not fail with the secretEnv refusal",
      );
      expect(taskCount() === tasksBeforeRun, "a refused node still created a task");
    } finally {
      for (const id of taskIds) await cancelQuietly(ctx, id).catch(() => undefined);
      for (const id of workflowIds) await deleteWorkflowQuietly(ctx, id);
      for (const drop of drops) await drop();
      // Closed agents stop attracting routing and offers in the scenarios that follow.
      for (const id of workers) await retireAgent(ctx, id).catch(() => undefined);
    }
  },
};
