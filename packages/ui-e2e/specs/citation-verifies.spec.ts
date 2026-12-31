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
 * The API hides `verifies` on reads while `CITATION_VERIFIES_ENABLED` is off, so
 * the session and task reads get the citations injected whatever the switch says.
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

// A cold session page reads whoami before the session, so its reply can land
// past the 5 s expect default on a loaded runner (over 7 s seen in a merge queue).
const COLD_LOAD = 15_000;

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
  citations: readonly (Omit<typeof CITATION, "resolvedUrl"> & {
    resolvedUrl: string | null;
  })[] = [CITATION],
): Promise<void> {
  // A session read can sit under another id than the task: match every session
  // read (including `/extras`, which merges over `view=core`) and decorate the
  // task wherever it appears.
  const isRead = (path: string) =>
    path === `/api/tasks/${taskId}` || /^\/api\/sessions\/[^/]+(\/extras)?$/.test(path);
  await page.route(
    (url) => isRead(url.pathname),
    async (route) => {
      if (route.request().method() !== "GET") return route.continue();
      const response = await route.fetch({ maxRetries: 2 });
      const json = await response.json();
      if ("tasks" in json && json.tasks && typeof json.tasks === "object") {
        if (taskId in json.tasks) {
          json.tasks[taskId] = { ...json.tasks[taskId], citations };
        }
      } else {
        const tasks = "root" in json ? [json.root, ...(json.chain ?? [])] : [json];
        for (const task of tasks) if (task?.id === taskId) task.citations = citations;
      }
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
    await expect(reply).toContainText("Release fixed", { timeout: COLD_LOAD });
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
    await expect(reply).toContainText("Release fixed", { timeout: COLD_LOAD });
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
    await expect(reply).toContainText("Release fixed", { timeout: COLD_LOAD });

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
    // The session read brings the task's first transcript row (the result sent
    // to the lead). Hold it until the check has focus: that row must not
    // remount the outcome, which drops the focus.
    let releaseSession = () => {};
    const sessionReleased = new Promise<void>((resolve) => {
      releaseSession = resolve;
    });
    await page.route(
      (url) => url.pathname.startsWith("/api/sessions/"),
      async (route) => {
        await sessionReleased;
        await route.fallback();
      },
    );
    await page.goto(`/tasks/${id}`);
    const outcome = page.locator('[data-slot="transcript-outcome"]').filter({ visible: true });
    const check = outcome.getByLabel(`Verified: ${CLAIM}`);
    // The page refetches the task while it settles: retry from Copy answer.
    await expect(async () => {
      await outcome.getByRole("button", { name: "Copy answer" }).focus();
      await page.keyboard.press("Tab");
      await expect(check).toBeFocused({ timeout: 1000 });
    }).toPass();
    releaseSession();
    await expect(page.getByRole("link", { name: /Result sent to/ })).toBeVisible();
    await expect(check).toBeFocused();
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

  test("tapping a 20-claim grouped footer check opens a scrollable popover whose first and last sources activate on touch", async ({
    page,
    api,
    swarm,
    seed,
    clean,
  }) => {
    const claims = Array.from({ length: 20 }, (_, i) => {
      const n = i + 1;
      const url = `https://evidence.example.com/checks/claim-${n}`;
      return {
        index: n,
        kind: "url" as const,
        ref: url,
        label: `Source ${n}`,
        resolvedUrl: url,
        verified: "unchecked" as const,
        verifies: `distinct claim ${n} holds`,
      };
    });
    const output = claims.map((c) => `Check ${c.index} passed [citation:${c.index}].`).join(" ");
    const id = await finishedSession(api, swarm, seed!.user.id, output);
    await injectVerification(page, id, claims);
    await page.goto(`/sessions/${id}`);

    const reply = page.locator('[data-slot="swarm-reply"]');
    await expect(reply).toContainText("Check 20 passed", { timeout: COLD_LOAD });

    // Inline checks stay one per claim and tapping one still opens only its own single-claim tooltip.
    const text = reply.locator("[data-outcome-text]");
    await expect(text.locator("a, button")).toHaveCount(20);
    const firstInline = text.getByLabel("Verified: distinct claim 1 holds");
    await expect(firstInline).toHaveCount(1);
    await firstInline.tap();
    const inlineTip = page.getByRole("tooltip").filter({ hasText: "distinct claim 1 holds" });
    await expect(inlineTip).toBeVisible();
    await expect(inlineTip).not.toContainText("distinct claim 2 holds");
    await reply.getByText("Check 2 passed").tap();
    await expect(inlineTip).toBeHidden();

    // Footer collapses all 20 claims into one button.
    const footerChecks = reply.locator('[data-slot="verified-checks"]');
    const check = footerChecks.getByRole("button", { name: "Verified: 20 claims" });
    await expect(footerChecks.locator("a, button")).toHaveCount(1);
    await expect(check).toBeVisible();

    // Tapping opens the scrollable popover inside the viewport (not the unscrollable tooltip).
    await check.tap();
    const list = page.getByRole("dialog", { name: "Verified: 20 claims" });
    await expect(list).toBeVisible();
    await expect(page.getByRole("tooltip")).toHaveCount(0);

    const viewport = page.viewportSize()!;
    const listBox = (await list.boundingBox())!;
    expect(listBox.y).toBeGreaterThanOrEqual(0);
    expect(listBox.y + listBox.height).toBeLessThanOrEqual(viewport.height);
    const scrollable = await list.evaluate((el) => el.scrollHeight > el.clientHeight);
    expect(scrollable).toBe(true);

    // Reach and activate the first source at the top end.
    const firstLink = list.getByRole("link", { name: "Source 1 ↗" });
    const firstBox = (await firstLink.boundingBox())!;
    expect(firstBox.y).toBeGreaterThanOrEqual(Math.max(0, listBox.y));
    expect(firstBox.y + firstBox.height).toBeLessThanOrEqual(
      Math.min(viewport.height, listBox.y + listBox.height),
    );
    const firstPopup = page.waitForEvent("popup");
    await firstLink.tap();
    expect((await firstPopup).url()).toBe(claims[0]!.resolvedUrl);
    await page.bringToFront();

    // Scroll to the bottom end and reach/activate the 20th source.
    if (!(await list.isVisible())) await check.tap();
    await expect(list).toBeVisible();
    const scrolled = await list.evaluate((el) => {
      el.scrollTop = el.scrollHeight;
      return el.scrollTop;
    });
    expect(scrolled).toBeGreaterThan(0);

    const lastLink = list.getByRole("link", { name: "Source 20 ↗" });
    const currentListBox = (await list.boundingBox())!;
    const lastBox = (await lastLink.boundingBox())!;
    expect(lastBox.y).toBeGreaterThanOrEqual(Math.max(0, currentListBox.y));
    expect(lastBox.y + lastBox.height).toBeLessThanOrEqual(
      Math.min(viewport.height, currentListBox.y + currentListBox.height),
    );
    const lastPopup = page.waitForEvent("popup");
    await lastLink.tap();
    expect((await lastPopup).url()).toBe(claims[19]!.resolvedUrl);
    await page.bringToFront();

    // Tapping outside closes the popover and does not leave a stray tooltip open.
    const outsideY = currentListBox.y > 20 ? 10 : viewport.height - 10;
    await page.touchscreen.tap(10, outsideY);
    await expect(list).toBeHidden();
    await expect(page.getByRole("tooltip")).toHaveCount(0);
    await clean.assertClean();
  });

  test("tapping a single claim with 35 linkless sources and one URL opens a scrollable popover with the link in the viewport", async ({
    page,
    api,
    swarm,
    seed,
    clean,
  }) => {
    const mixed = [
      ...Array.from({ length: 35 }, (_, i) => ({
        index: i + 1,
        kind: "memory",
        ref: `mem-${i + 1}`,
        label: `Note ${i + 1}`,
        resolvedUrl: null,
        verified: "unchecked",
        verifies: CLAIM,
      })),
      {
        index: 36,
        kind: "url",
        ref: EVIDENCE,
        label: "Final proof",
        resolvedUrl: EVIDENCE,
        verified: "unchecked",
        verifies: CLAIM,
      },
    ];
    const id = await finishedSession(api, swarm, seed!.user.id, "Release fixed [citation:1].");
    await injectVerification(page, id, mixed);
    await page.goto(`/sessions/${id}`);

    const reply = page.locator('[data-slot="swarm-reply"]');
    await expect(reply).toContainText("Release fixed", { timeout: COLD_LOAD });

    const check = reply
      .locator('[data-slot="verified-checks"]')
      .getByRole("button", { name: `Verified: ${CLAIM}` });
    await expect(check).toBeVisible();

    await check.tap();
    const list = page.getByRole("dialog", { name: `Verified: ${CLAIM}` });
    await expect(list).toBeVisible();
    await expect(page.getByRole("tooltip")).toHaveCount(0);

    const viewport = page.viewportSize()!;
    const listBox = (await list.boundingBox())!;
    expect(listBox.y).toBeGreaterThanOrEqual(0);
    expect(listBox.y + listBox.height).toBeLessThanOrEqual(viewport.height);
    expect(await list.evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true);

    const scrolled = await list.evaluate((el) => {
      el.scrollTop = el.scrollHeight;
      return el.scrollTop;
    });
    expect(scrolled).toBeGreaterThan(0);

    const link = list.getByRole("link", { name: "Final proof ↗" });
    const currentListBox = (await list.boundingBox())!;
    const linkBox = (await link.boundingBox())!;
    expect(linkBox.y).toBeGreaterThanOrEqual(Math.max(0, currentListBox.y));
    expect(linkBox.y + linkBox.height).toBeLessThanOrEqual(
      Math.min(viewport.height, currentListBox.y + currentListBox.height),
    );
    const popup = page.waitForEvent("popup");
    await link.tap();
    expect((await popup).url()).toBe(EVIDENCE);
    await page.bringToFront();
    await clean.assertClean();
  });
});
