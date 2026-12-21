import type { Page } from "@playwright/test";
import { expect, test } from "../fixtures";

const FLAG = "AS_FF_MARKETPLACE";

type Row = { id: string; key: string; name: string; enabled: boolean };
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

function sidebarLink(page: Page) {
  return page.getByRole("link", { name: /^Marketplace/ });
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

  await setFlag(api, "true");
  await page.goto("/marketplace");
  await expect(sidebarLink(page).first()).toBeVisible();
  await expect(page.getByRole("heading", { name: "Available" })).toBeVisible();
  await expect(page).toHaveURL(/marketplace/);
  await setFlag(api, "false");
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

    await page.getByRole("button", { name: "Install", exact: true }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toContainText("Read every task");
    await dialog.getByRole("button", { name: "Allow and install" }).click();
    await expect(dialog).toBeHidden();
    await expect(page.getByRole("switch", { name: "Turn Task digest off" })).toBeVisible();

    const row = await installedRow(api, "task-digest");
    expect(row?.enabled).toBe(true);
    await page.getByRole("switch", { name: "Turn Task digest off" }).click();
    await expect(page.getByRole("switch", { name: "Turn Task digest on" })).toBeVisible();
    await clean.assertClean();
  } finally {
    const row = await installedRow(api, "task-digest");
    if (row) await api.delete(`/api/extensions/${row.id}`);
    await setFlag(api, "false");
  }
});
