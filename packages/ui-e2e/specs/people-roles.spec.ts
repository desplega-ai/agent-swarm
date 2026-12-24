import type { Page } from "@playwright/test";
import { expect, test } from "../fixtures";

interface UserSummary {
  id: string;
  name: string;
  roles: string[];
}

const ROLE = "e2e-people-support";
const EXTRA = "obs-lite-integration";
/** The people list, profile and access roles poll every 5 s. */
const POLL_TIMEOUT = 15_000;
const PERSON = "Roles person";

const mainRole = (page: Page) => page.getByRole("combobox", { name: "Main role" });
const titleField = (page: Page) => page.getByRole("textbox", { name: "Title", exact: true });

/** Clicks Save on the profile card and returns the PATCH body once the API accepted it. */
async function saveProfile(page: Page, userId: string): Promise<unknown> {
  const saved = page.waitForResponse(
    (response) =>
      response.url().endsWith(`/api/users/${userId}`) && response.request().method() === "PATCH",
  );
  await page.getByRole("button", { name: "Save changes" }).click();
  const response = await saved;
  expect(response.ok()).toBe(true);
  return response.request().postDataJSON();
}

async function storedTitle(api: { get: <T>(path: string) => Promise<T> }, userId: string) {
  const { user } = await api.get<{ user: { title?: string; role?: string } }>(
    `/api/users/${userId}`,
  );
  return { title: user.title, role: user.role };
}
const extraRole = (page: Page, name: string) => page.getByRole("switch", { name, exact: true });

test.describe("people roles @local", () => {
  let person: UserSummary;
  /** Admins that a test demoted, with the roles to give back. */
  let demoted: UserSummary[] = [];

  test.beforeEach(async ({ api }) => {
    await api.post("/api/rbac/roles", {
      name: ROLE,
      description: "Support people",
      areas: { "sessions-tasks": "manage" },
      sections: ["sessions"],
    });
    const created = await api.post<{ user: UserSummary }>("/api/users", {
      name: PERSON,
      email: `e2e-roles-${Date.now()}@example.com`,
    });
    person = created.user;
    await api.put(`/api/users/${person.id}/roles`, { roles: ["requester"] });
  });

  test.afterEach(async ({ api }) => {
    for (const user of demoted) {
      await api.put(`/api/users/${user.id}/roles`, { roles: user.roles });
    }
    demoted = [];
    // A holder blocks the role delete.
    await api.put(`/api/users/${person.id}/roles`, { roles: ["viewer"] });
    const { roles } = await api.get<{ roles: { id: string; name: string }[] }>("/api/rbac/roles");
    for (const role of roles) {
      if (role.name === ROLE) await api.delete(`/api/rbac/roles/${role.id}`);
    }
  });

  test("assigns a custom role and an extra, and the list shows them", async ({
    page,
    api,
    clean,
  }) => {
    const storedRoles = async () =>
      (await api.get<{ roles: { name: string }[] }>(`/api/users/${person.id}/roles`)).roles.map(
        (role) => role.name,
      );

    await page.goto(`/people/${person.id}`);
    await expect(mainRole(page)).toHaveText("requester");
    await mainRole(page).click();
    // Extra roles are not main roles.
    await expect(page.getByRole("option", { name: "viewer", exact: true })).toBeVisible();
    await expect(page.getByRole("option", { name: EXTRA })).toHaveCount(0);
    await page.getByRole("option", { name: ROLE, exact: true }).click();
    await expect(page.getByText("Roles saved")).toBeVisible();
    await expect(mainRole(page)).toHaveText(ROLE);
    expect(await storedRoles()).toEqual([ROLE]);

    await extraRole(page, EXTRA).press("Space");
    await expect(extraRole(page, EXTRA)).toBeChecked();
    await expect(extraRole(page, EXTRA)).toBeEnabled();
    await expect(extraRole(page, EXTRA)).toBeFocused();
    expect(await storedRoles()).toEqual([ROLE, EXTRA]);

    await page.goto("/people");
    await page.getByPlaceholder("Search people").fill(`${PERSON} ${ROLE}`);
    const row = page.getByRole("row").filter({ hasText: PERSON });
    await expect(row.getByText(ROLE, { exact: true })).toBeVisible();
    await expect(row.getByText(EXTRA, { exact: true })).toBeVisible();

    // The list and the card follow a change that another admin makes.
    await api.put(`/api/users/${person.id}/roles`, { roles: ["viewer"] });
    await page.goto(`/people/${person.id}`);
    await expect(mainRole(page)).toHaveText("viewer");
    await api.put(`/api/users/${person.id}/roles`, { roles: ["requester", EXTRA] });
    await expect(mainRole(page)).toHaveText("requester", { timeout: POLL_TIMEOUT });
    await expect(extraRole(page, EXTRA)).toBeChecked();
    await clean.assertClean();
  });

  test("keeps a held role that the catalog does not list, and refuses a stale save", async ({
    page,
    api,
  }) => {
    await page.route("**/api/rbac/roles", async (route) => {
      const response = await route.fetch({ maxRetries: 2 });
      const body = await response.json();
      const roles = body.roles.filter((role: { name: string }) => role.name !== EXTRA);
      await route.fulfill({ response, json: { ...body, roles } });
    });
    await api.put(`/api/users/${person.id}/roles`, { roles: ["requester", EXTRA] });
    await page.goto(`/people/${person.id}`);
    await expect(extraRole(page, EXTRA)).toBeChecked();
    const pick = async (name: string) => {
      await mainRole(page).click();
      await page.getByRole("option", { name, exact: true }).click();
    };
    const written = page.waitForRequest(
      (request) => request.url().endsWith(`/${person.id}/roles`) && request.method() === "PUT",
    );
    await pick(ROLE);
    expect((await written).postDataJSON()).toEqual({
      roles: [ROLE, EXTRA],
      expected: ["requester", EXTRA].sort(),
    });
    await expect(mainRole(page)).toHaveText(ROLE);
    await expect(extraRole(page, EXTRA)).toBeChecked();

    // Another admin removes the extra after the card's last read.
    await page.route(`**/api/users/${person.id}/roles`, async (route) => {
      if (route.request().method() === "PUT") {
        await api.put(`/api/users/${person.id}/roles`, { roles: [ROLE] });
      }
      await route.continue();
    });
    await pick("viewer");
    await expect(page.getByRole("alert")).toHaveText(
      "Someone else changed these roles. Check them and try again.",
    );
    await expect(mainRole(page)).toHaveText(ROLE);
    await expect(extraRole(page, EXTRA)).toHaveCount(0);
    const { roles } = await api.get<{ roles: { name: string }[] }>(`/api/users/${person.id}/roles`);
    expect(roles.map((role) => role.name)).toEqual([ROLE]);
  });

  test("asks before it adds auditor, which revokes the person's tokens", async ({
    page,
    api,
    asUser,
  }) => {
    const session = await asUser(person.id);
    await page.goto(`/people/${person.id}`);
    const auditor = extraRole(page, "auditor");
    await auditor.click();
    const dialog = page.getByRole("alertdialog", { name: "Add auditor?" });
    await expect(dialog).toContainText(`This revokes every access token of ${PERSON}`);
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect(dialog).toHaveCount(0);
    await expect(auditor).not.toBeChecked();
    await expect(auditor).toBeFocused();
    await session.api.get("/api/whoami");

    await auditor.press("Space");
    await dialog.getByRole("button", { name: "Add role" }).click();
    await expect(dialog).toHaveCount(0);
    await expect(auditor).toBeChecked();
    const users = await api.get<{ users: UserSummary[] }>("/api/users");
    expect(users.users.find((user) => user.id === person.id)?.roles).toEqual([
      "auditor",
      "requester",
    ]);
    await expect(session.api.get("/api/whoami")).rejects.toThrow("401");
  });

  test("explains the last-admin refusal and shows the stored role again", async ({ page, api }) => {
    await api.put(`/api/users/${person.id}/roles`, { roles: ["admin"] });
    const { users } = await api.get<{ users: UserSummary[] }>("/api/users");
    demoted = users.filter((user) => user.id !== person.id && user.roles.includes("admin"));
    for (const user of demoted) {
      await api.put(`/api/users/${user.id}/roles`, {
        roles: user.roles.map((role) => (role === "admin" ? "viewer" : role)),
      });
    }
    await page.goto(`/people/${person.id}`);
    await mainRole(page).click();
    await page.getByRole("option", { name: "viewer", exact: true }).click();
    await expect(page.getByRole("alert")).toHaveText(
      "This is the last active admin. Make someone else an admin first.",
    );
    await expect(mainRole(page)).toHaveText("admin");
    await expect(mainRole(page)).toBeEnabled();
  });

  test("a user token cannot add auditor, and a self-demotion locks the card", async ({
    api,
    asUser,
  }) => {
    await api.put(`/api/users/${person.id}/roles`, { roles: ["admin"] });
    const tab = await (await asUser(person.id)).open();
    // Until whoami answers, the tab does not know whose role this is.
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    await tab.route("**/api/whoami", async (route) => {
      await held;
      await route.continue();
    });
    await tab.goto(`/people/${person.id}`);
    await expect(mainRole(tab)).toHaveText("admin");
    await expect(mainRole(tab)).toBeDisabled();
    await expect(tab.getByText("Checking your account…")).toBeVisible();
    release();
    await expect(mainRole(tab)).toBeEnabled();
    await expect(tab.getByText("Only the operator key can add this role.")).toBeVisible();
    await expect(extraRole(tab, "auditor")).toBeDisabled();
    await expect(extraRole(tab, EXTRA)).toBeEnabled();

    const demote = async () => {
      await mainRole(tab).click();
      await tab.getByRole("option", { name: "viewer", exact: true }).click();
    };
    await demote();
    const dialog = tab.getByRole("alertdialog", { name: "Give up your admin access?" });
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect(dialog).toHaveCount(0);
    await expect(mainRole(tab)).toHaveText("admin");
    await expect(mainRole(tab)).toBeFocused();
    await demote();
    await dialog.getByRole("button", { name: "Change my role" }).click();
    // whoami answers with the new grants: a viewer does not see People, so the
    // tab leaves the person page for Home.
    await expect(tab).toHaveURL(/\/$/, { timeout: 15_000 });
    const { roles } = await api.get<{ roles: { name: string }[] }>(`/api/users/${person.id}/roles`);
    expect(roles.map((role) => role.name)).toEqual(["viewer"]);
  });

  test("edits and clears the Title, which the API returns as title and role", async ({
    page,
    api,
  }) => {
    // An API from 2.16.5 takes `title`.
    await page.route("**/health", (route) =>
      route.fulfill({ json: { status: "ok", version: "2.16.5" } }),
    );
    const other = await api.post<{ user: UserSummary }>("/api/users", {
      name: "Title search other",
      email: `e2e-title-other-${Date.now()}@example.com`,
    });
    const title = `Head of support ${Date.now()}`;
    await page.goto(`/people/${person.id}`);
    await expect(titleField(page)).toHaveValue("");
    await expect(
      page.getByText("Shown to agents in task prompts. It grants nothing."),
    ).toBeVisible();
    await titleField(page).fill(title);
    expect(await saveProfile(page, person.id)).toEqual({ title });
    expect(await storedTitle(api, person.id)).toEqual({ title, role: title });

    await page.goto("/people");
    const otherRow = page.getByRole("row").filter({ hasText: other.user.name });
    await expect(otherRow).toBeVisible();
    await page.getByPlaceholder("Search people").fill(title);
    await expect(otherRow).toHaveCount(0);
    const row = page.getByRole("row").filter({ hasText: PERSON });
    await expect(row.getByText(title, { exact: true })).toBeVisible();

    await page.goto(`/people/${person.id}`);
    await expect(titleField(page)).toHaveValue(title);
    await titleField(page).fill("");
    expect(await saveProfile(page, person.id)).toEqual({ title: "" });
    expect(await storedTitle(api, person.id)).toEqual({ title: "", role: "" });

    // The API keeps a Title of only spaces. Clearing it is an edit.
    await api.patch(`/api/users/${person.id}`, { title: "   " });
    await page.reload();
    await expect(titleField(page)).toHaveValue("   ", { timeout: POLL_TIMEOUT });
    await titleField(page).fill("");
    expect(await saveProfile(page, person.id)).toEqual({ title: "" });
    expect(await storedTitle(api, person.id)).toEqual({ title: "", role: "" });
  });

  test("a reload right after a save first shows the saved Title, not the cached one", async ({
    page,
  }) => {
    // Keeps the Title the field holds when it mounts, before a refetch can correct it.
    await page.addInitScript(() => {
      new MutationObserver((_, observer) => {
        const field = document.getElementById("f-title");
        if (!(field instanceof HTMLInputElement)) return;
        (window as { firstTitle?: string }).firstTitle = field.value;
        observer.disconnect();
      }).observe(document, { childList: true, subtree: true });
    });
    const firstTitle = () => page.evaluate(() => (window as { firstTitle?: string }).firstTitle);
    // Waits for a query cache write made after the person loaded, so a reload could restore it.
    const cacheWritten = async () => {
      const after = await page.evaluate(() => Date.now());
      await page.waitForFunction(
        (since) =>
          (JSON.parse(localStorage.getItem("agent-swarm-query-cache-v1") ?? "{}").timestamp ?? 0) >
          since,
        after,
      );
    };

    await page.goto(`/people/${person.id}`);
    await expect(titleField(page)).toHaveValue("");
    await cacheWritten();
    await titleField(page).fill("Support lead");
    expect(await saveProfile(page, person.id)).toEqual({ title: "Support lead" });
    await page.reload();
    await titleField(page).waitFor();
    expect(await firstTitle()).toBe("Support lead");

    await cacheWritten();
    await titleField(page).fill("");
    expect(await saveProfile(page, person.id)).toEqual({ title: "" });
    await page.reload();
    await titleField(page).waitFor();
    expect(await firstTitle()).toBe("");
  });

  test("a reload after a save drops the person an older build left in the cache", async ({
    page,
    api,
  }) => {
    // On the next load, before the app restores the cache, adds the person as an older build
    // with the same buster saved it, then keeps the Title the field holds when it mounts.
    await page.addInitScript(() => {
      const w = window as { firstTitle?: string };
      const seeded = sessionStorage.getItem("e2e-old-person");
      if (seeded) {
        sessionStorage.removeItem("e2e-old-person");
        const cache = JSON.parse(localStorage.getItem("agent-swarm-query-cache-v1") ?? "{}");
        cache.clientState.queries.push(JSON.parse(seeded));
        localStorage.setItem("agent-swarm-query-cache-v1", JSON.stringify(cache));
      }
      new MutationObserver((_, observer) => {
        const field = document.getElementById("f-title");
        if (!(field instanceof HTMLInputElement)) return;
        w.firstTitle = field.value;
        observer.disconnect();
      }).observe(document, { childList: true, subtree: true });
    });
    const firstTitle = () => page.evaluate(() => (window as { firstTitle?: string }).firstTitle);
    const { user: before } = await api.get<{ user: unknown }>(`/api/users/${person.id}`);
    const queryKey = ["user", person.id, { recentEvents: null }];

    await page.goto(`/people/${person.id}`);
    await expect(titleField(page)).toHaveValue("");
    await page.waitForFunction(() => localStorage.getItem("agent-swarm-query-cache-v1"));
    await titleField(page).fill("Support lead");
    expect(await saveProfile(page, person.id)).toEqual({ title: "Support lead" });
    await page.evaluate(
      (query) => sessionStorage.setItem("e2e-old-person", JSON.stringify(query)),
      {
        queryKey,
        queryHash: JSON.stringify(queryKey),
        dehydratedAt: Date.now(),
        state: {
          data: before,
          dataUpdateCount: 1,
          dataUpdatedAt: Date.now(),
          error: null,
          errorUpdateCount: 0,
          errorUpdatedAt: 0,
          fetchFailureCount: 0,
          fetchFailureReason: null,
          fetchMeta: null,
          isInvalidated: false,
          status: "success",
          fetchStatus: "idle",
        },
      },
    );
    await page.reload();
    await titleField(page).waitFor();
    expect(await firstTitle()).toBe("Support lead");
  });

  test("an older API keeps the person page, the list and the invite dialog as they were", async ({
    page,
    api,
    swarm,
  }) => {
    // The suite's API runs in dev mode, which bypasses the version gate.
    await page.route("**/api/stats", async (route) => {
      const response = await route.fetch({ maxRetries: 2 });
      await route.fulfill({ response, json: { ...(await response.json()), devMode: false } });
    });
    await page.route("**/health", (route) =>
      route.fulfill({ json: { status: "ok", version: "2.16.3" } }),
    );
    await page.route(/\/api\/users(\?|$)/, async (route) => {
      const response = await route.fetch({ maxRetries: 2 });
      const { users } = await response.json();
      await route.fulfill({
        response,
        json: { users: users.map((user: UserSummary) => ({ ...user, roles: undefined })) },
      });
    });
    await api.put(`/api/users/${person.id}/roles`, { roles: [ROLE] });
    // An API before 2.16.5 sends the Title only as `role`.
    const patched = await page.request.patch(`${swarm.apiUrl}/api/users/${person.id}`, {
      headers: { Authorization: `Bearer ${swarm.apiKey}` },
      data: { title: "Support" },
    });
    expect(patched.ok()).toBe(true);
    await page.route(
      (url) => url.pathname === `/api/users/${person.id}`,
      async (route) => {
        if (route.request().method() !== "GET") return route.fallback();
        const response = await route.fetch({ maxRetries: 2 });
        const body = await response.json();
        await route.fulfill({
          response,
          json: { ...body, user: { ...body.user, title: undefined } },
        });
      },
    );

    await page.goto(`/people/${person.id}`);
    await expect(page.getByRole("heading", { name: "Profile" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Access" })).toHaveCount(0);
    await expect(titleField(page)).toHaveValue("Support");
    // That API can still match the Title against the roles that an approval lists.
    await expect(page.getByText(/An API before 2\.16\.5 can also match it/)).toBeVisible();
    // It also takes the Title only as `role`.
    await titleField(page).fill("Support lead");
    expect(await saveProfile(page, person.id)).toEqual({ role: "Support lead" });
    await page.reload();
    // Reload can restore the cached profile before the next poll sees the save.
    await expect(titleField(page)).toHaveValue("Support lead", { timeout: POLL_TIMEOUT });
    await titleField(page).fill("");
    expect(await saveProfile(page, person.id)).toEqual({ role: "" });
    await page.reload();
    await expect(page.getByRole("heading", { name: "Profile" })).toBeVisible();
    await expect(titleField(page)).toHaveValue("", { timeout: POLL_TIMEOUT });

    await page.goto("/people");
    await expect(page.getByRole("columnheader", { name: "Title", exact: true })).toBeVisible();
    await expect(page.getByRole("columnheader", { name: "Access" })).toHaveCount(0);
    await page.getByRole("button", { name: "Invite", exact: true }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByRole("radio", { name: "Admin" })).toBeChecked();
    await expect(dialog.getByRole("radio")).toHaveCount(3);
  });
});
