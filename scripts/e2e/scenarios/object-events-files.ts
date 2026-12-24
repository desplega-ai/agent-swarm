import { createHmac } from "node:crypto";
import { openReadOnlyDb, seedOfflineDb, sql } from "../db";
import { asRecord, createApiClient, expect, expectStatus, pollUntil } from "../http";
import type { Scenario, ScenarioContext } from "../run";
import { restartSut, startSut, stopSut, sutDbTarget } from "../sut";
import { createAssignedTask, registerWorker } from "./core-helpers";
import { startStub } from "./script-helpers";

const ORG = "org-files";
const DRIVE = "drive-files";
const KEY = "af_service_files";
const SECRET = `whsec_${Buffer.from("0123456789abcdef0123456789abcdef").toString("base64")}`;
const WANTED = "file.changed,comment.created,comment.resolved,comment.reopened";

type Hook = { id: string; url: string; eventTypes: string[] };

/** agent-fs, as far as its webhook ops go. An update keeps the secret and does not return it. */
function startAgentFs() {
  const hooks: Hook[] = [];
  const ops: Record<string, unknown>[] = [];
  const state = { refuseUpdates: false };
  const stub = startStub((request, body) => {
    if (new URL(request.url).pathname !== `/orgs/${ORG}/ops`) return Response.json({});
    const op = JSON.parse(body) as Record<string, unknown>;
    ops.push(op);
    if (op.op === "webhook-list") return Response.json({ webhooks: hooks });
    if (op.op === "webhook-create") {
      const hook = { id: "hook", url: String(op.url), eventTypes: op.eventTypes as string[] };
      hooks.push(hook);
      return Response.json({ ...hook, secret: SECRET });
    }
    const hook = hooks.find(({ id }) => id === op.id);
    if (op.op !== "webhook-update" || !hook) return new Response("unsupported", { status: 400 });
    if (state.refuseUpdates) return new Response("unavailable", { status: 503 });
    hook.eventTypes = op.eventTypes as string[];
    return Response.json(hook);
  });
  return { ...stub, hooks, ops, state };
}

/**
 * agent-fs tells the swarm about files: a write that names its task links the file to that task,
 * and changes and comments on linked files are events. Nothing reads them over HTTP yet.
 */
export const objectEventsFiles: Scenario = {
  name: "object-events-files",
  order: 704,
  async run(shared) {
    const agentFs = startAgentFs();
    const env = {
      AGENT_FS_API_URL: agentFs.origin,
      API_AGENT_FS_API_KEY: KEY,
      AGENT_FS_DEFAULT_ORG_ID: ORG,
      AGENT_FS_DEFAULT_DRIVE_ID: DRIVE,
    };
    const sut = await startSut(false, { SLACK_DISABLE: "true" }, env, undefined, shared.db.engine);
    const db = openReadOnlyDb(sutDbTarget(sut));
    const ctx: ScenarioContext = { ...shared, db, api: createApiClient(sut.baseUrl, sut.apiKey) };
    try {
      // ── The shared drive gets its webhook at boot, also when it holds no board. ──
      const row = () =>
        db.get<{ id: string; status: string; eventTypes: string | null; secretCiphertext: string }>(
          sql`SELECT id, status, "eventTypes", "secretCiphertext" FROM agent_fs_object_webhooks WHERE "driveId" = ${DRIVE}`,
        );
      expect(
        await pollUntil(() => row()?.status === "active", 15_000),
        "no webhook after the boot",
      );
      expect(
        agentFs.hooks.length === 1 &&
          agentFs.hooks[0]!.eventTypes.join() === WANTED &&
          row()!.eventTypes === WANTED,
        `the webhook: ${JSON.stringify(agentFs.hooks)}`,
      );

      const receiver = new URL(agentFs.hooks[0]!.url).pathname;
      const deliver = async (type: string, data: Record<string, unknown>) => {
        const body = JSON.stringify({
          type,
          timestamp: "2026-12-24T10:00:00.000Z",
          data: { eventId: crypto.randomUUID(), orgId: ORG, driveId: DRIVE, ...data },
        });
        const id = crypto.randomUUID();
        const time = String(Math.floor(Date.now() / 1000));
        const key = Buffer.from(SECRET.slice("whsec_".length), "base64");
        const signature = createHmac("sha256", key)
          .update(`${id}.${time}.${body}`)
          .digest("base64");
        const response = await ctx.api("POST", receiver, {
          apiKey: null,
          rawBody: body,
          headers: {
            "webhook-id": id,
            "webhook-timestamp": time,
            "webhook-signature": `v1,${signature}`,
          },
        });
        expectStatus(response, [200], `${type} of ${String(data.path)}`);
      };
      const agentUser = (agentId: string) => ({
        id: "u",
        email: `${agentId}@swarm.local`,
        displayName: "Coder",
      });
      const linksOf = (path: string) =>
        db
          .query<{ fromRef: string; relation: string; writer: string }>(
            sql`SELECT "fromRef", relation, writer FROM links WHERE "toKind" = 'file' AND "toRef" = ${`agent-fs|${ORG}/${DRIVE}/${path}`} ORDER BY "createdAt", relation`,
          )
          .map((link) => `${link.fromRef} ${link.relation} ${link.writer}`)
          .join();
      const eventsOf = (path: string) =>
        db.query<{ verb: string; actor: string | null; occurredAt: string; data: string }>(
          sql`SELECT verb, actor, "occurredAt", data FROM object_events WHERE kind = 'file' AND ref = ${`agent-fs|${ORG}/${DRIVE}/${path}`} ORDER BY "createdAt", verb`,
        );
      const verbs = (path: string) =>
        eventsOf(path)
          .map((event) => event.verb)
          .sort()
          .join();

      // ── A write that names its task ──
      const worker = await registerWorker(ctx, "files");
      const other = await registerWorker(ctx, "files-other");
      const first = await createAssignedTask(ctx, worker, "write a file");
      const second = await createAssignedTask(ctx, worker, "edit the file");
      const write = (version: number, taskId: string, over: Record<string, unknown> = {}) =>
        deliver("file.changed", {
          path: "/docs/plan.md",
          version,
          operation: version === 1 ? "write" : "edit",
          author: agentUser(worker),
          source: `task:${taskId}`,
          ...over,
        });
      const eventId = crypto.randomUUID();
      await write(1, first, { eventId });
      await write(1, first, { eventId });
      await write(2, second);
      const plan = `${first} made rule:agent-fs,${second} changed rule:agent-fs`;
      expect(linksOf("docs/plan.md") === plan, `links of the file: ${linksOf("docs/plan.md")}`);
      expect(verbs("docs/plan.md") === "changed,changed", `events: ${verbs("docs/plan.md")}`);
      const [created] = eventsOf("docs/plan.md");
      const data = asRecord(JSON.parse(created!.data));
      expect(
        created!.actor === "Coder" &&
          new Date(created!.occurredAt).getTime() === Date.parse("2026-12-24T10:00:00Z") &&
          data.version === 1 &&
          data.operation === "write" &&
          data.taskId === first,
        `the first event: ${JSON.stringify(created)}`,
      );

      // ── agent-fs does not check the source: no link for a task of another agent, or for none. ──
      await write(1, first, { path: "/fake.md", author: agentUser(other) });
      await write(1, crypto.randomUUID(), { path: "/fake.md" });
      await write(1, first, { path: "/fake.md", source: "cron job 7" });
      await write(1, first, { path: "/fake.md", driveId: "another" });
      expect(linksOf("fake.md") + verbs("fake.md") === "", `false links: ${linksOf("fake.md")}`);
      // A person can edit the shared drive too, and is not the agent of the task.
      const person = { id: "p", email: "robin@example.test", displayName: null };
      await write(1, first, { path: "/fake.md", author: person });
      expect(linksOf("fake.md") === "", `a person's write is linked: ${linksOf("fake.md")}`);
      // The other addresses that an agent can have: after a lost key, and one of its own.
      const recovered = `${worker}+recovery-${crypto.randomUUID()}@swarm.local`;
      await write(1, first, { path: "/recovered.md", author: { id: "r", email: recovered } });
      expect(linksOf("recovered.md") === `${first} made rule:agent-fs`, "a recovered agent user");
      const email = `coder-${ctx.nonce}@example.test`;
      expectStatus(
        await ctx.api("PUT", "/api/config", {
          body: { scope: "agent", scopeId: worker, key: "AGENT_EMAIL", value: email },
        }),
        [200],
        "give the agent an address of its own",
      );
      await write(1, first, { path: "/own.md", author: { id: "o", email: email.toUpperCase() } });
      expect(linksOf("own.md") === `${first} made rule:agent-fs`, "an agent's own address");
      await write(1, first, { path: "/fake.md" });
      expect(linksOf("fake.md") === "", "an address that is no longer the agent's");

      // ── Changes without a source, and comments: only on a linked file, and without the text. ──
      const comment = (type: string, path: string) =>
        deliver(type, {
          path,
          actor: { id: "p", email: "robin@example.test", displayName: "Robin" },
          comment: { id: "c1", parentId: null, body: "private words" },
        });
      for (const path of ["/docs/plan.md", "/unlinked.md"]) {
        await deliver("file.changed", { path, version: 3, operation: "delete", author: person });
        for (const type of ["created", "resolved", "reopened", "mentioned"]) {
          await comment(`comment.${type}`, path);
        }
      }
      expect(
        verbs("docs/plan.md") === "changed,changed,changed,commented,reopened,resolved",
        `events of the linked file: ${verbs("docs/plan.md")}`,
      );
      const events = eventsOf("docs/plan.md");
      expect(
        events.find((event) => event.verb === "commented")!.actor === "Robin" &&
          !events.some((event) => event.data.includes("private")),
        `the comment: ${JSON.stringify(events)}`,
      );
      expect(verbs("unlinked.md") === "", "an unlinked file has events");
      expect(linksOf("docs/plan.md") === plan, "a change without a source made a link");

      // ── A webhook from an earlier release asks for the new types, and keeps its secret. ──
      expectStatus(
        await ctx.api("PUT", "/api/config", {
          body: {
            scope: "agent",
            scopeId: worker,
            key: "AGENT_EMAIL",
            value: agentUser(worker).email,
          },
        }),
        [200],
        "give the agent its first address again",
      );
      const updates = () => agentFs.ops.filter((op) => op.op === "webhook-update");
      const asOldRelease = async () => {
        agentFs.hooks[0]!.eventTypes = ["file.changed"];
        await seedOfflineDb(sutDbTarget(sut), [
          sql`UPDATE agent_fs_object_webhooks SET "eventTypes" = NULL, status = 'active', "attemptedAt" = NULL`,
        ]);
      };
      await asOldRelease();
      agentFs.state.refuseUpdates = true;
      await restartSut(sut);
      expect(await pollUntil(() => row()?.status === "failed", 15_000), "the refused update");
      await write(4, second);
      expect(verbs("docs/plan.md").startsWith("changed,changed,changed,changed"), "still received");

      await asOldRelease();
      agentFs.state.refuseUpdates = false;
      await restartSut(sut);
      expect(
        await pollUntil(() => row()?.eventTypes === WANTED, 15_000),
        "the update after a boot",
      );
      expect(
        agentFs.hooks.length === 1 &&
          agentFs.hooks[0]!.eventTypes.join() === WANTED &&
          updates().every((op) => op.rotateSecret === undefined),
        `the updated webhook: ${JSON.stringify(updates())}`,
      );
      await write(5, second);
      const before = updates().length;
      await restartSut(sut);
      await Bun.sleep(1_000);
      expect(updates().length === before, "a boot with nothing new updates the webhook");

      // ── agent-fs came up after the API: the first worker that asks for its account is enough. ──
      agentFs.hooks.length = 0;
      await seedOfflineDb(sutDbTarget(sut), [sql`DELETE FROM agent_fs_object_webhooks`]);
      const key = { scope: "agent", scopeId: worker, key: "AGENT_FS_API_KEY", value: "af_worker" };
      expectStatus(await ctx.api("PUT", "/api/config", { body: key }), [200], "agent-fs key");
      const account = await ctx.api("POST", "/api/fs/agent-credentials", {
        agentId: worker,
        body: {},
      });
      expectStatus(account, [200], "agent-fs account of the worker");
      expect(
        await pollUntil(() => row()?.status === "active" && agentFs.hooks.length === 1, 15_000),
        "no webhook without a restart",
      );
    } finally {
      db.close();
      await stopSut(sut, false);
      agentFs.stop();
    }
  },
};
