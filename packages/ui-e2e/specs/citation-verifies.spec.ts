import { randomUUID } from "node:crypto";
import type { Page } from "@playwright/test";
import { expect, test } from "../fixtures";

/**
 * A verification's green check sits in the reply's action row, beside Copy, and
 * inline in the text at its marker, which it replaces. With one linked source the
 * check is itself the evidence link: Tab reaches it, its tooltip shows the claim,
 * and Enter follows the evidence. Proofs of the same claim share one check, whose
 * Enter opens their list, so Tab reaches every source. Hover lists the sources by
 * label; a tap toggles the tooltip. Sessions leave verifications out of "Sources".
 *
 * The API hides `verifies` on reads while `CITATION_VERIFIES_ENABLED` is off (the
 * default), so the session and task reads get the citations injected.
 */

const EVIDENCE = "https://evidence.example.com/checks/run-1";
const EVIDENCE_2 = "https://evidence.example.com/checks/ci-2";
const CLAIM = "release page loads 200 at abc123";
const CLAIM_2 = "PR is still open and conflict-free";
const CITATION = {
  index: 1,
  kind: "url",
  ref: EVIDENCE,
  label: "Release check",
  resolvedUrl: EVIDENCE,
  verified: "unchecked",
  verifies: CLAIM,
};
// A second proof of the same claim.
const SECOND = { ...CITATION, index: 2, ref: EVIDENCE_2, label: "CI run", resolvedUrl: EVIDENCE_2 };
// A second, distinct claim.
const OTHER_CLAIM = {
  ...CITATION,
  index: 2,
  ref: EVIDENCE_2,
  label: "PR status",
  resolvedUrl: EVIDENCE_2,
  verifies: CLAIM_2,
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
  output = "Release fixed.",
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
    body: JSON.stringify({ status: "completed", output }),
  });
  expect(finish.ok).toBe(true);
  return id;
}

/** Adds the verifications to the session and task reads, and serves the evidence pages. */
async function injectVerification(
  page: Page,
  taskId: string,
  citations: readonly (typeof CITATION)[] = [CITATION],
): Promise<void> {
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
      for (const task of tasks) if (task?.id === taskId) task.citations = citations;
      await route.fulfill({ response, json });
    },
  );
  await page
    .context()
    .route("https://evidence.example.com/**", (route) =>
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
    const id = await finishedSession(api, swarm, seed!.user.id, "Release fixed [citation:1].");
    await injectVerification(page, id);
    await page.goto(`/sessions/${id}`);

    const reply = page.locator('[data-slot="swarm-reply"]');
    await expect(reply).toContainText("Release fixed");
    const check = reply.locator('[data-slot="verified-checks"]').getByLabel(`Verified: ${CLAIM}`);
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

    // The marker draws as an inline check, not [1], and "Sources" leaves it out.
    await expect(check).toHaveRole("link");
    const text = reply.locator("[data-outcome-text]");
    await expect(text.getByLabel(`Verified: ${CLAIM}`)).toHaveCount(1);
    await expect(text).not.toContainText("[1]");
    await expect(reply.locator('[data-slot="citation-sources"]')).toHaveCount(0);

    // Hover shows the claim and the source by its label, which a click follows.
    await page.mouse.move(0, 0);
    await check.hover();
    await expect(tooltip).toBeVisible();
    const opened = page.waitForEvent("popup");
    await tooltip.getByRole("link", { name: "Release check ↗" }).click();
    expect((await opened).url()).toBe(EVIDENCE);
    await clean.assertClean();
  });

  test("proofs of one claim share a check whose every source Tab reaches", async ({
    page,
    api,
    swarm,
    seed,
    clean,
  }) => {
    const id = await finishedSession(
      api,
      swarm,
      seed!.user.id,
      "Release fixed [citation:2], twice [citation:1].",
    );
    await injectVerification(page, id, [CITATION, SECOND]);
    await page.goto(`/sessions/${id}`);

    const reply = page.locator('[data-slot="swarm-reply"]');
    await expect(reply).toContainText("Release fixed");
    // One check per claim, in the text and in the action row.
    const text = reply.locator("[data-outcome-text]");
    await expect(text.getByLabel(`Verified: ${CLAIM}`)).toHaveCount(1);
    await expect(text).not.toContainText("[1]");
    await expect(text).not.toContainText("[2]");
    const check = reply.locator('[data-slot="verified-checks"]').getByLabel(`Verified: ${CLAIM}`);
    await expect(check).toHaveCount(1);
    await expect(check).toHaveRole("button");

    await expect(async () => {
      await reply.getByRole("button", { name: "Copy message" }).focus();
      await page.keyboard.press("Tab");
      await expect(check).toBeFocused({ timeout: 1000 });
    }).toPass();
    const tooltip = page.getByRole("tooltip").filter({ hasText: CLAIM });
    await expect(tooltip).toContainText("Release check ↗");
    await expect(tooltip).toContainText("CI run ↗");

    // Enter opens the list and Tab walks it; Escape closes it back onto the check.
    const list = page.getByRole("dialog", { name: `Verified: ${CLAIM}` });
    await page.keyboard.press("Enter");
    await expect(list).toBeVisible();
    await page.keyboard.press("Tab");
    await expect(list.getByRole("link", { name: "Release check ↗" })).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(list).toBeHidden();
    await expect(check).toBeFocused();

    // The second source is reachable too, and Enter follows it.
    await page.keyboard.press("Enter");
    await expect(list).toBeVisible();
    await page.keyboard.press("Tab");
    await page.keyboard.press("Tab");
    await expect(list.getByRole("link", { name: "CI run ↗" })).toBeFocused();
    const popup = page.waitForEvent("popup");
    await page.keyboard.press("Enter");
    expect((await popup).url()).toBe(EVIDENCE_2);
    await clean.assertClean();
  });

  test("multiple claims collapse into one footer popover while inline checks stay per-claim", async ({
    page,
    api,
    swarm,
    seed,
    clean,
  }) => {
    const id = await finishedSession(
      api,
      swarm,
      seed!.user.id,
      "Release fixed [citation:1]. Still open [citation:2].",
    );
    await injectVerification(page, id, [CITATION, OTHER_CLAIM]);
    await page.goto(`/sessions/${id}`);

    const reply = page.locator('[data-slot="swarm-reply"]');
    await expect(reply).toContainText("Release fixed");

    // Inline checks stay one per claim and show only their own claim on hover.
    const text = reply.locator("[data-outcome-text]");
    const firstInline = text.getByLabel(`Verified: ${CLAIM}`);
    const secondInline = text.getByLabel(`Verified: ${CLAIM_2}`);
    await expect(firstInline).toHaveCount(1);
    await expect(secondInline).toHaveCount(1);
    await firstInline.hover();
    const inlineTip = page.getByRole("tooltip").filter({ hasText: CLAIM });
    await expect(inlineTip).toBeVisible();
    await expect(inlineTip).not.toContainText(CLAIM_2);
    await page.mouse.move(0, 0);

    // The footer collapses both claims into one button whose popover lists every claim.
    const footerChecks = reply.locator('[data-slot="verified-checks"]');
    const check = footerChecks.getByRole("button", { name: "Verified: 2 claims" });
    await expect(footerChecks.locator("a, button")).toHaveCount(1);
    await expect(check).toBeVisible();

    await expect(async () => {
      await reply.getByRole("button", { name: "Copy message" }).focus();
      await page.keyboard.press("Tab");
      await expect(check).toBeFocused({ timeout: 1000 });
    }).toPass();
    const tooltip = page.getByRole("tooltip").filter({ hasText: "Verified (2)" });
    await expect(tooltip).toContainText(CLAIM);
    await expect(tooltip).toContainText(CLAIM_2);

    const list = page.getByRole("dialog", { name: "Verified: 2 claims" });
    await page.keyboard.press("Enter");
    await expect(list).toBeVisible();
    await expect(list).toContainText(CLAIM);
    await expect(list).toContainText(CLAIM_2);

    await page.keyboard.press("Tab");
    await expect(list.getByRole("link", { name: "Release check ↗" })).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(list.getByRole("link", { name: "PR status ↗" })).toBeFocused();
    const popup = page.waitForEvent("popup");
    await page.keyboard.press("Enter");
    expect((await popup).url()).toBe(EVIDENCE_2);
    await page.bringToFront();

    await page.keyboard.press("Escape");
    await expect(list).toBeHidden();
    await expect(check).toBeFocused();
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

  test("a tap on the check shows the claim, and its source link follows it", async ({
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
    const check = reply.locator('[data-slot="verified-checks"]').getByLabel(`Verified: ${CLAIM}`);
    const tooltip = page.getByRole("tooltip").filter({ hasText: CLAIM });

    // The tap opens the tooltip and does not follow the link.
    let popups = 0;
    page.on("popup", () => popups++);
    await check.tap();
    await expect(tooltip).toBeVisible();
    expect(popups).toBe(0);
    const popup = page.waitForEvent("popup");
    await tooltip.getByRole("link", { name: "Release check ↗" }).tap();
    expect((await popup).url()).toBe(EVIDENCE);
    await clean.assertClean();
  });
});
