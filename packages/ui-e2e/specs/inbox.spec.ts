import type { Page } from "@playwright/test";
import { expect, test } from "../fixtures";

const FLAG = "AS_FF_NEW_INBOX";
/** The page asks again every 10 s. */
const NEXT_POLL = { timeout: 20_000 };

type Api = {
  get: <T>(path: string) => Promise<T>;
  put: <T>(path: string, body: unknown) => Promise<T>;
  post: <T>(path: string, body: unknown) => Promise<T>;
  delete: <T>(path: string) => Promise<T>;
};

/** Sets the flag. `null` removes the key. */
async function setFlag(api: Api, value: "true" | "false" | null) {
  if (value) {
    await api.put("/api/config", { scope: "global", key: FLAG, value, isSecret: false });
    return;
  }
  const { configs } = await api.get<{ configs: { id: string; key: string }[] }>(
    "/api/config?scope=global",
  );
  for (const row of configs) if (row.key === FLAG) await api.delete(`/api/config/${row.id}`);
}

/** Other specs share this API: take away the approvals that they left. */
async function cancelApprovals(api: Api) {
  const { approvalRequests } = await api.get<{ approvalRequests: { id: string }[] }>(
    "/api/approval-requests?status=pending",
  );
  for (const { id } of approvalRequests) await api.post(`/api/approval-requests/${id}/cancel`, {});
}

async function askApproval(api: Api, title: string, extra: Record<string, unknown> = {}) {
  const { approvalRequest } = await api.post<{ approvalRequest: { id: string } }>(
    "/api/approval-requests",
    {
      title,
      questions: [
        {
          id: "go",
          type: "approval",
          label: "Merge now?",
          description: `Why: ${title}`,
          required: true,
        },
      ],
      approvers: { policy: "any" },
      ...extra,
    },
  );
  return approvalRequest.id;
}

async function answerAs(api: Api, id: string) {
  await api.post(`/api/approval-requests/${id}/respond`, {
    responses: { go: { approved: true } },
  });
}

/** Counts `GET /api/inbox`. The bell uses `/api/inbox-state`, which does not count. */
function countInboxCalls(page: Page) {
  const calls = { count: 0 };
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === "/api/inbox") calls.count += 1;
  });
  return calls;
}

const sidebarEntry = (page: Page) =>
  page
    .locator('[data-sidebar="menu-item"]')
    .filter({ has: page.locator('a[href="/inbox"], a[href^="/inbox?"]') });

/** The inbox in the search, with the search open. */
async function searchEntry(page: Page) {
  await page.keyboard.press("ControlOrMeta+k");
  const search = page.getByRole("dialog");
  await search.getByRole("combobox").fill("inbox");
  // The search answered: this entry matches the word at any time.
  await expect(search.getByRole("option").first()).toBeVisible();
  return search.getByRole("option", { name: /^Inbox/ });
}

const card = (page: Page, title: string) => page.getByRole("article", { name: title });

test.beforeEach(async ({ api, seed }) => {
  test.skip(!seed, "remote run without seed");
  await cancelApprovals(api);
});

test.afterEach(async ({ api, seed }) => {
  if (!seed) return;
  await setFlag(api, null);
  await cancelApprovals(api);
});

test("without its flag, the inbox does not show and sends no request", async ({ page, api }) => {
  const calls = countInboxCalls(page);
  for (const value of [null, "false"] as const) {
    await setFlag(api, value);
    for (const path of ["/", "/approval-requests", "/sessions"]) {
      await page.goto(path);
      await expect(page.getByRole("link", { name: "Home", exact: true }).first()).toBeVisible();
      await expect(page.getByRole("button", { name: /^Notifications/ })).toBeVisible();
      await expect(sidebarEntry(page)).toHaveCount(0);
    }
    await page.goto("/inbox");
    // The route goes to the first page of the sidebar.
    await expect(page).not.toHaveURL(/\/inbox/);
    await expect(page.locator("main").first()).toBeVisible();
    await expect(await searchEntry(page)).toHaveCount(0);
  }
  expect(calls.count).toBe(0);
});

test("a person answers what waits, one at a time, until nothing needs them", async ({
  page,
  api,
  seed,
  clean,
}) => {
  const suffix = Date.now();
  const first = `Merge the payment fix ${suffix}`;
  const second = `Merge the login fix ${suffix}`;
  const agentId = seed!.agents.workerB;
  await setFlag(api, "true");
  await askApproval(api, first);
  await askApproval(api, second);
  await api.put(`/api/agents/${agentId}/credential-status`, {
    ready: false,
    missing: ["E2E_KEY"],
  });
  try {
    await page.goto("/");
    await expect(sidebarEntry(page).getByText("Alpha")).toBeVisible();
    await (await searchEntry(page)).first().click();
    await expect(page).toHaveURL(/\/inbox$/);

    // The oldest one, with its reason and the answer form.
    await expect(card(page, first).getByText(`Why: ${first}`)).toBeVisible();
    await expect(page.getByRole("button", { name: "1 of 3" })).toBeVisible();
    await card(page, first).getByRole("radio", { name: "Approve" }).click();
    await card(page, first).getByRole("button", { name: "Submit" }).click();

    // It leaves, and the next one takes its place and the focus.
    await expect(card(page, second)).toBeVisible();
    await expect(card(page, first)).toHaveCount(0);
    await expect(card(page, second)).toBeFocused();
    await expect(page.locator("output", { hasText: "Approved" })).toBeVisible();
    await expect(page.getByRole("button", { name: "1 of 2" })).toBeVisible();

    // Then the agent, which only its own page can help.
    await page.keyboard.press("j");
    const agent = page.getByRole("article", { name: /waits for credentials$/ });
    await expect(agent.getByText("Missing E2E_KEY")).toBeVisible();
    await expect(agent.getByRole("link", { name: "Open agent" })).toHaveAttribute(
      "href",
      `/agents/${agentId}`,
    );
    await api.put(`/api/agents/${agentId}/credential-status`, { ready: true });
    await expect(card(page, second)).toBeVisible(NEXT_POLL);

    await card(page, second).getByRole("radio", { name: "Reject" }).click();
    await card(page, second).getByRole("button", { name: "Submit" }).click();
    await expect(page.getByRole("heading", { name: "Nothing needs you" })).toBeVisible();
    await expect(page.locator("output", { hasText: "Rejected" })).toBeVisible();
    await clean.assertClean();
  } finally {
    await api.put(`/api/agents/${agentId}/credential-status`, { ready: true });
  }
});

test("a flag that goes off elsewhere hides the inbox at once", async ({ page, api }) => {
  await setFlag(api, "true");
  await askApproval(api, "Merge it");
  await page.goto("/inbox");
  await expect(card(page, "Merge it")).toBeVisible();

  // The browser holds a stored "on", and the server answers late with "off".
  await setFlag(api, "false");
  await page.route(/\/api\/config\?scope=global/, async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    await route.fallback();
  });
  const calls = countInboxCalls(page);
  await page.goto("/inbox");
  await expect(card(page, "Merge it")).toHaveCount(0);
  await expect(sidebarEntry(page)).toHaveCount(0);
  await expect(page).not.toHaveURL(/\/inbox/);
  await expect(sidebarEntry(page)).toHaveCount(0);
  await page.unroute(/\/api\/config\?scope=global/);
  // Neither the search nor Recent keeps the page.
  await expect(await searchEntry(page)).toHaveCount(0);
  expect(calls.count).toBe(0);
});

test("Home, Approvals and the bell do not change with the flag", async ({ page, api }) => {
  const title = `Merge the shared fix ${Date.now()}`;
  await askApproval(api, title);
  for (const value of ["false", "true"] as const) {
    await setFlag(api, value);
    await page.goto("/");
    await expect(sidebarEntry(page)).toHaveCount(value === "true" ? 1 : 0);
    await expect(page.getByRole("region", { name: "Needs you" }).getByText(title)).toBeVisible();
    await expect(page.getByRole("link", { name: "Approvals", exact: true })).toBeVisible();
    await page.getByRole("button", { name: /^Notifications/ }).click();
    await expect(page.getByRole("heading", { name: "Notifications" })).toBeVisible();
    await page.keyboard.press("Escape");
    await page.goto("/approval-requests");
    await expect(page.locator("main").getByText(title).first()).toBeVisible();
  }
});

test("the inbox says it when the swarm does not answer, and when somebody was first", async ({
  page,
  api,
}) => {
  await setFlag(api, "true");
  const first = await askApproval(api, "Merge the first one");
  await askApproval(api, "Merge the second one");
  let down = true;
  await page.route(/\/api\/inbox$/, (route) => (down ? route.abort() : route.fallback()));
  await page.goto("/inbox");
  await expect(page.getByText("The inbox did not load")).toBeVisible(NEXT_POLL);
  down = false;
  await page.getByRole("button", { name: "Try again" }).click();
  await expect(card(page, "Merge the first one")).toBeVisible();

  // A failed answer stays in the form, with what the person picked.
  await page.route(/\/respond$/, (route) => route.abort());
  const approve = card(page, "Merge the first one").getByRole("radio", { name: "Approve" });
  await approve.click();
  await card(page, "Merge the first one").getByRole("button", { name: "Submit" }).click();
  await expect(page.getByText("Not sent. Try again.")).toBeVisible();
  await expect(approve).toBeChecked();

  // The list stays, and says that it is old.
  down = true;
  await expect(page.getByText("Not live: the swarm does not answer.")).toBeVisible(NEXT_POLL);
  await expect(card(page, "Merge the first one")).toBeVisible();

  await answerAs(api, first);
  down = false;
  await expect(card(page, "Merge the second one")).toBeVisible(NEXT_POLL);
  await expect(page.getByText("Somebody else answered this first.")).toBeVisible();
  await expect(page.getByText("Not live: the swarm does not answer.")).toHaveCount(0);
});

test("the keyboard reaches a control under the fold of a tall item, and it stays in view", async ({
  page,
  api,
}) => {
  await setFlag(api, "true");
  await page.setViewportSize({ width: 1280, height: 600 });
  const reason = Array.from({ length: 30 }, (_, i) => `Reason ${i + 1}.`).join("\n\n");
  await askApproval(api, "Merge the long one", {
    questions: [
      { id: "go", type: "approval", label: "Merge now?", description: reason, required: true },
    ],
  });
  await page.goto("/inbox");
  const item = card(page, "Merge the long one");
  const approve = item.getByRole("radio", { name: "Approve" });
  await expect(item).toBeFocused();
  await expect(approve).not.toBeInViewport();
  // The time of the item and the marks of the form come first.
  for (let stop = 0; stop < 6; stop += 1) {
    await page.keyboard.press("Tab");
    if (await approve.evaluate((radio) => radio === document.activeElement)) break;
  }
  await expect(approve).toBeFocused();
  // Longer than the move back to the top of the item.
  await page.waitForTimeout(600);
  await expect(approve).toBeInViewport({ ratio: 1 });
  await page.keyboard.press("Space");
  await expect(approve).toBeChecked();
  await page.keyboard.press("Tab");
  await page.waitForTimeout(600);
  await expect(item.locator(":focus")).toBeInViewport({ ratio: 1 });
});

test("on a phone, the queue opens from below and each control is 44 px high", async ({
  page,
  api,
}) => {
  await setFlag(api, "true");
  await askApproval(api, "Merge the phone fix");
  await askApproval(api, "Merge the tablet fix");
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/inbox");
  await expect(
    card(page, "Merge the phone fix").getByRole("button", { name: "Submit" }),
  ).toBeVisible();
  const small = await page
    .locator("main")
    .locator("button:visible, a:visible, [role=radio]:visible")
    .evaluateAll((controls) =>
      controls
        .filter((control) => control.getBoundingClientRect().height < 44)
        .map((control) => control.textContent),
    );
  expect(small).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);

  await page.getByRole("button", { name: "1 of 2" }).click();
  await page
    .getByRole("dialog")
    .getByRole("button", { name: /Merge the tablet fix/ })
    .click();
  await expect(card(page, "Merge the tablet fix")).toBeVisible();
  await expect(page.getByRole("button", { name: "2 of 2" })).toBeVisible();
});
