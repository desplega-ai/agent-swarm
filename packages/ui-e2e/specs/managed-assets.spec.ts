import type { Page } from "@playwright/test";
import { expect, test } from "../fixtures";

type Installed = { extension: { id: string; name: string } };
type LiveAsset = { kind: string; id: string; name: string; state: string };
type Api = {
  get<T>(path: string): Promise<T>;
  post<T>(path: string, body: unknown): Promise<T>;
  delete<T>(path: string): Promise<T>;
};

/** Installs `task-digest` (a script, a schedule, a workflow and a skill) and lists its assets. */
async function installDigest(api: Api) {
  const { extension } = await api.post<Installed>("/api/extensions/install", {
    template: "task-digest",
  });
  const { assets } = await api.get<{ assets: LiveAsset[] }>(`/api/extensions/${extension.id}`);
  const asset = (kind: string) => {
    const found = assets.find((item) => item.kind === kind);
    if (!found) throw new Error(`task-digest has no ${kind}`);
    return found;
  };
  return { extension, asset, assets };
}

const DELETE_PATH: Record<string, (asset: LiveAsset) => string> = {
  script: (asset) => `/api/scripts/${encodeURIComponent(asset.name)}`,
  schedule: (asset) => `/api/schedules/${asset.id}`,
  workflow: (asset) => `/api/workflows/${asset.id}`,
  skill: (asset) => `/api/skills/${asset.id}`,
};

/**
 * A new install is disabled. Uninstall keeps every asset that was changed or detached, and
 * the next install of the same package in this worker would collide with it: delete them too.
 */
async function uninstall(api: Api, extensionId: string, assets: LiveAsset[]) {
  await api.delete(`/api/extensions/${extensionId}`);
  for (const asset of assets) {
    await api.delete(DELETE_PATH[asset.kind]?.(asset) ?? "").catch(() => undefined);
  }
}

function waitForWrite(page: Page, path: string, method: string) {
  return page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === path && response.request().method() === method,
  );
}

test("a managed schedule names its extension and saves only the operator field that changed", async ({
  page,
  api,
  seed,
  clean,
}) => {
  test.skip(!seed, "remote run without seed");
  const { extension, asset, assets } = await installDigest(api);
  const schedule = asset("schedule");
  try {
    // The list links the owner chip to the extension.
    await page.goto("/schedules");
    const row = page.getByRole("row").filter({ hasText: schedule.name });
    await expect(
      row.getByRole("link", { name: "Managed by extension task-digest", exact: true }),
    ).toHaveAttribute("href", `/settings/extensions/${extension.id}`);

    // The extension lists the schedule as managed and opens it.
    await page.goto(`/settings/extensions/${extension.id}`);
    const assetList = page.getByTestId("extension-assets");
    await expect(assetList.getByTestId("extension-asset")).toHaveCount(4);
    const listed = assetList.getByTestId("extension-asset").filter({ hasText: schedule.name });
    await expect(listed).toContainText("Managed");
    await listed.getByRole("link", { name: schedule.name }).click();
    await expect(page).toHaveURL(new RegExp(`/schedules/${schedule.id}$`));

    const notice = page.getByTestId("managed-notice");
    await expect(notice).toContainText("Managed by extension task-digest");
    await expect(notice).toContainText("You can change the enabled state, timing");
    await expect(notice.getByRole("button", { name: "Detach" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Delete", exact: true })).toHaveCount(0);

    await page.getByRole("button", { name: "Edit", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Edit schedule" });
    await expect(dialog.getByLabel("Name *")).not.toBeEditable();
    const target = dialog.getByTestId("managed-schedule-target");
    await expect(target.getByLabel("Script", { exact: true })).toHaveValue("task-digest-collect");
    await expect(target.getByLabel("Script", { exact: true })).not.toBeEditable();
    await expect(target.getByLabel("Script args (JSON)")).not.toBeEditable();
    await dialog.getByLabel("Cron expression *").fill("15 7 * * *");
    const saved = waitForWrite(page, `/api/schedules/${schedule.id}`, "PUT");
    await dialog.getByRole("button", { name: "Update schedule" }).click();
    const response = await saved;
    expect(response.status()).toBe(200);
    expect(response.request().postDataJSON()).toEqual({
      cronExpression: "15 7 * * *",
      intervalMs: null,
    });
    await expect(dialog).toBeHidden();

    const stored = await api.get<{ cronExpression: string; scriptArgs: unknown }>(
      `/api/schedules/${schedule.id}`,
    );
    expect(stored.cronExpression).toBe("15 7 * * *");
    expect(stored.scriptArgs).toEqual({ hours: 24 });
    await clean.assertClean();
  } finally {
    await uninstall(api, extension.id, assets);
  }
});

test("a refused edit shows the managed notice, and Detach makes the schedule the user's", async ({
  page,
  api,
  seed,
}) => {
  test.skip(!seed, "remote run without seed");
  const { extension, asset, assets } = await installDigest(api);
  const schedule = asset("schedule");
  const path = `/api/schedules/${schedule.id}`;
  try {
    // A view from before the install: the page does not know an extension manages it.
    await page.route(
      (url) => url.pathname === path,
      async (route) => {
        if (route.request().method() !== "GET") return route.continue();
        const response = await route.fetch({ maxRetries: 2 });
        const { managedBy: _managedBy, ...body } = await response.json();
        await route.fulfill({ response, json: body });
      },
    );
    await page.goto(`/schedules/${schedule.id}`);
    await expect(page.getByTestId("managed-notice")).toHaveCount(0);
    await page.getByRole("button", { name: "Edit", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Edit schedule" });
    await dialog.getByLabel("Description").fill("My own digest");
    const refused = waitForWrite(page, path, "PUT");
    await dialog.getByRole("button", { name: "Update schedule" }).click();
    expect((await refused).status()).toBe(409);
    await page.unrouteAll({ behavior: "wait" });

    // The refusal shows as the notice with Detach, not as a raw error.
    const notice = dialog.getByTestId("managed-notice");
    await expect(notice).toContainText("Not saved: the change touches description");
    await expect(notice).toContainText("Managed by extension task-digest");
    await notice.getByRole("button", { name: "Detach" }).click();
    const confirm = page.getByRole("alertdialog", { name: /^Detach task-digest-daily/ });
    await expect(confirm).toContainText("The schedule becomes yours");
    await expect(confirm).toContainText("Extension upgrades skip it");
    const detached = waitForWrite(page, `/api/assets/schedule/${schedule.id}/detach`, "POST");
    await confirm.getByRole("button", { name: "Detach" }).click();
    expect((await detached).status()).toBe(200);
    await expect(confirm).toBeHidden();
    await expect(notice).toBeHidden();

    // The same draft now saves.
    const saved = waitForWrite(page, path, "PUT");
    await dialog.getByRole("button", { name: "Update schedule" }).click();
    const response = await saved;
    expect(response.status()).toBe(200);
    expect(response.request().postDataJSON()).toEqual({ description: "My own digest" });
    await expect(dialog).toBeHidden();

    await expect(page.getByTestId("detached-note")).toContainText(
      "Detached from extension task-digest",
    );
    await expect(page.getByRole("button", { name: "Delete", exact: true })).toBeVisible();

    await page.goto(`/settings/extensions/${extension.id}`);
    await expect(
      page.getByTestId("extension-asset").filter({ hasText: schedule.name }),
    ).toContainText("detached");
  } finally {
    await uninstall(api, extension.id, assets);
  }
});

test("a managed workflow, skill and script lock their package content until Detach", async ({
  page,
  api,
  seed,
  clean,
}) => {
  test.skip(!seed, "remote run without seed");
  const { extension, asset, assets } = await installDigest(api);
  const workflow = asset("workflow");
  const skill = asset("skill");
  const script = asset("script");
  try {
    // Skill: no content Edit and no Delete. The enabled state stays editable.
    await page.goto(`/skills/${skill.id}`);
    await expect(page.getByTestId("managed-notice")).toContainText(
      "You can change the enabled state",
    );
    await expect(page.getByRole("button", { name: "Edit", exact: true })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Delete", exact: true })).toHaveCount(0);
    const toggled = waitForWrite(page, `/api/skills/${skill.id}`, "PUT");
    // A new install is disabled, so its skill is too.
    await page.getByRole("button", { name: "Enable", exact: true }).click();
    expect((await toggled).status()).toBe(200);
    await expect(page.getByRole("button", { name: "Disable", exact: true })).toBeVisible();

    // Script: the page is read-only already. It names the owner.
    await page.goto(`/scripts/${script.id}`);
    await expect(page.getByTestId("managed-by-badge")).toHaveText("task-digest", {
      useInnerText: true,
    });
    await expect(page.getByTestId("managed-notice")).toContainText("its asset group");

    // Workflow: the trigger schema is read-only, and there is no Delete.
    await page.goto(`/workflows/${workflow.id}?tab=triggers`);
    const notice = page.getByTestId("managed-notice");
    await expect(notice).toContainText("Managed by extension task-digest");
    await expect(page.getByRole("button", { name: "Delete", exact: true })).toHaveCount(0);
    const schemaSection = page.locator("section").filter({ hasText: "Trigger schema" });
    await expect(schemaSection.getByRole("button", { name: "Edit", exact: true })).toHaveCount(0);

    await notice.getByRole("button", { name: "Detach" }).click();
    const confirm = page.getByRole("alertdialog");
    await expect(confirm).toContainText("The workflow becomes yours");
    await confirm.getByRole("button", { name: "Detach" }).click();
    await expect(notice).toBeHidden();
    await expect(page.getByTestId("detached-note")).toBeVisible();
    await expect(page.getByRole("button", { name: "Delete", exact: true })).toBeVisible();
    await expect(schemaSection.getByRole("button", { name: "Edit", exact: true })).toBeVisible();

    const stored = await api.get<{ managedBy?: { state: string } }>(
      `/api/workflows/${workflow.id}`,
    );
    expect(stored.managedBy?.state).toBe("replaced");
    await clean.assertClean();
  } finally {
    await uninstall(api, extension.id, assets);
  }
});
