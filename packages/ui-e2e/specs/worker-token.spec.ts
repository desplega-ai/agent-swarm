import type { Page } from "@playwright/test";
import { expect, test } from "../fixtures";

// The agent page shows which key a worker uses, and an operator creates, rotates and
// revokes the worker's own token there. The Agents list marks the workers that still use
// the shared key, once one worker has its own token.

const LABELS = /^(Own token|Shared key|Pool token|Unknown until restart): show the key/;
/** One credential poll of the dashboard, with a margin. */
const POLL_MS = 16_000;
const chip = (page: Page) => page.getByRole("button", { name: LABELS });
const tokenField = (page: Page) => page.getByRole("textbox", { name: "Worker token" });

type Kind = "shared_key" | "worker_token" | "runtime_token" | "unknown";

/** Registers `id` the way its worker does, with `key` as its API_KEY. */
async function register(apiUrl: string, key: string, id: string, name: string): Promise<number> {
  const response = await fetch(`${apiUrl}/api/agents`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${key}`,
      "Content-Type": "application/json",
      "X-Agent-ID": id,
    },
    body: JSON.stringify({ name, isLead: false, capabilities: [] }),
  });
  return response.status;
}

/** Requests that the page sends for worker credentials. */
function credentialRequests(page: Page): string[] {
  const urls: string[] = [];
  page.on("request", (request) => {
    if (request.url().includes("include=credential")) urls.push(request.url());
  });
  return urls;
}

/** Answers the credential read of one agent, for a state that this API cannot reach here. */
async function answerCredential(page: Page, id: string, kind: Kind, registeredAt: string | null) {
  await page.route(`**/api/agents/${id}?include=credential`, async (route) => {
    const response = await route.fetch({ maxRetries: 2 });
    const agent = await response.json();
    await route.fulfill({ response, json: { ...agent, workerCredential: { kind, registeredAt } } });
  });
}

/**
 * Loads the agent page and waits for its credential read. The chip needs that read, and a cold
 * load on a busy runner can take longer than the 5 s of one assertion.
 */
async function loadWithCredential(page: Page, id: string, load: () => Promise<unknown>) {
  const answered = page.waitForResponse((response) =>
    response.url().endsWith(`/api/agents/${id}?include=credential`),
  );
  await load();
  await answered;
}

test.describe("worker token @local", () => {
  let worker: { id: string; name: string };

  test.beforeEach(async ({ swarm }) => {
    const id = crypto.randomUUID();
    worker = { id, name: `e2e-token-${id.slice(0, 8)}` };
    expect(await register(swarm.apiUrl, swarm.apiKey, worker.id, worker.name)).toBeLessThan(300);
  });

  test.afterEach(async ({ api, swarm }) => {
    // A worker with its own token changes the Agents list of the next test on this API.
    await api.delete(`/api/agents/${worker.id}/token`);
    await register(swarm.apiUrl, swarm.apiKey, worker.id, worker.name);
  });

  test("creates a token, shows it once, and the restarted worker uses it", async ({
    page,
    context,
    swarm,
    clean,
  }) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    const logged: string[] = [];
    page.on("console", (message) => logged.push(message.text()));
    await page.clock.install();
    await page.goto(`/agents/${worker.id}`);
    await expect(chip(page)).toHaveText("Shared key");

    // Keyboard only: open, and close with Escape. The chip gets the focus back.
    await chip(page).focus();
    await page.keyboard.press("Enter");
    const dialog = page.getByRole("dialog");
    await expect(dialog).toContainText("This worker uses the shared swarm key.");
    await expect(dialog).toContainText("Last registration");
    await expect(dialog.getByRole("button", { name: "Rotate token" })).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(chip(page)).toBeFocused();

    await page.keyboard.press("Enter");
    await dialog.getByRole("button", { name: "Create token" }).click();
    await expect(
      dialog.getByRole("heading", { name: `New token for ${worker.name}` }),
    ).toBeVisible();
    await expect(dialog).toContainText(
      "Set it as this worker's API_KEY and restart the worker. It is not shown again.",
    );
    const token = await tokenField(page).inputValue();
    expect(token.length).toBeGreaterThan(20);
    const copy = dialog.getByRole("button", { name: "Copy token" });
    await expect(copy).toBeFocused();
    await copy.click();
    await expect(dialog.getByRole("button", { name: "Copied" })).toBeVisible();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(token);

    // A stray key or click does not lose the token.
    await page.keyboard.press("Escape");
    await page.mouse.click(5, 5);
    await expect(tokenField(page)).toHaveValue(token);

    await dialog.getByRole("button", { name: "Done" }).click();
    await expect(dialog).toHaveCount(0);
    await chip(page).click();
    await expect(tokenField(page)).toHaveCount(0);
    await expect(dialog).toContainText("still uses the shared swarm key. Restart it");
    await expect(dialog.getByRole("button", { name: "Rotate token" })).toBeVisible();

    // The persisted query cache writes every 5 s.
    await page.clock.fastForward(6_000);
    const stored = await page.evaluate(() =>
      JSON.stringify([{ ...localStorage }, { ...sessionStorage }]),
    );
    expect(stored).not.toContain(token);
    expect(await page.content()).not.toContain(token);
    expect(page.url()).not.toContain(token);
    expect(logged.join("\n")).not.toContain(token);

    // The worker restarts with the token. The chip follows without a reload.
    expect(await register(swarm.apiUrl, token, worker.id, worker.name)).toBeLessThan(300);
    await page.keyboard.press("Escape");
    await page.clock.fastForward(POLL_MS);
    await expect(chip(page)).toHaveText("Own token");
    await clean.assertClean();
  });

  test("rotates with a grace period, and revokes after a confirmation", async ({
    page,
    api,
    swarm,
    clean,
  }) => {
    const { plaintext: first } = await api.post<{ plaintext: string }>(
      `/api/agents/${worker.id}/token`,
      {},
    );
    expect(await register(swarm.apiUrl, first, worker.id, worker.name)).toBeLessThan(300);
    await page.goto(`/agents/${worker.id}`);
    await expect(chip(page)).toHaveText("Own token");
    await chip(page).click();
    const dialog = page.getByRole("dialog");
    const confirm = page.getByRole("alertdialog");
    await expect(dialog).toContainText("This worker last registered with its own token.");
    await expect(page.getByRole("button", { name: "Create token" })).toHaveCount(0);

    await dialog.getByRole("button", { name: "Rotate token" }).click();
    await expect(confirm).toContainText("The old token keeps working for 5 minutes.");
    await confirm.getByRole("button", { name: "Rotate token" }).click();
    await expect(tokenField(page)).toBeVisible();
    const second = await tokenField(page).inputValue();
    expect(second).not.toBe(first);
    await expect(dialog).toContainText(/The old token keeps working until \d{1,2}:\d{2}/);
    await expect(dialog.getByRole("button", { name: "Copy token" })).toBeFocused();
    // Both tokens work in the grace period.
    for (const key of [first, second]) {
      expect(await register(swarm.apiUrl, key, worker.id, worker.name)).toBeLessThan(300);
    }
    await dialog.getByRole("button", { name: "Done" }).click();

    await chip(page).click();
    await dialog.getByRole("button", { name: "Revoke token" }).click();
    await expect(confirm).toContainText("If this worker uses it, the worker stops too");
    await confirm.getByRole("button", { name: "Cancel" }).click();
    await expect(confirm).toHaveCount(0);
    expect(await register(swarm.apiUrl, second, worker.id, worker.name)).toBeLessThan(300);

    await dialog.getByRole("button", { name: "Revoke token" }).click();
    await confirm.getByRole("button", { name: "Revoke token" }).click();
    await expect(dialog.getByRole("status")).toHaveText("Token revoked.");
    await expect(dialog).toContainText("That token no longer works.");
    await expect(dialog.getByRole("button", { name: "Create token" })).toBeVisible();
    expect(await register(swarm.apiUrl, second, worker.id, worker.name)).toBe(401);
    await clean.assertClean();
  });

  test("a token that the dashboard did not know about is a normal state", async ({ page, api }) => {
    await page.goto(`/agents/${worker.id}`);
    await chip(page).click();
    const dialog = page.getByRole("dialog");
    // Someone creates a token with the CLI. The credential still says Shared key.
    await api.post(`/api/agents/${worker.id}/token`, {});
    await dialog.getByRole("button", { name: "Create token" }).click();
    await expect(dialog.getByRole("status")).toHaveText(
      "This worker already has a token. Rotate it to get a new one.",
    );
    await expect(dialog.getByRole("alert")).toHaveCount(0);

    // Someone revokes it, so the rotate finds none.
    await api.delete(`/api/agents/${worker.id}/token`);
    await dialog.getByRole("button", { name: "Rotate token" }).click();
    await page.getByRole("alertdialog").getByRole("button", { name: "Rotate token" }).click();
    await expect(dialog.getByRole("status")).toHaveText("This worker has no active token.");
    await dialog.getByRole("button", { name: "Create token" }).click();
    await expect(tokenField(page)).toBeVisible();
  });

  test("a refused poll does not close the dialog that shows a token", async ({ page }) => {
    await page.clock.install();
    await page.goto(`/agents/${worker.id}`);
    await chip(page).click();
    await page.getByRole("button", { name: "Create token" }).click();
    await expect(tokenField(page)).toBeVisible();
    await page.route("**/api/agents/*?include=credential", (route) =>
      route.fulfill({ status: 403, json: { error: "Forbidden" } }),
    );
    const refused = page.waitForResponse((response) => response.status() === 403);
    await page.clock.fastForward(POLL_MS);
    await refused;
    await page.getByRole("button", { name: "Copy token" }).click();
    await expect(tokenField(page)).toBeVisible();
    await page.getByRole("button", { name: "Done" }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(chip(page)).toHaveCount(0);
  });

  test("a failed request shows the server's reason and keeps the dialog", async ({ page }) => {
    await page.route(`**/api/agents/${worker.id}/token`, (route) =>
      route.request().method() === "POST"
        ? route.fulfill({ status: 403, json: { error: "Worker tokens also require: x" } })
        : route.continue(),
    );
    await page.goto(`/agents/${worker.id}`);
    await chip(page).click();
    await page.getByRole("button", { name: "Create token" }).click();
    await expect(page.getByRole("dialog")).toContainText("Worker tokens also require: x");
    await expect(page.getByRole("button", { name: "Create token" })).toBeEnabled();
  });

  test("a pool worker has no actions, and an unknown one can get a token", async ({
    page,
    clean,
  }) => {
    const dialog = page.getByRole("dialog");
    await answerCredential(page, worker.id, "runtime_token", new Date().toISOString());
    await loadWithCredential(page, worker.id, () => page.goto(`/agents/${worker.id}`));
    await expect(chip(page)).toHaveText("Pool token");
    await chip(page).click();
    await expect(dialog).toContainText("The pool creates and replaces its token.");
    await expect(dialog.getByRole("button", { name: /token$/ })).toHaveCount(0);

    await page.unrouteAll({ behavior: "wait" });
    await answerCredential(page, worker.id, "unknown", null);
    await loadWithCredential(page, worker.id, () => page.reload());
    await expect(chip(page)).toHaveText("Unknown until restart");
    await chip(page).click();
    await expect(dialog).toContainText("Not recorded");
    await expect(dialog.getByRole("button", { name: "Create token" })).toBeVisible();
    await clean.assertClean();
  });

  test("a viewer without the permission sees no chip and sends no request", async ({
    api,
    asUser,
  }) => {
    const { user } = await api.post<{ user: { id: string } }>("/api/users", {
      name: "Token viewer",
      email: `e2e-token-${Date.now()}@example.com`,
    });
    await api.put(`/api/users/${user.id}/roles`, { roles: ["viewer"] });
    const tab = await (await asUser(user.id)).open();
    const asked = credentialRequests(tab);
    const refused: string[] = [];
    tab.on("response", (response) => {
      if (response.status() >= 400 && response.url().includes("/api/agents")) {
        refused.push(response.url());
      }
    });
    await tab.goto(`/agents/${worker.id}`);
    await expect(tab.getByRole("heading", { name: worker.name })).toBeVisible();
    await tab.waitForLoadState("networkidle").catch(() => undefined);
    await expect(chip(tab)).toHaveCount(0);
    await tab.goto("/agents");
    await expect(tab.getByRole("gridcell", { name: worker.name })).toBeVisible();
    expect(asked).toEqual([]);
    expect(refused).toEqual([]);

    // The control: an admin's own token shows the chip on the same page.
    await api.put(`/api/users/${user.id}/roles`, { roles: ["admin"] });
    await tab.goto(`/agents/${worker.id}`);
    await expect(chip(tab)).toHaveText("Shared key");
  });

  test("an older API shows the page as before", async ({ page, clean }) => {
    // The suite's API runs in dev mode, which bypasses the version gate.
    await page.route("**/api/stats", async (route) => {
      const response = await route.fetch({ maxRetries: 2 });
      await route.fulfill({ response, json: { ...(await response.json()), devMode: false } });
    });
    await page.route("**/health", (route) =>
      route.fulfill({ json: { status: "ok", version: "2.23.0" } }),
    );
    const asked = credentialRequests(page);
    const statsLoaded = page.waitForResponse("**/api/stats");
    await page.goto(`/agents/${worker.id}`);
    await expect(page.getByRole("heading", { name: worker.name })).toBeVisible();
    await statsLoaded;
    await expect(chip(page)).toHaveCount(0);
    expect(asked).toEqual([]);
    await clean.assertClean();
  });

  test("an API that refuses include=credential shows no chip and no error", async ({ page }) => {
    let refusals = 0;
    await page.route("**/api/agents**include=credential", async (route) => {
      await route.fulfill({ status: 400, json: { error: "Invalid query" } });
      refusals += 1;
    });
    await page.goto(`/agents/${worker.id}`);
    await expect(page.getByRole("heading", { name: worker.name })).toBeVisible();
    await expect.poll(() => refusals).toBe(1);
    await expect(chip(page)).toHaveCount(0);
    await page.goto("/agents");
    await expect(page.getByRole("gridcell", { name: worker.name })).toBeVisible();
    await expect.poll(() => refusals).toBe(2);
    await expect(page.getByText("Shared key", { exact: true })).toHaveCount(0);
    await expect(page.getByText("Invalid query")).toHaveCount(0);
  });

  test("the list marks shared key workers once a worker has its own token", async ({
    page,
    api,
    swarm,
    seed,
    clean,
  }) => {
    test.skip(!seed, "remote run without seed");
    const other = { id: crypto.randomUUID(), name: `e2e-own-${worker.id.slice(0, 8)}` };
    await register(swarm.apiUrl, swarm.apiKey, other.id, other.name);
    const row = (name: string) =>
      page
        .locator('.ag-cell[col-id="name"]')
        .filter({ has: page.getByText(name, { exact: true }) });
    const marks = page.getByText("Shared key", { exact: true });
    const loadList = async () => {
      const answered = page.waitForResponse((response) =>
        response.url().endsWith("/api/agents?include=credential"),
      );
      await page.goto("/agents");
      await answered;
      await expect(row(worker.name)).toBeVisible();
    };
    try {
      // Nobody has an own token: nothing new to see.
      await loadList();
      await expect(marks).toHaveCount(0);

      const { plaintext } = await api.post<{ plaintext: string }>(
        `/api/agents/${other.id}/token`,
        {},
      );
      await register(swarm.apiUrl, plaintext, other.id, other.name);
      await loadList();
      await expect(row(worker.name).getByText("Shared key", { exact: true })).toBeVisible();
      await expect(row(other.name).getByText(/key|token$/i)).toHaveCount(0);
      await expect(page.getByText("Own token", { exact: true })).toHaveCount(0);

      await page.setViewportSize({ width: 390, height: 844 });
      const phoneRow = page.getByRole("list", { name: "Agents" }).getByRole("listitem");
      await expect(phoneRow.filter({ hasText: worker.name })).toContainText("Shared key");
      await clean.assertClean();
    } finally {
      await api.delete(`/api/agents/${other.id}/token`);
      // The next test must not see an own token here: the worker is back on the shared key.
      await register(swarm.apiUrl, swarm.apiKey, other.id, other.name);
    }
  });

  test("the dialog fits a phone", async ({ page, clean }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`/agents/${worker.id}`);
    const dialog = page.getByRole("dialog");
    const fits = async () => {
      const box = await dialog.boundingBox();
      expect(box?.x).toBeGreaterThanOrEqual(0);
      expect((box?.x ?? 0) + (box?.width ?? 0)).toBeLessThanOrEqual(390);
      expect(await dialog.evaluate((node) => node.scrollWidth - node.clientWidth)).toBe(0);
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth),
      ).toBeLessThanOrEqual(0);
    };
    await chip(page).click();
    await expect(dialog.getByRole("button", { name: "Create token" })).toBeVisible();
    await fits();
    await dialog.getByRole("button", { name: "Create token" }).click();
    await expect(tokenField(page)).toBeInViewport();
    await expect(dialog.getByRole("button", { name: "Copy token" })).toBeInViewport();
    await fits();
    await dialog.getByRole("button", { name: "Done" }).click();
    await expect(dialog).toHaveCount(0);
    await clean.assertClean();
  });
});
