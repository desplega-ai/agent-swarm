import { sql } from "../db";
import { asRecord, asRecords, asString, expect } from "../http";
import type { Scenario } from "../run";
import {
  callTool,
  createAssignedTask,
  expectToolError,
  expectToolOk,
  registerLead,
  registerWorker,
  retireAgent,
} from "./core-helpers";

const definition = {
  models: { customer: { columns: { name: { kind: "string" } } } },
  queries: { all: { model: "customer" } },
  pages: { main: { root: "root", elements: { root: { type: "Container", props: {} } } } },
  defaultPage: "main",
};

/** Links that an agent or a script adds, next to the ones the swarm writes itself. */
export const linksByHand: Scenario = {
  name: "links-by-hand",
  order: 699,
  async run(ctx) {
    const worker = await registerWorker(ctx, "links-hand");
    const other = await registerWorker(ctx, "links-hand-other");
    const lead = await registerLead(ctx, "links-hand");
    const taskId = await createAssignedTask(ctx, worker, `links by hand ${ctx.nonce}`);
    const mcp = await ctx.connectMcp(worker, { headers: { "X-Source-Task-Id": taskId } });
    const otherMcp = await ctx.connectMcp(other);
    const leadMcp = await ctx.connectMcp(lead);
    try {
      const appId = async (name: string) => {
        const app = await expectToolOk(mcp, "app-upsert", {
          name: `${name} ${ctx.nonce}`,
          definition,
        });
        return asString(app.data.appId, "app id");
      };
      const row = async (app: string, name: string) => {
        const made = await expectToolOk(mcp, "app-row-create", {
          appId: app,
          model: "customer",
          values: { name },
        });
        return `${app}/customer/${asString(asRecord(made.data.row).id, "row id")}`;
      };
      const crm = await appId("CRM");
      const acme = { kind: "app-row", ref: await row(crm, "Acme") };
      const pr = `https://github.com/acme/hand-${ctx.nonce}/pull/7`;
      const prRef = `github|acme/hand-${ctx.nonce}#7`.toLowerCase();

      // ── One thing has one ref, by address or by name. A second add changes nothing. ──
      const added = await expectToolOk(mcp, "link-add", {
        from: acme,
        relation: "about",
        to: { url: pr },
      });
      const linkId = asString(asRecord(added.data.link).id, "link id");
      expect(added.data.created === true, "the first add creates the link");
      const again = await expectToolOk(otherMcp, "link-add", {
        from: acme,
        relation: "about",
        to: { kind: "pull-request", ref: `acme/hand-${ctx.nonce}#7` },
      });
      expect(
        again.data.created === false && asRecord(again.data.link).id === linkId,
        `the same link by another name: ${again.text}`,
      );
      for (const same of [
        { kind: "pull-request", ref: prRef.toUpperCase().replace("GITHUB|", "github|") },
      ]) {
        const named = await expectToolOk(mcp, "link-add", {
          from: acme,
          relation: "about",
          to: same,
        });
        expect(asRecord(named.data.link).id === linkId, `another name: ${JSON.stringify(same)}`);
      }
      const usage = [
        { kind: "ui-page", ref: "/usage" },
        { kind: "ui-page", ref: "/usage/" },
      ];
      const pages = [];
      for (const to of usage) {
        const page = await expectToolOk(mcp, "link-add", { from: acme, relation: "about", to });
        pages.push(asRecord(page.data.link).id);
      }
      expect(pages[0] === pages[1], "one page has one name");
      await expectToolOk(mcp, "link-remove", { id: pages[0] });
      const stored = ctx.db.get<{ writer: string; toRef: string; toUrl: string }>(
        sql`SELECT writer, "toRef", "toUrl" FROM links WHERE id = ${linkId}`,
      );
      expect(
        stored?.writer === `agent:${worker}` && stored.toRef === prRef && stored.toUrl === pr,
        `the stored link: ${JSON.stringify(stored)}`,
      );

      // ── Any kinds: a page of the dashboard, a query, a file, the web, a row of another app. ──
      const partners = await appId("Partners");
      for (const [from, to] of [
        [
          { kind: "ui-page", ref: "/usage" },
          { kind: "app-query", ref: `${crm}/all` },
        ],
        [acme, { url: "https://acme.example.com/#team" }],
        [acme, { kind: "app-row", ref: await row(partners, "Acme partner") }],
        [acme, { kind: "file", ref: "agent-fs|org/drive/contracts/acme.pdf" }],
      ]) {
        await expectToolOk(mcp, "link-add", { from, relation: "uses", to });
      }
      const script = await expectToolOk(mcp, "script-run", {
        source: `export default async function (_args: unknown, ctx: any) {
          await ctx.swarm.link_add({ from: { kind: "task", ref: "${taskId}" }, relation: "about", to: ${JSON.stringify(acme)} });
          return await ctx.swarm.link_list({ of: ${JSON.stringify(acme)}, relation: "about" });
        }`,
      });
      expect(
        script.text.includes(taskId),
        `a script links and lists: ${script.text.slice(0, 400)}`,
      );

      // ── Both directions, with the links that the swarm wrote. ──
      const list = async (of: unknown, connection = mcp, extra = {}) =>
        asRecords(
          (await expectToolOk(connection, "link-list", { of, ...extra })).data,
          "links",
        ).map((link) => `${asRecord(link.from).kind} ${link.relation} ${asRecord(link.to).kind}`);
      expect(
        JSON.stringify((await list(acme)).sort()) ===
          JSON.stringify([
            "app-row about pull-request",
            "app-row uses app-row",
            "app-row uses file",
            "app-row uses url",
            "task about app-row",
            "task made app-row",
          ]),
        `links of the row: ${JSON.stringify(await list(acme))}`,
      );
      expect((await list({ url: pr })).join() === "app-row about pull-request", "links of the PR");
      expect((await list(acme, mcp, { relation: "uses" })).length === 3, "one relation only");
      expect((await list(acme, mcp, { limit: 2 })).length === 2, "the limit");

      // ── Refused ──
      const refuse = (from: unknown, to: unknown, why: string) =>
        expectToolError(mcp, "link-add", { from, relation: "about", to } as never, why);
      await refuse(acme, { kind: "app-row", ref: await row(crm, "Beta") }, "`ref` column");
      await refuse(acme, acme, "cannot link to itself");
      await refuse(acme, { kind: "app-row", ref: `${crm}/customer/missing` }, "Not found");
      await refuse(acme, { kind: "app-query", ref: `${crm}/missing` }, "Not found");
      await refuse(acme, { kind: "task", ref: crypto.randomUUID() }, "Not found");
      await refuse(acme, { kind: "issue", ref: "7" }, "Name the issue by its url");
      await refuse(acme, { url: "file:///etc/passwd" }, "not a web address");
      await refuse(acme, { kind: "ui-page", ref: "usage" }, "by its path");
      await refuse(acme, { kind: "ui-page", ref: `/tasks/${taskId}` }, "That address is a task");
      await refuse(acme, { kind: "app-row", ref: `${acme.ref}/x` }, "Not found");
      await refuse(acme, { kind: "app-query", ref: `${crm}/all/x` }, "Not found");
      await refuse(acme, { kind: "app-query", ref: `${crm}/all/` }, "Not found");
      for (const bad of [
        { from: acme, relation: "is-friend-of", to: { url: pr } },
        // Facts that only the swarm records: one by hand could fake or replace the real one.
        { from: { kind: "task", ref: taskId }, relation: "works-on", to: { url: pr } },
        { from: { kind: "task", ref: taskId }, relation: "made", to: acme },
        { from: acme, relation: "about", to: { kind: "planet", ref: "x" } },
        { from: acme, relation: "about", to: {} },
      ]) {
        const outcome = await callTool(mcp, "link-add", bad).catch((error) => ({
          isError: true,
          text: String(error),
        }));
        expect(outcome.isError, `an unknown kind or relation is refused: ${outcome.text}`);
      }

      // ── A private memory of another agent stays private. ──
      const memory = await expectToolOk(mcp, "memory-store", {
        content: `Acme prefers email ${ctx.nonce}`,
        name: `acme ${ctx.nonce}`,
        scope: "agent",
      });
      const memoryId = asString((memory.data.memoryIds as string[])[0], "memory id");
      const secret = { kind: "memory", ref: memoryId };
      const about = await expectToolOk(mcp, "link-add", {
        from: secret,
        relation: "about",
        to: acme,
      });
      const secretLink = asString(asRecord(about.data.link).id, "memory link id");
      expect((await list(acme)).includes("memory about app-row"), "its owner sees the link");
      expect(!(await list(acme, otherMcp)).includes("memory about app-row"), "others do not");
      expect(
        (await list(acme, otherMcp, { limit: 1 })).length === 1,
        "a hidden link takes no place",
      );
      await expectToolError(
        otherMcp,
        "link-add",
        { from: secret, relation: "about", to: { url: pr } },
        "Not found",
      );
      await expectToolError(otherMcp, "link-remove", { id: secretLink }, "Link not found");

      // ── Remove: the author or a lead, and only links by hand. ──
      await expectToolError(
        otherMcp,
        "link-remove",
        { id: linkId },
        "Another agent added this link",
      );
      const ruled = ctx.db.get<{ id: string }>(
        sql`SELECT id FROM links WHERE "fromRef" = ${taskId} AND relation = 'made' AND "toRef" = ${acme.ref}`,
      );
      await expectToolError(
        leadMcp,
        "link-remove",
        { id: asString(ruled?.id, "rule") },
        "so it stays",
      );
      await expectToolOk(mcp, "link-remove", { id: linkId });
      await expectToolError(mcp, "link-remove", { id: linkId }, "Link not found");
      expect((await list({ url: pr })).length === 0, "the link is gone");
      const second = await expectToolOk(mcp, "link-add", {
        from: acme,
        relation: "about",
        to: { url: pr },
      });
      await expectToolOk(leadMcp, "link-remove", { id: asRecord(second.data.link).id });
    } finally {
      await Promise.all([mcp, otherMcp, leadMcp].map((connection) => connection.close()));
      await retireAgent(ctx, lead);
    }
  },
};
