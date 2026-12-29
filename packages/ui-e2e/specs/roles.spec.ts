import type { Page } from "@playwright/test";
import { expect, test } from "../fixtures";

interface Role {
  id: string;
  name: string;
  isBuiltin: boolean;
  sections: string[];
  areas?: Record<string, string>;
}

interface RolesResponse {
  roles: Role[];
  areas: { id: string; label: string; pages: string[] }[];
}

interface ConfigsResponse {
  configs: { id: string; value: string }[];
}

const DEFAULT_ROLE_CONFIG = "/api/config?scope=global&key=RBAC_DEFAULT_ROLE";
const PREFIX = "e2e-role-";
/** The role list polls every 5 s. */
const POLL_TIMEOUT = 15_000;
const EVERYDAY = ["home", "sessions", "files", "pages", "apps", "approvals", "agents", "tasks"];
const BUILD = ["schedules", "workflows", "skills", "scripts", "memory"];
const REQUESTER = {
  "sessions-tasks": "manage",
  files: "manage",
  pages: "view",
  apps: "view",
  approvals: "view",
  "agents-runtime": "view",
};
const BUILDER = {
  ...REQUESTER,
  apps: "manage",
  automations: "manage",
  skills: "manage",
  scripts: "manage",
  memory: "manage",
};

/** Enabled levels and pages per preset. `pages: "all"` is every page of the catalog. */
const PRESETS: { label: string; levels: Record<string, string>; pages: string[] | "all" }[] = [
  { label: "Sessions only", levels: { "sessions-tasks": "manage" }, pages: ["sessions"] },
  { label: "Requester", levels: REQUESTER, pages: EVERYDAY },
  {
    label: "Viewer",
    levels: { ...REQUESTER, "sessions-tasks": "view", files: "view" },
    pages: EVERYDAY,
  },
  { label: "Builder", levels: BUILDER, pages: [...EVERYDAY, ...BUILD] },
  {
    label: "Operator",
    levels: {
      ...BUILDER,
      integrations: "manage",
      "agents-runtime": "manage",
      configuration: "manage",
      "usage-budgets": "manage",
    },
    pages: "all",
  },
  { label: "Blank", levels: {}, pages: [] },
];

function enabled(areas: Record<string, string> | undefined) {
  return Object.fromEntries(Object.entries(areas ?? {}).filter(([, level]) => level !== "none"));
}

function level(page: Page, area: string, name: string) {
  return page
    .getByRole("radiogroup", { name: area, exact: true })
    .getByRole("radio", { name, exact: true });
}

/** Creates a role through the page and returns the request body and the stored role. */
async function createFromPreset(page: Page, name: string, preset: string) {
  await page.goto("/settings/roles");
  await page.getByRole("button", { name: "New role", exact: true }).click();
  await page.getByRole("textbox", { name: "Name" }).fill(name);
  const chip = page.getByRole("button", { name: preset, exact: true });
  await chip.click();
  await expect(chip).toHaveAttribute("aria-pressed", "true");
  const response = page.waitForResponse(
    (candidate) =>
      candidate.url().endsWith("/api/rbac/roles") && candidate.request().method() === "POST",
  );
  await page.getByRole("button", { name: "Create role", exact: true }).click();
  const created = await response;
  expect(created.status()).toBe(201);
  const role = (await created.json()) as Role;
  await expect(page).toHaveURL(new RegExp(`/settings/roles/${role.id}$`));
  return { body: created.request().postDataJSON(), role };
}

test.describe("roles @local", () => {
  test.afterEach(async ({ api, asUser, seed }) => {
    // Only a user token deletes the default role, and a default role cannot be deleted.
    const { configs } = await api.get<ConfigsResponse>(DEFAULT_ROLE_CONFIG);
    if (configs.length > 0 && seed) {
      const admin = await asUser(seed.user.id);
      for (const config of configs) await admin.api.delete(`/api/config/${config.id}`);
    }
    const { roles } = await api.get<RolesResponse>("/api/rbac/roles");
    for (const role of roles) {
      if (role.name.startsWith(PREFIX)) await api.delete(`/api/rbac/roles/${role.id}`);
    }
  });

  test("creates a role from a preset and keeps built-in roles read-only", async ({
    page,
    clean,
  }) => {
    const name = `${PREFIX}sessions`;
    const { body } = await createFromPreset(page, name, "Sessions only");
    expect(body).toMatchObject({ name, description: null, sections: ["sessions"] });
    expect(enabled(body.areas)).toEqual({ "sessions-tasks": "manage" });

    await page.reload();
    await expect(level(page, "Sessions & tasks", "Manage")).toBeChecked();
    await expect(level(page, "Files", "None")).toBeChecked();
    await page.getByRole("button", { name: "Sessions & tasks: 1 of 3 pages" }).click();
    await expect(page.getByRole("checkbox", { name: "Sessions", exact: true })).toBeChecked();
    await expect(page.getByRole("checkbox", { name: "Home", exact: true })).not.toBeChecked();
    await expect(page.getByRole("textbox", { name: "Name" })).toBeDisabled();

    await page.goto("/settings/roles");
    await page.getByRole("gridcell", { name: /^requester/ }).click();
    await expect(page.getByRole("list", { name: "Permissions" })).toContainText("task.create.own");
    await expect(page.getByRole("radiogroup")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Save role" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Delete role" })).toHaveCount(0);
    await clean.assertClean();
  });

  test("the API accepts every preset", async ({ page, api, clean }) => {
    const { areas } = await api.get<RolesResponse>("/api/rbac/roles");
    for (const [index, preset] of PRESETS.entries()) {
      const { role } = await createFromPreset(page, `${PREFIX}preset-${index}`, preset.label);
      expect(enabled(role.areas), preset.label).toEqual(preset.levels);
      const pages = preset.pages === "all" ? areas.flatMap((area) => area.pages) : preset.pages;
      expect(new Set(role.sections), preset.label).toEqual(new Set(pages));
    }
    await clean.assertClean();
  });

  test("keeps a draft through polls, blocks a conflicting save, and deletes an unheld role", async ({
    page,
    api,
    request,
    swarm,
  }) => {
    const name = `${PREFIX}edited`;
    const role = await api.post<Role>("/api/rbac/roles", {
      name,
      areas: { "sessions-tasks": "manage", automations: "view" },
      sections: ["sessions", "schedules", "workflows"],
    });
    const rolePath = `/api/rbac/roles/${role.id}`;
    const { user } = await api.post<{ user: { id: string } }>("/api/users", {
      name: "Role holder",
      email: `e2e-role-holder-${Date.now()}@example.com`,
    });
    const setRoles = (roles: string[]) => api.put(`/api/users/${user.id}/roles`, { roles });
    const storedRole = async () => {
      const { roles } = await api.get<RolesResponse>("/api/rbac/roles");
      return roles.find((candidate) => candidate.id === role.id);
    };
    const save = page.getByRole("button", { name: "Save role", exact: true });
    /** Saves and returns the PATCH body. */
    const saveBody = async () => {
      const patched = page.waitForResponse(
        (candidate) =>
          candidate.url().endsWith(rolePath) && candidate.request().method() === "PATCH",
      );
      await save.click();
      const response = await patched;
      expect(response.status()).toBe(200);
      await expect(page.getByText("Unsaved changes")).toHaveCount(0);
      return response.request().postDataJSON();
    };
    await setRoles([name]);
    try {
      await page.goto(`/settings/roles/${role.id}`);
      await expect(page.getByText("1 person", { exact: true })).toBeVisible();
      await expect(page.getByText("3 pages", { exact: true })).toBeVisible();
      await expect(save).toBeDisabled();
      await level(page, "Automations", "Manage").click();
      await page.getByRole("button", { name: "Automations: 2 of 2 pages" }).click();
      await page.getByRole("checkbox", { name: "Schedules", exact: true }).uncheck();
      await page.getByRole("checkbox", { name: "Workflows", exact: true }).uncheck();
      await expect(page.getByText("Keep at least one page, or set None.")).toBeVisible();
      await page.getByRole("checkbox", { name: "Workflows", exact: true }).check();

      // A poll that does not touch the edited fields keeps the draft and Save.
      await setRoles(["viewer"]);
      await expect(page.getByText("0 people", { exact: true })).toBeVisible({
        timeout: POLL_TIMEOUT,
      });
      await expect(page.getByText("3 pages", { exact: true })).toBeVisible();
      await expect(level(page, "Automations", "Manage")).toBeChecked();
      expect((await saveBody()) as Record<string, unknown>).toEqual({
        areas: expect.objectContaining({ "sessions-tasks": "manage", automations: "manage" }),
        sections: ["sessions", "workflows"],
        expected: {
          areas: expect.objectContaining({ "sessions-tasks": "manage", automations: "view" }),
          sections: ["sessions", "schedules", "workflows"],
        },
      });
      expect(enabled((await storedRole())?.areas)).toEqual({
        "sessions-tasks": "manage",
        automations: "manage",
      });

      // Another admin's access write reaches the page: a save must not undo it.
      await level(page, "Automations", "View").click();
      const other = await request.patch(`${swarm.apiUrl}${rolePath}`, {
        headers: { Authorization: `Bearer ${swarm.apiKey}` },
        data: { areas: { files: "view" } },
      });
      expect(other.ok()).toBe(true);
      await expect(page.getByText("Someone else changed this role")).toBeVisible({
        timeout: POLL_TIMEOUT,
      });
      await expect(save).toBeDisabled();
      await expect(level(page, "Automations", "View")).toBeChecked();
      await page.getByRole("button", { name: "Discard my changes" }).click();
      await expect(level(page, "Files", "View")).toBeChecked();
      await expect(level(page, "Automations", "None")).toBeChecked();

      // The same write right before Save, with no poll in between: the server refuses.
      await level(page, "Files", "Manage").click();
      await page.route(`**${rolePath}`, async (route) => {
        await request.patch(`${swarm.apiUrl}${rolePath}`, {
          headers: { Authorization: `Bearer ${swarm.apiKey}` },
          data: { areas: { pages: "view" } },
        });
        await route.continue();
      });
      const refusedSave = page.waitForResponse((candidate) => candidate.url().endsWith(rolePath));
      await save.click();
      expect((await refusedSave).status()).toBe(409);
      await page.unroute(`**${rolePath}`);
      await expect(page.getByText("Someone else changed this role")).toBeVisible();
      expect(enabled((await storedRole())?.areas)).toEqual({ pages: "view" });
      await page.getByRole("button", { name: "Discard my changes" }).click();
      await expect(level(page, "Pages", "View")).toBeChecked();

      // A description save sends no access.
      await page.getByRole("textbox", { name: "Description" }).fill("Support people");
      expect(await saveBody()).toEqual({ description: "Support people" });
      expect(enabled((await storedRole())?.areas)).toEqual({ pages: "view" });

      await setRoles([name]);
      await page.getByRole("button", { name: "Delete role", exact: true }).click();
      const dialog = page.getByRole("alertdialog");
      await expect(dialog).toContainText("1 person holds this role.", { timeout: POLL_TIMEOUT });
      const refused = page.waitForResponse(
        (candidate) =>
          candidate.url().endsWith(rolePath) && candidate.request().method() === "DELETE",
      );
      await dialog.getByRole("button", { name: "Delete", exact: true }).click();
      expect((await refused).status()).toBe(409);
      await expect(dialog.getByRole("alert")).toHaveText("Role still has holders");
      await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
      const deleteButton = page.getByRole("button", { name: "Delete role", exact: true });
      await expect(deleteButton).toBeFocused();

      await setRoles(["viewer"]);
      await deleteButton.press("Enter");
      await expect(dialog).toContainText("Nobody holds this role.", { timeout: POLL_TIMEOUT });
      await dialog.getByRole("button", { name: "Delete", exact: true }).click();
      await expect(page).toHaveURL(/\/settings\/roles$/);
      await expect(page.getByRole("gridcell", { name: /^viewer/ })).toBeVisible();
      await expect(page.getByRole("gridcell", { name: new RegExp(`^${name}`) })).toHaveCount(0);

      // The list opens a role from the keyboard.
      await page.getByRole("link", { name: "viewer", exact: true }).press("Enter");
      await expect(page).toHaveURL(/\/settings\/roles\/rbac-role-viewer$/);
    } finally {
      // `afterEach` deletes the role, which a holder would block.
      await setRoles(["viewer"]);
    }
  });

  test("sets the default role from a user token, not from the operator key", async ({
    page,
    api,
    asUser,
    seed,
    clean,
  }) => {
    test.skip(!seed, "remote run without seed");
    const name = `${PREFIX}default`;
    await api.post("/api/rbac/roles", {
      name,
      areas: { "sessions-tasks": "view" },
      sections: ["sessions"],
    });
    const stored = async () => (await api.get<ConfigsResponse>(DEFAULT_ROLE_CONFIG)).configs;
    const control = (tab: Page) => tab.getByRole("combobox", { name: "Default for new people" });

    // The operator key: the tab has a picked user, the credential has none.
    await page.goto("/settings/roles");
    await expect(control(page)).toHaveText("requester");
    await expect(control(page)).toBeDisabled();
    await expect(page.getByText("The operator key cannot change this.")).toBeVisible();

    const tab = await (await asUser(seed!.user.id)).open();
    await tab.goto("/settings/roles");
    await expect(control(tab)).toHaveText("requester");
    await expect(tab.getByText("The operator key cannot change this.")).toHaveCount(0);
    await control(tab).click();
    await expect(tab.getByRole("option")).toHaveText(["admin", "requester", "viewer", name]);
    await tab.getByRole("option", { name, exact: true }).click();
    await expect(tab.getByText("Saved the default role")).toBeVisible();
    await expect(control(tab)).toHaveText(name);
    expect(await stored()).toMatchObject([{ value: name }]);
    // The operator tab shows it, on its next config poll.
    await expect(control(page)).toHaveText(name, { timeout: POLL_TIMEOUT });
    const reset = { name: "Remove the saved default role" };
    await expect(page.getByRole("button", reset)).toBeDisabled();

    await tab.getByRole("button", reset).press("Enter");
    await expect(control(tab)).toHaveText("requester");
    await expect(control(tab)).toBeFocused();
    await expect(tab.getByRole("button", reset)).toHaveCount(0);
    expect(await stored()).toEqual([]);

    const defaultRole = { configured: "viewer", effective: "viewer", source: "env" };
    await tab.route("**/api/rbac/roles", async (route) => {
      const response = await route.fetch({ maxRetries: 2 });
      await route.fulfill({ response, json: { ...(await response.json()), defaultRole } });
    });
    await tab.reload();
    await expect(control(tab)).toHaveText("viewer");
    await expect(control(tab)).toBeEnabled();
    await expect(tab.getByText("Set by the deployment environment.")).toBeVisible();
    Object.assign(defaultRole, { configured: "gone", effective: "admin" });
    await expect(control(tab)).toHaveText("admin", { timeout: POLL_TIMEOUT });
    await expect(tab.getByText('"gone" cannot be the default')).toBeVisible();
    await clean.assertClean();
  });

  test("an older API hides Roles and asks for an upgrade on a direct link", async ({ page }) => {
    // The suite's API runs in dev mode, which bypasses the version gate.
    await page.route("**/api/stats", async (route) => {
      const response = await route.fetch({ maxRetries: 2 });
      await route.fulfill({ response, json: { ...(await response.json()), devMode: false } });
    });
    await page.route("**/health", (route) =>
      route.fulfill({ json: { status: "ok", version: "2.16.3" } }),
    );
    await page.goto("/settings/roles");
    await expect(page.getByText("Upgrade required")).toBeVisible();
    const rail = page.getByRole("navigation", { name: "Settings" }).last();
    await expect(rail.getByRole("link", { name: "People", exact: true })).toBeVisible();
    await expect(rail.getByRole("link", { name: "Roles", exact: true })).toHaveCount(0);
  });
});
