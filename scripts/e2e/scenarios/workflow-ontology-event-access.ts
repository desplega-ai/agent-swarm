import {
  type ApiClient,
  asRecord,
  asRecords,
  asString,
  expect,
  expectStatus,
  pollUntil,
} from "../http";
import type { Scenario } from "../run";
import { callTool, expectToolError, expectToolOk, userOf } from "./platform-helpers";

const ENVELOPE_KEYS = ["appId", "changed", "delivery_id", "model", "op", "rowId"];

const APP_DEFINITION = {
  models: {
    issue: { columns: { title: { kind: "string" } } },
  },
  pages: { main: { root: "root", elements: { root: { type: "Container", props: {} } } } },
  defaultPage: "main",
};

const NOTIFY_DEFINITION = {
  nodes: [
    {
      id: "m",
      type: "property-match",
      config: { conditions: [{ field: "trigger.rowId", op: "exists" }] },
    },
  ],
};

/** Fails, and its error repeats the title of the row that started the run. */
const FAILING_DEFINITION = {
  nodes: [
    {
      id: "f",
      type: "script",
      config: {
        runtime: "bash",
        script: 'echo "no route for $0" >&2; exit 1',
        args: ["{{trigger.after.title}}"],
      },
    },
  ],
};

function triggerDataOf(run: Record<string, unknown>): Record<string, unknown> {
  return asRecord(run.triggerData);
}

function keysOf(value: Record<string, unknown>): string {
  return Object.keys(value).sort().join(",");
}

/**
 * Row and task event triggers. Each save route judges the trigger against the workflow's
 * creator, and every run read gates on the record the run snapshots: a reader without
 * `app.use` gets 403 on the run and only the event envelope in run lists and trees. Their
 * inbox says that the workflow failed, but not why.
 */
export const workflowOntologyEventAccess: Scenario = {
  name: "workflow-ontology-event-access",
  order: 609.85,
  async run(ctx) {
    const { api, connectMcp, stop } = await ctx.startFixtureSut("base-db", {
      RBAC_ENABLED: "true",
      RBAC_DEFAULT_ROLE: "admin",
    });
    try {
      const createPerson = async (label: string) => {
        const created = await api("POST", "/api/users", {
          body: { name: `${label} ${ctx.nonce}`, status: "active" },
        });
        expectStatus(created, [200], `create ${label}`);
        const id = userOf(created.json).id;
        const minted = await api("POST", `/api/users/${id}/mcp-tokens`, { body: {} });
        expectStatus(minted, [200], `mint the ${label} token`);
        return { id, apiKey: asString(asRecord(minted.json).plaintext, "user token") };
      };
      // A second admin keeps the last-admin guard out of the way of the demotion below.
      const admin = await createPerson("Event spare admin");
      const person = await createPerson("Event person");

      const unpinnedTask = { type: "event", eventName: "swarm:task.updated" };
      const pinnedTask = {
        type: "event",
        eventName: "swarm:task.updated",
        match: { where: { "after.requestedByUserId": person.id } },
      };
      const rowTrigger = (appId: string) => ({
        type: "event",
        eventName: "app.row.created",
        match: { appId, model: "issue" },
      });
      const post = (client: ApiClient, apiKey: string | undefined, triggers: unknown[]) =>
        client("POST", "/api/workflows", {
          ...(apiKey ? { apiKey } : {}),
          body: {
            name: `event-access-${crypto.randomUUID()}`,
            definition: NOTIFY_DEFINITION,
            triggers,
          },
        });

      const createdApp = await api("POST", "/api/apps", {
        body: { name: `Event access ${ctx.nonce}`, definition: APP_DEFINITION },
      });
      expectStatus(createdApp, [200, 201], "create the app");
      const appId = asString(asRecord(asRecord(createdApp.json).app).id, "app id");

      // ── HTTP POST: a person's task trigger must pin their own tasks ──────────────────────
      const unpinnedPost = await post(api, person.apiKey, [unpinnedTask]);
      expectStatus(unpinnedPost, [400], "POST a person's unpinned task trigger");
      expect(
        asString(asRecord(unpinnedPost.json).error, "POST error").includes(
          "after.requestedByUserId",
        ),
        `POST refusal names the pin: ${unpinnedPost.text.slice(0, 300)}`,
      );
      const pinnedPost = await post(api, person.apiKey, [pinnedTask]);
      expectStatus(pinnedPost, [201], "POST a person's pinned task trigger");
      const personWorkflowId = asString(asRecord(pinnedPost.json).id, "person workflow id");

      // The creator loses app.use: every later save is judged against them, whoever calls.
      expectStatus(
        await api("PUT", `/api/users/${person.id}/roles`, { body: { roles: ["viewer"] } }),
        [200],
        "demote the creator to viewer",
      );

      // ── HTTP PUT: judged against the stored creator ──────────────────────────────────────
      const put = (triggers: unknown[]) =>
        api("PUT", `/api/workflows/${personWorkflowId}`, { body: { triggers } });
      const rowPut = await put([rowTrigger(appId)]);
      expectStatus(rowPut, [400], "PUT a row trigger on a viewer's workflow");
      expect(
        rowPut.text.includes("Invalid triggers") && rowPut.text.includes("app.use"),
        `PUT refusal names app.use: ${rowPut.text.slice(0, 300)}`,
      );
      const unpinnedPut = await put([unpinnedTask]);
      expectStatus(unpinnedPut, [400], "PUT an unpinned task trigger on a person's workflow");
      expect(
        unpinnedPut.text.includes("after.requestedByUserId"),
        `PUT refusal names the pin: ${unpinnedPut.text.slice(0, 300)}`,
      );
      expectStatus(await put([pinnedTask]), [200], "PUT the person's pinned task trigger");

      // ── MCP: update-workflow judges the stored creator; create-workflow compiles `where` ──
      const lead = await api("POST", "/api/agents", {
        agentId: crypto.randomUUID(),
        body: { name: `Event access lead ${ctx.nonce}`, isLead: true },
      });
      expectStatus(lead, [201], "register the lead");
      const connection = await connectMcp(asString(asRecord(lead.json).id, "lead id"));
      try {
        const update = (triggers: unknown[]) =>
          callTool(connection, "update-workflow", { id: personWorkflowId, triggers });
        expectToolError(
          await update([rowTrigger(appId)]),
          "MCP update-workflow: row trigger on a viewer's workflow",
          "app.use",
        );
        expectToolError(
          await update([unpinnedTask]),
          "MCP update-workflow: unpinned task trigger on a person's workflow",
          "after.requestedByUserId",
        );
        expectToolOk(await update([pinnedTask]), "MCP update-workflow: pinned task trigger");

        // An agent always holds app.use and reads every task, so a bad `where` is the
        // refusal create-workflow can reach from here; it runs through the same check.
        const create = (where: string) =>
          callTool(connection, "create-workflow", {
            name: `event-access-mcp-${crypto.randomUUID()}`,
            definition: NOTIFY_DEFINITION,
            triggers: [{ ...rowTrigger(appId), match: { appId, model: "issue", where } }],
          });
        expectToolError(
          await create("(payload) => {"),
          "MCP create-workflow: a row trigger whose where does not compile",
          "Invalid triggers",
        );
        expectToolOk(
          await create("(payload) => payload.op === 'created'"),
          "MCP create-workflow: a row trigger whose where compiles",
        );
      } finally {
        await connection.close();
      }

      // ── Run reads: a row event run snapshots the row ─────────────────────────────────────
      const operatorPost = await post(api, undefined, [rowTrigger(appId)]);
      expectStatus(operatorPost, [201], "operator subscribes to row creates");
      const workflowId = asString(asRecord(operatorPost.json).id, "row workflow id");
      const title = `secret row ${ctx.nonce}`;
      expectStatus(
        await api("POST", `/api/apps/${appId}/models/issue/rows`, {
          body: { values: { title } },
        }),
        [201],
        "create a row",
      );
      const listRuns = async (apiKey?: string) => {
        const listed = await api("GET", `/api/workflows/${workflowId}/runs`, {
          ...(apiKey ? { apiKey } : {}),
        });
        expectStatus(listed, [200], "list the row workflow's runs");
        return asRecords(listed.json, "runs");
      };
      let runs: Record<string, unknown>[] = [];
      expect(
        await pollUntil(
          async () => {
            runs = await listRuns();
            return runs.length > 0;
          },
          15_000,
          250,
        ),
        "the row create starts a run",
      );
      const runId = asString(runs[0]?.id, "run id");

      const operatorTrigger = triggerDataOf(runs[0] ?? {});
      expect(
        asRecord(operatorTrigger.after).title === title && !!operatorTrigger.origin,
        `the operator lists the full record: ${keysOf(operatorTrigger)}`,
      );
      const operatorDetail = await api("GET", `/api/workflow-runs/${runId}`);
      expectStatus(operatorDetail, [200], "the operator reads the run");
      expect(
        asRecord(triggerDataOf(asRecord(asRecord(operatorDetail.json).run)).after).title === title,
        "the operator reads the full record on the run",
      );
      const treeRun = async (apiKey?: string) => {
        const tree = await api("GET", `/api/workflow-runs/${runId}/tree`, {
          ...(apiKey ? { apiKey } : {}),
        });
        expectStatus(tree, [200], "read the run tree");
        const found = asRecords(tree.json, "runs").find((run) => run.id === runId);
        expect(found, "the tree holds the run");
        return found;
      };
      expect(
        asRecord(triggerDataOf(await treeRun()).after).title === title,
        "the operator reads the full record in the tree",
      );

      // The viewer holds no app.use on the app: the run is refused, lists keep the envelope.
      const viewerDetail = await api("GET", `/api/workflow-runs/${runId}`, {
        apiKey: person.apiKey,
      });
      expectStatus(viewerDetail, [403], "a viewer without app.use reads the run");
      expect(!viewerDetail.text.includes(title), "the run refusal does not carry the record");
      const viewerListed = (await listRuns(person.apiKey)).find((run) => run.id === runId);
      expect(viewerListed, "the viewer still lists the run");
      expect(
        keysOf(triggerDataOf(viewerListed)) === ENVELOPE_KEYS.join(","),
        `the viewer's run list keeps only the envelope: ${keysOf(triggerDataOf(viewerListed))}`,
      );
      const viewerTree = triggerDataOf(await treeRun(person.apiKey));
      expect(
        keysOf(viewerTree) === ENVELOPE_KEYS.join(",") && viewerTree.appId === appId,
        `the viewer's run tree keeps only the envelope: ${keysOf(viewerTree)}`,
      );

      // ── The inbox: an error can repeat the row, so it follows the same rule ──────────────
      const failing = await api("POST", "/api/workflows", {
        body: {
          name: `event-access-fails-${ctx.nonce}`,
          definition: FAILING_DEFINITION,
          triggers: [rowTrigger(appId)],
        },
      });
      expectStatus(failing, [201], "a workflow that fails on row creates");
      const seed = `workflow:${asString(asRecord(failing.json).id, "failing workflow id")}`;
      expectStatus(
        await api("POST", `/api/apps/${appId}/models/issue/rows`, {
          body: { values: { title } },
        }),
        [201],
        "create a second row",
      );
      const inboxItem = async (apiKey: string) => {
        const inbox = await api("GET", "/api/inbox", { apiKey });
        expectStatus(inbox, [200], "read the inbox");
        return asRecords(inbox.json, "items").find((item) => item.id === seed);
      };
      let item: Record<string, unknown> | undefined;
      expect(
        await pollUntil(
          async () => {
            item = await inboxItem(admin.apiKey);
            return item !== undefined;
          },
          15_000,
          250,
        ),
        "the failed workflow comes to the inbox",
      );
      expect(String(item?.why).includes(title), `an admin reads why: ${item?.why}`);
      // A role with the Workflows page, but still without app.use.
      const role = `event-access-${ctx.nonce}`;
      expectStatus(
        await api("POST", "/api/rbac/roles", {
          body: { name: role, areas: { automations: "view" }, sections: ["workflows"] },
        }),
        [201],
        "create a role with Workflows",
      );
      expectStatus(
        await api("PUT", `/api/users/${person.id}/roles`, { body: { roles: [role] } }),
        [200],
        "give the person that role",
      );
      const hidden = await inboxItem(person.apiKey);
      expect(hidden, "a person without app.use sees that the workflow failed");
      expect(hidden.why === null, `a person without app.use reads no reason: ${hidden.why}`);
      const story = await api("GET", `/api/inbox/items/${seed.replace(":", "/")}`, {
        apiKey: person.apiKey,
      });
      expectStatus(story, [200], "a person without app.use opens the failed workflow");
      expect(!story.text.includes(title), "the item does not carry the record");
    } finally {
      await stop();
    }
  },
};
