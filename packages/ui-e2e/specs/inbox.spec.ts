import type { Locator, Page } from "@playwright/test";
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

async function removeConfig(api: Api, keys: string[]) {
  const { configs } = await api.get<{ configs: { id: string; key: string }[] }>(
    "/api/config?scope=global",
  );
  for (const row of configs) if (keys.includes(row.key)) await api.delete(`/api/config/${row.id}`);
}

/** Sets the flag. `null` removes the key. */
async function setFlag(api: Api, value: "true" | "false" | null) {
  if (!value) return removeConfig(api, [FLAG]);
  await api.put("/api/config", { scope: "global", key: FLAG, value, isSecret: false });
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

/** The merge request of a task, as a worker reports it. */
interface TaskVcs {
  vcsProvider: string;
  vcsRepo: string;
  vcsNumber: number;
  vcsUrl: string;
}

/** Runs sessions of the person as a lead of its own: the result of a worker first goes to the lead. */
async function sessionRunner(api: Api, swarm: Swarm, userId: string) {
  const name = `inbox-${Date.now()}`;
  const { id: agentId } = await api.post<{ id: string }>("/api/agents", { name, isLead: true });
  const agent = { "X-Agent-ID": agentId };
  const run = async (title: string, end: Record<string, string>, vcs: TaskVcs[] = []) => {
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
    for (const body of vcs) await callAs(swarm, agent, "PATCH", `/api/tasks/${id}/vcs`, body);
    await callAs(swarm, agent, "POST", `/api/tasks/${id}/finish`, end);
    return id;
  };
  return {
    /** The last merge request is the main one. */
    finished: (title: string, ...vcs: TaskVcs[]) =>
      run(title, { status: "completed", output: `The result of **${title}**` }, vcs),
    failed: (title: string) =>
      run(title, { status: "failed", failureReason: `No access for ${title}` }),
    close: () => callAs(swarm, agent, "POST", "/close", {}),
  };
}

const GITLAB = { GITLAB_WEBHOOK_SECRET: "e2e-inbox", GITLAB_DISABLE: "false" };

/** A merge request, and what GitLab tells the swarm about it. */
async function mergeRequest(api: Api, swarm: Swarm, title: string) {
  for (const [key, value] of Object.entries(GITLAB)) {
    await api.put("/api/config", { scope: "global", key, value, isSecret: false });
  }
  const iid = Date.now() % 1_000_000;
  const project = "https://gitlab.com/acme/shop";
  const url = `${project}/-/merge_requests/${iid}`;
  const say = (action: "open" | "approved" | "merge") =>
    fetch(`${swarm.apiUrl}/api/gitlab/webhook`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Gitlab-Token": GITLAB.GITLAB_WEBHOOK_SECRET,
        "X-Gitlab-Event": "Merge Request Hook",
      },
      body: JSON.stringify({
        object_kind: "merge_request",
        event_type: "merge_request",
        user: { id: 1, name: "Robin", username: "robin", avatar_url: "" },
        project: {
          id: 1,
          name: "shop",
          path_with_namespace: "acme/shop",
          web_url: project,
          default_branch: "main",
        },
        object_attributes: {
          id: iid,
          iid,
          title,
          description: "",
          state: action === "merge" ? "merged" : "opened",
          action,
          source_branch: "fix",
          target_branch: "main",
          url,
          updated_at: new Date().toISOString(),
        },
      }),
    });
  // The swarm reads its configuration again a moment after the change.
  await expect.poll(async () => (await say("open")).status).toBe(200);
  return {
    name: `shop!${iid}`,
    url,
    vcs: { vcsProvider: "gitlab", vcsRepo: "acme/shop", vcsNumber: iid, vcsUrl: url },
    approve: async () => expect((await say("approved")).status).toBe(200),
    merge: async () => expect((await say("merge")).status).toBe(200),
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

/** Counts the reads of the inbox. The bell uses `/api/inbox-state`, which does not count. */
function countInboxCalls(page: Page) {
  const calls = { count: 0 };
  page.on("request", (request) => {
    if (/^\/api\/inbox(\/|$)/.test(new URL(request.url()).pathname)) calls.count += 1;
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

/** Holds the story of an item back until `send`. */
async function holdStory(page: Page) {
  let send = () => {};
  const sent = new Promise<void>((resolve) => {
    send = resolve;
  });
  await page.route(/\/api\/inbox\/items\//, async (route) => {
    await sent;
    await route.fallback();
  });
  return () => send();
}

const topOf = async (item: Locator) => (await item.boundingBox())?.y ?? 0;

const receipt = (page: Page, text: string) => page.locator("output", { hasText: text });

/** On a phone: each control of the page is 44 px high, and nothing is wider than the screen. */
async function expectBigControls(page: Page) {
  const small = await page
    .locator("main")
    .locator("button:visible, a:visible, [role=radio]:visible")
    .evaluateAll((controls) =>
      controls
        // A control that moves can measure 43.99.
        .filter((control) => Math.round(control.getBoundingClientRect().height) < 44)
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
    // Its story is here too: an item that left has none.
    const line = page.getByRole("list", { name: "Timeline" }).filter({ has: agent });
    await expect(line.getByText("Agent continues")).toBeVisible();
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

test("the filter shows one kind of thing, and the one before is one click away", async ({
  page,
  api,
  seed,
  swarm,
  clean,
}) => {
  await setFlag(api, "true");
  const sessions = await sessionRunner(api, swarm, seed!.user.id);
  await sessions.finished("Write the plan");
  await sessions.failed("Send the plan");
  await askApproval(api, "Merge the plan");
  await page.goto("/inbox");
  await expect(card(page, "Merge the plan")).toBeVisible();
  const filter = page.getByRole("group", { name: "Filter" });

  // It opens under the pointer, and shows how many things each choice has.
  await filter.getByRole("button", { name: "All 3" }).hover();
  for (const name of ["Approvals 1", "Problems 1", "Reviews 1", "Dashboard 2", "Swarm 1"]) {
    await expect(filter.getByRole("button", { name })).toBeVisible();
  }
  await filter.getByRole("button", { name: "Reviews 1" }).click();
  await expect(card(page, "Write the plan")).toBeVisible();
  await expect(page.getByRole("button", { name: "1 of 1" })).toBeVisible();

  // Back to all: the open item stays open.
  await filter.getByRole("button", { name: "Back to All, 3" }).click();
  await expect(page.getByRole("button", { name: "3 of 3" })).toBeVisible();
  await expect(card(page, "Write the plan")).toBeVisible();
  await expect(filter.getByRole("button", { name: "Back to Reviews, 1" })).toBeVisible();
  await page.mouse.move(700, 500);
  await expect(filter.getByRole("button", { name: "Problems 1" })).toHaveCount(0);

  // The same with the keyboard. Escape changes nothing.
  await page.keyboard.press("f");
  await expect(filter.getByRole("button", { name: "Problems 1" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(filter.getByRole("button", { name: "Problems 1" })).toHaveCount(0);
  await page.keyboard.press("f");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("ArrowDown");
  await expect(filter.getByRole("button", { name: "Problems 1" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(filter.getByRole("button", { name: "Problems 1" })).toBeFocused();
  await expect(card(page, "Send the plan")).toBeVisible();

  // The last problem leaves: the page says so, and Undo brings it back.
  const clear = page.getByRole("heading", { name: "Problems: all clear" });
  await page.keyboard.press("e");
  await expect(clear).toBeVisible();
  await expect(page.getByText("2 other things need you.")).toBeVisible();
  // The item is gone, not on its way out.
  await expect(page.getByRole("article")).toHaveCount(0);
  await page.keyboard.press("z");
  await expect(card(page, "Send the plan")).toBeVisible();
  await page.keyboard.press("e");
  await expect(clear).toBeVisible();
  await page.getByRole("button", { name: "Show all" }).click();
  await expect(card(page, "Merge the plan")).toBeFocused();
  await expect(filter.getByRole("button", { name: "All 2" })).toBeVisible();
  await clean.assertClean();
  await sessions.close();
});

test("sessions on one merge request are one item, which closes when it is merged", async ({
  page,
  api,
  seed,
  swarm,
}) => {
  await setFlag(api, "true");
  const sessions = await sessionRunner(api, swarm, seed!.user.id);
  const suffix = Date.now();
  const [first, second] = [`Find the bug ${suffix}`, `Fix the bug ${suffix}`];
  try {
    const mr = await mergeRequest(api, swarm, "Fix the cart");
    await sessions.finished(first, mr.vcs);
    await sessions.finished(second, mr.vcs);
    await page.goto("/inbox");
    const item = card(page, second);
    await expect(page.getByRole("button", { name: "1 of 1" })).toBeVisible();
    await expect(item.getByRole("img", { name: "GitLab" })).toBeVisible();
    await expect(item.getByRole("link", { name: `${mr.name} Fix the cart` })).toHaveAttribute(
      "href",
      mr.url,
    );
    await expect(item.getByText("Open", { exact: true })).toBeVisible();
    await expect(item.getByRole("link", { name: /^2 sessions/ })).toBeVisible();

    await mr.merge();
    await expect(page.getByRole("heading", { name: "Nothing needs you" })).toBeVisible(NEXT_POLL);
    await page.getByRole("button", { name: "1 closed" }).click();
    const shelf = page.getByRole("dialog", { name: "Closed" });
    await expect(shelf.getByText(`Merged just now: ${mr.name}`)).toBeVisible();
    await shelf.getByRole("button", { name: `Bring back: ${second}` }).click();
    await expect(shelf).toHaveCount(0);
    await expect(item.getByText("Merged", { exact: true })).toBeVisible();

    // Done answers for both sessions.
    await page.keyboard.press("e");
    await expect(item).toHaveCount(0);
    await expect
      .poll(async () => {
        const person = { "X-Swarm-User-Id": seed!.user.id };
        const { counts } = await callAs(swarm, person, "GET", "/api/inbox");
        return counts.queue + counts.closed;
      }, NEXT_POLL)
      .toBe(0);
  } finally {
    await removeConfig(api, Object.keys(GITLAB));
    await sessions.close();
  }
});

test("the story of an item comes after it, and the item keeps its place", async ({
  page,
  api,
  seed,
  swarm,
  clean,
}) => {
  await setFlag(api, "true");
  const sessions = await sessionRunner(api, swarm, seed!.user.id);
  const suffix = Date.now();
  const [first, second] = [`Find the bug ${suffix}`, `Fix the bug ${suffix}`];
  try {
    const mr = await mergeRequest(api, swarm, "Fix the cart");
    await sessions.finished(first, mr.vcs);
    await sessions.finished(second, mr.vcs);
    const send = await holdStory(page);
    await page.goto("/inbox");
    const item = card(page, second);
    const line = page.getByRole("list", { name: "Timeline" });
    await expect(item).toBeFocused();
    // The place that the item has after its move into the page.
    await page.waitForTimeout(400);
    const place = await topOf(item);
    await expect(line.getByRole("button")).toHaveCount(await item.getByRole("button").count());
    send();
    const earlier = line.getByRole("button", { name: "1 earlier" });
    await expect(earlier).toBeVisible();
    await expect(line.getByRole("link", { name: second })).toBeVisible();
    await expect(line.getByText("Closed", { exact: true })).toBeVisible();
    expect(await topOf(item)).toBeCloseTo(place, 0);

    // The history opens over the item, and a stop shows its events. Closed, the item is back.
    await expect(line.getByText(`opened ${mr.name}`)).toHaveCount(0);
    await earlier.click();
    await expect(line.getByText(`opened ${mr.name}`)).toBeVisible();
    await line
      .getByRole("button", { name: /^2 events/ })
      .last()
      .click();
    await expect(line.getByText("You started")).toBeVisible();
    await line.getByRole("button", { name: "2 events", exact: true }).click();
    await line.getByRole("button", { name: "Hide 1 earlier" }).click();
    await expect(line.getByText(`opened ${mr.name}`)).toHaveCount(0);
    await expect.poll(async () => Math.abs((await topOf(item)) - place)).toBeLessThan(1);
    await clean.assertClean();
  } finally {
    await removeConfig(api, Object.keys(GITLAB));
    await sessions.close();
  }
});

test("the keyboard brings each control into view while the history is open", async ({
  page,
  api,
  seed,
  swarm,
}) => {
  await setFlag(api, "true");
  await page.setViewportSize({ width: 1280, height: 500 });
  const sessions = await sessionRunner(api, swarm, seed!.user.id);
  const title = `Fix the bug ${Date.now()}`;
  try {
    const mr = await mergeRequest(api, swarm, "Fix the cart");
    for (let n = 1; n <= 6; n += 1) await sessions.finished(`${title}, part ${n}`, mr.vcs);
    await page.goto("/inbox");
    const good = card(page, `${title}, part 6`).getByRole("button", { name: "Looks good" });
    const hide = page.getByRole("button", { name: "Hide 5 earlier" });
    const press = async (key: string, until: Locator) => {
      for (let stop = 0; stop < 12; stop += 1) {
        await page.keyboard.press(key);
        // Longer than a move of the page.
        await page.waitForTimeout(400);
        await expect(page.locator("main :focus")).toBeInViewport({ ratio: 1 });
        if (await until.evaluate((control) => control === document.activeElement)) return;
      }
    };
    const earlier = page.getByRole("button", { name: "5 earlier" });
    await expect(earlier).toBeVisible();
    await expect(card(page, `${title}, part 6`)).toBeFocused();
    await press("Shift+Tab", earlier);
    await page.keyboard.press("Enter");
    await expect(hide).toBeFocused();
    await page.waitForTimeout(400);
    await expect(good).not.toBeInViewport();
    await press("Tab", good);
    await expect(good).toBeFocused();
    await press("Shift+Tab", hide);
    await press("Shift+Tab", page.getByRole("link", { name: `${mr.name}` }).first());
  } finally {
    await removeConfig(api, Object.keys(GITLAB));
    await sessions.close();
  }
});

test("the other things of an item stand under it, until something happens to them", async ({
  page,
  api,
  seed,
  swarm,
}) => {
  await setFlag(api, "true");
  const sessions = await sessionRunner(api, swarm, seed!.user.id);
  const title = `Move the shop ${Date.now()}`;
  try {
    const other = await mergeRequest(api, swarm, "Move the prices");
    const main = await mergeRequest(api, swarm, "Move the cart");
    const quiet = Array.from({ length: 6 }, (_, n) => ({
      ...main.vcs,
      vcsNumber: n + 1,
      vcsUrl: main.url.replace(/\d+$/, `${n + 1}`),
    }));
    await sessions.finished(title, other.vcs, ...quiet, main.vcs);
    await page.goto("/inbox");
    const things = card(page, title).getByRole("list", { name: "Related" });
    const line = page.getByRole("list", { name: "Timeline" });
    await expect(things.getByRole("link")).toHaveCount(6);
    await things.getByRole("button", { name: "1 more" }).click();
    await expect(things.getByRole("link")).toHaveCount(7);
    await expect(things.getByText(other.name)).toBeVisible();
    await expect(things.getByText(main.name)).toHaveCount(0);

    // It comes to the line without a reload. What stands on the line stays there.
    await line.getByRole("button", { name: /^2 events/ }).click();
    await expect(line.getByText("You started")).toBeVisible();
    await other.approve();
    await expect(line.getByText(`approved ${other.name}`)).toBeVisible(NEXT_POLL);
    await expect(things.getByRole("link")).toHaveCount(6);
    await expect(things.getByText(other.name)).toHaveCount(0);
    await expect(line.getByText(`opened ${main.name}`)).toBeVisible();
    await expect(line.getByText("You started")).toBeVisible();
  } finally {
    await removeConfig(api, Object.keys(GITLAB));
    await sessions.close();
  }
});

test("the story does not move a question while the person writes the answer", async ({
  page,
  api,
  seed,
  swarm,
}) => {
  await setFlag(api, "true");
  const sessions = await sessionRunner(api, swarm, seed!.user.id);
  const sourceTaskId = await sessions.finished("Name the product");
  // So low that the history needs more room than there is over the question.
  await page.setViewportSize({ width: 1280, height: 500 });
  await askApproval(api, "Which name is best?", {
    sourceTaskId,
    questions: [{ id: "name", type: "text", label: "The name", required: true }],
  });
  const send = await holdStory(page);
  await page.goto("/inbox");
  const item = card(page, "Which name is best?");
  await item.getByRole("textbox").fill("Acme");
  await page.waitForTimeout(400);
  const place = await topOf(item);
  send();
  await expect(page.getByText("Agent continues")).toBeVisible();
  expect(await topOf(item)).toBeCloseTo(place, 0);
  await expect(item.getByRole("textbox")).toBeFocused();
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

  // The filter opens with a tap, and a tap elsewhere closes it.
  const filter = page.getByRole("group", { name: "Filter" });
  await filter.getByRole("button", { name: "All 3" }).click();
  await expect(filter.getByRole("button", { name: "Reviews 1" })).toBeVisible();
  await expectBigControls(page);
  await page.mouse.click(330, 700);
  await expect(filter.getByRole("button", { name: "Reviews 1" })).toHaveCount(0);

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
  await page
    .getByRole("list", { name: "Timeline" })
    .getByRole("button", { name: /^2 events/ })
    .click();
  await expect(page.getByText("You started")).toBeVisible();
  await expectBigControls(page);

  await result.getByRole("button", { name: "Later" }).click();
  await page
    .getByRole("dialog")
    .getByRole("button", { name: /^Tomorrow/ })
    .click();
  const undo = receipt(page, "Back on").getByRole("button", { name: "Undo" });
  await expect(undo).toBeVisible();
  // The sheet hides the page while it closes, and then the item is on its way out.
  await expect(page.getByRole("article")).toHaveCount(1);
  await expect(result).toHaveCount(0);
  expect((await undo.boundingBox())?.height).toBeGreaterThanOrEqual(44);
  await undo.click();
  await expect(result).toBeVisible();
  await sessions.close();
});
