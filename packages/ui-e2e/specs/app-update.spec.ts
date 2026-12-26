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
  const cancels: string[] = [];
  page.on("request", (request) => {
    if (request.method() === "POST" && /\/api\/tasks\/[^/]+\/cancel$/.test(request.url())) {
      cancels.push(request.url());
    }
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

  // A failed upload withdraws the draft (cancel) and leaves it `cancelled`,
  // so the send counts only when the draft is promoted and nothing cancelled it.
  const promoted = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" && response.url().endsWith("/promote-draft"),
    { timeout: 15_000 },
  );
  release();
  await expect.poll(() => uploads.length, { timeout: 15_000 }).toBe(4);
  expect(followUpId).not.toBeNull();
  const promotion = await promoted;
  expect(promotion.ok()).toBe(true);
  const promotedStatus = ((await promotion.json()) as { status: string }).status;
  expect(["draft", "cancelled"]).not.toContain(promotedStatus);
  expect(cancels).toEqual([]);
  const stored = await api.get<{ status: string }>(`/api/tasks/${followUpId}`);
  expect(["draft", "cancelled"]).not.toContain(stored.status);
  expect(await sameDocument(page)).toBe(true);

  // The send settled: the next page change loads the new build. Leaving the
  // sessions view expands the icon rail again, a beat after the URL changed
  // (seconds on a starved runner). Click only once the expanded nav is there:
  // a click that resolved the rail's link keeps that handle, and the link is
  // hidden as soon as the nav grows, so the click waits out the test timeout.
  await expect(page.getByRole("button", { name: "Collapse sidebar" })).toBeVisible({
    timeout: 30_000,
  });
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

/** A promise and the function that resolves it. */
function gate() {
  let open = () => {};
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, opened };
}

/**
 * Answers `/version.json` reads in turn: `answers[n]` is the n-th read's
 * build (null: the real manifest of the running build). A read in `hold`
 * waits for its gate, and `answered[n]` opens once its answer reached the tab.
 */
async function manifestReads(
  page: Page,
  answers: (string | null)[],
  hold: Record<number, Promise<void>>,
) {
  let reads = 0;
  const answered = answers.map(() => gate());
  await page.route("**/version.json*", async (route) => {
    const n = reads++;
    const buildId = answers[n] ?? null;
    const response = buildId ? null : await route.fetch({ maxRetries: 2 });
    await hold[n];
    await (response
      ? route.fulfill({ response })
      : route.fulfill({ json: { buildId, version: "9.9.9" } }));
    answered[n]?.open();
  });
  return { reads: () => reads, answered: answered.map((g) => g.opened) };
}

/** Two frames: the answer's JSON is read and the header re-rendered. */
async function nextFrames(page: Page) {
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  );
}

test("a late answer about the running build keeps the newer deploy pending", async ({
  page,
  swarm,
}) => {
  await forceHealth(page, swarm.apiUrl, "ok");
  // Read 0 (the running build) answers after read 1 (a new deploy).
  const late = gate();
  const versions = await manifestReads(page, [null, "e2e-next-build"], { 0: late.opened });
  await page.clock.install();
  await page.goto("/tasks");

  await focusTab(page);
  await expect.poll(versions.reads).toBe(1);
  await page.clock.fastForward(31_000);
  await focusTab(page);
  const updateDot = page.getByRole("button", { name: UPDATE_LABEL });
  await expect(updateDot).toBeVisible();

  late.open();
  await versions.answered[0];
  await nextFrames(page);
  await expect(updateDot).toBeVisible();

  // The next page change loads the new build.
  await markDocument(page);
  await page.getByRole("link", { name: "Schedules" }).first().click();
  await expect(page).toHaveURL(/\/schedules$/);
  await expect.poll(() => sameDocument(page)).toBe(false);
});

test("a late answer about a rolled-back deploy does not bring it back", async ({ page, swarm }) => {
  await forceHealth(page, swarm.apiUrl, "ok");
  // Read 0 finds a new deploy. Read 1 finds it too, but answers after read 2
  // found the running build again (the deploy was rolled back).
  const late = gate();
  const versions = await manifestReads(page, ["e2e-next-build", "e2e-next-build", null], {
    1: late.opened,
  });
  await page.clock.install();
  await page.goto("/tasks");

  await focusTab(page);
  const updateDot = page.getByRole("button", { name: UPDATE_LABEL });
  await expect(updateDot).toBeVisible();
  await page.clock.fastForward(31_000);
  await focusTab(page);
  await expect.poll(versions.reads).toBe(2);
  await page.clock.fastForward(31_000);
  await focusTab(page);
  await expect(updateDot).toBeHidden();

  late.open();
  await versions.answered[1];
  await nextFrames(page);
  await expect(updateDot).toBeHidden();
  await expect(page.getByRole("button", { name: "Swarm health: All systems go" })).toBeVisible();

  await markDocument(page);
  await page.getByRole("link", { name: "Schedules" }).first().click();
  await expect(page).toHaveURL(/\/schedules$/);
  expect(await sameDocument(page)).toBe(true);
});

/**
 * Comb on and connected against a stubbed agent-fs server: `/api/fs/keys`
 * mints this browser's key, and agent-fs answers an empty drive.
 */
async function stubConnectedComb(page: Page, apiUrl: string, baseURL: string) {
  const agentFs = `${baseURL}/e2e-agent-fs`;
  await page.route(`${apiUrl}/status`, async (route) => {
    const response = await route.fetch({ maxRetries: 2 });
    const body = await response.json();
    body.health = "ok";
    body.agent_fs = {
      ...(body.agent_fs ?? {}),
      configured: true,
      comb: {
        enabled: true,
        reason: null,
        api_url: agentFs,
        live_url: agentFs,
        org_id: "e2e-org",
        drive_id: "e2e-drive",
        review_follow_ups: false,
        service_user_id: null,
      },
    };
    await route.fulfill({ response, json: body });
  });
  const account = {
    agentFsUserId: "e2e-fs-user",
    email: "e2e-fs-user@example.com",
    displayName: "e2e fs user",
    orgId: "e2e-org",
    driveId: "e2e-drive",
  };
  await page.route(`${apiUrl}/api/fs/me`, (route) =>
    route.fulfill({ json: { status: "ready", ...account } }),
  );
  await page.route(`${apiUrl}/api/fs/keys`, (route) =>
    route.fulfill({
      status: 201,
      json: { ...account, apiKey: "e2e-fs-key", keyId: "e2e-key", label: "e2e" },
    }),
  );
  await page.route(`${agentFs}/health`, (route) =>
    route.fulfill({ json: { version: "0.19.0", features: [], maxUploadBytes: 52_428_800 } }),
  );
  await page.route(`${agentFs}/orgs/*/ops`, (route) =>
    route.fulfill({ json: { entries: [], comments: [], items: [], results: [], total: 0 } }),
  );
  return agentFs;
}

test("a held Comb upload, outside React Query, keeps a page change client-side", async ({
  page,
  swarm,
  baseURL,
}) => {
  const agentFs = await stubConnectedComb(page, swarm.apiUrl, baseURL as string);
  await serveManifest(page, () => ({ buildId: "e2e-next-build", version: "9.9.9" }));
  const arrived = gate();
  const held = gate();
  await page.route(`${agentFs}/orgs/*/drives/*/files/*/raw`, async (route) => {
    if (route.request().method() !== "PUT") return route.fallback();
    arrived.open();
    await held.opened;
    return route.fulfill({ status: 201, json: { version: 1, path: "/notes.txt", size: 5 } });
  });

  await page.goto("/file/~/e2e-org/e2e-drive/");
  await focusTab(page);
  await expect(page.getByRole("button", { name: UPDATE_LABEL })).toBeVisible();
  const upload = page.getByRole("button", { name: "Upload files" });
  await expect(upload).toBeEnabled();
  await markDocument(page);

  await page.locator('input[type="file"][multiple]').setInputFiles({
    name: "notes.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("notes"),
  });
  await arrived.opened;
  // Comb's upload queue is no React Query mutation: only the write count guards this.
  await page.getByRole("link", { name: "Schedules" }).first().click();
  await expect(page).toHaveURL(/\/schedules$/);
  expect(await sameDocument(page)).toBe(true);

  // A cancelled upload ends as "Uploaded 0 files": only a landed one names 1.
  held.open();
  await expect(page.getByText("Uploaded 1 file", { exact: true })).toBeVisible();
  expect(await sameDocument(page)).toBe(true);

  await page.getByRole("link", { name: "Workflows" }).first().click();
  await expect(page).toHaveURL(/\/workflows$/);
  await expect.poll(() => sameDocument(page)).toBe(false);
});

test("a pending mutation with no write in flight keeps a page change client-side", async ({
  page,
  api,
  swarm,
  seed,
}) => {
  test.skip(!seed, "needs the seeded session user");
  await forceHealth(page, swarm.apiUrl, "ok");
  await serveManifest(page, () => ({ buildId: "e2e-next-build", version: "9.9.9" }));
  const source = await api.post<{ id: string }>("/api/tasks", {
    task: `e2e retry during update ${randomUUID().slice(0, 8)}`,
    source: "ui",
    requestedByUserId: seed!.user.id,
    tags: ["e2e"],
  });
  await api.post(`/api/tasks/${source.id}/cancel`, {});

  // Retry reads the full task (a GET) before it creates the copy: hold that
  // read, so the mutation is pending while no write is in flight.
  let armed = false;
  const arrived = gate();
  const held = gate();
  await page.route(`${swarm.apiUrl}/api/tasks/${source.id}`, async (route) => {
    if (!armed || route.request().method() !== "GET") return route.fallback();
    arrived.open();
    await held.opened;
    return route.fallback();
  });

  await page.goto(`/tasks/${source.id}`);
  await focusTab(page);
  await expect(page.getByRole("button", { name: UPDATE_LABEL })).toBeVisible();
  const retry = page.getByRole("button", { name: "Retry", exact: true }).first();
  await expect(retry).toBeVisible();
  await markDocument(page);

  // Arm the hold only when the page has its task: the page's own first read is the same GET, and
  // a held one leaves the loading skeleton with no Retry button.
  const retry = page.getByRole("button", { name: "Retry", exact: true }).first();
  await expect(retry).toBeVisible();
  armed = true;
  await retry.click();
  await arrived.opened;
  await page.getByRole("link", { name: "Schedules" }).first().click();
  await expect(page).toHaveURL(/\/schedules$/);
  expect(await sameDocument(page)).toBe(true);
  // Until the task page unmounts, Retry's onSuccess still moves to the copy:
  // a page change after the send settled, so it full-loads the new build.
  await expect(page.getByRole("button", { name: "Retry", exact: true })).toHaveCount(0);

  const created = gate();
  let copy: { status: number; id?: string } | null = null;
  await page.route(`${swarm.apiUrl}/api/tasks`, async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    const response = await route.fetch();
    copy = { status: response.status(), id: ((await response.json()) as { id?: string }).id };
    await route.fulfill({ response });
    created.open();
  });
  held.open();
  await created.opened;
  expect(copy).toMatchObject({ status: 201 });
  expect(copy!.id).toBeTruthy();
  expect(copy!.id).not.toBe(source.id);
  expect(await sameDocument(page)).toBe(true);

  await page.getByRole("link", { name: "Workflows" }).first().click();
  await expect(page).toHaveURL(/\/workflows$/);
  await expect.poll(() => sameDocument(page)).toBe(false);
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
