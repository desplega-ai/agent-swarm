import { randomUUID } from "node:crypto";
import type { Page } from "@playwright/test";
import { expect, test } from "../fixtures";

// A pending dashboard update: a faked deploy (a changed `/version.json` plus a
// focus) turns the header dot orange, and the next page change full-loads the
// new build, but never under a send and never after a rollback.

const UPDATE_LABEL = "Swarm health: Dashboard update available";

/** Serves `/version.json` as `buildId`; `null` passes the real manifest through. */
async function serveManifest(page: Page, manifest: () => { buildId: string } | null) {
  await page.route("**/version.json*", (route) => {
    const body = manifest();
    return body ? route.fulfill({ json: body }) : route.fallback();
  });
}

async function forceHealth(page: Page, apiUrl: string, health: "ok" | "degraded") {
  await page.route(`${apiUrl}/status`, async (route) => {
    const response = await route.fetch({ maxRetries: 2 });
    const body = await response.json();
    await route.fulfill({ response, json: { ...body, health } });
  });
}

/** The tab polls `/version.json` on focus. */
async function focusTab(page: Page) {
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
}

/** Marks this document; a full page load drops the mark. */
async function markDocument(page: Page) {
  await page.evaluate(() => {
    (window as unknown as { __e2eSameDocument?: boolean }).__e2eSameDocument = true;
  });
}

async function sameDocument(page: Page): Promise<boolean> {
  return page.evaluate(
    () => (window as unknown as { __e2eSameDocument?: boolean }).__e2eSameDocument === true,
  );
}

test("a page change during a send stays client-side and every file uploads", async ({
  page,
  api,
  seed,
  swarm,
}) => {
  test.skip(!seed, "needs the seeded session user");
  await forceHealth(page, swarm.apiUrl, "ok");
  await serveManifest(page, () => ({ buildId: "e2e-next-build", version: "9.9.9" }));

  const session = await api.post<{ id: string }>("/api/tasks", {
    task: `e2e update during send ${randomUUID().slice(0, 8)}`,
    source: "ui",
    requestedByUserId: seed!.user.id,
    tags: ["e2e"],
  });
  await api.post(`/api/tasks/${session.id}/cancel`, {});

  // Hold every upload until the page change happened.
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const uploads: string[] = [];
  let followUpId: string | null = null;
  await page.route("**/api/fs/tasks/*/files?*", async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    const url = new URL(route.request().url());
    uploads.push(url.searchParams.get("name") ?? "");
    followUpId = decodeURIComponent(url.pathname.split("/")[4] ?? "");
    await held;
    return route.fulfill({
      status: 201,
      json: { id: randomUUID(), name: url.searchParams.get("name"), intent: "user-upload" },
    });
  });
  await page.route("**/api/fs/tasks/*/files", (route) =>
    route.request().method() === "GET"
      ? route.fulfill({ json: { attachments: [] } })
      : route.fallback(),
  );

  await page.goto(`/sessions/${session.id}`);
  await focusTab(page);
  await expect(page.getByRole("button", { name: UPDATE_LABEL })).toBeVisible();
  await markDocument(page);

  const box = page.locator("form").getByRole("textbox");
  await box.click();
  await page.keyboard.type("four files");
  await page.locator('input[type="file"]').setInputFiles(
    [1, 2, 3, 4].map((n) => ({
      name: `notes-${n}.txt`,
      mimeType: "text/plain",
      buffer: Buffer.from(`notes ${n}`),
    })),
  );
  await page.getByRole("button", { name: "Follow up", exact: true }).click();
  await expect(
    page.getByRole("region", { name: "Your message" }).filter({ hasText: "four files" }),
  ).toContainText("Uploading files…");

  // A page change mid-send: client-side, so the send keeps running.
  await page.getByRole("link", { name: "Schedules" }).first().click();
  await expect(page).toHaveURL(/\/schedules$/);
  expect(await sameDocument(page)).toBe(true);

  release();
  await expect.poll(() => uploads.length, { timeout: 15_000 }).toBe(4);
  expect(followUpId).not.toBeNull();
  await expect
    .poll(async () => (await api.get<{ status: string }>(`/api/tasks/${followUpId}`)).status, {
      timeout: 15_000,
    })
    .not.toBe("draft");
  expect(await sameDocument(page)).toBe(true);

  // The send settled: the next page change loads the new build.
  await page.getByRole("link", { name: "Workflows" }).first().click();
  await expect(page).toHaveURL(/\/workflows$/);
  await expect.poll(() => sameDocument(page)).toBe(false);
});

test("a rollback to the running build clears the pending update", async ({ page, swarm }) => {
  await forceHealth(page, swarm.apiUrl, "ok");
  let deployed: string | null = "e2e-next-build";
  await serveManifest(page, () => (deployed ? { buildId: deployed, version: "9.9.9" } : null));
  await page.clock.install();
  await page.goto("/tasks");

  await focusTab(page);
  const updateDot = page.getByRole("button", { name: UPDATE_LABEL });
  await expect(updateDot).toBeVisible();

  // The deploy is rolled back: the manifest names the running build again.
  deployed = null;
  await page.clock.fastForward(31_000);
  await focusTab(page);
  await expect(updateDot).toBeHidden();
  await expect(page.getByRole("button", { name: "Swarm health: All systems go" })).toBeVisible();

  await markDocument(page);
  await page.getByRole("link", { name: "Schedules" }).first().click();
  await expect(page).toHaveURL(/\/schedules$/);
  expect(await sameDocument(page)).toBe(true);
});

test("a healthy update is orange, apart from the yellow of degraded health", async ({
  page,
  swarm,
}) => {
  let health: "ok" | "degraded" = "ok";
  await page.route(`${swarm.apiUrl}/status`, async (route) => {
    const response = await route.fetch({ maxRetries: 2 });
    await route.fulfill({ response, json: { ...(await response.json()), health } });
  });
  await serveManifest(page, () => ({ buildId: "e2e-next-build", version: "9.9.9" }));
  await page.goto("/tasks");
  await focusTab(page);

  const updateDot = page.getByRole("button", { name: UPDATE_LABEL }).locator("span").first();
  await expect(updateDot).toHaveClass(/\bbg-status-warning\b/);

  health = "degraded";
  await page.reload();
  await focusTab(page);
  const degradedDot = page
    .getByRole("button", { name: `Swarm health: Needs attention, Dashboard update available` })
    .locator("span")
    .first();
  await expect(degradedDot).toHaveClass(/\bbg-status-pending\b/);
});

for (const layout of [
  { name: "desktop", viewport: { width: 1440, height: 900 } },
  { name: "phone", viewport: { width: 375, height: 812 } },
] as const) {
  test(`an older API without /status still offers the update on ${layout.name}`, async ({
    page,
    swarm,
  }, testInfo) => {
    await page.setViewportSize(layout.viewport);
    await page.route(`${swarm.apiUrl}/status`, (route) =>
      route.fulfill({ status: 404, json: { error: "Not found" } }),
    );
    await serveManifest(page, () => ({ buildId: "e2e-next-build", version: "9.9.9" }));
    await page.goto("/tasks");
    await focusTab(page);

    const dot = page.getByRole("button", { name: UPDATE_LABEL });
    await expect(dot).toBeVisible();
    await expect(dot.locator("span").first()).toHaveClass(/\bbg-status-warning\b/);
    await dot.click();
    const popover = page.getByRole("dialog", { name: "Dashboard update" });
    await expect(popover).toContainText("Dashboard update:");
    await expect(popover.getByRole("button", { name: "Reload" })).toBeVisible();

    const screenshot = testInfo.outputPath(`update-no-status-${layout.name}.png`);
    await page.screenshot({ path: screenshot });
    await testInfo.attach(`update-no-status-${layout.name}`, {
      path: screenshot,
      contentType: "image/png",
    });
  });
}
