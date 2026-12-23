import { sql } from "../db";
import {
  type ApiClient,
  type ApiResponse,
  asRecord,
  asRecords,
  asString,
  expect,
  expectStatus,
} from "../http";
import type { FixtureSut, Scenario } from "../run";
import { adminToken, legacyExtensionsFixture } from "./extension-helpers";
import { callTool } from "./platformb-helpers";

/**
 * Pages as an extension asset (`assets.pages`, HTML or SVG files). On one fixture API with inline
 * installs on:
 *
 * - Install: each page is created for signed-in viewers, `managedBy` names the extension on every
 *   read, and a package app shows a package page that it names as `page:<name>`.
 * - The code of an extension page reaches only its own record and its own key-value store, also
 *   when an admin opens it. A page of an agent in the same session kind reaches the API.
 * - The managed lock: a content write or a delete (HTTP and MCP) gets `managed_by_extension` and
 *   changes nothing. The operator may still change who can open the page.
 * - Upgrade and rollback: new content, the same page ID, the access setting of the operator, a
 *   stored version.
 * - Refused installs write nothing: a JSON page, an app that names a missing page, a used slug.
 * - Detach by an agent: the agent owns and edits the page, its code reaches the API, and upgrades
 *   skip it. A detach by a person, or by an agent that has a page with the slug, changes no owner,
 *   so the code keeps the limit. An agent can still take over the page that a person detached.
 * - A version that drops pages deletes an unused one. It releases one with stored values and one
 *   with a favorite: their code keeps the limit, also when a lead installs the version. A rollback
 *   and a reinstall take an unedited released page back with its values, and refuse an edited one.
 *   An extension with another name cannot take it. Uninstall deletes the rest.
 * - The page of a legacy installation has the same kind of owner, not its `ext:` agent, so its code
 *   keeps the limit after an uninstall that keeps the page.
 */

type Json = Record<string, unknown>;

const html = (text: string) => `<html><head></head><body><p>${text}</p></body></html>`;
const SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"><rect width="8" height="8"/></svg>`;

/** A Swarm App whose only page is a PageFrame that shows `pageId`. */
function frameApp(name: string, pageId: string): string {
  return JSON.stringify({
    format: "swarm-app-bundle/v1",
    app: {
      id: crypto.randomUUID(),
      name,
      definition: {
        models: { notes: { columns: { text: { kind: "string" } } } },
        queries: {},
        actions: {},
        pages: {
          main: {
            title: "Main",
            root: "frame",
            elements: { frame: { type: "PageFrame", props: { pageId } } },
          },
        },
        defaultPage: "main",
      },
    },
    rows: {},
    scripts: [],
  });
}

/** A package with `pages` (file name to content), and with an app that shows `framed`. */
function bundle(name: string, version: string, pages: Record<string, string>, framed?: string) {
  return {
    manifest: {
      name,
      description: "Page asset probe",
      version,
      runtime: "api",
      assets: {
        pages: Object.keys(pages).map((file) => ({
          name: `${name}-${file.replace(/\.\w+$/, "")}`,
          title: `Page ${file}`,
          file: `pages/${file}`,
        })),
        ...(framed ? { apps: [{ file: "apps/home.json" }] } : {}),
      },
    },
    files: {
      ...Object.fromEntries(Object.entries(pages).map(([file, body]) => [`pages/${file}`, body])),
      ...(framed ? { "apps/home.json": frameApp(`${name}-home`, framed) } : {}),
    },
  };
}

async function install(api: ApiClient, body: Json, label: string, status = 200, agentId?: string) {
  const response = await api("POST", "/api/extensions/install", { body, agentId });
  expectStatus(response, [status], label);
  return asRecord(response.json);
}

function names(assets: unknown, key: string): string {
  return asRecords(asRecord(assets), key)
    .map((ref) => `${String(ref.kind)}:${String(ref.name)}`)
    .sort()
    .join();
}

async function readPage(api: ApiClient, id: string): Promise<Json> {
  const response = await api("GET", `/api/pages/${id}`);
  expectStatus(response, [200], `read page ${id}`);
  return asRecord(response.json);
}

function expectManagedRefusal(response: ApiResponse, label: string) {
  expectStatus(response, [409], label);
  const body = asRecord(response.json);
  expect(
    body.code === "managed_by_extension" && body.kind === "page",
    `${label}: ${response.text.slice(0, 300)}`,
  );
}

/** Open the page as `token` and return a client for the calls that its code makes. */
async function openPage(api: ApiClient, id: string, token: string) {
  const launched = await api("POST", `/api/pages/${id}/launch`, { apiKey: token });
  expectStatus(launched, [204], `launch page ${id}`);
  const Cookie = launched.headers
    .getSetCookie()
    .map((cookie) => cookie.split(";")[0] ?? "")
    .filter((pair) => pair.startsWith(`page_session_${id}=`))
    .join("; ");
  expect(Cookie !== "", `launch of page ${id} set no session cookie`);
  return {
    view: () => api("GET", `/p/${id}`, { apiKey: null, headers: { Cookie } }),
    call: (method: string, path: string, body?: Json) =>
      api(method, `/@swarm/api/${path}`, {
        apiKey: null,
        headers: { Cookie, "X-Swarm-Page-Id": id },
        ...(body ? { body } : {}),
      }),
  };
}

function expectLimited(response: ApiResponse, label: string) {
  expectStatus(response, [403], label);
  expect(
    String(asRecord(response.json).error).includes("may call only its own key-value store"),
    `${label}: ${response.text.slice(0, 300)}`,
  );
}

async function run(sut: FixtureSut, mark: string, admin: { token: string }) {
  const { api, db } = sut;
  const name = `e2e-pages-${mark}`;
  // The owner of a package page holds the extension name, so it outlives the installation.
  const owner = `extension:name:${name}`;
  const pageId = (page: string) =>
    asString(
      db.get<{ id: string }>(sql`SELECT id FROM pages WHERE slug = ${`${name}-${page}`}`)?.id,
      `${page} page id`,
    );
  const pageCount = () =>
    Number(db.get<{ n: number | string }>(sql`SELECT count(*) AS n FROM pages`)?.n);
  const lead = await api("POST", "/api/agents", {
    body: { name: `e2e-pages-lead-${mark}`, role: "lead", isLead: true },
  });
  expectStatus(lead, [201], "register a lead");
  const leadId = asString(asRecord(lead.json).id, "lead id");

  // ---------------------------------------------------------------- refused installs
  const taken = await api("POST", "/api/pages", {
    agentId: leadId,
    body: {
      slug: `${name}-taken`,
      title: "Mine",
      contentType: "text/html",
      authMode: "authed",
      body: html("mine"),
    },
  });
  expectStatus(taken, [201], "an agent creates a page with a package page slug");
  const takenId = asString(asRecord(taken.json).id, "taken page id");
  const before = pageCount();
  for (const [label, body, reason] of [
    ["a JSON page", bundle(name, "1.0.0", { "board.json": "{}" }), "ship a Swarm App"],
    [
      "an app that names a page the package does not ship",
      bundle(name, "1.0.0", { "board.html": html("one") }, `page:${name}-missing`),
      "is not a page of assets.pages",
    ],
    [
      "a slug that another page uses",
      bundle(name, "1.0.0", { "board.html": html("one"), "taken.html": html("one") }),
      "already exists and does not belong to this extension",
    ],
  ] as const) {
    const refused = await install(api, body, label, 400);
    expect(
      JSON.stringify(refused).includes(reason),
      `${label}: ${JSON.stringify(refused).slice(0, 400)}`,
    );
  }
  expect(
    pageCount() === before && !db.get(sql`SELECT id FROM extensions WHERE name = ${name}`),
    "a refused package wrote a page or an installation",
  );

  // ---------------------------------------------------------------- install
  const v1 = {
    "board.html": html("board one"),
    "logo.svg": SVG,
    "memo.html": html("memo one"),
    "empty.html": html("empty"),
    "star.html": html("star"),
    "clash.html": html("clash"),
    "person.html": html("person"),
  };
  const framed = `page:${name}-board`;
  const installed = await install(api, bundle(name, "1.0.0", v1, framed), "install version 1");
  const extensionId = asString(asRecord(installed.extension).id, "extension id");
  // Enabled, so each later install of a new version activates it at once.
  expectStatus(await api("POST", `/api/extensions/${extensionId}/enable`), [200], "enable");
  expect(
    names(installed.assets, "created") ===
      [
        `app:${name}-home`,
        ...["board", "clash", "empty", "logo", "memo", "person", "star"].map(
          (page) => `page:${name}-${page}`,
        ),
      ].join(),
    `install result: ${JSON.stringify(installed.assets)}`,
  );
  const boardId = pageId("board");
  const clashId = pageId("clash");
  const personId = pageId("person");
  const managedBy = JSON.stringify({ extensionId, extensionName: name, state: "managed" });
  const board = await readPage(api, boardId);
  expect(
    board.authMode === "authed" &&
      board.contentType === "text/html" &&
      board.body === v1["board.html"] &&
      JSON.stringify(board.managedBy) === managedBy,
    `installed page: ${JSON.stringify(board).slice(0, 500)}`,
  );
  expect(
    (await readPage(api, pageId("logo"))).contentType === "image/svg+xml",
    "an .svg file is an SVG page",
  );
  for (const path of [
    `/api/pages/${boardId}/meta`,
    `/api/pages/resolve?slug=${name}-board`,
    `/api/pages?q=${name}-board`,
  ]) {
    const read = await api("GET", path);
    expectStatus(read, [200], path);
    expect(read.text.includes(managedBy), `managedBy on ${path}: ${read.text.slice(0, 400)}`);
  }
  const appId = asString(
    db.get<{ id: string }>(sql`SELECT id FROM apps WHERE name = ${`${name}-home`}`)?.id,
    "app id",
  );
  const app = await api("GET", `/api/apps/${appId}`);
  expectStatus(app, [200], "read the package app");
  expect(
    app.text.includes(`"pageId":"${boardId}"`),
    `the app shows the installed page: ${app.text.slice(0, 600)}`,
  );

  // ---------------------------------------------------------------- what the page code reaches
  expectStatus(await api("GET", `/p/${boardId}`, { apiKey: null }), [401], "a visitor, signed out");
  const session = await openPage(api, boardId, admin.token);
  const viewed = await session.view();
  expectStatus(viewed, [200], "an admin opens the page");
  expect(viewed.text.includes("board one"), `page body: ${viewed.text.slice(0, 300)}`);
  expectStatus(await session.call("PUT", "kv/note", { value: "kept" }), [200], "page KV write");
  const note = await session.call("GET", "kv/note");
  expectStatus(note, [200], "page KV read");
  expect(asRecord(note.json).value === "kept", `page KV value: ${note.text.slice(0, 300)}`);
  expectStatus(await session.call("GET", `pages/${boardId}`), [200], "the page reads its record");
  const taskCount = () =>
    Number(db.get<{ n: number | string }>(sql`SELECT count(*) AS n FROM agent_tasks`)?.n);
  const tasksBefore = taskCount();
  expectLimited(await session.call("GET", "tasks"), "page code lists tasks as an admin");
  expectLimited(
    await session.call("POST", "tasks", { task: "From package code" }),
    "page code creates a task as an admin",
  );
  expectLimited(await session.call("GET", `pages/${takenId}`), "page code reads another page");
  expect(taskCount() === tasksBefore, "package page code created a task");
  // The control: the page of an agent has no such limit for the same admin.
  const own = await openPage(api, takenId, admin.token);
  expectStatus(await own.call("GET", "tasks"), [200], "an agent's page lists tasks as an admin");

  // ---------------------------------------------------------------- the managed lock
  const memoId = pageId("memo");
  const put = await api("PUT", `/api/pages/${memoId}`, { body: { body: html("mine") } });
  expectManagedRefusal(put, "PUT with a new body");
  expect(
    JSON.stringify(asRecord(put.json).fields) === '["body"]',
    `refused fields: ${put.text.slice(0, 300)}`,
  );
  expectManagedRefusal(await api("DELETE", `/api/pages/${memoId}`), "DELETE");
  const notOwner = async (id: string, reason: string) => {
    const refused = await api("GET", `/api/pages/${id}`, { agentId: leadId });
    expectStatus(refused, [403], `an agent reads page ${id} of an extension`);
    expect(refused.text.includes(reason), `why an agent cannot read it: ${refused.text}`);
  };
  await notOwner(memoId, "take it over with extension-asset-detach");
  const mcp = await sut.connectMcp(leadId);
  try {
    const removed = await callTool(mcp, "delete-page", { pageId: memoId });
    expect(
      removed.isError && removed.data.reason === "managed_by_extension",
      `delete-page on a managed page: ${removed.text.slice(0, 300)}`,
    );
    expect(
      (await readPage(api, memoId)).body === v1["memo.html"],
      "a refused write changed the page",
    );
    // Who may open the page stays with the operator.
    expectStatus(
      await api("PUT", `/api/pages/${memoId}`, { body: { authMode: "public" } }),
      [200],
      "the operator opens the page to everyone",
    );
    expectStatus(await api("GET", `/p/${memoId}`, { apiKey: null }), [200], "a public page");

    // -------------------------------------------------------------- upgrade
    const v2 = { ...v1, "board.html": html("board two"), "memo.html": html("memo two") };
    const upgraded = await install(api, bundle(name, "1.1.0", v2, framed), "upgrade");
    expect(
      names(upgraded.assets, "updated") === [`page:${name}-board`, `page:${name}-memo`].join(),
      `only the changed pages are updated: ${JSON.stringify(upgraded.assets)}`,
    );
    const memo = await readPage(api, memoId);
    expect(
      memo.body === v2["memo.html"] && memo.authMode === "public" && pageId("memo") === memoId,
      `upgraded page: ${JSON.stringify(memo).slice(0, 400)}`,
    );
    const versions = await api("GET", `/api/pages/${memoId}/versions`);
    expectStatus(versions, [200], "list the versions of the page");
    expect(
      asRecords(asRecord(versions.json), "versions").length >= 1,
      `the upgrade kept the old content: ${versions.text.slice(0, 300)}`,
    );
    const kept = await session.call("GET", "kv/note");
    expect(asRecord(kept.json).value === "kept", "the upgrade kept the stored values of the page");

    // A rollback writes the content of version 1 to the same pages, and the upgrade again after it.
    for (const [version, body] of [
      [1, v1["memo.html"]],
      [2, v2["memo.html"]],
    ] as const) {
      expectStatus(
        await api("POST", `/api/extensions/${extensionId}/activate-version`, { body: { version } }),
        [200],
        `activate version ${version}`,
      );
      const page = await readPage(api, memoId);
      expect(
        page.body === body && page.authMode === "public",
        `the page of version ${version}: ${JSON.stringify(page).slice(0, 400)}`,
      );
    }

    // -------------------------------------------------------------- detach
    const detached = await api("POST", `/api/assets/page/${memoId}/detach`, { agentId: leadId });
    expectStatus(detached, [200], "a lead detaches the page");
    expect(asRecord(detached.json).detached === true, `detach: ${detached.text}`);
    const edited = await callTool(mcp, "create_page", {
      slug: `${name}-memo`,
      title: "Memo, edited",
      contentType: "text/html",
      authMode: "authed",
      body: html("memo edited"),
    });
    expect(!edited.isError, `the lead edits its page: ${edited.text.slice(0, 300)}`);
    const taken2 = await readPage(api, memoId);
    expect(
      taken2.agentId === leadId && taken2.title === "Memo, edited",
      `the detached page: ${JSON.stringify(taken2).slice(0, 400)}`,
    );
    const free = await openPage(api, memoId, admin.token);
    expectStatus(await free.call("GET", "tasks"), [200], "a detached page of an agent");

    // A person takes no ownership, and an agent does not when it has a page with the slug. The page
    // is editable, and its code keeps the limit.
    expectStatus(
      await api("POST", "/api/pages", {
        agentId: leadId,
        body: {
          slug: `${name}-clash`,
          title: "Mine",
          contentType: "text/html",
          authMode: "authed",
          body: html("mine"),
        },
      }),
      [201],
      "the lead creates its own page with a package slug",
    );
    for (const [page, id, caller] of [
      ["clash", clashId, { agentId: leadId }],
      ["person", personId, { apiKey: admin.token }],
    ] as const) {
      expectStatus(
        await api("POST", `/api/assets/page/${id}/detach`, caller),
        [200],
        `detach the ${page} page`,
      );
      expectStatus(
        await api("PUT", `/api/pages/${id}`, { body: { title: "Edited" } }),
        [200],
        `edit the detached ${page} page`,
      );
      const after = await readPage(api, id);
      expect(
        after.agentId === owner && after.title === "Edited",
        `the detached ${page} page: ${JSON.stringify(after).slice(0, 400)}`,
      );
      const code = await openPage(api, id, admin.token);
      expectLimited(await code.call("GET", "tasks"), `the code of the detached ${page} page`);
    }
    await notOwner(personId, "take it over with extension-asset-detach");
    const takeover = await api("POST", `/api/assets/page/${personId}/detach`, { agentId: leadId });
    expectStatus(takeover, [200], "a lead takes over the page that a person detached");
    expectStatus(
      await api("PUT", `/api/pages/${personId}`, { agentId: leadId, body: { title: "By lead" } }),
      [200],
      "the lead edits the page that a person detached",
    );
    const person = await readPage(api, personId);
    expect(
      asRecord(takeover.json).detached === false &&
        person.agentId === leadId &&
        person.title === "By lead",
      `the page after the takeover: ${JSON.stringify(person).slice(0, 400)}`,
    );
  } finally {
    await mcp.close();
  }

  // ---------------------------------------------------------------- dropped pages
  const starId = pageId("star");
  expectStatus(
    await api("PUT", "/api/favorites", {
      body: { itemType: "page", itemId: starId, favorite: true },
    }),
    [200],
    "favorite a page",
  );
  const dropped = await install(
    api,
    bundle(name, "1.2.0", {
      "logo.svg": SVG,
      "memo.html": html("memo three"),
      "clash.html": html("clash three"),
      "person.html": html("person three"),
    }),
    "a lead installs a version that drops three pages and the app",
    200,
    leadId,
  );
  expect(
    names(dropped.assets, "deleted") === [`app:${name}-home`, `page:${name}-empty`].join() &&
      names(dropped.assets, "detached") === [`page:${name}-board`, `page:${name}-star`].join() &&
      names(dropped.assets, "skipped") ===
        ["clash", "memo", "person"].map((page) => `page:${name}-${page}`).join(),
    `drop result: ${JSON.stringify(dropped.assets)}`,
  );
  // The release came from the package, not from a detach: the lead does not become the owner.
  for (const id of [boardId, starId]) {
    const page = await readPage(api, id);
    expect(
      page.managedBy === undefined && page.agentId === owner,
      `a released page: ${JSON.stringify(page).slice(0, 400)}`,
    );
    const code = await openPage(api, id, admin.token);
    expectLimited(await code.call("GET", "tasks"), "the code of a released page");
    await notOwner(id, "no longer manages it");
  }

  // ---------------------------------------------------------------- a released page comes back
  const activate = (version: number) =>
    api("POST", `/api/extensions/${extensionId}/activate-version`, { body: { version } });
  expectStatus(await activate(2), [200], "roll back to the version with the pages");
  expect(
    JSON.stringify((await readPage(api, boardId)).managedBy) === managedBy &&
      JSON.stringify((await readPage(api, starId)).managedBy) === managedBy,
    "the rollback manages the released pages again",
  );
  const back = await session.call("GET", "kv/note");
  expect(asRecord(back.json).value === "kept", "the rollback kept the stored values of the page");
  expectStatus(await activate(3), [200], "drop the pages again");
  expectStatus(
    await api("PUT", `/api/pages/${boardId}`, { body: { title: "Mine now" } }),
    [200],
    "a released page is editable",
  );
  const blocked = await activate(2);
  expectStatus(blocked, [400], "a rollback over an edited page");
  expect(
    blocked.text.includes(`delete page ${boardId} first`) &&
      (await readPage(api, boardId)).title === "Mine now",
    `edited page conflict: ${blocked.text.slice(0, 400)}`,
  );

  // ---------------------------------------------------------------- uninstall
  const logoId = pageId("logo");
  expectStatus(await api("POST", `/api/extensions/${extensionId}/disable`), [200], "disable");
  const removed = await api("DELETE", `/api/extensions/${extensionId}`);
  expectStatus(removed, [200], "uninstall");
  expect(
    names(asRecord(removed.json).assets, "deleted") === `page:${name}-logo` &&
      names(asRecord(removed.json).assets, "detached") ===
        ["clash", "memo", "person"].map((page) => `page:${name}-${page}`).join(),
    `uninstall result: ${removed.text.slice(0, 400)}`,
  );
  expectStatus(await api("GET", `/api/pages/${logoId}`), [404], "the unused page is deleted");
  expectStatus(await api("GET", `/api/pages/${memoId}`), [200], "the detached page stays");

  // The page name also starts with the name of this other extension, and its content is the same.
  const other = await install(
    api,
    bundle("e2e-pages", "1.0.0", { [`${mark}-star.html`]: v1["star.html"] }),
    "another extension ships the page that the first one left",
    400,
  );
  expect(
    JSON.stringify(other).includes(`delete page ${starId} first`),
    `the page of another extension: ${JSON.stringify(other).slice(0, 400)}`,
  );

  // A reinstall takes back the unedited page that the first installation left.
  const again = await install(
    api,
    bundle(name, "1.0.0", { "star.html": v1["star.html"] }),
    "install the extension again",
  );
  const newId = asString(asRecord(again.extension).id, "new extension id");
  const star = await readPage(api, starId);
  expect(
    newId !== extensionId &&
      asRecord(star.managedBy).extensionId === newId &&
      star.agentId === owner,
    `the page of the second installation: ${JSON.stringify(star).slice(0, 400)}`,
  );
}

async function legacyPage(
  sut: FixtureSut,
  legacy: { id: string; name: string; body: Json },
  admin: { token: string },
) {
  const { api, db } = sut;
  const record = await api("GET", `/api/extensions/${legacy.id}`);
  expectStatus(record, [200], "read the legacy installation");
  expect(
    asRecord(asRecord(record.json).extension).identityMode === "legacy",
    `the fixture installation is not legacy: ${record.text.slice(0, 300)}`,
  );
  const installed = await install(api, legacy.body, "install the assets of the legacy package");
  expect(
    names(installed.assets, "created") === `page:${legacy.name}-board`,
    `legacy install result: ${JSON.stringify(installed.assets)}`,
  );
  const id = asString(
    db.get<{ id: string }>(sql`SELECT id FROM pages WHERE slug = ${`${legacy.name}-board`}`)?.id,
    "legacy page id",
  );
  const session = await openPage(api, id, admin.token);
  expectStatus(await session.call("PUT", "kv/note", { value: "kept" }), [200], "legacy page KV");
  expectLimited(await session.call("GET", "tasks"), "the code of a legacy page");
  expectStatus(await api("POST", `/api/extensions/${legacy.id}/disable`), [200], "disable legacy");
  const removed = await api("DELETE", `/api/extensions/${legacy.id}`);
  expectStatus(removed, [200], "uninstall the legacy installation");
  const page = await readPage(api, id);
  expect(
    names(asRecord(removed.json).assets, "detached") === `page:${legacy.name}-board` &&
      page.agentId === `extension:name:${legacy.name}`,
    `the kept legacy page: ${JSON.stringify(page).slice(0, 400)}`,
  );
  expectLimited(await session.call("GET", "tasks"), "the code of a kept legacy page");
}

export const extensionPages: Scenario = {
  name: "extension-pages",
  order: 669.2,
  async run(ctx) {
    const mark = ctx.nonce.toLowerCase().replace(/[^a-z0-9]/g, "");
    const legacyName = `e2e-pageslegacy-${mark}`;
    const legacyBundle = bundle(legacyName, "1.0.0", { "board.html": html("legacy") });
    const legacy = { id: `pages-legacy-${mark}`, name: legacyName, body: legacyBundle };
    const fixture = await legacyExtensionsFixture(`extension-pages-${mark}`, [
      { id: legacy.id, name: legacyName, ...legacyBundle, enabled: true },
    ]);
    const sut = await ctx.startFixtureSut(fixture, { EXTENSION_ALLOW_INLINE_INSTALL: "true" });
    try {
      const admin = await adminToken(sut.api, `Pages admin ${mark}`);
      await legacyPage(sut, legacy, admin);
      await run(sut, mark, admin);
      ctx.log("extension-pages: pages install, lock, upgrade, detach, release and uninstall");
    } finally {
      await sut.stop();
    }
  },
};
