import type { APIRequestContext, Locator, Page } from "@playwright/test";
import { expect, test } from "../fixtures";

const FLAG = "AS_FF_MARKETPLACE";

type Row = {
  id: string;
  key: string;
  name: string;
  enabled: boolean;
  version: number;
  activeVersion: number;
  manifestJson: string;
  configJson: string;
  source?: string;
};
type Detail = { runtimeOperations?: { active: { granted: string[] } | null } };
type Api = {
  get: <T>(path: string) => Promise<T>;
  put: <T>(path: string, body: unknown) => Promise<T>;
  post: <T>(path: string, body: unknown) => Promise<T>;
  delete: <T>(path: string) => Promise<T>;
};

async function setFlag(api: Api, value: string) {
  await api.put("/api/config", { scope: "global", key: FLAG, value, isSecret: false });
}

async function installedRow(api: Api, name: string) {
  const { extensions } = await api.get<{ extensions: Row[] }>("/api/extensions");
  return extensions.find((row) => row.name === name);
}

async function removeIfInstalled(api: Api, name: string) {
  const row = await installedRow(api, name);
  if (!row) return;
  // The API refuses to delete an extension that is on.
  if (row.enabled) await api.post(`/api/extensions/${row.id}/disable`, {});
  await api.delete(`/api/extensions/${row.id}`);
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Counts the install and the enable calls that the page sends. */
function countCalls(page: Page) {
  const calls = { install: 0, enable: 0 };
  page.on("request", (request) => {
    if (request.method() !== "POST") return;
    if (request.url().endsWith("/api/extensions/install")) calls.install += 1;
    if (/\/api\/extensions\/[^/]+\/enable$/.test(request.url())) calls.enable += 1;
  });
  return calls;
}

/** The answer of `GET /api/extensions`, with `change` applied to the row of `name`. */
async function patchListRow(page: Page, name: string, change: (row: Row) => Row | null) {
  await page.unroute(/\/api\/extensions$/);
  await page.route(/\/api\/extensions$/, async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    const response = await route.fetch();
    const body = (await response.json()) as { extensions: Row[] };
    body.extensions = body.extensions.flatMap((row) => {
      if (row.name !== name) return [row];
      const next = change(row);
      return next ? [next] : [];
    });
    await route.fulfill({ response, json: body });
  });
}

/** Turn on inline installs and wait until the API serves them. Returns the config row id. */
async function allowInlineInstall(
  api: Api,
  request: APIRequestContext,
  swarm: { apiUrl: string; apiKey: string },
): Promise<string> {
  const flag = await api.put<{ id: string }>("/api/config", {
    scope: "global",
    key: "EXTENSION_ALLOW_INLINE_INSTALL",
    value: "true",
    isSecret: false,
  });
  await expect
    .poll(
      async () => {
        const res = await request.post(`${swarm.apiUrl}/api/extensions/install`, {
          headers: { Authorization: `Bearer ${swarm.apiKey}` },
          data: { manifest: {}, files: {} },
        });
        return res.status() === 400 && !(await res.text()).includes("inline_install_disabled");
      },
      { timeout: 15_000 },
    )
    .toBe(true);
  return flag.id;
}

/** Version 0.9.0 of an extension with a catalog name: other content than the catalog version. */
function olderBundle(name: string) {
  const manifest = {
    name,
    description: "An older version",
    version: "0.9.0",
    runtime: "api",
    assets: { hooks: "hooks.ts" },
  };
  return {
    manifest,
    files: {
      "hooks.ts": `import type { SwarmExtension } from "swarm-extension";

const manifest = ${JSON.stringify(manifest)} as const;

const extension: SwarmExtension<typeof manifest> = (api) => {
  api.on("post.task.completed", async () => {});
};

export default extension;
`,
    },
  };
}

/** How many nodes of the enlarged example graph reach outside its canvas. */
async function nodesOutsideCanvas(graph: Locator): Promise<number> {
  const canvas = await graph.locator(".react-flow").boundingBox();
  if (!canvas) return -1;
  const boxes = await graph
    .locator(".react-flow__node")
    .evaluateAll((nodes) => nodes.map((node) => node.getBoundingClientRect().toJSON()));
  if (boxes.length === 0) return -1;
  return boxes.filter(
    (box) =>
      box.left < canvas.x - 1 ||
      box.top < canvas.y - 1 ||
      box.right > canvas.x + canvas.width + 1 ||
      box.bottom > canvas.y + canvas.height + 1,
  ).length;
}

function sidebarLink(page: Page) {
  return page.getByRole("link", { name: /^Marketplace/ });
}

/** The Marketplace entry of Cmd+K for the typed text. Leaves the palette open. */
async function paletteEntry(page: Page): Promise<Locator> {
  await page.keyboard.press("ControlOrMeta+k");
  const palette = page.getByRole("dialog");
  await palette.getByRole("combobox").fill("marketplace");
  return palette.getByRole("option", { name: /^Marketplace/ });
}

// The flag is one global row of the worker's API, so these tests run in order.
test.describe.configure({ mode: "serial" });

test("the marketplace is hidden until its feature flag is on", async ({ page, api, seed }) => {
  test.skip(!seed, "remote run without seed");
  await setFlag(api, "false");
  await page.goto("/marketplace");
  // The route goes to the first page of the sidebar.
  await expect(page).not.toHaveURL(/marketplace/);
  await expect(page.locator("main").first()).toBeVisible();
  await expect(sidebarLink(page)).toHaveCount(0);
  await expect(await paletteEntry(page)).toHaveCount(0);
  await page.keyboard.press("Escape");

  await setFlag(api, "true");
  await page.goto("/");
  await expect(sidebarLink(page).first()).toBeVisible();
  // Cmd+K opens the page, so Recent holds it afterwards.
  await (await paletteEntry(page)).first().click();
  await expect(page).toHaveURL(/\/marketplace$/);
  await expect(page.getByRole("heading", { name: "Available" })).toBeVisible();

  // The browser now holds a stored "on". The flag goes off elsewhere, and the server answers
  // late: nothing of the Marketplace may show before or after that answer.
  await setFlag(api, "false");
  await page.route(/\/api\/config\?scope=global/, async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 1500));
    await route.fallback();
  });
  await page.goto("/marketplace");
  await expect(page.getByRole("heading", { name: "Available" })).toBeHidden();
  await expect(sidebarLink(page)).toHaveCount(0);
  await expect(page).not.toHaveURL(/marketplace/);
  await expect(sidebarLink(page)).toHaveCount(0);
  await page.unroute(/\/api\/config\?scope=global/);
  // Neither the search nor Recent keeps the page.
  await expect(await paletteEntry(page)).toHaveCount(0);
  await page.getByRole("dialog").getByRole("combobox").fill("");
  await expect(page.getByRole("dialog").getByRole("option", { name: /^Marketplace/ })).toHaveCount(
    0,
  );
});

test("the page offers a retry when the configuration does not load", async ({
  page,
  api,
  seed,
}) => {
  test.skip(!seed, "remote run without seed");
  await setFlag(api, "true");
  try {
    let down = true;
    await page.route(/\/api\/config\?scope=global/, (route) =>
      down ? route.fulfill({ status: 500, json: { error: "unavailable" } }) : route.fallback(),
    );
    await page.goto("/marketplace");
    await expect(page.getByText("This page did not load")).toBeVisible({ timeout: 20_000 });
    await expect(page.getByRole("heading", { name: "Available" })).toBeHidden();
    down = false;
    await page.getByRole("button", { name: "Try again" }).click();
    await expect(page.getByRole("heading", { name: "Available" })).toBeVisible();
  } finally {
    await setFlag(api, "false");
  }
});

test("the browse page searches, filters, resets and keeps its state on return", async ({
  page,
  api,
  seed,
}) => {
  test.skip(!seed, "remote run without seed");
  await setFlag(api, "true");
  try {
    await removeIfInstalled(api, "task-digest");
    await page.goto("/marketplace");
    const banner = page.getByRole("region", { name: "Featured extensions" });
    await expect(banner.getByRole("heading", { name: "Task digest" })).toBeVisible();

    // The banner changes its extension each seven seconds. With the keyboard focus in it, it
    // holds: Enter installs the extension that the user sees.
    await banner.getByRole("button", { name: "Install" }).focus();
    await page.waitForTimeout(7500);
    await expect(banner.getByRole("heading", { name: "Task digest" })).toBeVisible();
    await page.keyboard.press("Enter");
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByRole("heading", { name: "Install Task digest?" })).toBeVisible();
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect(dialog).toBeHidden();

    // A text with no result, on the Available tab. The reset shows all, and stays so.
    await page.getByRole("radio", { name: /^Available/ }).click();
    await expect(page).toHaveURL(/tab=available/);
    await page.getByLabel("Search extensions").fill("no-such-extension");
    await expect(page.getByText("No extension matches")).toBeVisible();
    await expect(page).toHaveURL(/q=no-such-extension/);
    await page.getByRole("button", { name: "Show all extensions" }).click();
    await expect(page.getByRole("heading", { name: "Available" })).toBeVisible();
    await page.waitForTimeout(500);
    await expect(page.getByText("No extension matches")).toBeHidden();
    expect(new URL(page.url()).search).toBe("");

    // A reset before the typed text reaches the URL: the text does not come back.
    await page.getByRole("radio", { name: "Grid" }).click();
    await expect(page).toHaveURL(/view=grid/);
    await page.getByLabel("Search extensions").evaluate(async (input: HTMLInputElement) => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(
        input,
        "zzzz",
      );
      input.dispatchEvent(new Event("input", { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 25));
      const reset = Array.from(document.querySelectorAll("button")).find((button) =>
        button.textContent?.includes("Show all extensions"),
      );
      if (!reset) throw new Error("no reset button");
      reset.click();
    });
    await page.waitForTimeout(500);
    await expect(page.getByText("No extension matches")).toBeHidden();
    await expect(page.getByLabel("Search extensions")).toHaveValue("");
    expect(new URL(page.url()).search).toBe("?view=grid");
    await page.getByRole("radio", { name: "List" }).click();
    await expect(page).toHaveURL(/view=list/);

    // Search, tab and view go to the URL, and Back from an extension returns to them.
    // Each step waits for its URL: a click in the instant of the delayed write of the search
    // text can lose one of the two.
    await page.getByLabel("Search extensions").fill("digest");
    await expect(page).toHaveURL(/q=digest/);
    await page.getByRole("radio", { name: /^Available/ }).click();
    await expect(page).toHaveURL(/tab=available/);
    await page.getByRole("radio", { name: "Grid" }).click();
    await expect(page).toHaveURL(/view=grid/);
    await expect(page.getByRole("link", { name: /Task digest/ })).toHaveCount(1);
    await page.getByRole("link", { name: /Task digest/ }).click();
    await expect(page.getByRole("heading", { name: "Task digest", level: 1 })).toBeVisible();
    await page.getByRole("link", { name: "Back to the Marketplace" }).click();
    await expect(page).toHaveURL(/\/marketplace\?/);
    const params = new URL(page.url()).searchParams;
    expect([params.get("q"), params.get("tab"), params.get("view")]).toEqual([
      "digest",
      "available",
      "grid",
    ]);
    await expect(page.getByLabel("Search extensions")).toHaveValue("digest");
  } finally {
    await setFlag(api, "false");
  }
});

test("an extension installs from its page, with the permissions that the page showed", async ({
  page,
  api,
  seed,
  clean,
}) => {
  test.skip(!seed, "remote run without seed");
  await setFlag(api, "true");
  try {
    await removeIfInstalled(api, "task-digest");
    await page.goto("/marketplace/task-digest");
    await expect(page.getByRole("heading", { name: "Task digest", level: 1 })).toBeVisible();

    // The code of a hook and of an item comes from the files of the extension.
    await page.getByRole("button", { name: /After a task completes/ }).click();
    await expect(page.getByRole("dialog")).toContainText("post.task.completed");
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: /task-digest-daily/ }).click();
    await expect(page.getByRole("dialog")).toContainText("0 9 * * *");
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toBeHidden();

    // The enlarged example fits its window again when the window gets smaller.
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.getByRole("button", { name: "Enlarge Task digest example" }).click();
    const wide = page.getByRole("dialog");
    await expect.poll(() => nodesOutsideCanvas(wide)).toBe(0);
    await page.setViewportSize({ width: 800, height: 520 });
    await page.waitForTimeout(600);
    await expect.poll(() => nodesOutsideCanvas(wide)).toBe(0);
    await page.keyboard.press("Escape");
    await expect(wide).toBeHidden();

    // The enlarged example on a phone is a drawer. A drag on the graph moves the graph, and
    // the drawer stays open.
    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByRole("button", { name: "Enlarge Task digest example" }).click();
    const graph = page.getByRole("dialog");
    const viewport = graph.locator(".react-flow__viewport");
    await expect(viewport).toBeVisible();
    await graph.locator(".react-flow__controls-zoomin").click();
    await expect(viewport).toHaveAttribute("style", /scale/);
    const before = await viewport.getAttribute("style");
    const box = await graph.locator(".react-flow__pane").boundingBox();
    if (!box) throw new Error("no graph pane");
    await page.mouse.move(box.x + box.width / 2, box.y + 40);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width / 2, box.y + 250, { steps: 12 });
    await page.mouse.up();
    await expect(graph).toBeVisible();
    await expect(viewport).not.toHaveAttribute("style", before ?? "");
    await page.keyboard.press("Escape");
    await expect(graph).toBeHidden();
    await page.setViewportSize({ width: 1440, height: 900 });

    // Both calls answer late. The dialog stays open and locked through them: a closed dialog
    // that opens again would send a second install.
    const calls = countCalls(page);
    await page.route(/\/api\/extensions\/install$/, async (route) => {
      await sleep(1200);
      await route.fallback();
    });
    await page.route(/\/api\/extensions\/[^/]+\/enable$/, async (route) => {
      await sleep(1200);
      await route.fallback();
    });
    await page.getByRole("button", { name: "Install", exact: true }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toContainText("Read every task");
    await expect(dialog).toContainText("can read its environment");
    await dialog.getByRole("button", { name: "Allow and install" }).click();
    await expect(dialog.getByRole("button", { name: "Installing" })).toBeDisabled();
    await expect(dialog.getByRole("button", { name: "Cancel" })).toBeDisabled();
    await page.keyboard.press("Escape");
    await expect(dialog.getByRole("button", { name: "Turning on" })).toBeDisabled();
    await page.keyboard.press("Escape");
    await expect(dialog).toBeVisible();
    await expect(dialog).toBeHidden();
    await expect(page.getByRole("switch", { name: "Turn Task digest off" })).toBeVisible();
    expect(calls).toEqual({ install: 1, enable: 1 });

    const row = await installedRow(api, "task-digest");
    expect(row?.enabled).toBe(true);
    await page.getByRole("switch", { name: "Turn Task digest off" }).click();
    await expect(page.getByRole("switch", { name: "Turn Task digest on" })).toBeVisible();
    await clean.assertClean();
  } finally {
    await removeIfInstalled(api, "task-digest");
    await setFlag(api, "false");
  }
});

test("a failed activation leaves the extension installed, and the retry only activates", async ({
  page,
  api,
  seed,
}) => {
  test.skip(!seed, "remote run without seed");
  await setFlag(api, "true");
  try {
    await removeIfInstalled(api, "notify-on-complete");
    const calls = countCalls(page);
    let failEnable = true;
    await page.route(/\/api\/extensions\/[^/]+\/enable$/, async (route) => {
      if (!failEnable) return route.fallback();
      failEnable = false;
      await route.fulfill({ status: 503, json: { error: "unavailable" } });
    });
    await page.goto("/marketplace/notify-on-complete");
    await page.getByRole("button", { name: "Install", exact: true }).click();
    const dialog = page.getByRole("dialog");
    const channel = dialog.getByLabel("channelId");
    await channel.fill("C1111111111");
    await dialog.getByRole("button", { name: "Allow and install" }).click();
    await expect(dialog).toContainText("is installed, but it did not turn on");
    expect((await installedRow(api, "notify-on-complete"))?.enabled).toBe(false);

    // The install stored the settings. The retry cannot send others, so they are fixed.
    await expect(channel).toBeDisabled();
    await expect(dialog.getByRole("checkbox")).toBeDisabled();
    await expect(dialog).toContainText("Change them in Manage");
    await dialog.getByRole("button", { name: "Turn on" }).click();
    await expect(dialog).toBeHidden();
    await expect(page.getByRole("switch", { name: "Turn Notify on complete off" })).toBeVisible();
    expect(calls).toEqual({ install: 1, enable: 2 });
    const row = await installedRow(api, "notify-on-complete");
    expect(row?.enabled).toBe(true);
    expect(row?.configJson).toContain("C1111111111");
  } finally {
    await removeIfInstalled(api, "notify-on-complete");
    await setFlag(api, "false");
  }
});

test("an extension with a warning installs off", async ({ page, api, seed }) => {
  test.skip(!seed, "remote run without seed");
  await setFlag(api, "true");
  try {
    await removeIfInstalled(api, "github-sender-allowlist");
    await page.goto("/marketplace/github-sender-allowlist");
    await page.getByRole("button", { name: "Install", exact: true }).click();
    const dialog = page.getByRole("dialog");
    // With its default settings it blocks every GitHub sender: the dialog says so, and it does
    // not turn the extension on.
    await expect(dialog).toContainText("it blocks every GitHub sender");
    await expect(dialog.getByRole("checkbox")).not.toBeChecked();
    await dialog.getByRole("button", { name: /^(Allow and install|Install)$/ }).click();
    await expect(dialog).toBeHidden();
    await expect(
      page.getByRole("switch", { name: "Turn GitHub sender allowlist on" }),
    ).toBeVisible();
    expect((await installedRow(api, "github-sender-allowlist"))?.enabled).toBe(false);
  } finally {
    await removeIfInstalled(api, "github-sender-allowlist");
    await setFlag(api, "false");
  }
});

test("a failed refresh offers a retry, and no second install", async ({ page, api, seed }) => {
  test.skip(!seed, "remote run without seed");
  await setFlag(api, "true");
  try {
    await removeIfInstalled(api, "task-digest");
    const calls = countCalls(page);
    let listsDown = false;
    await page.route(/\/api\/extensions(\/catalog)?$/, (route) =>
      listsDown && route.request().method() === "GET"
        ? route.fulfill({ status: 503, json: { error: "unavailable" } })
        : route.fallback(),
    );
    // The details of one extension: down, then without the permissions, then as the server
    // gives them.
    let details: "down" | "no permissions" | "ok" = "down";
    await page.route(/\/api\/extensions\/[0-9a-f-]{36}$/, async (route) => {
      if (route.request().method() !== "GET" || details === "ok") return route.fallback();
      if (details === "down") {
        return route.fulfill({ status: 503, json: { error: "unavailable" } });
      }
      const response = await route.fetch();
      const body = (await response.json()) as Detail;
      await route.fulfill({
        response,
        json: { ...body, runtimeOperations: { ...body.runtimeOperations, active: null } },
      });
    });

    await page.goto("/marketplace/task-digest");
    await page.getByRole("button", { name: "Install", exact: true }).click();
    const dialog = page.getByRole("dialog");
    // The lists that the page holds are from before the install. Their refresh fails.
    listsDown = true;
    await dialog.getByRole("button", { name: "Allow and install" }).click();
    await expect(dialog).toBeHidden();
    await expect(page.getByText("The Marketplace did not load")).toBeVisible({ timeout: 20_000 });
    await expect(page.getByRole("button", { name: "Install", exact: true })).toHaveCount(0);
    listsDown = false;
    await page.getByRole("button", { name: "Try again" }).click();
    await expect(page.getByRole("link", { name: "Manage" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Install", exact: true })).toHaveCount(0);
    expect(calls.install).toBe(1);

    // The details do not load: the page says so, and offers no install.
    const noPermissions = page.getByText("The server did not give its permissions");
    const noContent = page.getByText("The hooks and the items of the installed version did not");
    await expect(noPermissions).toBeVisible({ timeout: 20_000 });
    await expect(noContent).toBeVisible();
    await expect(page.getByRole("button", { name: "Install", exact: true })).toHaveCount(0);
    // They load without the permissions: the same text, and not a placeholder that never ends.
    details = "no permissions";
    await page.getByRole("button", { name: "Try again" }).first().click();
    await expect(noContent).toBeHidden();
    await expect(noPermissions).toBeVisible();
    details = "ok";
    await page.getByRole("button", { name: "Try again" }).click();
    await expect(page.getByText("Read every task")).toBeVisible();
    await expect(noPermissions).toBeHidden();
    expect(calls.install).toBe(1);
  } finally {
    await removeIfInstalled(api, "task-digest");
    await setFlag(api, "false");
  }
});

test("the page shows an installation only as far as the server proves it", async ({
  page,
  api,
  seed,
}) => {
  test.skip(!seed, "remote run without seed");
  await setFlag(api, "true");
  try {
    await removeIfInstalled(api, "notify-on-complete");
    await api.post("/api/extensions/install", {
      template: "notify-on-complete",
      config: { channelId: "C1111111111" },
    });
    const calls = countCalls(page);

    // The list of the installed extensions fails on the first load: the page offers nothing.
    await page.route(/\/api\/extensions$/, (route) =>
      route.request().method() === "GET"
        ? route.fulfill({ status: 503, json: { error: "unavailable" } })
        : route.fallback(),
    );
    await page.goto("/marketplace/notify-on-complete");
    await expect(page.getByText("The Marketplace did not load")).toBeVisible({ timeout: 20_000 });
    await expect(page.getByRole("button", { name: "Install", exact: true })).toHaveCount(0);

    // The list answers without the row. The catalog says that it is installed: no install.
    await patchListRow(page, "notify-on-complete", () => null);
    await page.getByRole("button", { name: "Try again" }).click();
    await expect(page.getByRole("link", { name: "Manage" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Install", exact: true })).toHaveCount(0);
    expect(calls.install).toBe(0);

    // After a rollback the stored version is above the active one. The active one is the
    // catalog version, so there is no update.
    await patchListRow(page, "notify-on-complete", (row) => ({
      ...row,
      version: 2,
      activeVersion: 1,
    }));
    await page.reload();
    await expect(page.getByText("A stored version above the active one exists")).toBeVisible();
    await expect(page.getByText("Update available")).toHaveCount(0);

    // An install from before the server recorded sources, with a version above the catalog: its
    // name does not make it the built-in extension.
    await patchListRow(page, "notify-on-complete", (row) => ({
      ...row,
      source: "legacy",
      manifestJson: JSON.stringify({ ...JSON.parse(row.manifestJson), version: "2.0.0" }),
    }));
    await page.reload();
    await expect(page.getByText("Installed on this swarm only")).toBeVisible();
    await expect(page.getByText("notify-on-complete · 2.0.0 · by")).toBeVisible();
    await expect(page.getByText("Shipped with this server")).toHaveCount(0);
    await expect(page.getByText("Update available")).toHaveCount(0);
  } finally {
    await removeIfInstalled(api, "notify-on-complete");
    await setFlag(api, "false");
  }
});

test("an update keeps an extension off, and needs the list of its permissions", async ({
  page,
  api,
  seed,
  swarm,
  request,
}) => {
  test.skip(!seed, "remote run without seed");
  await setFlag(api, "true");
  const inlineFlag = await allowInlineInstall(api, request, swarm);
  try {
    await removeIfInstalled(api, "task-digest");
    await removeIfInstalled(api, "deploy-awareness");
    // The server holds a real older version with other content, and it is off. The server calls
    // it an inline install. The list answers as for an install from before the server recorded
    // sources, so that the page offers the update to the catalog version.
    await api.post("/api/extensions/install", olderBundle("task-digest"));
    const before = await installedRow(api, "task-digest");
    expect([before?.enabled, before?.version, before?.activeVersion]).toEqual([false, 1, 1]);
    await patchListRow(page, "task-digest", (row) => ({ ...row, source: "legacy" }));
    await page.goto("/marketplace/task-digest");
    await expect(page.getByText("Update available: 0.9.0")).toBeVisible();
    await page.getByRole("button", { name: "Allow and update" }).click();
    await expect(page.getByText("Task digest runs version 1.0.0")).toBeVisible();

    // The catalog version is stored as version 2, it is the active one, and it stays off.
    const row = await installedRow(api, "task-digest");
    expect(row?.enabled).toBe(false);
    expect([row?.version, row?.activeVersion]).toEqual([2, 2]);
    expect(JSON.parse(row?.manifestJson ?? "{}").version).toBe("1.0.0");
    const detail = await api.get<Detail>(`/api/extensions/${row?.id}`);
    expect(detail.runtimeOperations?.active?.granted).toContain("get-tasks");

    // The server now has versions that this dashboard does not know. It cannot list their
    // permissions, so it neither updates nor installs them.
    await page.route(/\/api\/extensions\/catalog$/, async (route) => {
      const response = await route.fetch();
      const body = (await response.json()) as { extensions: { version: string }[] };
      for (const item of body.extensions) item.version = "9.9.9";
      await route.fulfill({ response, json: body });
    });
    await page.reload();
    await expect(page.getByText("Update available: 1.0.0")).toBeVisible();
    await expect(page.getByRole("button", { name: "Update", exact: true })).toBeDisabled();
    await expect(page.getByText("so it does not update it")).toBeVisible();

    await page.goto("/marketplace/deploy-awareness");
    await page.getByRole("button", { name: "Install", exact: true }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toContainText("so it does not install it");
    await expect(dialog.getByRole("button", { name: "Install", exact: true })).toBeDisabled();
    expect(await installedRow(api, "deploy-awareness")).toBeUndefined();
  } finally {
    await removeIfInstalled(api, "task-digest");
    await api.delete(`/api/config/${inlineFlag}`);
    await setFlag(api, "false");
  }
});
