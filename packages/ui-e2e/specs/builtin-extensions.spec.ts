import type { Locator, Page } from "@playwright/test";
import { expect, test } from "../fixtures";
import { deleteUser } from "../fixtures/delete-user";

const BUILTINS = [
  "swarm-core",
  "swarm-dev-workflow",
  "swarm-dreaming",
  "swarm-reports",
  "swarm-github",
  "swarm-integrations",
] as const;

type Kind = "script" | "skill" | "workflow" | "schedule";
type Ref = { extensionId: string; extensionName: string };
type Ext = {
  id: string;
  name: string;
  source?: string;
  required?: boolean;
  agentId: string | null;
};
type Replaced = Ref & {
  kind: Kind;
  assetId: string;
  name: string;
  version: number;
  differingFields: string[];
  reviewRevision: string;
};
type Owned = { id: string; name: string; managedBy?: Ref | null };
type Schedule = {
  enabled: boolean;
  cronExpression?: string;
  timezone?: string;
  params?: Record<string, unknown>;
  taskTemplate?: string;
  managedBy?: Ref | null;
  replaces?: Ref | null;
};

/** The restore warning for a schedule or workflow copy that the operator key makes. */
const NO_CREATOR =
  "The operator key gives the copy no creator, so each run of the copy pauses. To run it, open the copy with your own token and select Fork.";

/** The steps after a refused manual run (`CALLER_REVIEW_ACTION`, src/http/schedules.ts). */
const RUN_REFUSAL_STEPS =
  "No run started. To run this content, fork the schedule with your own user token or as the Lead. The fork starts disabled and has you as its creator. Review the fork, then enable it and run it.";

const repHref = (extId: string, id: string) => `/settings/extensions/${extId}#replacement-${id}`;
const restoreUrl = (extId: string, kind: Kind, id: string) =>
  `/api/extensions/${extId}/assets/${kind}/${id}/restore`;
const btn = (s: Locator | Page, name: string | RegExp) =>
  s.getByRole("button", { name, exact: typeof name === "string" });
const link = (s: Locator | Page, name: string) => s.getByRole("link", { name, exact: true });
const sheetOf = (p: Page, name: string) => p.getByRole("dialog", { name: new RegExp(name) });
const card = (page: Page, title: string, scope: Locator | Page = page) =>
  scope.locator('[data-slot="card"]').filter({
    has: page.locator('[data-slot="card-title"]').getByText(title, { exact: true }),
  });

async function openAs(
  session: { open(): Promise<Page> },
  path: string,
  allow409?: string,
  setup?: (page: Page) => Promise<void>,
) {
  const tab = await session.open();
  const bad: string[] = [];
  tab.on("pageerror", (err) => bad.push(`pageerror:${err.message}`));
  tab.on("console", (m) => {
    if (
      m.type() === "error" &&
      !(allow409 && m.text().includes("409") && m.location().url.includes(allow409))
    )
      bad.push(`console:${m.text()}`);
  });
  tab.on("response", (r) => {
    const { pathname } = new URL(r.url());
    if (
      pathname.startsWith("/api") &&
      r.status() >= 400 &&
      !(r.status() === 409 && pathname === allow409)
    )
      bad.push(`${r.status()} ${pathname}`);
  });
  if (setup) await setup(tab);
  const ready = tab.waitForResponse((r) => new URL(r.url()).pathname === "/api/whoami" && r.ok());
  await tab.goto(path);
  await ready;
  return { tab, assertClean: () => expect(bad).toEqual([]) };
}

async function getBuiltins(api: { get<T>(path: string): Promise<T> }) {
  const list = (await api.get<{ extensions: Ext[] }>("/api/extensions")).extensions.filter(
    (e) => e.source === "builtin",
  );
  expect(list.map((e) => e.name).sort()).toEqual([...BUILTINS].sort());
  return (name: (typeof BUILTINS)[number]) => {
    const ext = list.find((item) => item.name === name)!;
    expect(ext).toMatchObject({ agentId: null, required: name === "swarm-core" });
    return ext;
  };
}

async function getReplaced(api: { get<T>(path: string): Promise<T> }, kind: Kind, name: string) {
  const { assets } = await api.get<{ assets: Replaced[] }>("/api/extensions/replaced-assets");
  const item = assets.find((a) => a.kind === kind && a.name === name);
  expect(item, `Missing replaced ${kind} ${name}`).toBeDefined();
  return item!;
}

async function checkSheet(tab: Page, name: string, required: boolean) {
  await btn(card(tab, name), "Details").click();
  const sheet = sheetOf(tab, name);
  const versions = card(tab, "Versions", sheet);
  await expect(sheet.getByTestId("extension-active-assets")).toBeVisible();
  await expect(versions.getByText("active", { exact: true })).toBeVisible();
  await expect(sheet.getByText("Built-in", { exact: true }).first()).toBeVisible();
  await expect(sheet.getByText("Required", { exact: true })).toHaveCount(required ? 1 : 0);
  await expect(btn(sheet, /^(Delete|Uninstall)/i)).toHaveCount(0);
  await expect(btn(versions, "Activate")).toHaveCount(0);
  await (required
    ? expect(btn(sheet, "Disable")).toHaveCount(0)
    : expect(btn(sheet, "Disable")).toBeVisible());
  await tab.keyboard.press("Escape");
  await expect(sheet).toBeHidden();
}

async function checkNotice(tab: Page, path: string, ext: Ext, id: string) {
  await tab.goto(path);
  const notice = tab.getByTestId("replaced-notice");
  await expect(notice).toContainText("The extension does not update your copy.");
  const anchor = link(notice, ext.name);
  await expect(anchor).toHaveAttribute("href", repHref(ext.id, id));
  await expect(tab.getByTestId("managed-by-badge")).toHaveCount(0);
  await expect(tab.getByTestId("managed-notice")).toHaveCount(0);
  return anchor;
}

async function submitRestore(tab: Page, dialog: Locator, path: string) {
  const done = tab.waitForResponse(
    (r) => new URL(r.url()).pathname === path && r.request().method() === "POST",
  );
  await btn(dialog, "Restore extension version").click();
  return done;
}

function stripNewExtensionFields(extension: Record<string, unknown>) {
  const { source: _s, required: _r, createdBy: _c, ...old } = extension;
  return old;
}

async function checkOlderApi(
  session: {
    api: {
      post<T>(path: string, body: unknown): Promise<T>;
      delete<T>(path: string): Promise<T>;
    };
    open(): Promise<Page>;
  },
  extId: string,
  entry: Replaced,
) {
  const { extension: ordinary } = await session.api.post<{ extension: { id: string } }>(
    "/api/extensions/install",
    { template: "task-digest" },
  );
  const ordinaryPath = `/api/extensions/${ordinary.id}`;
  const calls: string[] = [];
  const simulated = new Set<string>();
  let tab: Page | undefined;
  let assertClean: (() => void) | undefined;
  try {
    const view = await openAs(session, `/settings/extensions/${extId}`, undefined, async (p) => {
      await p.route("**/api/stats", async (route) => {
        const res = await route.fetch();
        await route.fulfill({ response: res, json: { ...(await res.json()), devMode: false } });
      });
      await p.route("**/health", (route) =>
        route.fulfill({ json: { status: "ok", version: "2.19.6" } }),
      );
      await p.route(
        (url) => url.pathname === "/api/extensions",
        async (route) => {
          if (route.request().method() !== "GET") return route.continue();
          const res = await route.fetch();
          const body = (await res.json()) as { extensions: Record<string, unknown>[] };
          simulated.add("list");
          await route.fulfill({
            response: res,
            json: { extensions: body.extensions.map(stripNewExtensionFields) },
          });
        },
      );
      await p.route(
        (url) => url.pathname === "/api/extensions/catalog",
        async (route) => {
          if (route.request().method() !== "GET") return route.continue();
          const res = await route.fetch();
          const body = (await res.json()) as { extensions: Record<string, unknown>[] };
          simulated.add("catalog");
          await route.fulfill({
            response: res,
            json: {
              extensions: body.extensions.map(({ hasHooks: _h, operations: _o, ...item }) => item),
            },
          });
        },
      );
      await p.route(
        (url) => url.pathname === ordinaryPath,
        async (route) => {
          if (route.request().method() !== "GET") return route.continue();
          const res = await route.fetch();
          const body = (await res.json()) as {
            extension: Record<string, unknown>;
            manifest: unknown;
            files: unknown;
          };
          simulated.add("detail");
          await route.fulfill({
            response: res,
            json: {
              extension: stripNewExtensionFields(body.extension),
              manifest: body.manifest,
              files: body.files,
            },
          });
        },
      );
      await p.route(
        (url) => url.pathname === `${ordinaryPath}/versions`,
        async (route) => {
          if (route.request().method() !== "GET") return route.continue();
          const res = await route.fetch();
          const body = (await res.json()) as { versions: Record<string, unknown>[] };
          simulated.add("versions");
          await route.fulfill({
            response: res,
            json: {
              versions: body.versions.map(({ operations: _o, ...version }) => version),
            },
          });
        },
      );
      p.on("request", (req) => {
        const { pathname } = new URL(req.url());
        if (
          pathname.startsWith("/api/extensions/replaced-assets") ||
          pathname.startsWith("/api/agent-profiles")
        )
          calls.push(req.url());
      });
    });
    tab = view.tab;
    assertClean = view.assertClean;

    const sheet = sheetOf(tab, "swarm-github");
    await expect(card(tab, "Bundle", sheet)).toBeVisible();
    await expect(sheet.getByTestId("extension-replacements")).toHaveCount(0);
    await expect(btn(sheet, "Restore")).toHaveCount(0);
    await tab.goto(`/workflows/${entry.assetId}`);
    await expect(tab.getByRole("heading", { name: entry.name, exact: true })).toBeVisible();
    await expect(tab.getByTestId("replaced-notice")).toHaveCount(0);

    // v2.19.6 list, details and versions omit newer package/operation fields on an ordinary extension.
    await tab.goto("/settings/extensions");
    await expect(card(tab, "task-digest")).toBeVisible();
    await expect(tab.getByTestId("extension-builtin-badge")).toHaveCount(0);
    await expect(tab.getByTestId("extension-required-badge")).toHaveCount(0);
    await btn(card(tab, "task-digest"), "Details").click();
    const ordSheet = sheetOf(tab, "task-digest");
    await expect(card(tab, "Bundle", ordSheet)).toContainText("hooks.ts");
    await expect(card(tab, "Assets", ordSheet)).toContainText("task-digest-collect");
    await expect(card(tab, "Assets", ordSheet)).toContainText("task-digest-daily");
    await expect(ordSheet.getByTestId("extension-active-assets")).toHaveCount(0);
    await expect(
      card(tab, "Versions", ordSheet).getByText("active", { exact: true }),
    ).toBeVisible();
    await btn(ordSheet, "Delete extension").click();
    const delDialog = tab.getByRole("alertdialog", { name: "Delete task-digest?" });
    await expect(delDialog).toBeVisible();
    await expect(delDialog.getByTestId("extension-dependent-copies")).toHaveCount(0);
    await btn(delDialog, "Cancel").click();
    await expect(delDialog).toBeHidden();
    await tab.keyboard.press("Escape");
    await expect(ordSheet).toBeHidden();

    // v2.19.6 catalog omits hasHooks and operations.
    await tab.goto("/settings/extensions/new");
    await expect(card(tab, "notify-on-complete")).toContainText("hooks only");
    await btn(card(tab, "task-digest"), "Details").click();
    const catSheet = sheetOf(tab, "task-digest");
    await expect(card(tab, "Manifest", catSheet)).toBeVisible();
    await expect(card(tab, "README", catSheet)).toBeVisible();

    expect([...simulated].sort()).toEqual(["catalog", "detail", "list", "versions"]);
    expect(calls).toEqual([]);
  } finally {
    if (tab) {
      await tab.unrouteAll({ behavior: "ignoreErrors" });
      await tab.close();
    }
    await session.api.delete(ordinaryPath).catch(() => undefined);
  }
  assertClean?.();
}

/**
 * v2.19.6 has no built-in extensions and no fork routes. A signed-in admin gets
 * the replacement notice and the header Fork of an independent copy only from
 * v2.19.7. Dev mode stays off. The supported pass runs first. Its persisted
 * cache then shows both on the first render of the v2.19.6 pass, so only the
 * version can remove them.
 */
async function checkVersionBoundary(
  session: { api: { get<T>(path: string): Promise<T> }; open(): Promise<Page> },
  copies: Replaced[],
) {
  const { grants } = await session.api.get<{ grants?: { roles: string[] } }>("/api/whoami");
  expect(grants?.roles).toContain("admin");
  let version = "2.19.7";
  const { tab, assertClean } = await openAs(
    session,
    "/settings/extensions",
    undefined,
    async (p) => {
      await p.route("**/api/stats", async (route) => {
        const res = await route.fetch();
        await route.fulfill({ response: res, json: { ...(await res.json()), devMode: false } });
      });
      await p.route("**/health", (route) => route.fulfill({ json: { status: "ok", version } }));
    },
  );
  try {
    for (const supported of [true, false]) {
      version = supported ? "2.19.7" : "2.19.6";
      for (const copy of copies) {
        const health = tab.waitForResponse(
          (r) => new URL(r.url()).pathname === "/health" && r.ok(),
        );
        await tab.goto(`/${copy.kind}s/${copy.assetId}`);
        expect(await (await health).json()).toMatchObject({ version });
        await expect(
          tab.getByRole("heading", { level: 1, name: copy.name, exact: true }),
        ).toBeVisible();
        for (const control of [tab.getByTestId("replaced-notice"), btn(tab, "Fork")]) {
          if (supported) await expect(control).toBeVisible();
          else await expect(control).toHaveCount(0);
        }
      }
    }
  } finally {
    await tab.unrouteAll({ behavior: "ignoreErrors" });
    await tab.close();
  }
  assertClean();
}

test.use({ seededUpgrade: "builtin-extensions" });

test.describe("built-in extensions @local", () => {
  test.describe.configure({ mode: "serial" });

  test("marks built-ins, restores an edited schedule and rejects a stale revision", async ({
    api,
    asUser,
    seed,
    clean,
  }) => {
    test.skip(!seed, "remote run without seed");
    const builtin = await getBuiltins(api);
    const [core, github, reports] = [
      builtin("swarm-core"),
      builtin("swarm-github"),
      builtin("swarm-reports"),
    ];
    const { skills } = await api.get<{
      skills: { id: string; name: string; ownerAgentId: string | null }[];
    }>("/api/skills?scope=swarm");
    const managedSkill = skills.find((s) => s.name === "work-on-task" && s.ownerAgentId === null)!;
    const ref = await getReplaced(api, "schedule", "daily-compounding-reflection");
    const { files } = await api.get<{ files: Record<string, string> }>(
      `/api/extensions/${reports.id}`,
    );
    const installedPrompt = files[`schedules/${ref.name}.md`];
    expect(installedPrompt).toBeTruthy();
    const blk = await getReplaced(api, "schedule", "daily-blocker-digest");
    const [id, blkId] = [ref.assetId, blk.assetId];
    const blocker = await api.get<Schedule>(`/api/schedules/${blkId}`);
    const kept = {
      enabled: true,
      cronExpression: "23 8 * * *",
      timezone: "UTC",
      params: { fixture: "configured-and-edited" },
    };
    const before = await api.get<Schedule>(`/api/schedules/${id}`);
    expect(before).toMatchObject({
      ...kept,
      managedBy: null,
      replaces: { extensionId: reports.id },
    });
    const prompt = before.taskTemplate!;
    const countSchedules = async () =>
      (await api.get<{ schedules: unknown[] }>("/api/schedules")).schedules.length;
    const stalePath = restoreUrl(reports.id, "schedule", blkId);

    const { tab, assertClean } = await openAs(
      await asUser(seed!.user.id),
      "/settings/extensions",
      stalePath,
    );
    let copyId: string | undefined;
    try {
      const grid = tab
        .locator('[data-slot="card"]')
        .filter({ has: tab.locator("[data-extension-details]") });
      await expect(grid.getByTestId("extension-builtin-badge")).toHaveCount(BUILTINS.length);
      await expect(grid.getByTestId("extension-required-badge")).toHaveCount(1);
      for (const name of BUILTINS)
        await expect(card(tab, name).getByText("Built-in", { exact: true })).toBeVisible();
      await expect(card(tab, "swarm-core").getByText("Required", { exact: true })).toBeVisible();
      await checkSheet(tab, "swarm-core", true);
      await checkSheet(tab, "swarm-dreaming", false);

      await tab.goto("/settings/extensions/new");
      await expect(tab.locator("[data-catalog-details]").first()).toBeVisible();
      for (const name of BUILTINS) await expect(card(tab, name)).toHaveCount(0);

      await tab.goto(`/skills/${managedSkill.id}`);
      const badge = tab.getByTestId("managed-by-badge");
      await expect(badge).toHaveText("swarm-core");
      await expect(badge).toHaveAttribute("href", `/settings/extensions/${core.id}`);
      await expect(tab.getByTestId("managed-notice")).toContainText("swarm-core");
      await expect(btn(tab, "Delete")).toHaveCount(0);

      for (const [kind, name, ext] of [
        ["workflow", "autopilot", github],
        ["skill", "taste-minimalist-skill", core],
        ["script", "text-diff", core],
      ] as const) {
        const item = await getReplaced(api, kind, name);
        await checkNotice(tab, `/${kind}s/${item.assetId}`, ext, item.assetId);
      }
      await (await checkNotice(tab, `/schedules/${id}`, reports, id)).click();
      await expect(tab).toHaveURL(new RegExp(`${repHref(reports.id, id)}$`));

      const sheet = sheetOf(tab, "swarm-reports");
      const list = sheet.getByTestId("extension-replacements");
      const row = list.locator(`#replacement-${id}`);
      await expect(list).toContainText("Replaced by your copy");
      await expect(link(row, ref.name)).toHaveAttribute("href", `/schedules/${id}`);
      await expect(row).toContainText("Your copy changes the task prompt.");
      await expect(row).toBeFocused();

      await btn(row, "Restore").click();
      const dialog = tab.getByRole("alertdialog", { name: `Restore ${ref.name}?` });
      await expect(dialog).toContainText("separate recovery copy");
      await expect(dialog).toContainText("The copy starts disabled.");
      // A person's token makes that person the creator, so the operator-key warning stays out.
      await expect(dialog).not.toContainText(NO_CREATOR);
      const res = await submitRestore(tab, dialog, restoreUrl(reports.id, "schedule", id));
      expect(res.status()).toBe(200);
      expect(res.request().postDataJSON()).toEqual({ reviewRevision: ref.reviewRevision });
      const body = (await res.json()) as {
        recoveryCopyId: string;
        asset: { id: string; managedBy: Ref };
      };
      copyId = body.recoveryCopyId;
      expect(body.asset).toMatchObject({ id, managedBy: { extensionId: reports.id } });

      await expect(row).toHaveCount(0);
      await expect(link(sheet.getByTestId("extension-active-assets"), ref.name)).toBeVisible();
      const recLink = link(sheet, "Open recovery copy");
      await expect(recLink).toHaveAttribute("href", `/schedules/${copyId}`);
      await expect(recLink).toBeFocused();
      await recLink.click();
      await expect(tab).toHaveURL(new RegExp(`/schedules/${copyId}$`));
      expect(await api.get<Schedule>(`/api/schedules/${copyId}`)).toMatchObject({
        enabled: false,
        managedBy: null,
        replaces: null,
        taskTemplate: prompt,
      });
      await expect(tab.getByRole("switch", { name: "Enable schedule" })).not.toBeChecked();
      await expect(tab.getByText(prompt)).toBeVisible();
      await expect(btn(tab, "Delete")).toBeVisible();

      await tab.goto(`/schedules/${id}`);
      await tab.reload();
      const restored = await api.get<Schedule>(`/api/schedules/${id}`);
      expect(restored).toMatchObject({
        ...kept,
        replaces: null,
        managedBy: { extensionId: reports.id },
      });
      expect(installedPrompt).not.toBe(prompt);
      expect(restored.taskTemplate).toBe(installedPrompt);
      await expect(tab.getByTestId("managed-by-badge")).toHaveText("swarm-reports");
      await expect(tab.getByTestId("replaced-notice")).toHaveCount(0);
      await expect(btn(tab, "Delete")).toHaveCount(0);
      await expect(tab.getByRole("switch", { name: "Disable schedule" })).toBeChecked();
      await expect(tab.getByText("23 8 * * *", { exact: true })).toBeVisible();
      await expect(tab.getByText(/configured-and-edited/)).toBeVisible();
      await expect(tab.getByText(prompt)).toHaveCount(0);

      await btn(tab, "Edit").click();
      const edit = tab.getByRole("dialog", { name: "Edit Schedule" });
      const tpl = edit.getByTestId("managed-schedule-target").getByLabel("Task Template");
      await expect(tpl).toHaveValue(restored.taskTemplate!);
      await expect(tpl).not.toBeEditable();
      await expect(edit.getByLabel(/Cron Expression/)).toHaveValue("23 8 * * *");
      await expect(edit.getByLabel(/Cron Expression/)).toBeEditable();
      await btn(edit, "Cancel").click();

      const countBefore = await countSchedules();
      await tab.goto(repHref(reports.id, blkId));
      await btn(sheet.locator(`#replacement-${blkId}`), "Restore").click();
      const staleDlg = tab.getByRole("alertdialog", { name: `Restore ${blk.name}?` });
      await expect(staleDlg).toBeVisible();
      const edited = `Intervening edit ${Date.now()}. Preserve this text.`;
      await api.patch(`/api/schedules/${blkId}`, { taskTemplate: edited });
      expect((await getReplaced(api, "schedule", blk.name)).reviewRevision).not.toBe(
        blk.reviewRevision,
      );

      const staleRes = await submitRestore(tab, staleDlg, stalePath);
      expect(staleRes.status()).toBe(409);
      expect(staleRes.request().postDataJSON()).toEqual({ reviewRevision: blk.reviewRevision });
      await expect(staleDlg.getByRole("alert")).toContainText("Nothing was restored.");
      await btn(staleDlg, "Review current changes").click();
      await expect(staleDlg.getByRole("alert")).toHaveCount(0);
      await expect(btn(staleDlg, "Restore extension version")).toBeEnabled();
      await btn(staleDlg, "Cancel").click();
      await expect(btn(sheet.locator(`#replacement-${blkId}`), "Restore")).toBeFocused();
      await expect(tab.getByTestId("extension-recovery-copy-link")).toHaveCount(0);
      expect(await countSchedules()).toBe(countBefore);
      expect(await api.get<Schedule>(`/api/schedules/${blkId}`)).toMatchObject({
        taskTemplate: edited,
        managedBy: null,
        replaces: { extensionId: reports.id },
      });
      await tab.goto(`/schedules/${blkId}`);
      await tab.reload();
      await expect(tab.getByText(edited)).toBeVisible();
      await expect(tab.getByTestId("replaced-notice")).toBeVisible();
    } finally {
      await tab.close();
      await api.patch(`/api/schedules/${blkId}`, { taskTemplate: blocker.taskTemplate });
      if (copyId) await api.delete(`/api/schedules/${copyId}`).catch(() => undefined);
    }
    assertClean();
    await clean.assertClean();
  });

  test("hides Restore from a real non-admin user and gates replacements on older APIs", async ({
    api,
    asUser,
    seed,
    swarm,
    request,
    clean,
  }) => {
    test.skip(!seed, "remote run without seed");
    const github = (await getBuiltins(api))("swarm-github");
    const entry = await getReplaced(api, "workflow", "autopilot");
    const nonce = Date.now();
    const roleName = `e2e-ext-viewer-${nonce}`;
    const views: Awaited<ReturnType<typeof openAs>>[] = [];
    let roleId: string | undefined;
    let userId: string | undefined;
    try {
      const role = await api.post<{ id: string }>("/api/rbac/roles", {
        name: roleName,
        areas: { configuration: "view", automations: "view", skills: "view", scripts: "view" },
        sections: ["extensions", "schedules", "workflows", "skills", "scripts"],
      });
      roleId = role.id;
      const { user } = await api.post<{ user: { id: string } }>("/api/users", {
        name: `Extensions viewer ${nonce}`,
        email: `e2e-ext-viewer-${nonce}@example.com`,
        status: "active",
      });
      userId = user.id;
      await api.put(`/api/users/${userId}/roles`, { roles: [roleName] });

      const viewer = await asUser(userId);
      const viewerView = await openAs(viewer, repHref(github.id, entry.assetId));
      views.push(viewerView);
      await expect(viewerView.tab).toHaveURL(new RegExp(`/settings/extensions/${github.id}`));
      const vSheet = sheetOf(viewerView.tab, "swarm-github");
      const vCard = vSheet.getByTestId("extension-replacements");
      await expect(vCard.locator(`#replacement-${entry.assetId}`)).toBeVisible();
      await expect(vCard).toContainText("An admin can restore the extension version.");
      await expect(btn(vSheet, "Restore")).toHaveCount(0);
      await expect(btn(vSheet, "Disable")).toHaveCount(0);
      await expect(btn(vSheet, "Save settings")).toHaveCount(0);
      await expect(vSheet.getByLabel("Priority", { exact: true })).not.toBeEditable();
      await expect(
        viewer.api.post(restoreUrl(github.id, "workflow", entry.assetId), {
          reviewRevision: entry.reviewRevision,
        }),
      ).rejects.toThrow("failed: 403");

      await viewerView.tab.goto("/settings/extensions");
      await expect(viewerView.tab.getByTestId("extension-builtin-badge")).toHaveCount(6);
      await expect(btn(viewerView.tab, "Install extension")).toHaveCount(0);
      await viewerView.tab.goto("/settings/extensions/new");
      await expect(btn(viewerView.tab, "Details").first()).toBeVisible();
      await expect(btn(viewerView.tab, "Install")).toHaveCount(0);
      await expect(btn(viewerView.tab, "Reinstall / update")).toHaveCount(0);

      const admin = await asUser(seed!.user.id);
      const adminView = await openAs(admin, repHref(github.id, entry.assetId));
      views.push(adminView);
      const adminRow = sheetOf(adminView.tab, "swarm-github").locator(
        `#replacement-${entry.assetId}`,
      );
      await expect(btn(adminRow, "Restore")).toBeVisible();
      await checkVersionBoundary(admin, [
        entry,
        await getReplaced(api, "schedule", "daily-blocker-digest"),
      ]);
      await checkOlderApi(admin, github.id, entry);
    } finally {
      for (const view of views) await view.tab.close();
      if (userId) {
        await api.put(`/api/users/${userId}/roles`, { roles: ["viewer"] }).catch(() => undefined);
        await deleteUser(request, swarm, seed!.agents.lead, userId);
      }
      if (roleId) await api.delete(`/api/rbac/roles/${roleId}`).catch(() => undefined);
    }
    for (const view of views) view.assertClean();
    await clean.assertClean();
  });

  test("explains a copy with no changed field and says why an admin cannot enable a Lead fork", async ({
    api,
    asUser,
    seed,
    swarm,
    clean,
  }) => {
    test.skip(!seed, "remote run without seed");
    const core = (await getBuiltins(api))("swarm-core");
    const plain = await getReplaced(api, "script", "fetch-readable");
    expect(plain.differingFields).toEqual([]);
    const asLead = async (method: "POST" | "PUT" | "DELETE", path: string, body?: unknown) => {
      const res = await fetch(`${swarm.apiUrl}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${swarm.apiKey}`,
          "X-Agent-ID": seed!.agents.lead,
          "Content-Type": "application/json",
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const text = await res.text();
      expect(res.ok, `${method} ${path} as the Lead failed: ${res.status} ${text}`).toBe(true);
      return (text ? JSON.parse(text) : {}) as { id: string };
    };
    const workflows = await api.get<Owned[]>("/api/workflows");
    const { schedules } = await api.get<{ schedules: Owned[] }>("/api/schedules");
    const managedWorkflow =
      workflows.find((w) => w.managedBy && w.name === "dreaming") ??
      workflows.find((w) => w.managedBy);
    const managedSchedule = schedules.find((s) => s.managedBy);
    expect(managedWorkflow && managedSchedule, "No managed workflow or schedule").toBeTruthy();
    const nonce = Date.now();
    const forks: { kind: "workflow" | "schedule"; id: string }[] = [];
    const expectedRefusals: unknown[] = [];
    const admin = await asUser(seed!.user.id);
    const tab = await admin.open();
    const pageErrors: string[] = [];
    const refusals: string[] = [];
    tab.on("pageerror", (err) => pageErrors.push(err.message));
    tab.on("response", (r) => {
      const { pathname } = new URL(r.url());
      if (pathname.startsWith("/api") && r.status() >= 400)
        refusals.push(`${r.status()} ${r.request().method()} ${pathname}`);
    });
    try {
      // A copy whose compared fields all equal the extension version is not proof of a user edit.
      await tab.goto(repHref(core.id, plain.assetId));
      const sheet = sheetOf(tab, "swarm-core");
      const list = sheet.getByTestId("extension-replacements");
      await expect(list).toContainText("Extension updates leave these copies unchanged.");
      await expect(list).not.toContainText("You control");
      const row = list.locator(`#replacement-${plain.assetId}`);
      await expect(row).toContainText("Each compared field equals the extension version.");
      await btn(row, "Restore").click();
      const dialog = tab.getByRole("alertdialog", { name: `Restore ${plain.name}?` });
      await expect(dialog).toContainText(
        `No compared field changes. Each one already equals swarm-core v${plain.version}.`,
      );
      await btn(dialog, "Cancel").click();
      await expect(dialog).toBeHidden();

      // Only the creator of a schedule or workflow fork can enable or trigger it,
      // so both list switches, detail switches, and workflow Trigger must say why.
      for (const [kind, source, name] of [
        ["workflow", managedWorkflow!, "Enable workflow"],
        ["schedule", managedSchedule!, "Enable schedule"],
      ] as const) {
        const forkName = `${source.name}-lead-${nonce}`;
        const fork = await asLead("POST", `/api/assets/${kind}/${source.id}/fork`, {
          name: forkName,
        });
        forks.push({ kind, id: fork.id });
        const toggleRefusal = expect.stringMatching(
          new RegExp(`^403 (PUT|PATCH) /api/${kind}s/${fork.id}$`),
        );

        await tab.goto(`/${kind}s?search=${encodeURIComponent(forkName)}`);
        const listToggle = tab.getByRole("row").filter({ hasText: forkName }).getByRole("switch");
        await expect(listToggle).toBeVisible();
        await expect(listToggle).not.toBeChecked();
        const listRefused = tab.waitForResponse(
          (r) =>
            new URL(r.url()).pathname === `/api/${kind}s/${fork.id}` &&
            r.request().method() !== "GET",
        );
        await listToggle.click();
        expect((await listRefused).status()).toBe(403);
        await expect(tab.getByText(/Only the authenticated creator can change/)).toBeVisible();
        await expect(listToggle).not.toBeChecked();
        expectedRefusals.push(toggleRefusal);

        await tab.goto(`/${kind}s/${fork.id}`);
        const toggle = tab.getByRole("switch", { name }).filter({ visible: true });
        await expect(toggle).not.toBeChecked();
        const refused = tab.waitForResponse(
          (r) =>
            new URL(r.url()).pathname === `/api/${kind}s/${fork.id}` &&
            r.request().method() !== "GET",
        );
        await toggle.click();
        expect((await refused).status()).toBe(403);
        await expect(tab.getByText(/Only the authenticated creator can change/)).toBeVisible();
        await expect(toggle).not.toBeChecked();
        // The admin cannot change this copy, so the page offers the admin's own fork.
        await expect(btn(tab, "Fork")).toBeVisible();
        expectedRefusals.push(toggleRefusal);

        if (kind === "workflow") {
          await asLead("PUT", `/api/workflows/${fork.id}`, { enabled: true });
          for (const viewport of [
            { width: 1440, height: 900 },
            { width: 390, height: 844 },
          ] as const) {
            await tab.setViewportSize(viewport);
            await tab.goto(`/workflows/${fork.id}`);
            const trigger = tab.getByTestId("top-bar-trigger-button");
            await expect(trigger).toBeEnabled();
            const triggerRefused = tab.waitForResponse(
              (r) =>
                new URL(r.url()).pathname === `/api/workflows/${fork.id}/trigger` &&
                r.request().method() === "POST",
            );
            await trigger.click();
            expect((await triggerRefused).status()).toBe(403);
            await expect(
              tab.getByText(
                "Only the authenticated creator can change or manually execute this fork. Create your own fork to use another caller.",
              ),
            ).toBeVisible();
            expectedRefusals.push(`403 POST /api/workflows/${fork.id}/trigger`);
          }
          await tab.setViewportSize({ width: 1440, height: 900 });
          const runs = await api.get<{ page: { total: number } }>(`/api/workflows/${fork.id}/runs`);
          expect(runs.page.total).toBe(0);
        }
      }
      expect(refusals).toEqual(expectedRefusals);
      expect(pageErrors).toEqual([]);
    } finally {
      await tab.close();
      for (const { kind, id } of forks)
        await asLead("DELETE", `/api/${kind}s/${id}`).catch(() => undefined);
    }
    await clean.assertClean();
  });

  test("warns that an operator-key copy has no creator and lets an admin fork it from its page", async ({
    api,
    page,
    asUser,
    seed,
    clean,
  }) => {
    test.skip(!seed, "remote run without seed");
    const builtin = await getBuiltins(api);
    const nonce = Date.now();
    const copies: { kind: "workflow" | "schedule"; id: string }[] = [];
    const forks: { kind: "workflow" | "schedule"; id: string }[] = [];
    const admin = await asUser(seed!.user.id);
    const tab = await admin.open();
    const pageErrors: string[] = [];
    const refusals: string[] = [];
    tab.on("pageerror", (err) => pageErrors.push(err.message));
    tab.on("response", (r) => {
      const { pathname } = new URL(r.url());
      if (pathname.startsWith("/api") && r.status() >= 400)
        refusals.push(`${r.status()} ${r.request().method()} ${pathname}`);
    });
    try {
      for (const [kind, name, ext] of [
        ["schedule", "daily-blocker-digest", builtin("swarm-reports")],
        ["workflow", "autopilot", builtin("swarm-github")],
      ] as const) {
        // The default page holds the operator key, so the server gives the copy no creator.
        const item = await getReplaced(api, kind, name);
        await page.goto(repHref(ext.id, item.assetId));
        const sheet = sheetOf(page, ext.name);
        await btn(sheet.locator(`#replacement-${item.assetId}`), "Restore").click();
        const dialog = page.getByRole("alertdialog", { name: `Restore ${name}?` });
        await expect(dialog).toContainText(NO_CREATOR);
        const res = await submitRestore(page, dialog, restoreUrl(ext.id, kind, item.assetId));
        expect(res.status()).toBe(200);
        const copyId = ((await res.json()) as { recoveryCopyId: string }).recoveryCopyId;
        copies.push({ kind, id: copyId });
        await expect(sheet.getByTestId("extension-restored")).toContainText(NO_CREATOR);
        // The operator key cannot fork an automation, so its tab shows no Fork.
        await page.goto(`/${kind}s/${copyId}`);
        await expect(page.getByRole("heading", { name: /-recovery-/ }).first()).toBeVisible();
        await expect(btn(page, "Fork")).toHaveCount(0);

        if (kind === "schedule") {
          // What the warning says: an admin can enable the copy, but each run pauses.
          // The pause is a typed refusal, never an internal error.
          await admin.api.patch(`/api/schedules/${copyId}`, { enabled: true });
          await expect(admin.api.post(`/api/schedules/${copyId}/run`, {})).rejects.toThrow(
            "failed: 403",
          );
          type Run = { lastErrorMessage?: string; lastRunAt?: string; nextRunAt?: string };
          const paused = await api.get<Run>(`/api/schedules/${copyId}`);
          expect(paused.lastErrorMessage).toContain("caller review");
          // Each Run now control (desktop header and phone header) shows the refusal with
          // the fork steps. A control that drops the refusal leaves the admin with no reason.
          for (const [viewport, control] of [
            [{ width: 1440, height: 900 }, "Run Now"],
            [{ width: 390, height: 844 }, "Run now"],
          ] as const) {
            await tab.setViewportSize(viewport);
            await tab.goto(`/schedules/${copyId}`);
            const refused = tab.waitForResponse(
              (r) => new URL(r.url()).pathname === `/api/schedules/${copyId}/run`,
            );
            await btn(tab, control).click();
            expect((await refused).status()).toBe(403);
            const refusal = tab.getByText(/^Execution paused for caller review: /);
            await expect(refusal).toBeVisible();
            await expect(refusal).toContainText(RUN_REFUSAL_STEPS);
          }
          await tab.setViewportSize({ width: 1440, height: 900 });
          const after = await api.get<Run>(`/api/schedules/${copyId}`);
          expect([after.lastRunAt, after.nextRunAt]).toEqual([paused.lastRunAt, paused.nextRunAt]);
          await admin.api.patch(`/api/schedules/${copyId}`, { enabled: false });
        }

        // The admin forks the copy from its page and becomes the creator of the fork.
        const adminForkName = `${name}-admin-${nonce}`;
        await tab.goto(`/${kind}s/${copyId}`);
        await btn(tab, "Fork").click();
        const forkDialog = tab.getByRole("dialog", { name: `Fork ${kind}` });
        await forkDialog.getByLabel("Name", { exact: true }).fill(adminForkName);
        const created = tab.waitForResponse(
          (r) => r.url().endsWith("/fork") && r.request().method() === "POST",
        );
        await btn(forkDialog, "Fork").click();
        const forkRes = await created;
        expect(forkRes.status()).toBe(201);
        const forkId = ((await forkRes.json()) as { id: string }).id;
        forks.push({ kind, id: forkId });
        await expect(tab).toHaveURL(new RegExp(`/${kind}s/${forkId}$`));
        const toggle = tab
          .getByRole("switch", { name: `Enable ${kind}` })
          .filter({ visible: true });
        const saved = tab.waitForResponse(
          (r) =>
            new URL(r.url()).pathname === `/api/${kind}s/${forkId}` &&
            r.request().method() !== "GET",
        );
        await toggle.click();
        if (kind === "schedule") {
          expect((await saved).status()).toBe(200);
          await expect(
            tab.getByRole("switch", { name: "Disable schedule" }).filter({ visible: true }),
          ).toBeChecked();
          // The fork has a verified caller, so a run starts.
          await admin.api.post(`/api/schedules/${forkId}/run`, {});
          await admin.api.patch(`/api/schedules/${forkId}`, { enabled: false });
        } else {
          // A refused enable names the missing setup in plain words, not the raw reason.
          expect((await saved).status()).toBe(400);
          const toast = tab.getByText(/^This workflow needs setup first\. Set /);
          await expect(toast).toContainText("a repository URL");
          await expect(tab.getByText(/needs_setup/)).toHaveCount(0);
          await expect(toggle).not.toBeChecked();

          // The list switch on /workflows reports the same setup refusal instead of dropping it.
          await tab.goto(`/workflows?search=${encodeURIComponent(adminForkName)}`);
          const listToggle = tab
            .getByRole("row")
            .filter({ hasText: adminForkName })
            .getByRole("switch");
          await expect(listToggle).toBeVisible();
          const listSaved = tab.waitForResponse(
            (r) =>
              new URL(r.url()).pathname === `/api/workflows/${forkId}` &&
              r.request().method() !== "GET",
          );
          await listToggle.click();
          expect((await listSaved).status()).toBe(400);
          const listToast = tab.getByText(/^This workflow needs setup first\. Set /);
          await expect(listToast).toContainText("a repository URL");
          await expect(tab.getByText(/needs_setup/)).toHaveCount(0);
          await expect(listToggle).not.toBeChecked();
        }
      }
      const copyRun = `403 POST /api/schedules/${copies[0]!.id}/run`;
      const wfSetup = expect.stringMatching(
        new RegExp(`^400 (PUT|PATCH) /api/workflows/${forks[1]!.id}$`),
      );
      expect(refusals).toEqual([copyRun, copyRun, wfSetup, wfSetup]);
      expect(pageErrors).toEqual([]);
    } finally {
      await tab.close();
      for (const { kind, id } of forks)
        await admin.api.delete(`/api/${kind}s/${id}`).catch(() => undefined);
      for (const { kind, id } of copies)
        await api.delete(`/api/${kind}s/${id}`).catch(() => undefined);
    }
    await clean.assertClean();
  });
});
