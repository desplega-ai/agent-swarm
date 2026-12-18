/**
 * The workflow pre-check and operations (src/be/resources/workflows.ts).
 *
 * Every operation checks the one gate that `assertCanWriteWorkflow` checks, so the
 * authorization table runs that pre-check for each principal kind, with
 * RESTRICT_WORKER_WRITES on and off, on SQLite. The operations suite proves that each
 * operation enforces the gate in its transaction. The transactional cases (write,
 * rollback, idempotency rollback, race to 404, concurrent node patches, one audit row
 * per decision) run on SQLite, and on Postgres under STORAGE_TX_REPLAY when
 * STORAGE_TEST_POSTGRES_URL is set (see `postgres()` in resource-test-helpers.ts).
 * Replay runs each transaction callback twice, so an audit written inside the
 * transaction would show up twice.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { isConstraintViolation } from "@desplega/storage";
import { createWorkflow, deleteWorkflow, getWorkflow, getWorkflowVersions } from "../be/db";
import {
  findAcceptedWorkflowOperation,
  IdempotencyKeyTakenError,
  type WorkflowIdempotencyClaim,
  workflowRequestFingerprint,
} from "../be/db/workflow-idempotency";
import { ResourceForbiddenError, ResourceNotFoundError } from "../be/resources/errors";
import {
  assertCanWriteWorkflow,
  type CreateWorkflowData,
  createWorkflowFor,
  deleteWorkflowFor,
  type PatchWorkflowOptions,
  patchWorkflowFor,
  updateWorkflowFor,
} from "../be/resources/workflows";
import { clearAuditSink, type RbacPrincipal } from "../rbac";
import type { WorkflowDefinition } from "../types";
import {
  type Agents,
  ALL_OK,
  audited,
  createAgents,
  outcome,
  postgres,
  principalsFor,
  recordAudits,
  saveEnv,
  sqlite,
  WHO,
  type Who,
  writersOnly,
} from "./resource-test-helpers";

const twoNodeDefinition = (): WorkflowDefinition => ({
  nodes: [
    { id: "a", type: "notify", config: { channel: "swarm", template: "a" }, next: "b" },
    { id: "b", type: "notify", config: { channel: "swarm", template: "b" } },
  ],
});

const newWorkflow = (overrides: Partial<CreateWorkflowData> = {}): CreateWorkflowData => ({
  name: `wf-${crypto.randomUUID()}`,
  definition: twoNodeDefinition(),
  ...overrides,
});

const seedWorkflow = (overrides: Partial<CreateWorkflowData> = {}) =>
  createWorkflow(newWorkflow(overrides));

const isUniqueNameError = (err: unknown): boolean =>
  isConstraintViolation(err, "unique") ||
  (err instanceof Error && err.message.includes("UNIQUE constraint failed"));

describe("workflow write authorization", () => {
  const engine = sqlite();
  const restore = saveEnv("RESTRICT_WORKER_WRITES");
  const writers = writersOnly("workflow.write.any");
  let principals: Record<Who, RbacPrincipal>;

  beforeAll(async () => {
    await engine.open();
    principals = principalsFor(await createAgents());
  });

  afterAll(async () => {
    await engine.close();
    restore();
  });

  for (const restricted of [false, true]) {
    for (const who of WHO) {
      const expected = restricted ? writers[who] : ALL_OK[who];
      test(`RESTRICT_WORKER_WRITES=${restricted}: ${who} -> ${expected}`, async () => {
        process.env.RESTRICT_WORKER_WRITES = String(restricted);
        expect(await outcome(() => assertCanWriteWorkflow(principals[who], "http"))).toBe(expected);
      });
    }
  }

  test("a user granted only workflow.write.any writes under the restriction", async () => {
    process.env.RESTRICT_WORKER_WRITES = "true";
    const user: RbacPrincipal = {
      kind: "user",
      userId: "verb-granted",
      grant: { grantsAll: false, verbs: new Set(["workflow.write.any"]) },
    };
    expect(await outcome(() => assertCanWriteWorkflow(user, "mcp"))).toBe("ok");
  });
});

for (const engine of [sqlite(), postgres()]) {
  describe.skipIf(engine.skip)(`workflow operations on ${engine.name}`, () => {
    const restore = saveEnv("RESTRICT_WORKER_WRITES");
    const allowed = [{ verb: "workflow.write.any", allow: true }];
    const refused = [{ verb: "workflow.write.any", allow: false }];
    let agents: Agents;
    let principals: Record<Who, RbacPrincipal>;

    /** Set the label of one node. */
    const relabel = (
      principal: RbacPrincipal,
      id: string,
      nodeId: string,
      label: string,
      extra: Partial<PatchWorkflowOptions> = {},
    ) =>
      patchWorkflowFor(
        principal,
        { id, patch: { update: [{ nodeId, node: { label } }] }, ...extra },
        { source: "http" },
      );
    const labelOf = async (id: string, nodeId: string) =>
      (await getWorkflow(id))?.definition.nodes.find((n) => n.id === nodeId)?.label;

    beforeAll(async () => {
      process.env.RESTRICT_WORKER_WRITES = "true";
      await engine.open();
      agents = await createAgents();
      principals = principalsFor(agents);
      recordAudits();
    }, 60_000);

    afterAll(async () => {
      clearAuditSink();
      await engine.close();
      restore();
    });

    test("create and delete write, return rows and audit each allow once", async () => {
      const created = await audited(() =>
        createWorkflowFor(principals.operator, newWorkflow(), { source: "http" }),
      );
      const id = created.result!.id;
      expect(await getWorkflow(id)).not.toBeNull();
      expect(created.rows).toEqual(allowed);

      const deleted = await audited(() =>
        deleteWorkflowFor(principals.lead, id, { source: "mcp" }),
      );
      expect(deleted.result?.id).toBe(id);
      expect(await getWorkflow(id)).toBeNull();
      expect(deleted.rows).toEqual(allowed);
    });

    test("create with idempotency stores and returns one body, and rolls back a taken key with no audit", async () => {
      const data = newWorkflow();
      const claim: WorkflowIdempotencyClaim = {
        principal: "operator",
        operation: "workflow.create",
        targetId: "",
        key: `idem-${crypto.randomUUID()}`,
        fingerprint: workflowRequestFingerprint("workflow.create", data),
      };
      const first = await audited(() =>
        createWorkflowFor(principals.operator, data, {
          source: "http",
          idempotency: { claim, warnings: ["heads up"] },
        }),
      );
      expect(first.rows).toEqual(allowed);
      expect(first.result?.warnings).toEqual(["heads up"]);
      const stored = await findAcceptedWorkflowOperation(claim);
      expect(stored?.status).toBe(201);
      // The HTTP handler sends the returned body: a replay must send the same JSON.
      expect(JSON.stringify(stored?.body)).toBe(JSON.stringify(first.result));

      const taken = await audited(() =>
        createWorkflowFor(principals.operator, newWorkflow(), {
          source: "http",
          idempotency: { claim, warnings: [] },
        }),
      );
      expect(taken.error).toBeInstanceOf(IdempotencyKeyTakenError);
      expect(taken.rows).toEqual([]);
    });

    test("update snapshots, writes changes and audits the allow once", async () => {
      const row = await seedWorkflow({ description: "before" });
      const { result, rows } = await audited(() =>
        updateWorkflowFor(
          principals.lead,
          row.id,
          { description: "after" },
          { source: "mcp", changedByAgentId: agents.lead },
        ),
      );
      expect(result?.workflow.description).toBe("after");
      expect(result?.version.version).toBe(1);
      expect((await getWorkflow(row.id))?.description).toBe("after");
      expect((await getWorkflowVersions(row.id)).length).toBe(1);
      expect(rows).toEqual(allowed);
    });

    test("patch snapshots, merges nodes, preserves concurrent patches and audits the allow once", async () => {
      const row = await seedWorkflow();
      const { result, rows } = await audited(() => relabel(principals.lead, row.id, "a", "A1"));
      expect(result?.ok).toBe(true);
      expect(await labelOf(row.id, "a")).toBe("A1");
      expect((await getWorkflowVersions(row.id)).length).toBe(1);
      expect(rows).toEqual(allowed);

      // A blind read-merge-write drops whichever edit committed first.
      await Promise.all([
        relabel(principals.lead, row.id, "a", "A2"),
        relabel(principals.lead, row.id, "b", "B2"),
      ]);
      expect(await labelOf(row.id, "a")).toBe("A2");
      expect(await labelOf(row.id, "b")).toBe("B2");
    });

    test("a patch validation or secret-ref failure writes nothing and audits nothing", async () => {
      const row = await seedWorkflow({ input: { token: "secret.API_TOKEN" } });
      const missing = await audited(() => relabel(principals.lead, row.id, "ghost", "nope"));
      expect(missing.result).toMatchObject({ ok: false, reason: "patch" });
      expect(missing.rows).toEqual([]);

      const secret = await audited(() =>
        relabel(principals.lead, row.id, "a", "blocked", { serverRefInputAllowed: false }),
      );
      expect(secret.result).toMatchObject({ ok: false, reason: "forbidden" });
      expect(secret.rows).toEqual([]);
      expect(await labelOf(row.id, "a")).toBeUndefined();
      expect((await getWorkflowVersions(row.id)).length).toBe(0);
    });

    test("a refusal in the transaction writes nothing and audits the deny once", async () => {
      const row = await seedWorkflow({ description: "stay", createdByAgentId: agents.owner });
      for (const run of [
        () => createWorkflowFor(principals.owner, newWorkflow(), { source: "http" }),
        () =>
          updateWorkflowFor(
            principals.owner,
            row.id,
            { description: "denied" },
            { source: "mcp", changedByAgentId: agents.owner },
          ),
        () => relabel(principals.owner, row.id, "a", "denied"),
        () => deleteWorkflowFor(principals.owner, row.id, { source: "http" }),
        // Restricted callers are refused even when the workflow ID does not exist (403 before 404).
        () => deleteWorkflowFor(principals.owner, crypto.randomUUID(), { source: "http" }),
      ]) {
        const { error, rows } = await audited(run);
        expect(error).toBeInstanceOf(ResourceForbiddenError);
        expect(rows).toEqual(refused);
      }
      expect((await getWorkflow(row.id))?.description).toBe("stay");
      expect((await getWorkflowVersions(row.id)).length).toBe(0);
    });

    test("a pre-check refusal audits the deny once and an allow audits nothing", async () => {
      const deny = await audited(() => assertCanWriteWorkflow(principals.owner, "http"));
      expect(deny.error).toBeInstanceOf(ResourceForbiddenError);
      expect(deny.rows).toEqual(refused);
      expect((await audited(() => assertCanWriteWorkflow(principals.lead, "http"))).rows).toEqual(
        [],
      );
    });

    test("a failed write rolls back both workflow and snapshot and audits nothing", async () => {
      const taken = await seedWorkflow();
      const target = await seedWorkflow({ description: "original" });
      const { error, rows } = await audited(() =>
        updateWorkflowFor(
          principals.operator,
          target.id,
          { name: taken.name, description: "lost" },
          { source: "http" },
        ),
      );
      expect(isUniqueNameError(error)).toBe(true);
      expect((await getWorkflow(target.id))?.description).toBe("original");
      expect((await getWorkflowVersions(target.id)).length).toBe(0);
      expect(rows).toEqual([]);
    });

    test("a row deleted after the pre-check is not found and audits nothing", async () => {
      const row = await seedWorkflow();
      assertCanWriteWorkflow(principals.operator, "http");
      await deleteWorkflow(row.id);

      for (const run of [
        () =>
          updateWorkflowFor(
            principals.operator,
            row.id,
            { description: "gone" },
            { source: "http", snapshotOptional: true },
          ),
        () => relabel(principals.operator, row.id, "a", "gone", { snapshotOptional: true }),
        () => deleteWorkflowFor(principals.operator, row.id, { source: "http" }),
      ]) {
        const { error, rows } = await audited(run);
        expect(error).toBeInstanceOf(ResourceNotFoundError);
        expect(rows).toEqual([]);
      }
    });

    test("with RESTRICT_WORKER_WRITES off, a worker writes with no audit rows", async () => {
      process.env.RESTRICT_WORKER_WRITES = "false";
      try {
        const {
          result: created,
          error,
          rows,
        } = await audited(async () => {
          const workflow = await createWorkflowFor(principals.owner, newWorkflow(), {
            source: "mcp",
          });
          await updateWorkflowFor(
            principals.owner,
            workflow.id,
            { description: "worker edit" },
            { source: "mcp", changedByAgentId: agents.owner },
          );
          await relabel(principals.owner, workflow.id, "a", "worker patch");
          await deleteWorkflowFor(principals.owner, workflow.id, { source: "mcp" });
          return workflow;
        });
        expect(error).toBeUndefined();
        expect(rows).toEqual([]);
        expect(await getWorkflow(created!.id)).toBeNull();
      } finally {
        process.env.RESTRICT_WORKER_WRITES = "true";
      }
    });
  });
}
