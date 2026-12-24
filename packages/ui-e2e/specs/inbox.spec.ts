import type { Page } from "@playwright/test";
import { expect, test } from "../fixtures";

const FLAG = "AS_FF_NEW_INBOX";
/** The page asks again every 10 s. An answer goes out after 5 s. */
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

type Swarm = { apiUrl: string; apiKey: string };
type Marks = { itemType: string; itemId: string }[];

/** Calls the API as an agent, or as a person. */
async function callAs(
  swarm: Swarm,
  who: { "X-Agent-ID": string } | { "X-Swarm-User-Id": string },
  method: string,
  path: string,
  body?: unknown,
) {
  const response = await fetch(`${swarm.apiUrl}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${swarm.apiKey}`,
      "Content-Type": "application/json",
      ...who,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  expect(response.ok, `${method} ${path}: ${response.status}`).toBe(true);
  return response.status === 204 ? null : response.json();
}

/** Runs sessions of the person as a lead of its own: the result of a worker first goes to the lead. */
async function sessionRunner(api: Api, swarm: Swarm, userId: string) {
  const name = `inbox-${Date.now()}`;
  const { id: agentId } = await api.post<{ id: string }>("/api/agents", { name, isLead: true });
  const agent = { "X-Agent-ID": agentId };
  const run = async (title: string, end: Record<string, string>) => {
    const { id } = await api.post<{ id: string }>("/api/tasks", {
      task: title,
      source: "ui",
      requestedByUserId: userId,
      agentId,
      routingReason: "human_pinned",
    });
    await expect
      .poll(async () => (await callAs(swarm, agent, "GET", "/api/poll")).trigger?.taskId)
      .toBe(id);
    await callAs(swarm, agent, "POST", `/api/tasks/${id}/finish`, end);
    return id;
  };
  return {
    finished: (title: string) =>
      run(title, { status: "completed", output: `The result of **${title}**` }),
    failed: (title: string) =>
      run(title, { status: "failed", failureReason: `No access for ${title}` }),
    close: () => callAs(swarm, agent, "POST", "/close", {}),
  };
}

/** Other specs share this API: mark their sessions Done, so that the inbox starts empty. */
async function emptyInbox(swarm: Swarm, userId: string) {
  const person = { "X-Swarm-User-Id": userId };
  for (const shelf of ["queue", "later"]) {
    const { items } = await callAs(swarm, person, "GET", `/api/inbox?shelf=${shelf}&limit=200`);
    const marks = (items as { marks: Marks }[]).flatMap((item) => item.marks);
    if (marks.length === 0) continue;
    await callAs(swarm, person, "PATCH", "/api/inbox-state/bulk", {
      userId,
      items: marks.map((mark) => ({ ...mark, status: "done" })),
    });
  }
}

/** Counts the writes of Done and Later. */
function countWrites(page: Page) {
  const writes = { count: 0 };
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === "/api/inbox-state/bulk") writes.count += 1;
  });
  return writes;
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

const receipt = (page: Page, text: string) => page.locator("output", { hasText: text });

/** On a phone: each control of the page is 44 px high, and nothing is wider than the screen. */
async function expectBigControls(page: Page) {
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
}

test.beforeEach(async ({ api, seed, swarm }) => {
  test.skip(!seed, "remote run without seed");
  await cancelApprovals(api);
  await emptyInbox(swarm, seed!.user.id);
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
  const firstId = await askApproval(api, first);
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

    // It leaves at once, and the next one takes its place and the focus.
    await expect(card(page, second)).toBeVisible();
    await expect(card(page, first)).toHaveCount(0);
    await expect(card(page, second)).toBeFocused();
    await expect(receipt(page, "Approved")).toBeVisible();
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
    await expect(receipt(page, "Rejected")).toBeVisible();
    const { approvalRequest } = await api.get<{ approvalRequest: { status: string } }>(
      `/api/approval-requests/${firstId}`,
    );
    expect(approvalRequest.status).toBe("approved");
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
  await page.route(/\/api\/inbox\?/, (route) => (down ? route.abort() : route.fallback()));
  await page.goto("/inbox");
  await expect(page.getByText("The inbox did not load")).toBeVisible(NEXT_POLL);
  down = false;
  await page.getByRole("button", { name: "Try again" }).click();
  await expect(card(page, "Merge the first one")).toBeVisible();

  // An answer that fails brings the item back, with what the person picked.
  await page.route(/\/respond$/, (route) => route.abort());
  const approve = card(page, "Merge the first one").getByRole("radio", { name: "Approve" });
  await approve.click();
  await card(page, "Merge the first one").getByRole("button", { name: "Submit" }).click();
  await expect(card(page, "Merge the second one")).toBeVisible();
  await receipt(page, "Back in the queue: Merge the first one")
    .getByRole("button", { name: "Show" })
    .click(NEXT_POLL);
  await expect(card(page, "Merge the first one").getByRole("alert")).toHaveText(
    "Not sent. Try again.",
  );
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

test("a result waits until the person says Done, and Undo takes that back", async ({
  page,
  api,
  seed,
  swarm,
  clean,
}) => {
  await setFlag(api, "true");
  const sessions = await sessionRunner(api, swarm, seed!.user.id);
  const title = `Write the report ${Date.now()}`;
  const id = await sessions.finished(title);
  const writes = countWrites(page);
  await page.goto("/inbox");
  const item = card(page, title);
  await expect(item.getByText(`The result of ${title}`)).toBeVisible();

  await item.getByRole("button", { name: "Looks good" }).click();
  await expect(item).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Nothing needs you" })).toBeVisible();
  await receipt(page, "Marked done").getByRole("button", { name: "Undo" }).click();
  await expect(item).toBeFocused();
  // Longer than the time of Undo: nothing went out.
  await page.waitForTimeout(5_500);
  expect(writes.count).toBe(0);

  // The same with the keyboard, and then the answer goes out.
  await page.keyboard.press("a");
  await expect(item).toHaveCount(0);
  await page.keyboard.press("z");
  await expect(item).toBeVisible();
  await page.keyboard.press("e");
  await expect(item).toHaveCount(0);
  await expect.poll(() => writes.count, NEXT_POLL).toBe(1);

  // Sessions has the same state. There, the person opens it again, and it waits in the inbox.
  await page.goto(`/sessions/${id}`);
  await expect(page.getByText("In Done")).toBeVisible();
  await callAs(swarm, { "X-Swarm-User-Id": seed!.user.id }, "PATCH", "/api/inbox-state/bulk", {
    userId: seed!.user.id,
    items: [{ itemType: "to_read", itemId: id, status: "open" }],
  });
  await page.goto("/inbox");
  await expect(item).toBeVisible();
  await clean.assertClean();
  await sessions.close();
});

test("a problem goes to Later, comes back, and starts again", async ({
  page,
  api,
  seed,
  swarm,
}) => {
  await setFlag(api, "true");
  const sessions = await sessionRunner(api, swarm, seed!.user.id);
  const title = `Send the invoice ${Date.now()}`;
  await sessions.failed(title);
  await page.goto("/inbox");
  const item = card(page, title);
  await expect(item.getByText(`No access for ${title}`)).toBeVisible();

  // A write that fails brings the item back, with the reason.
  await page.route(/\/api\/inbox-state\/bulk/, (route) => route.abort());
  await item.getByRole("button", { name: "Done" }).click();
  await expect(item).toHaveCount(0);
  await expect(item.getByRole("alert")).toHaveText("Not sent. Try again.", NEXT_POLL);
  await page.unroute(/\/api\/inbox-state\/bulk/);

  await item.getByRole("button", { name: "Later" }).click();
  await page.getByRole("menuitem", { name: /^Tomorrow/ }).click();
  await expect(item).toHaveCount(0);
  await expect(receipt(page, "Back on")).toBeVisible();
  await page.getByRole("button", { name: "1 later" }).click(NEXT_POLL);
  const shelf = page.getByRole("dialog", { name: "Later" });
  await expect(shelf.getByText("at 09:00")).toBeVisible();
  await shelf.getByRole("button", { name: `Bring back: ${title}` }).click();
  await expect(shelf).toHaveCount(0);
  await expect(item).toBeVisible();

  // Retry: the session runs again, so it is under Working and needs nobody.
  await page.keyboard.press("a");
  await expect(receipt(page, "Started again")).toBeVisible();
  await page.getByRole("button", { name: /^\d+ working$/ }).click();
  await expect(page.getByRole("dialog", { name: "Working" }).getByText(title)).toBeVisible(
    NEXT_POLL,
  );
  await sessions.close();
});

test("a new task starts from the inbox, and an item that comes does not lose its text", async ({
  page,
  api,
  seed,
  swarm,
}) => {
  await setFlag(api, "true");
  const sessions = await sessionRunner(api, swarm, seed!.user.id);
  const task = `Find a name for the project ${Date.now()}`;
  await page.goto("/inbox");
  const field = page.getByRole("textbox", { name: "New task" });
  // The editor replaced the plain field that stands in while it loads.
  await expect(field).toHaveAttribute("contenteditable", "true");
  await page.keyboard.press("n");
  await expect(field).toBeFocused();
  await field.pressSequentially(task);
  await sessions.finished("Write the summary");

  const dialog = page.getByRole("dialog", { name: "New task" });
  await expect(dialog.getByRole("textbox", { name: "New task" })).toHaveText(task, NEXT_POLL);
  const created = page.waitForResponse(
    (response) => response.request().method() === "POST" && /\/api\/tasks$/.test(response.url()),
  );
  await dialog.getByRole("button", { name: "Start" }).click();
  const { id } = await (await created).json();
  await expect(dialog).toHaveCount(0);
  await expect(receipt(page, "The lead starts on it")).toBeVisible();
  await expect(card(page, "Write the summary")).toBeVisible();

  await page.getByRole("button", { name: "1 of 1" }).click();
  const queue = page.getByRole("dialog", { name: "What waits for you" });
  await queue.getByRole("button", { name: /^Working/ }).click();
  await expect(queue.getByText(task)).toBeVisible();
  await api.post(`/api/tasks/${id}/cancel`, { reason: "end of the test" });
  await sessions.close();
});

test("on a phone, the queue opens from below and each control is 44 px high", async ({
  page,
  api,
  seed,
  swarm,
}) => {
  await setFlag(api, "true");
  const sessions = await sessionRunner(api, swarm, seed!.user.id);
  await sessions.finished("Write the phone report");
  await askApproval(api, "Merge the phone fix");
  await askApproval(api, "Merge the tablet fix");
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/inbox");
  await expect(
    card(page, "Merge the phone fix").getByRole("button", { name: "Submit" }),
  ).toBeVisible();
  await expectBigControls(page);

  await page.getByRole("button", { name: "1 of 3" }).click();
  await page
    .getByRole("dialog")
    .getByRole("button", { name: /Merge the tablet fix/ })
    .click();
  await expect(card(page, "Merge the tablet fix")).toBeVisible();
  await page.getByRole("button", { name: /^Next: Write the phone report/ }).click();
  const result = card(page, "Write the phone report");
  await expect(page.getByRole("button", { name: "3 of 3" })).toBeVisible();
  // The item before it is gone, not on its way out.
  await expect(page.getByRole("article")).toHaveCount(1);
  await expectBigControls(page);

  await result.getByRole("button", { name: "Later" }).click();
  await page
    .getByRole("dialog")
    .getByRole("button", { name: /^Tomorrow/ })
    .click();
  await expect(result).toHaveCount(0);
  const undo = receipt(page, "Back on").getByRole("button", { name: "Undo" });
  expect((await undo.boundingBox())?.height).toBeGreaterThanOrEqual(44);
  await undo.click();
  await expect(result).toBeVisible();
  await sessions.close();
});
