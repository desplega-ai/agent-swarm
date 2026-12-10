import { randomUUID } from "node:crypto";
import type { Page } from "@playwright/test";
import { expect, test } from "../fixtures";

/**
 * A verification's green check sits in the reply's action row, beside Copy. With
 * evidence the check is itself the evidence link: Tab reaches it, its tooltip shows
 * the claim, and Enter follows the evidence. Hover still shows "Open check"; a tap
 * toggles the tooltip.
 *
 * The API hides `verifies` on reads while `CITATION_VERIFIES_ENABLED` is off (the
 * default), so the session and task reads get the citation injected.
 */

const EVIDENCE = "https://evidence.example.com/checks/run-1";
const CLAIM = "release page loads 200 at abc123";
const CITATION = {
  index: 1,
  kind: "url",
  ref: EVIDENCE,
  label: "Release check",
  resolvedUrl: EVIDENCE,
  verified: "unchecked",
  verifies: CLAIM,
};

interface SwarmTarget {
  apiUrl: string;
  apiKey: string;
}

/** A finished session whose reply claims a fix. */
async function finishedSession(
  api: { post<T>(path: string, body: unknown): Promise<T> },
  swarm: SwarmTarget,
  userId: string,
): Promise<string> {
  const { id: agentId } = await api.post<{ id: string }>("/api/agents", {
    name: `verifies-worker-${randomUUID().slice(0, 8)}`,
    isLead: false,
  });
  const { id } = await api.post<{ id: string }>("/api/tasks", {
    task: `e2e verified check ${randomUUID().slice(0, 8)}`,
    source: "ui",
    requestedByUserId: userId,
    agentId,
    routingReason: "human_pinned",
  });
  const headers = {
    Authorization: `Bearer ${swarm.apiKey}`,
    "Content-Type": "application/json",
    "X-Agent-ID": agentId,
  };
  expect((await fetch(`${swarm.apiUrl}/api/poll`, { headers })).ok).toBe(true);
  const finish = await fetch(`${swarm.apiUrl}/api/tasks/${id}/finish`, {
    method: "POST",
    headers,
    body: JSON.stringify({ status: "completed", output: "Release fixed." }),
  });
  expect(finish.ok).toBe(true);
  return id;
}

/** Adds the verification to the session and task reads, and serves the evidence page. */
async function injectVerification(page: Page, taskId: string): Promise<void> {
  // A session read can sit under another id than the task: match every session
  // read and decorate the task wherever it appears.
  const isRead = (path: string) =>
    path === `/api/tasks/${taskId}` || /^\/api\/sessions\/[^/]+$/.test(path);
  await page.route(
    (url) => isRead(url.pathname),
    async (route) => {
      if (route.request().method() !== "GET") return route.continue();
      const response = await route.fetch();
      const json = await response.json();
      const tasks = "root" in json ? [json.root, ...(json.chain ?? [])] : [json];
      for (const task of tasks) if (task?.id === taskId) task.citations = [CITATION];
      await route.fulfill({ response, json });
    },
  );
  await page
    .context()
    .route(`${EVIDENCE}**`, (route) =>
      route.fulfill({ contentType: "text/html", body: "<title>Evidence</title>evidence" }),
    );
}

test.describe("desktop", () => {
  test.beforeEach(({ seed, isMobile }) => {
    test.skip(!seed, "remote run without seed");
    test.skip(isMobile, "desktop layout, see the phone test");
  });

  test("Tab reaches the check and Enter follows the evidence", async ({
    page,
    api,
    swarm,
    seed,
    clean,
  }) => {
    const id = await finishedSession(api, swarm, seed!.user.id);
    await injectVerification(page, id);
    await page.goto(`/sessions/${id}`);

    const reply = page.locator('[data-slot="swarm-reply"]');
    await expect(reply).toContainText("Release fixed.");
    const check = reply.getByLabel(`Verified: ${CLAIM}`);
    const tooltip = page.getByRole("tooltip").filter({ hasText: CLAIM });

    // From the action before it, Tab lands on the check and opens its tooltip.
    await expect(async () => {
      await reply.getByRole("button", { name: "Copy message" }).focus();
      await page.keyboard.press("Tab");
      await expect(check).toBeFocused({ timeout: 1000 });
    }).toPass();
    await expect(tooltip).toBeVisible();

    const popup = page.waitForEvent("popup");
    await page.keyboard.press("Enter");
    expect((await popup).url()).toBe(EVIDENCE);
    await page.bringToFront();

    // The check sits in the action row, never in the sources line.
    await expect(check).toHaveRole("link");
    await expect(page.locator('[data-slot="citation-sources"]')).toContainText("Release check");
    await expect(
      page.locator('[data-slot="citation-sources"]').getByLabel(/^Verified/),
    ).toHaveCount(0);

    // Hover shows the claim and "Open check", which a click follows.
    await page.mouse.move(0, 0);
    await check.hover();
    await expect(tooltip).toBeVisible();
    const opened = page.waitForEvent("popup");
    await page.getByRole("link", { name: "Open check ↗" }).click();
    expect((await opened).url()).toBe(EVIDENCE);
    await clean.assertClean();
  });

  test("the task page puts the check beside Copy answer", async ({
    page,
    api,
    swarm,
    seed,
    clean,
  }) => {
    const id = await finishedSession(api, swarm, seed!.user.id);
    await injectVerification(page, id);
    await page.goto(`/tasks/${id}`);
    const outcome = page.locator('[data-slot="transcript-outcome"]').filter({ visible: true });
    const check = outcome.getByLabel(`Verified: ${CLAIM}`);
    // The page refetches the task while it settles: retry from Copy answer.
    await expect(async () => {
      await outcome.getByRole("button", { name: "Copy answer" }).focus();
      await page.keyboard.press("Tab");
      await expect(check).toBeFocused({ timeout: 1000 });
    }).toPass();
    const popup = page.waitForEvent("popup");
    await page.keyboard.press("Enter");
    expect((await popup).url()).toBe(EVIDENCE);
    await clean.assertClean();
  });
});

test.describe("phone", () => {
  test.beforeEach(({ seed, isMobile }) => {
    test.skip(!seed, "remote run without seed");
    test.skip(!isMobile, "phone layout");
  });

  test("a tap on the check shows the claim, and Open check follows it", async ({
    page,
    api,
    swarm,
    seed,
    clean,
  }) => {
    const id = await finishedSession(api, swarm, seed!.user.id);
    await injectVerification(page, id);
    await page.goto(`/sessions/${id}`);
    const reply = page.locator('[data-slot="swarm-reply"]');
    const check = reply.getByLabel(`Verified: ${CLAIM}`);
    const tooltip = page.getByRole("tooltip").filter({ hasText: CLAIM });

    // The tap opens the tooltip and does not follow the link.
    let popups = 0;
    page.on("popup", () => popups++);
    await check.tap();
    await expect(tooltip).toBeVisible();
    expect(popups).toBe(0);
    const popup = page.waitForEvent("popup");
    await page.getByRole("link", { name: "Open check ↗" }).tap();
    expect((await popup).url()).toBe(EVIDENCE);
    await clean.assertClean();
  });
});
