import {
  editDbFixture,
  loadDbFixture,
  openReadOnlyDb,
  type SqlQuery,
  seedOfflineDb,
  sql,
} from "../db";
import { asRecord, asString, createApiClient, expect, expectStatus, pollUntil } from "../http";
import { createMcpConnector, type McpConnection } from "../mcp";
import type { Scenario, ScenarioContext } from "../run";
import { startSut, stopSut, sutDbTarget } from "../sut";
import {
  claimTask,
  createAssignedTask,
  expectToolError,
  expectToolOk,
  readTask,
  registerWorker,
} from "./core-helpers";
import { hmacSignature } from "./platform-helpers";
import { agentFsRawJsonRejection, startStub } from "./script-helpers";

type Link = { relation: string; toKind: string; toRef: string; writer: string };

const linksOf = (ctx: ScenarioContext, taskId: string) =>
  ctx.db.query<Link>(
    sql`SELECT relation, "toKind", "toRef", writer FROM links WHERE "fromKind" = 'task' AND "fromRef" = ${taskId}`,
  );

const asLines = (links: Link[]) =>
  links.map((link) => `${link.relation} ${link.toKind} ${link.toRef}`).sort();

function expectLinks(links: Link[], expected: string[], what: string): void {
  const actual = asLines(links);
  const missing = expected.filter((line) => !actual.includes(line));
  const extra = actual.filter((line) => !expected.includes(line));
  expect(
    missing.length + extra.length === 0 && actual.length === expected.length,
    `${what}: missing ${JSON.stringify(missing)}, extra ${JSON.stringify(extra)}`,
  );
}

async function setAgentConfig(ctx: ScenarioContext, agentId: string, key: string, value: string) {
  const response = await ctx.api("PUT", "/api/config", {
    body: { scope: "agent", scopeId: agentId, key, value, isSecret: key === "AGENT_FS_API_KEY" },
  });
  expectStatus(response, [200], `set agent config ${key}`);
}

/** Raw file reads and writes: what a board needs from agent-fs. */
function startAgentFs() {
  const files = new Map<string, { body: string; version: number }>();
  return startStub((request, body) => {
    const raw = /\/files\/(.+)\/raw$/.exec(new URL(request.url).pathname);
    if (!raw) return Response.json({ webhooks: [] });
    const rejected = agentFsRawJsonRejection(request);
    if (rejected) return rejected;
    const path = decodeURIComponent(raw[1] ?? "");
    const current = files.get(path);
    if (request.method === "GET") {
      return current
        ? new Response(current.body, { headers: { "x-agent-fs-version": `${current.version}` } })
        : new Response("not found", { status: 404 });
    }
    const version = (current?.version ?? 0) + 1;
    files.set(path, { body, version });
    return Response.json({ path, version });
  });
}

const appDefinition = {
  models: { note: { columns: { title: { kind: "string" } } } },
  queries: { notes: { model: "note" } },
  pages: { main: { root: "root", elements: { root: { type: "Container", props: {} } } } },
  defaultPage: "main",
};

/**
 * `links` records which task made, changed, works on, attached or mentions an object, with
 * the same ref whichever way the object was named. Nothing reads the table over HTTP yet.
 */
export const inboxLinks: Scenario = {
  name: "inbox-links",
  order: 695,
  async run(ctx) {
    const repo = `acme/links-${ctx.nonce}`;
    const pr = (n: number) => `https://github.com/${repo}/pull/${n}`;
    const prRef = (n: number) => `pull-request github|${repo.toLowerCase()}#${n}`;
    const worker = await registerWorker(ctx, "links");
    const other = await registerWorker(ctx, "links-other");
    const org = `org-${ctx.nonce}`;
    const drive = `drive-${ctx.nonce}`;
    const agentFs = startAgentFs();
    const connections: McpConnection[] = [];
    const connect = async (agentId: string, taskId?: string) => {
      const connection = await ctx.connectMcp(agentId, {
        headers: taskId ? { "X-Source-Task-Id": taskId } : {},
      });
      connections.push(connection);
      return connection;
    };
    try {
      // ── The task's PR column holds one PR; its links keep both. ──
      const taskId = await createAssignedTask(ctx, worker, `links ${ctx.nonce}`);
      const setVcs = async (vcs: Record<string, unknown>) =>
        expectStatus(
          await ctx.api("PATCH", `/api/tasks/${taskId}/vcs`, { body: vcs }),
          [200],
          "set the task's PR",
        );
      for (const n of [1, 2, 2]) {
        await setVcs({ vcsProvider: "github", vcsRepo: repo, vcsNumber: n, vcsUrl: pr(n) });
      }
      // The worker sends a GitLab repo without its first group; the URL has the full path.
      const mr = `https://gitlab.com/Top/sub/links-${ctx.nonce}/-/merge_requests/7`;
      const mrRef = `pull-request gitlab|https://gitlab.com/top/sub/links-${ctx.nonce}#7`;
      await setVcs({
        vcsProvider: "gitlab",
        vcsRepo: `sub/links-${ctx.nonce}`,
        vcsNumber: 7,
        vcsUrl: mr,
      });
      // The server also attaches the GitHub PRs of the column to the task.
      const worksOn = [
        ...[1, 2].flatMap((n) => [`works-on ${prRef(n)}`, `mentions ${prRef(n)}`]),
        `works-on ${mrRef}`,
      ];
      expectLinks(await linksOf(ctx, taskId), worksOn, "PR links");

      // ── Tool calls ──
      await claimTask(ctx, worker, taskId);
      const mcp = await connect(worker, taskId);
      const page = await expectToolOk(mcp, "create_page", {
        title: "Links",
        slug: `links-${ctx.nonce}`,
        body: "<html><body>one</body></html>",
        contentType: "text/html",
      });
      const app = await expectToolOk(mcp, "app-upsert", {
        name: `Links ${ctx.nonce}`,
        definition: appDefinition,
      });
      const script = {
        name: `links-${ctx.nonce}`,
        source: "export default async function (_args: unknown) { return 1; }",
      };
      const savedScript = await expectToolOk(mcp, "script-upsert", script);
      const workflow = await expectToolOk(mcp, "create-workflow", {
        name: `links-${ctx.nonce}`,
        definition: {
          nodes: [{ id: "a", type: "script", config: { runtime: "bash", script: "true" } }],
        },
      });
      const schedule = await expectToolOk(mcp, "create-schedule", {
        name: `links-${ctx.nonce}`,
        cronExpression: "0 0 1 1 *",
        taskTemplate: "links",
        targetAgentId: worker,
      });
      const skill = await expectToolOk(mcp, "skill-create", {
        content: `---\nname: links-${ctx.nonce}\ndescription: links\n---\n\nBody.\n`,
      });
      const metric = {
        title: "Links",
        slug: `links-${ctx.nonce}`,
        definition: {
          version: 1,
          widgets: [
            {
              id: "count",
              title: "Count",
              query: { sql: "SELECT COUNT(*) AS n FROM agents" },
              viz: { type: "stat", value: "n" },
            },
          ],
        },
      };
      const savedMetric = await expectToolOk(mcp, "create_metric", metric);
      const metricId = asString(savedMetric.data.id, "metric id");
      // ── Rows: a few are linked, an import or a script changes the app. ──
      const appId = asString(app.data.appId, "app id");
      const model = { appId, model: "note" };
      const created = await expectToolOk(mcp, "app-row-create", {
        ...model,
        values: { title: "one" },
      });
      const rowId = asString(asRecord(created.data.row).id, "row id");
      await expectToolOk(mcp, "app-rows-create", {
        ...model,
        rows: Array.from({ length: 21 }, (_, i) => ({ title: `row ${i}` })),
      });
      for (const [key, value] of [
        ["AGENT_FS_API_KEY", `af_${ctx.nonce}`],
        ["AGENT_FS_API_URL", agentFs.origin],
        ["AGENT_FS_DEFAULT_ORG_ID", org],
        ["AGENT_FS_DEFAULT_DRIVE_ID", drive],
      ] as const) {
        await setAgentConfig(ctx, worker, key, value);
      }
      const board = `boards/links-${ctx.nonce}.excalidraw`;
      await expectToolOk(mcp, "object-create", { kind: "board", path: `/${board}` });
      const sheet = await expectToolOk(mcp, "sheet-create", {
        path: `/links-${ctx.nonce}.sheet.json`,
      });

      const pageId = asString(page.data.id, "page id");
      const scriptId = asString(asRecord(savedScript.data.data).id, "script id");
      const assets = [
        `made page ${pageId}`,
        `made app ${appId}`,
        `made metric ${metricId}`,
        `made app-row ${appId}/note/${rowId}`,
        `changed app ${appId}`,
        `made script ${scriptId}`,
        `made workflow ${asString(asRecord(workflow.data.workflow).id, "workflow id")}`,
        `made schedule ${asString(asRecord(schedule.data.schedule).id, "schedule id")}`,
        `made skill ${asString(asRecord(skill.data.skill).id, "skill id")}`,
        `made file agent-fs|${org}/${drive}/${board}`,
        `made file agent-fs|${org}/${drive}/links-${ctx.nonce}.sheet.json`,
      ];
      expectLinks(await linksOf(ctx, taskId), [...worksOn, ...assets], "asset links");

      // ── A second task edits. Saving the same script again, a dry run and a refused call do not. ──
      const editorTask = await createAssignedTask(ctx, worker, `links editor ${ctx.nonce}`);
      const editor = await connect(worker, editorTask);
      await expectToolOk(editor, "script-upsert", script);
      await expectToolOk(editor, "app-patch", {
        appId: app.data.appId,
        operations: [{ op: "replace", path: "/defaultPage", value: "main" }],
        dryRun: true,
      });
      await expectToolError(editor, "create_page", { title: "x", slug: "x", body: "" }, "");
      expectLinks(await linksOf(ctx, editorTask), [], "calls that change nothing");
      await expectToolOk(editor, "create_page", {
        pageId,
        title: "Links",
        slug: `links-${ctx.nonce}`,
        body: "<html><body>two</body></html>",
        contentType: "text/html",
      });
      await expectToolOk(editor, "sheet-append-rows", {
        id: asRecord(sheet.data.object).id,
        tab: "Sheet1",
        rows: [["a"]],
      });
      await expectToolOk(editor, "create_metric", { ...metric, title: "Links v2" });
      await expectToolOk(editor, "app-row-patch", { ...model, rowId, values: { title: "two" } });
      await expectToolOk(editor, "script-run", {
        source: `export default async function (_args: unknown, ctx: any) {
          return await ctx.swarm.app_row_create({ appId: "${appId}", model: "note", values: { title: "from a script" } });
        }`,
      });
      expectLinks(
        await linksOf(ctx, editorTask),
        [
          `changed page ${pageId}`,
          `changed metric ${metricId}`,
          `changed app-row ${appId}/note/${rowId}`,
          `changed app ${appId}`,
          `changed file agent-fs|${org}/${drive}/links-${ctx.nonce}.sheet.json`,
        ],
        "edits",
      );
      // A path is on the agent's own drive: this agent's differs from the swarm's (none).
      const pathTask = await createAssignedTask(ctx, worker, `links by path ${ctx.nonce}`);
      await expectToolOk(await connect(worker, pathTask), "sheet-append-rows", {
        path: `/links-${ctx.nonce}.sheet.json`,
        tab: "Sheet1",
        rows: [["b"]],
      });
      expectLinks(
        await linksOf(ctx, pathTask),
        [`changed file agent-fs|${org}/${drive}/links-${ctx.nonce}.sheet.json`],
        "an edit by path",
      );

      // ── The header alone proves nothing: another agent cannot link this task. ──
      const before = asLines(await linksOf(ctx, taskId));
      const outsider = await connect(other, taskId);
      const unnamed = await connect(worker);
      for (const [index, connection] of [outsider, unnamed].entries()) {
        await expectToolOk(connection, "create_page", {
          title: "Not linked",
          slug: `links-${index}-${ctx.nonce}`,
          body: "<html><body>x</body></html>",
          contentType: "text/html",
        });
      }
      expectLinks(await linksOf(ctx, taskId), before, "calls without a proven task");

      // ── Attachments and the final output ──
      const dashboard = (ctx.sutEnv.APP_URL ?? "https://app.agent-swarm.dev").split(",")[0];
      const token = `ghp_${"a1B2".repeat(9)}`;
      await expectToolOk(mcp, "store-progress", {
        taskId,
        progress: "attaching",
        attachments: [
          { kind: "agent-fs", name: "report", path: `/${board}`, orgId: org, driveId: drive },
          { kind: "page", name: "page", pageId },
          { kind: "url", name: "issue", url: `https://github.com/${repo}/issues/3?token=${token}` },
          {
            kind: "url",
            name: "site",
            url: "https://me:pw@Example.com/report?a=1&utm_source=x#top",
          },
          // Dashboard addresses become the thing they show, else the page itself.
          { kind: "url", name: "session", url: `${dashboard}/sessions/${editorTask}` },
          { kind: "url", name: "workflow", url: `${dashboard}/workflows/w-1?tab=runs` },
          { kind: "url", name: "app page", url: `${dashboard}/apps/${appId}/p/main` },
          { kind: "url", name: "usage", url: `${dashboard}/usage?range=7d` },
          { kind: "url", name: "file", url: `${dashboard}/file/~/${org}/${drive}/docs/a%20b.md` },
          { kind: "url", name: "shared page", url: `${ctx.baseUrl}/p/page-1.json?key=hunter2` },
          { kind: "url", name: "bad encoding", url: `${dashboard}/scripts/%E0%A4%A` },
          { kind: "url", name: "metric", url: `${dashboard}/usage/metrics/m-1` },
          {
            kind: "url",
            name: "signed",
            url: "https://files.example.com/a.pdf?v=2&X-Amz-Signature=abc",
          },
          { kind: "url", name: "local", url: "file:///workspace/x" },
        ],
      });
      // A corrected source replaces the first one.
      await expectToolOk(mcp, "store-progress", {
        taskId,
        progress: "sources",
        citations: [{ index: 1, kind: "task", ref: pathTask }],
      });
      await expectToolOk(mcp, "store-progress", {
        taskId,
        status: "completed",
        citations: [
          { index: 1, kind: "task", ref: editorTask },
          { index: 2, kind: "github", ref: `${repo}#2` },
          { index: 3, kind: "github", ref: `${repo}#33` },
          { index: 5, kind: "github", ref: `${repo}#4` },
          { index: 4, kind: "url", ref: "https://example.com/source#part" },
        ],
        output: `[citation:1][citation:2][citation:3][citation:4][citation:5] Opened [the PR](${pr(4)}), and ${mr}. See **${pr(4)}**, {"pr":"${pr(5)}\\nnext"} and github.com/${repo}/pull/6.`,
      });
      // Sources are linked right after the completion commits.
      await pollUntil(
        async () => (await linksOf(ctx, taskId)).filter((l) => l.relation === "cites").length === 5,
        10_000,
      );
      expectLinks(
        await linksOf(ctx, taskId),
        [
          ...worksOn,
          ...assets,
          `attached file agent-fs|${org}/${drive}/${board}`,
          `attached page ${pageId}`,
          `attached issue github|${repo.toLowerCase()}#3`,
          "attached url https://example.com/report?a=1",
          `attached task ${editorTask}`,
          "attached workflow w-1",
          `attached ui-page /apps/${appId}/p/main`,
          "attached ui-page /usage?range=7d",
          "attached metric m-1",
          "attached page page-1",
          "attached script %E0%A4%A",
          "attached url https://files.example.com/a.pdf?v=2",
          `attached file agent-fs|${org}/${drive}/docs/a b.md`,
          `cites task ${editorTask}`,
          // A short name is a PR when a task has a link to that PR (here: this output), else an issue.
          `cites ${prRef(2)}`,
          `cites ${prRef(4)}`,
          `cites issue github|${repo.toLowerCase()}#33`,
          "cites url https://example.com/source",
          `mentions ${prRef(4)}`,
          `mentions ${prRef(5)}`,
          `mentions ${prRef(6)}`,
          `mentions ${mrRef}`,
        ],
        "attachments and output",
      );

      expect(
        ctx.db.get<{ toUrl: string }>(
          sql`SELECT "toUrl" FROM links WHERE "fromRef" = ${taskId} AND "toRef" = ${`github|${repo.toLowerCase()}#5`}`,
        )?.toUrl === pr(5),
        "the stored URL ends where the PR's URL ends",
      );
      const issue = ctx.db.get<{ toUrl: string }>(
        sql`SELECT "toUrl" FROM links WHERE "fromRef" = ${taskId} AND "toKind" = 'issue'`,
      );
      expect(
        issue?.toUrl.startsWith(`https://github.com/${repo}/issues/3`) &&
          !issue.toUrl.includes(token),
        `a secret in a URL is stored: ${issue?.toUrl}`,
      );

      const site = ctx.db.get<{ toUrl: string }>(
        sql`SELECT "toUrl" FROM links WHERE "fromRef" = ${taskId} AND "toRef" = 'https://example.com/report?a=1' AND relation = 'attached'`,
      );
      expect(
        site?.toUrl === "https://example.com/report?a=1&utm_source=x#top",
        `the URL to open keeps all but its password: ${site?.toUrl}`,
      );

      // ── A child task inherits the PR of its parent when it is created. ──
      const childId = await createAssignedTask(ctx, worker, `links child ${ctx.nonce}`, {
        parentTaskId: taskId,
      });
      expectLinks(await linksOf(ctx, childId), [`works-on ${mrRef}`], "a child of a PR task");

      // ── The one-time backfill is marked as done, so a restart does not scan again. ──
      await ctx.restartSut();
      const rescanned = await pollUntil(
        async () => (await ctx.sutLog()).includes("[links-backfill] complete"),
        2_000,
      );
      expect(!rescanned, "a restart ran the links backfill again");
    } finally {
      await Promise.all(connections.map((connection) => connection.close()));
      agentFs.stop();
    }
  },
};

/**
 * A link that fails never fails its caller. The `links` table is gone, so every write of one
 * fails. On Postgres a failed statement aborts the whole transaction that creates or completes
 * the task, unless the link ran in a savepoint.
 */
export const inboxLinksBroken: Scenario = {
  name: "inbox-links-broken",
  order: 698,
  async run(shared) {
    const secret = "links-broken-secret";
    const sut = await startSut(
      false,
      { SLACK_DISABLE: "true" },
      { GITHUB_DISABLE: "false", GITHUB_WEBHOOK_SECRET: secret },
      undefined,
      shared.db.engine,
    );
    const db = openReadOnlyDb(sutDbTarget(sut));
    const ctx: ScenarioContext = {
      ...shared,
      db,
      api: createApiClient(sut.baseUrl, sut.apiKey),
      connectMcp: createMcpConnector(sut.baseUrl, sut.apiKey),
    };
    try {
      await seedOfflineDb(sutDbTarget(sut), [
        sql`ALTER TABLE links RENAME TO links_gone`,
        sql`ALTER TABLE object_events RENAME TO object_events_gone`,
      ]);
      const pr = "https://github.com/acme/broken/pull/1";
      const worker = await registerWorker(ctx, "links-broken");
      const taskId = await createAssignedTask(ctx, worker, `links broken ${pr}`);
      expectStatus(
        await ctx.api("PATCH", `/api/tasks/${taskId}/vcs`, {
          body: { vcsProvider: "github", vcsRepo: "acme/broken", vcsNumber: 1, vcsUrl: pr },
        }),
        [200],
        "set the PR",
      );
      const childId = await createAssignedTask(ctx, worker, "links broken child", {
        parentTaskId: taskId,
      });
      expect((await readTask(ctx, childId)).vcsUrl === pr, "the child is created with the PR");
      await claimTask(ctx, worker, taskId);
      const mcp = await ctx.connectMcp(worker, { headers: { "X-Source-Task-Id": taskId } });
      try {
        const page = await expectToolOk(mcp, "create_page", {
          title: "Broken links",
          slug: "links-broken",
          body: "<html><body>x</body></html>",
          contentType: "text/html",
        });
        await expectToolOk(mcp, "store-progress", {
          taskId,
          progress: "attaching",
          attachments: [{ kind: "page", name: "page", pageId: page.data.id }],
        });
        await expectToolOk(mcp, "store-progress", {
          taskId,
          status: "completed",
          citations: [{ index: 1, kind: "url", ref: "https://example.com/source" }],
          output: "See https://github.com/acme/broken/pull/2 [citation:1]",
        });
      } finally {
        await mcp.close();
      }
      const task = await readTask(ctx, taskId);
      expect(task.status === "completed" && task.vcsUrl === pr, "the task completed with its PR");
      expect(
        // The page, and the two PRs that the server attaches itself.
        db.get<{ n: number }>(
          sql`SELECT COUNT(*) AS n FROM task_attachments WHERE task_id = ${taskId}`,
        )?.n === 3,
        "the attachments are stored",
      );
      expect(
        db.get(sql`SELECT kind FROM task_citations WHERE task_id = ${taskId}`) !== null,
        "the source is stored",
      );
      const issue = JSON.stringify({
        action: "opened",
        issue: {
          number: 1,
          title: "Broken",
          body: "",
          html_url: "https://github.com/acme/broken/issues/1",
        },
        repository: { full_name: "acme/broken" },
        sender: { login: "octocat" },
      });
      expectStatus(
        await ctx.api("POST", "/api/github/webhook", {
          apiKey: null,
          rawBody: issue,
          headers: {
            "X-GitHub-Event": "issues",
            "X-Hub-Signature-256": hmacSignature(secret, issue),
          },
        }),
        [200],
        "a webhook whose event cannot be stored",
      );
      expect(
        (await Bun.file(sut.logPath).text()).includes("[object-events] github webhook failed"),
        "no log for the event that is lost",
      );
      for (const rule of ["request", "task-vcs", "tool", "attachment", "output", "citation"]) {
        const logged = await pollUntil(async () => {
          sut.flushLog();
          const log = await Bun.file(sut.logPath).text();
          return log.includes(`[links] rule:${rule} for task ${taskId} failed`);
        }, 5_000);
        expect(logged, `no ${rule} log`);
      }
    } finally {
      db.close();
      await stopSut(sut, false);
    }
  },
};

const OLD = "2026-01-02 03:04:05";

/** Tasks from before the table get their links once, after boot, in batches. */
export const upgradeLinksBackfill: Scenario = {
  name: "upgrade-links-backfill",
  order: 9_161,
  async run(ctx) {
    const TASKS = 450;
    const { fixture } = editDbFixture(
      await loadDbFixture("base-db"),
      "links-backfill",
      (db) => {
        const attach = (id: string, taskId: string, kind: string, values: [string, string][]) =>
          db.run(
            `INSERT INTO task_attachments (id, task_id, name, kind, created_at, ${values.map(([column]) => column).join(", ")})
             VALUES (?, ?, 'a', ?, ?, ${values.map(() => "?").join(", ")})`,
            [id, taskId, kind, OLD, ...values.map(([, value]) => value)],
          );
        for (let i = 0; i < TASKS; i++) {
          // Every third task has a PR, so a batch holds rows with nothing to link.
          const url = i % 3 === 0 ? `https://github.com/old/app/pull/${i + 1}` : null;
          db.run(
            `INSERT INTO agent_tasks (id, task, status, vcsUrl, createdAt, lastUpdatedAt) VALUES (?, 'old', 'completed', ?, ?, ?)`,
            [`links-old-${i}`, url, OLD, OLD],
          );
        }
        // Too long for an index row: no link, and the rest of its batch still gets theirs.
        db.run(
          `INSERT INTO agent_tasks (id, task, status, vcsUrl, createdAt, lastUpdatedAt) VALUES ('links-long', 'old', 'completed', ?, ?, ?)`,
          [`https://gitlab.com/${"a".repeat(3000)}/app/-/merge_requests/1`, OLD, OLD],
        );
        attach("la1", "links-old-1", "page", [["page_id", "old-page"]]);
        attach("la2", "links-old-1", "agent-fs", [
          ["path", "/a/b.md"],
          ["agent_fs_org_id", "o"],
          ["agent_fs_drive_id", "d"],
        ]);
        attach("la3", "links-old-1", "url", [
          ["url", "https://github.com/old/app/pull/9000"],
          ["capabilities", '{"_agentSwarmGeneratedBy":"task-pull-request-recorder"}'],
        ]);
        attach("la6", "links-old-1", "url", [["url", "https://app.agent-swarm.dev/tasks/a%00b"]]);
        // This agent's setting cannot be read, so its file gets no link. The other rows do.
        db.run(
          `INSERT INTO swarm_config (id, scope, scopeId, key, value, isSecret, encrypted, createdAt, lastUpdatedAt) VALUES ('links-bad', 'agent', 'links-bad-agent', 'AGENT_FS_DEFAULT_ORG_ID', 'not-ciphertext', 1, 1, ?, ?)`,
          [OLD, OLD],
        );
        attach("la0", "links-old-2", "agent-fs", [
          ["path", "/x.md"],
          ["agent_id", "links-bad-agent"],
        ]);
        attach("la5", "links-old-1", "url", [["url", "https://example.com/old#x"]]);
        for (const [index, kind, ref] of [
          [1, "page", "cited-page"],
          [2, "url", "https://example.com/cited"],
          [3, "github", "old/app#1"],
          [4, "github", "old/app#77777"],
        ] as const) {
          db.run(
            `INSERT INTO task_citations (task_id, citation_index, kind, ref, verified) VALUES ('links-old-1', ?, ?, ?, 'unchecked')`,
            [index, kind, ref],
          );
        }
        // A swarm that ran the first version of the backfill gets the new kinds too.
        db.run(
          `INSERT INTO seed_state (kind, key, seededHash) VALUES ('maintenance', 'links-v1', 'done')`,
        );
        attach("la4", "links-old-1", "shared-fs", [["path", "/workspace/x"]]);
      },
      { migrate: true },
    );
    const sut = await ctx.startFixtureSut(fixture);
    try {
      const count = (where: SqlQuery) =>
        sut.db.get<{ n: number }>(sql`SELECT COUNT(*) AS n FROM links WHERE ${where}`)?.n ?? 0;
      const done = await pollUntil(
        async () =>
          sut.db.get(sql`SELECT 1 AS one FROM seed_state WHERE key = 'links-v2'`) !== null,
        30_000,
      );
      expect(done, "the links backfill never finished");
      expect(
        count(sql`"fromRef" LIKE 'links-old-%' AND relation = 'works-on'`) === TASKS / 3,
        "every old task with a PR has one link",
      );
      expect(count(sql`"fromRef" = 'links-long'`) === 0, "an over-long ref is skipped");
      const row = sut.db.get<{ toRef: string; writer: string; createdAt: string }>(
        sql`SELECT "toRef", writer, "createdAt" FROM links WHERE "fromRef" = 'links-old-0'`,
      );
      expect(
        row?.toRef === "github|old/app#1" &&
          row.writer === "batch:backfill" &&
          new Date(row.createdAt).toISOString() === "2026-01-02T03:04:05.000Z",
        `the link keeps the task's time: ${JSON.stringify(row)}`,
      );
      const attached = sut.db.query<Link>(
        sql`SELECT relation, "toKind", "toRef", writer FROM links WHERE "fromRef" = 'links-old-1'`,
      );
      expectLinks(
        attached,
        [
          "attached page old-page",
          "attached url https://example.com/old",
          "cites page cited-page",
          "cites url https://example.com/cited",
          "cites pull-request github|old/app#1",
          "cites issue github|old/app#77777",
          "attached task a%00b",
          "attached file agent-fs|o/d/a/b.md",
          "mentions pull-request github|old/app#9000",
        ],
        "old attachments",
      );
    } finally {
      await sut.stop();
    }
  },
};
