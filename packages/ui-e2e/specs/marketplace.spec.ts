import type { Locator, Page } from "@playwright/test";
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
    await page.getByLabel("Search extensions").fill("no-such-extension");
    await expect(page.getByText("No extension matches")).toBeVisible();
    await expect(page).toHaveURL(/q=no-such-extension/);
    await page.getByRole("button", { name: "Show all extensions" }).click();
    await expect(page.getByRole("heading", { name: "Available" })).toBeVisible();
    await page.waitForTimeout(500);
    await expect(page.getByText("No extension matches")).toBeHidden();
    expect(new URL(page.url()).search).toBe("");

    // Search, tab and view go to the URL, and Back from an extension returns to them.
    await page.getByLabel("Search extensions").fill("digest");
    await page.getByRole("radio", { name: /^Available/ }).click();
    await page.getByRole("radio", { name: "Grid" }).click();
    await expect(page).toHaveURL(/q=digest/);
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

    // The activation answers late. The button stays locked through both calls: one install.
    let installs = 0;
    page.on("request", (request) => {
      if (request.method() === "POST" && request.url().endsWith("/api/extensions/install")) {
        installs += 1;
      }
    });
    await page.route(/\/api\/extensions\/[^/]+\/enable$/, async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 1200));
      await route.fallback();
    });
    await page.getByRole("button", { name: "Install", exact: true }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toContainText("Read every task");
    await expect(dialog).toContainText("can read its environment");
    await dialog.getByRole("button", { name: "Allow and install" }).click();
    await expect(dialog.getByRole("button", { name: "Turning on" })).toBeDisabled();
    await expect(dialog).toBeHidden();
    await expect(page.getByRole("switch", { name: "Turn Task digest off" })).toBeVisible();
    expect(installs).toBe(1);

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
    await removeIfInstalled(api, "task-digest");
    let installs = 0;
    page.on("request", (request) => {
      if (request.method() === "POST" && request.url().endsWith("/api/extensions/install")) {
        installs += 1;
      }
    });
    let failEnable = true;
    await page.route(/\/api\/extensions\/[^/]+\/enable$/, async (route) => {
      if (!failEnable) return route.fallback();
      failEnable = false;
      await route.fulfill({ status: 503, json: { error: "unavailable" } });
    });
    await page.goto("/marketplace/task-digest");
    await page.getByRole("button", { name: "Install", exact: true }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("button", { name: "Allow and install" }).click();
    await expect(dialog).toContainText("is installed, but it did not turn on");
    expect((await installedRow(api, "task-digest"))?.enabled).toBe(false);
    await dialog.getByRole("button", { name: "Turn on" }).click();
    await expect(dialog).toBeHidden();
    await expect(page.getByRole("switch", { name: "Turn Task digest off" })).toBeVisible();
    expect(installs).toBe(1);
    expect((await installedRow(api, "task-digest"))?.enabled).toBe(true);
  } finally {
    await removeIfInstalled(api, "task-digest");
    await setFlag(api, "false");
  }
});

test("an update keeps an extension off, and needs the list of its permissions", async ({
  page,
  api,
  seed,
}) => {
  test.skip(!seed, "remote run without seed");
  await setFlag(api, "true");
  try {
    await removeIfInstalled(api, "task-digest");
    await removeIfInstalled(api, "deploy-awareness");
    // A new installation is off. The list answers with an older version of it, so that the
    // page offers the update to the catalog version.
    await api.post("/api/extensions/install", { template: "task-digest" });
    await page.route(/\/api\/extensions$/, async (route) => {
      if (route.request().method() !== "GET") return route.fallback();
      const response = await route.fetch();
      const body = (await response.json()) as { extensions: Row[] };
      for (const row of body.extensions) {
        if (row.name !== "task-digest") continue;
        row.manifestJson = JSON.stringify({ ...JSON.parse(row.manifestJson), version: "0.9.0" });
      }
      await route.fulfill({ response, json: body });
    });
    await page.goto("/marketplace/task-digest");
    await expect(page.getByText("Update available: 0.9.0")).toBeVisible();
    await page.getByRole("button", { name: "Allow and update" }).click();
    await expect(page.getByText("Task digest runs version 1.0.0")).toBeVisible();

    const row = await installedRow(api, "task-digest");
    expect(row?.enabled).toBe(false);
    expect(row?.activeVersion).toBe(row?.version);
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
    await expect(page.getByText("Update available: 0.9.0")).toBeVisible();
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
    await setFlag(api, "false");
  }
});
