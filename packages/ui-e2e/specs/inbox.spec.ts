import type { Locator, Page, Response } from "@playwright/test";
import { expect, test } from "../fixtures";
import { FEEDBACK, openFeedbackPopup, stubFeedback } from "../fixtures/feedback";
import { hold, swipe } from "../fixtures/touch";

const FLAG = "AS_FF_NEW_INBOX";
/** Without live updates, the page asks again every 10 s. An answer goes out after 5 s. */
const NEXT_POLL = { timeout: 20_000 };
/** An event goes out after 1 s, and the page reads at most every 5 s. */
const LIVE = { timeout: 7_500 };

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

/** One question with two answers to pick from. */
const askWhichName = (
  api: Api,
  title = "Which name is best?",
  approvers: Record<string, unknown> = { policy: "any" },
) =>
  askApproval(api, title, {
    approvers,
    questions: [
      {
        id: "name",
        type: "single-select",
        label: "The name",
        options: ["Acme", "Zenith"].map((label) => ({ value: label.toLowerCase(), label })),
        required: true,
      },
    ],
  });

async function answerAs(api: Api, id: string) {
  await api.post(`/api/approval-requests/${id}/respond`, {
    responses: { go: { approved: true } },
  });
}

/** A workflow that asks the same question about each pull request. */
async function pullRequestWatch(api: Api, options = ["Merge it", "Close"], more = "") {
  const name = `pr-watch-${Date.now()}`;
  const trigger = { type: "object", required: ["number"] };
  const { id: workflowId } = await api.post<{ id: string }>("/api/workflows", {
    name,
    definition: {
      nodes: [
        {
          id: "ask",
          type: "human-in-the-loop",
          inputSchema: { type: "object", required: ["trigger"], properties: { trigger } },
          config: {
            title: "PR stalled: acme/shop#{{trigger.number}}",
            questions: [
              {
                id: "go",
                type: "single-select",
                label: `Reason {{trigger.number}}. https://github.com/acme/shop/pull/{{trigger.number}}${more}`,
                options: options.map((label) => ({ value: label, label })),
                required: true,
              },
            ],
            approvers: { policy: "any" },
          },
        },
      ],
    },
  });
  const ids = new Map<number, string>();
  const requestOf = async (number: number) =>
    (
      await api.get<{
        approvalRequest: { status: string; responses: Record<string, unknown> | null };
      }>(`/api/approval-requests/${ids.get(number)}`)
    ).approvalRequest;
  return {
    ids,
    name,
    workflowId,
    /** A run without a number fails. */
    fail: () => api.post(`/api/workflows/${workflowId}/trigger`, {}),
    /** One question for each number, the oldest first. */
    ask: async (...numbers: number[]) => {
      for (const number of numbers) {
        await api.post(`/api/workflows/${workflowId}/trigger`, { number });
        await expect
          .poll(async () => {
            const { approvalRequests } = await api.get<{
              approvalRequests: { id: string; title: string }[];
            }>("/api/approval-requests?status=pending");
            const title = `PR stalled: acme/shop#${number}`;
            const id = approvalRequests.find((request) => request.title === title)?.id;
            if (id) ids.set(number, id);
            return id;
          })
          .toBeTruthy();
      }
    },
    /** Another person answers it. */
    answer: (number: number) =>
      api.post(`/api/approval-requests/${ids.get(number)}/respond`, {
        responses: { go: "Merge it" },
      }),
    statusOf: async (number: number) => (await requestOf(number)).status,
    answerOf: async (number: number) => (await requestOf(number)).responses?.go,
  };
}

/** The card for all of them, and not the one of a single question. */
const stalledCard = (page: Page) => page.getByRole("article", { name: "PR stalled", exact: true });

/** The lines of an open stack that are checked, or the others. */
const linesOf = (stack: Locator, checked?: boolean) =>
  stack.getByRole("list").getByRole("checkbox", { checked });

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
  const start = async (
    title: string,
    vcs: TaskVcs[] = [],
    from = { source: "ui", byAgent: false },
  ) => {
    const task = {
      task: title,
      source: from.source,
      requestedByUserId: userId,
      agentId,
      routingReason: "human_pinned",
    };
    const { id } = from.byAgent
      ? await callAs(swarm, agent, "POST", "/api/tasks", task)
      : await api.post<{ id: string }>("/api/tasks", task);
    await expect
      .poll(async () => (await callAs(swarm, agent, "GET", "/api/poll")).trigger?.taskId)
      .toBe(id);
    for (const body of vcs) {
      await callAs(swarm, agent, "PATCH", `/api/tasks/${id}/vcs`, body);
      // The newest link wins, and two links of one millisecond have no order.
      await new Promise((done) => setTimeout(done, 2));
    }
    return id;
  };
  const end = (id: string, how: Record<string, string>) =>
    callAs(swarm, agent, "POST", `/api/tasks/${id}/finish`, how);
  const run = async (
    title: string,
    how: Record<string, string>,
    ...work: [vcs?: TaskVcs[], from?: { source: string; byAgent: boolean }]
  ) => {
    const id = await start(title, ...work);
    await end(id, how);
    return id;
  };
  return {
    name,
    /** The session works until `end`. */
    start,
    end: (id: string) => end(id, { status: "completed", output: "It is done." }),
    /** The last merge request is the main one. */
    finished: (title: string, ...vcs: TaskVcs[]) =>
      run(title, { status: "completed", output: `The result of **${title}**` }, vcs),
    answered: (title: string, output: string) => run(title, { status: "completed", output }),
    /** Another tool of the person starts it, or the lead starts it in the name of the person. */
    answeredOverMcp: (title: string, output: string, byAgent: boolean) =>
      run(title, { status: "completed", output }, [], { source: "mcp", byAgent }),
    failed: (title: string, ...vcs: TaskVcs[]) =>
      run(title, { status: "failed", failureReason: `No access for ${title}` }, vcs),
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
  const send = (kind: "merge_request" | "note", event: Record<string, unknown>) =>
    fetch(`${swarm.apiUrl}/api/gitlab/webhook`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Gitlab-Token": GITLAB.GITLAB_WEBHOOK_SECRET,
        "X-Gitlab-Event": kind === "note" ? "Note Hook" : "Merge Request Hook",
      },
      body: JSON.stringify({
        object_kind: kind,
        event_type: kind,
        user: { id: 1, name: "Robin", username: "robin", avatar_url: "" },
        project: {
          id: 1,
          name: "shop",
          path_with_namespace: "acme/shop",
          web_url: project,
          default_branch: "main",
        },
        ...event,
      }),
    });
  const mr = { iid, title, source_branch: "fix", target_branch: "main", url };
  const states = { open: "opened", approved: "opened", merge: "merged", close: "closed" };
  const say = (action: keyof typeof states) =>
    send("merge_request", {
      object_attributes: {
        id: iid,
        ...mr,
        description: "",
        state: states[action],
        action,
        updated_at: new Date().toISOString(),
      },
    });
  // The swarm reads its configuration again a moment after the change.
  await expect.poll(async () => (await say("open")).status).toBe(200);
  return {
    name: `shop!${iid}`,
    url,
    vcs: { vcsProvider: "gitlab", vcsRepo: "acme/shop", vcsNumber: iid, vcsUrl: url },
    approve: async () => expect((await say("approved")).status).toBe(200),
    merge: async () => expect((await say("merge")).status).toBe(200),
    close: async () => expect((await say("close")).status).toBe(200),
    /** Robin writes a comment. Returns its address. */
    comment: async (note: string) => {
      const [id, created_at] = [Date.now(), new Date().toISOString()];
      const comment = { id, note, url: `${url}#note_${id}`, created_at, action: "create" };
      const noted = { ...comment, noteable_type: "MergeRequest", system: false };
      const { status } = await send("note", { merge_request: mr, object_attributes: noted });
      expect(status).toBe(200);
      return comment.url;
    },
  };
}

/** The workflows that the person muted. */
const mutedFor = async (swarm: Swarm, userId: string) =>
  (await callAs(swarm, { "X-Swarm-User-Id": userId }, "GET", "/api/inbox")).muted as {
    id: string;
    name: string;
  }[];

/** The person mutes a workflow in another tab, or ends that. */
const setMute = (swarm: Swarm, userId: string, itemId: string, status = "dismissed") =>
  callAs(swarm, { "X-Swarm-User-Id": userId }, "PATCH", "/api/inbox-state", {
    userId,
    itemType: "workflow",
    itemId,
    status,
  });

/** Other specs share this API: mark their sessions Done, so that the inbox starts empty. */
async function emptyInbox(swarm: Swarm, userId: string) {
  const person = { "X-Swarm-User-Id": userId };
  for (const { id } of await mutedFor(swarm, userId)) await setMute(swarm, userId, id, "open");
  for (const shelf of ["queue", "later", "closed"]) {
    const { items } = await callAs(swarm, person, "GET", `/api/inbox?shelf=${shelf}&limit=200`);
    const marks = (items as { marks: Marks }[]).flatMap((item) => item.marks);
    if (marks.length === 0) continue;
    await callAs(swarm, person, "PATCH", "/api/inbox-state/bulk", {
      userId,
      items: marks.map((mark) => ({ ...mark, status: "done" })),
    });
  }
}

/** The person puts a session or an approval in Later, for a month or for some milliseconds. */
const putInLater = (
  swarm: Swarm,
  userId: string,
  itemId: string,
  { itemType = "to_read", ms = 30 * 86_400_000 } = {},
) =>
  callAs(swarm, { "X-Swarm-User-Id": userId }, "PATCH", "/api/inbox-state/bulk", {
    userId,
    items: [
      {
        itemType,
        itemId,
        status: "snoozed",
        snoozeUntil: new Date(Date.now() + ms).toISOString(),
      },
    ],
  });

/** The server has a thing with this title on this shelf. */
const expectOnShelf = (swarm: Swarm, userId: string, shelf: string, title: string) =>
  expect
    .poll(async () => {
      const path = `/api/inbox?shelf=${shelf}&limit=200`;
      const { items } = await callAs(swarm, { "X-Swarm-User-Id": userId }, "GET", path);
      return (items as { title: string }[]).map((item) => item.title);
    }, NEXT_POLL)
    .toContain(title);

/** Counts the writes of Done and Later. */
function countWrites(page: Page) {
  const writes = { count: 0 };
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === "/api/inbox-state/bulk") writes.count += 1;
  });
  return writes;
}

/** Holds the writes of Done and Later until the returned function runs. */
async function holdWrites(page: Page) {
  let go = () => {};
  const held = new Promise<void>((resolve) => {
    go = resolve;
  });
  await page.route(/\/api\/inbox-state\/bulk$/, async (route) => {
    await held;
    await route.fallback();
  });
  return go;
}

/** Counts the reads of the inbox. The bell uses `/api/inbox-state`, which does not count. */
function countInboxCalls(page: Page) {
  const calls = { count: 0 };
  page.on("request", (request) => {
    if (/^\/api\/inbox(\/|$)/.test(new URL(request.url()).pathname)) calls.count += 1;
  });
  return calls;
}

/** The page then finds out by itself, every 10 s. */
const withoutChannel = (page: Page) =>
  page.route(/\/api\/realtime\/ticket$/, (route) => route.abort());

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

/** A question is open with its answers. They load after it, and before that a key picks none. */
async function hasAnswers(question: Locator) {
  await expect(question).toBeFocused();
  await expect(question.getByRole("radio").first()).toBeVisible();
}

const HISTORY = /\/api\/inbox\/history/;

/** Other tests left their things in Done, and some of them have the same names. */
const withEmptyDone = (page: Page) =>
  page.route(HISTORY, (route) =>
    route.fulfill({ json: { items: [], nextCursor: null, truncated: false } }),
  );

/** From the empty page, when the last item is gone: that one has a Done button too. */
async function openDone(page: Page) {
  await expect(page.getByRole("article")).toHaveCount(0);
  await page.getByRole("button", { name: "Done", exact: true }).click();
}

/** The step under a thing that left: how it ended, and when. */
const ending = (page: Page, text: string) =>
  page
    .getByRole("list", { name: "Timeline" })
    .getByText(new RegExp(`^${text}, (just now|\\dm ago)$`));

/** The list behind the counter. */
const theList = (page: Page) => page.getByRole("dialog", { name: "What waits for you" });

/** The bar of a phone: the counter, the receipt and the steps, and under them the buttons of the card. */
const phoneBar = (page: Page) => page.getByRole("region", { name: "Actions" });

/** What a person picks from: in the card, also on a phone. */
const answersOf = (page: Page) => page.getByRole("region", { name: "Your answer" });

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

/** The checkbox of a row or a lane. The row says to a screen reader whether it is selected. */
const checkboxOf = (part: Locator) => part.locator("[data-slot=checkbox]").first();

/** The bar of the list while something is selected. */
const selectBar = (page: Page) => theList(page).getByRole("group", { name: "Selection" });

const topOf = async (item: Locator) => (await item.boundingBox())?.y ?? 0;
const boxOf = async (part: Locator) => (await part.boundingBox())!;

/** The line that says what happened, and then to which thing. */
const receipt = (page: Page, text: string) => page.locator("output", { hasText: text });

/** The lines at the bottom cover no answer. */
async function expectFreeAnswers(page: Page) {
  await expect(async () => {
    const lines = await boxOf(page.locator("output"));
    const answers = await boxOf(answersOf(page));
    const isOver = lines.y + lines.height <= answers.y;
    expect(isOver || lines.y >= answers.y + answers.height).toBe(true);
  }).toPass({ timeout: 3_000 });
}

/** On a phone, the receipt has a place of its own: under the card, and next to the other buttons. */
async function expectFreeReceipt(page: Page) {
  const bar = phoneBar(page);
  await expect(page.getByRole("article")).toHaveCount(1);
  const line = await boxOf(bar.locator("output", { hasText: "Undo" }));
  const stage = await boxOf(page.locator("[data-inbox-stage]"));
  expect(stage.y + stage.height).toBeLessThanOrEqual(line.y);
  for (const button of await bar.locator("button, a").filter({ hasNotText: "Undo" }).all()) {
    const box = await boxOf(button);
    const isBeside = box.x + box.width <= line.x || box.x >= line.x + line.width;
    expect(isBeside || box.y >= line.y + line.height, await button.innerText()).toBe(true);
  }
}

const sidePanel = (page: Page) => page.getByRole("complementary", { name: "Side panel" });

/** The composer of an open session tab. */
async function panelComposer(panel: Locator) {
  const field = panel.getByRole("textbox", { name: "Follow up" });
  // The editor replaced the plain field that stands in while it loads.
  await expect(field).toHaveAttribute("contenteditable", "true");
  return field;
}

/** Writes a follow-up in it. */
async function followUp(panel: Locator, text: string) {
  const field = await panelComposer(panel);
  await expect(field).toBeFocused();
  await field.pressSequentially(text);
  return field;
}

/** Answers for an agent-fs server with one drive. This browser has no key for it yet. */
async function fakeAgentFs(page: Page, swarm: Swarm, files: Record<string, string>) {
  const [org_id, drive_id] = ["acme", "main"];
  const api_url = "http://agent-fs.test";
  const me = { userId: "fs-user", email: "e2e@example.com", displayName: null };
  await page.route(`${swarm.apiUrl}/status`, async (route) => {
    const response = await route.fetch({ maxRetries: 2 });
    const body = await response.json();
    body.agent_fs.comb = { enabled: true, reason: null, api_url, org_id, drive_id };
    await route.fulfill({ response, json: body });
  });
  await page.route("**/api/fs/me", (route) =>
    route.fulfill({ json: { status: "ready", email: me.email } }),
  );
  await page.route("**/api/fs/keys", (route) =>
    route.fulfill({
      status: 201,
      json: {
        apiKey: "af_e2e",
        keyId: "key",
        label: "e2e",
        agentFsUserId: me.userId,
        orgId: org_id,
        driveId: drive_id,
      },
    }),
  );
  await page.route(`${api_url}/**`, async (route) => {
    const { pathname } = new URL(route.request().url());
    const answer = (json: unknown) => route.fulfill({ json });
    if (pathname === "/health") return answer({ ok: true, version: "0.18.48", features: [] });
    if (pathname === "/auth/me") return answer({ ...me, defaultOrgId: org_id });
    const raw = /\/files\/([^/]+)\/raw$/.exec(pathname)?.[1];
    if (raw) {
      const body = files[decodeURIComponent(raw)];
      return route.fulfill({ contentType: "text/markdown", body });
    }
    const { op, path } = route.request().postDataJSON();
    if (op === "stat")
      return answer({
        path,
        size: files[path]?.length,
        contentType: "text/markdown",
        author: me.userId,
        currentVersion: 1,
        createdAt: "2026-01-01T00:00:00.000Z",
        modifiedAt: "2026-01-01T00:00:00.000Z",
        isDeleted: false,
      });
    return answer({ comments: [], versions: [], entries: [] });
  });
}

/** On a phone: each control of the page is 44 px high, and nothing is wider than the screen. */
async function expectBigControls(page: Page, root = page.locator("main")) {
  const small = await root
    .locator("button:visible, a:visible, [role=radio]:visible")
    .evaluateAll((controls) =>
      controls
        // A control that moves can measure 43.99.
        .filter((control) => Math.round(control.getBoundingClientRect().height) < 44)
        .map((control) => control.textContent),
    );
  expect(small).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBe(0);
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
    await expect(page).toHaveURL(/\/inbox\?item=approval/);

    // The oldest one, with its reason and the answer form.
    await expect(card(page, first).getByText(`Why: ${first}`)).toBeVisible();
    await expect(page.getByRole("button", { name: "1 of 3" })).toBeVisible();
    await expect(card(page, first).getByText("answered")).toHaveCount(0);
    await expect(card(page, first).getByRole("button", { name: "Pick one" })).toBeVisible();
    await card(page, first).getByRole("radio", { name: "Approve" }).click();
    await card(page, first).getByRole("button", { name: "Send: Approve" }).click();

    // It leaves at once, and the next one takes its place and the focus.
    await expect(card(page, second)).toBeVisible();
    await expect(card(page, first)).toHaveCount(0);
    await expect(card(page, second)).toBeFocused();
    await expect(receipt(page, `Approved ${first}`)).toBeVisible();
    await expect(page.getByRole("button", { name: "1 of 2" })).toBeVisible();

    // Then the agent, which only its own page can help.
    await page.keyboard.press("j");
    const agent = page.getByRole("article", { name: /waits for credentials$/ });
    await expect(agent.getByText("Missing E2E_KEY")).toBeVisible();
    const { name } = await api.get<{ name: string }>(`/api/agents/${agentId}`);
    await expect(agent.getByRole("link", { name, exact: true })).toHaveAttribute(
      "href",
      `/agents/${agentId}`,
    );
    await expect(agent.getByRole("link", { name: "Open agent" })).toHaveAttribute(
      "href",
      `/agents/${agentId}`,
    );
    // Its story is here too: an item that left has none.
    const line = page.getByRole("list", { name: "Timeline" }).filter({ has: agent });
    await expect(line.getByText("Agent continues")).toBeVisible();
    // Between a read of the list and the read of the story, the story of the agent would be a 404.
    await page.waitForResponse(/\/api\/inbox\?shelf=queue/);
    await page.waitForResponse(/\/api\/inbox\/items\/agent\//);
    await api.put(`/api/agents/${agentId}/credential-status`, { ready: true });
    await expect(card(page, second)).toBeVisible(NEXT_POLL);

    await card(page, second).getByRole("radio", { name: "Reject" }).click();
    await card(page, second).getByRole("button", { name: "Send: Reject" }).click();
    await expect(page.getByRole("heading", { name: "Nothing needs you" })).toBeVisible();
    await expect(receipt(page, `Rejected ${second}`)).toBeVisible();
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
  // The page that is open still has the flag on, and a live update makes it read once more.
  await page.goto("about:blank");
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
  await withoutChannel(page);
  await page.goto("/inbox");
  await expect(page.getByText("The inbox did not load")).toBeVisible(NEXT_POLL);
  down = false;
  await page.getByRole("button", { name: "Try again" }).click();
  await expect(card(page, "Merge the first one")).toBeVisible();

  // An answer that fails brings the item back, with what the person picked.
  await page.route(/\/respond$/, (route) => route.abort());
  const approve = card(page, "Merge the first one").getByRole("radio", { name: "Approve" });
  await approve.click();
  await card(page, "Merge the first one").getByRole("button", { name: "Send: Approve" }).click();
  await expect(card(page, "Merge the second one")).toBeVisible();
  await receipt(page, "Back in the queue Merge the first one")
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

  await item.getByRole("button", { name: "Done" }).click();
  await expect(item).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Nothing needs you" })).toBeVisible();
  await receipt(page, `Done ${title}`).getByRole("button", { name: "Undo" }).click();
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

test("each act waits its own 5 seconds, and Z takes back the newest one first", async ({
  page,
  api,
  seed,
  swarm,
  clean,
}) => {
  await setFlag(api, "true");
  const sessions = await sessionRunner(api, swarm, seed!.user.id);
  const titles = ["Write the letter", "Write the invoice", "Write the plan"];
  for (const title of titles) await sessions.finished(title);
  const [letter, invoice, plan] = titles.map((title) => card(page, title));
  const writes = countWrites(page);
  await page.clock.install();
  await page.goto("/inbox");
  // The newest result comes first.
  for (const item of [plan, invoice, letter]) {
    await expect(item).toBeFocused();
    await page.keyboard.press("e");
  }
  const line = page.locator("output");
  await expect(line).toContainText("Done Write the letter 2 more");
  await expect(line).not.toContainText("Write the plan");
  await expect(line.getByRole("button", { name: "Undo" })).toHaveCount(1);
  // The last item is gone, not on its way out.
  await expect(page.getByRole("article")).toHaveCount(0);

  await page.keyboard.press("z");
  await expect(letter).toBeFocused();
  await expect(line).toContainText("Done Write the invoice 1 more");
  await line.getByRole("button", { name: "Undo" }).click();
  await expect(invoice).toBeFocused();
  await expect(line).toContainText("Done Write the plan");
  await expect(line).not.toContainText("more");
  await page.keyboard.press("z");
  await expect(plan).toBeFocused();
  await expect(line.getByRole("button", { name: "Undo" })).toHaveCount(0);
  await page.clock.fastForward(6_000);
  expect(writes.count).toBe(0);

  // A new act does not send the one before.
  await page.keyboard.press("e");
  await expect(invoice).toBeFocused();
  await page.clock.fastForward(3_000);
  await page.keyboard.press("e");
  await expect(letter).toBeFocused();
  expect(writes.count).toBe(0);
  await page.clock.fastForward(2_500);
  await expect.poll(() => writes.count).toBe(1);
  await expect(line).toContainText("Done Write the invoice");
  await page.waitForTimeout(300);
  expect(writes.count).toBe(1);
  await page.clock.fastForward(3_000);
  await expect.poll(() => writes.count).toBe(2);
  await expect(page.getByRole("button", { name: "1 of 1" })).toBeVisible();
  await clean.assertClean();
  await sessions.close();
});

test("after the 5 seconds, Z takes back Done and Later, and says when it is too late", async ({
  page,
  api,
  seed,
  swarm,
}) => {
  await setFlag(api, "true");
  const userId = seed!.user.id;
  const sessions = await sessionRunner(api, swarm, userId);
  await sessions.finished("Write the letter");
  const invoiceId = await sessions.finished("Write the invoice");
  const planId = await sessions.finished("Write the plan");
  await askApproval(api, "Merge the cart");
  const [letter, invoice, plan] = ["letter", "invoice", "plan"].map((what) =>
    card(page, `Write the ${what}`),
  );
  const writes = countWrites(page);
  await page.goto("/inbox");

  // An answer, a Done and a Later. All three go out.
  const approve = card(page, "Merge the cart").getByRole("radio", { name: "Approve" });
  await approve.click();
  const sent = page.waitForResponse(/\/respond$/, NEXT_POLL);
  await page.keyboard.press("ControlOrMeta+Enter");
  await expect(plan).toBeFocused();
  await page.keyboard.press("e");
  await expect(invoice).toBeFocused();
  await page.keyboard.press("l");
  await page.getByRole("menuitem", { name: /^Tomorrow/ }).click();
  await expect(letter).toBeFocused();
  await sent;
  await expect.poll(() => writes.count, NEXT_POLL).toBe(2);
  await expect(page.locator("output").getByRole("button", { name: "Undo" })).toHaveCount(0);

  // The first try fails, and the next Z tries it again.
  await page.route(/\/api\/inbox-state\/bulk$/, (route) => route.abort(), { times: 1 });
  await page.keyboard.press("z");
  await expect(receipt(page, "Not brought back. Try again. Write the invoice")).toBeVisible();
  await page.keyboard.press("z");
  await expect(invoice).toBeFocused();
  await expect(page.getByRole("button", { name: "1 of 2" })).toBeVisible();
  // The server is slow, and Z comes again: it takes nothing back, and the plan still opens.
  const answer = await holdWrites(page);
  await page.keyboard.press("z");
  await expect(receipt(page, "Bringing back Write the plan")).toBeVisible();
  await page.keyboard.press("z");
  const tooLate = "Too late to take back. It is in Done. Merge the cart";
  await expect(receipt(page, tooLate)).toBeVisible();
  answer();
  await expect(plan).toBeFocused();
  await expect(page.getByRole("button", { name: "1 of 3" })).toBeVisible();

  // They are unread, so they do not leave again after a quiet day.
  const { items } = await api.get<{ items: Record<string, string>[] }>(
    `/api/inbox-state?userId=${userId}&itemType=to_read&status=open`,
  );
  for (const itemId of [planId, invoiceId]) {
    const mark = items.find((item) => item.itemId === itemId);
    expect(mark?.lastReadAt).toBe("1970-01-01T00:00:00.000Z");
  }
  await page.reload();
  await expect(page.getByRole("button", { name: "1 of 3" })).toBeVisible();
  await sessions.close();
});

test("a page that hides sends all that waits at once", async ({ page, api, seed, swarm }) => {
  await setFlag(api, "true");
  const sessions = await sessionRunner(api, swarm, seed!.user.id);
  const titles = ["letter", "invoice", "plan", "report", "book"].map((what) => `Write the ${what}`);
  for (const title of titles) await sessions.finished(title);
  const writes = countWrites(page);
  const answer = await holdWrites(page);
  await page.goto("/inbox");
  for (const title of [...titles].reverse()) {
    await expect(card(page, title)).toBeFocused();
    await page.keyboard.press("e");
  }
  await expect(page.getByRole("heading", { name: "Nothing needs you" })).toBeVisible();
  expect(writes.count).toBe(0);
  await page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  // More than go out at a time on a page that stays.
  await expect.poll(() => writes.count, { timeout: 1_000 }).toBe(5);
  answer();
  await expect(page.locator("output").getByRole("button", { name: "Undo" })).toHaveCount(0);
  await sessions.close();
});

test("a reload does not lose what still waits", async ({ page, api, seed, swarm }) => {
  await setFlag(api, "true");
  const sessions = await sessionRunner(api, swarm, seed!.user.id);
  await sessions.finished("Write the letter");
  const question = await askApproval(api, "Merge the cart");
  await page.goto("/inbox");
  await hasAnswers(card(page, "Merge the cart"));
  await page.keyboard.press("a");
  await page.keyboard.press("ControlOrMeta+Enter");
  await expect(card(page, "Write the letter")).toBeFocused();
  await page.keyboard.press("e");
  await expect(page.getByRole("heading", { name: "Nothing needs you" })).toBeVisible();
  // An address with the letter would open it in Done.
  await expect(page).not.toHaveURL(/item=/);

  // Both wait for their 5 seconds. The page is gone before the server answers.
  await page.reload();
  const statusOf = async () => {
    const path = `/api/approval-requests/${question}`;
    return (await api.get<{ approvalRequest: { status: string } }>(path)).approvalRequest.status;
  };
  await expect.poll(statusOf).toBe("approved");
  await expect(page.getByRole("heading", { name: "Nothing needs you" })).toBeVisible(NEXT_POLL);
  await sessions.close();
});

test("acts that fail come back with their reason, and Undo of the others stays", async ({
  page,
  api,
  seed,
  swarm,
}) => {
  await setFlag(api, "true");
  const sessions = await sessionRunner(api, swarm, seed!.user.id);
  const titles = ["Write the letter", "Write the invoice", "Write the plan", "Write the report"];
  for (const title of titles) await sessions.finished(title);
  const [letter, invoice, plan, report] = titles.map((title) => card(page, title));
  await page.route(/\/api\/inbox-state\/bulk$/, (route) => route.abort());
  await page.goto("/inbox");
  await expect(report).toBeFocused();
  await page.keyboard.press("e");
  await expect(plan).toBeFocused();
  await page.waitForTimeout(3_000);
  await page.keyboard.press("e");
  await expect(invoice).toBeFocused();
  await page.keyboard.press("e");
  await expect(letter).toBeFocused();

  // One failed. The other two still wait, and Undo still takes the newest one back.
  const back = page.locator("output > div", { hasText: "Back in the queue" });
  await expect(back).toContainText("Write the report");
  await expect(back).not.toContainText("more");
  await expect(receipt(page, "Done Write the invoice 1 more")).toBeVisible();
  await page.getByRole("button", { name: "Undo" }).click();
  await expect(invoice).toBeFocused();
  await back.getByRole("button", { name: "Close" }).click();
  await expect(back).toHaveCount(0);
  await expect(invoice).toBeFocused();

  // Also without a network, the page says it at once. The line stays until the person closes it.
  await page.context().setOffline(true);
  await page.keyboard.press("e");
  await expect(letter).toBeFocused();
  await expect(back).toContainText("Write the plan");
  await expect(back).toContainText("2 things", NEXT_POLL);
  await page.waitForTimeout(5_500);
  await page.context().setOffline(false);

  // Show takes only its own thing out. The other one leaves when it does not wait any more.
  await back.getByRole("button", { name: "Show" }).click();
  await expect(plan).toBeFocused();
  await expect(plan!.getByRole("alert")).toHaveText("Not sent. Try again.");
  await expect(back).toContainText("Write the invoice");
  await emptyInbox(swarm, seed!.user.id);
  await expect(back).toHaveCount(0, NEXT_POLL);
  await sessions.close();
});

test("questions with the same answer are one card, and one answer goes to the checked ones", async ({
  page,
  api,
  seed,
  swarm,
  clean,
}) => {
  await setFlag(api, "true");
  const sessions = await sessionRunner(api, swarm, seed!.user.id);
  await sessions.finished("Write the plan");
  const watch = await pullRequestWatch(api);
  await watch.ask(101, 102, 103, 104);
  const responses: string[] = [];
  page.on("request", (request) => {
    if (/\/respond$/.test(request.url())) responses.push(request.url());
  });
  await page.goto("/inbox");
  const stack = stalledCard(page);
  const line = (number: number) => stack.getByRole("checkbox", { name: `shop#${number}` });
  await expect(stack).toBeFocused();
  await expect(stack.getByText("4 pull requests wait for the same answer.")).toBeVisible();
  await expect(stack.getByRole("img", { name: "GitHub" })).toBeVisible();
  await expect(page.getByText(/^pr-watch-\d+ continues$/)).toBeVisible();

  // A number counts cards, everywhere. The tooltip says it in full.
  const counter = page.getByRole("button", { name: "1 of 2, open the list" });
  const filter = page.getByRole("group", { name: "Filter" });
  await expect(filter.getByRole("button", { name: "All 2" })).toBeVisible();
  await counter.hover();
  await expect(page.getByRole("tooltip")).toHaveText("5 things on 2 cards");
  await counter.click();
  const lane = theList(page).getByRole("group", { name: "Waiting on you 1" });
  const row = lane.getByRole("treeitem", { name: /^PR stalled \(4\)\. GitHub\. Asked / });
  await expect(row).toContainText("shop#101, shop#102 and 2 more");
  await row.click();
  await expect(stack).toBeFocused();

  // All lines are checked, and no answer is picked. The lines are one stop for Tab.
  await expect(linesOf(stack, true)).toHaveCount(4);
  await expect(stack.getByRole("radio", { checked: true })).toHaveCount(0);
  await expect(stack.getByRole("button", { name: "Pick one" })).toBeVisible();
  await stack.getByRole("button", { name: "Later" }).focus();
  await page.keyboard.press("Tab");
  const all = stack.getByRole("checkbox", { name: "All 4" });
  await expect(all).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("ArrowDown");
  await expect(line(102)).toBeFocused();
  await page.keyboard.press("x");
  await expect(line(102)).not.toBeChecked();
  await expect(all).toHaveAttribute("aria-checked", "mixed");
  await page.keyboard.press("Tab");
  await expect(stack.getByRole("radio").first()).toBeFocused();
  // Without a line, nothing goes out.
  await all.click();
  await all.click();
  await expect(linesOf(stack, true)).toHaveCount(0);
  await page.keyboard.press("2");
  await expect(stack.getByRole("button", { name: "Check a line" })).toBeVisible();
  await page.keyboard.press("ControlOrMeta+Enter");
  for (const number of [101, 103, 104]) await line(number).click();

  // The rest is checked again, and has no answer. A second press does nothing.
  await stack.getByRole("button", { name: "Send to 3: Close" }).click();
  await expect(receipt(page, "Close 3 pull requests")).toBeVisible();
  await expect(linesOf(stack)).toHaveCount(1);
  await expect(line(102)).toBeChecked();
  await expect(stack).toBeFocused();
  await page.keyboard.press("ControlOrMeta+Enter");
  await expect(stack.getByRole("button", { name: "Pick one" })).toBeVisible();

  // One Undo for all of them. The line that was left out is not checked now either.
  await page.keyboard.press("z");
  await expect(linesOf(stack)).toHaveCount(4);
  await expect(linesOf(stack, true)).toHaveCount(3);
  await expect(line(102)).not.toBeChecked();
  await line(102).click();
  const closeAll = async () => {
    await expect(stack.getByRole("button", { name: "Pick one" })).toBeVisible();
    await page.keyboard.press("2");
    await expect(stack.getByRole("button", { name: "Send to 4: Close" })).toBeVisible();
    await page.keyboard.press("ControlOrMeta+Enter");
  };
  // Undo also works while the card is still on its way out.
  await closeAll();
  await page.keyboard.press("z");
  await expect(linesOf(stack, true)).toHaveCount(4);
  await expect(page.locator("output").getByRole("button", { name: "Undo" })).toHaveCount(0);
  await closeAll();
  await expect(card(page, "Write the plan")).toBeFocused();
  await expect(receipt(page, "Close 4 pull requests")).toBeVisible();
  await expect(page.locator("output").getByRole("button", { name: "Undo" })).toHaveCount(1);
  await expect(page.getByRole("button", { name: "1 of 1, open the list" })).toBeVisible();
  expect(responses).toHaveLength(0);
  await expect.poll(() => responses.length, NEXT_POLL).toBe(4);
  for (const number of [101, 102, 103, 104])
    await expect.poll(() => watch.answerOf(number)).toBe("Close");
  await page.keyboard.press("z");
  await receipt(page, "Too late to take back. It is in Done. 4 pull requests")
    .getByRole("button", { name: "Show" })
    .click();
  await expect(card(page, "PR stalled: acme/shop#101")).toBeFocused();
  await expect(ending(page, "You answered: Close")).toBeVisible();
  // Old things are in no stack: each question has its row.
  await page.keyboard.press("q");
  const stalled = theList(page).getByRole("treeitem", { name: /^PR stalled/ });
  for (const number of [101, 102, 103, 104])
    await expect(stalled.filter({ hasText: `acme/shop#${number}` })).toContainText(
      "You answered: Close",
    );
  await clean.assertClean();
  await sessions.close();
});

test("in a stack, a new line is not checked, and Discard and Later take the checked ones", async ({
  page,
  api,
  clean,
}) => {
  await setFlag(api, "true");
  const watch = await pullRequestWatch(api);
  await watch.ask(1, 2, 3);
  await page.goto("/inbox");
  const stack = stalledCard(page);
  const line = (number: number) => stack.getByRole("checkbox", { name: `shop#${number}` });
  await expect(linesOf(stack, true)).toHaveCount(3);
  await watch.ask(4);
  await expect(stack.getByRole("checkbox", { name: "shop#4 New" })).not.toBeChecked(LIVE);
  await expect(stack.getByText("New", { exact: true })).toBeVisible();

  await line(1).click();
  await page.keyboard.press("Backspace");
  const check = page.getByRole("alertdialog", { name: "Discard 2 questions?" });
  await expect(check).toContainText("Nobody can answer them after this");
  await expect(check).toContainText("their 2 workflow runs stop");
  await page.keyboard.press("Backspace");
  await expect(receipt(page, "Questions discarded 2 pull requests")).toBeVisible();
  await expect(page.getByRole("article")).toHaveCount(1);
  await expect(stack).toBeFocused();
  await expect(linesOf(stack, true)).toHaveCount(2);
  await expect(stack.getByText("New", { exact: true })).toHaveCount(0);

  await line(4).click();
  await page.keyboard.press("l");
  await page.getByRole("menuitem", { name: /^Tomorrow/ }).click();
  const later = "Later, back tomorrow at 09:00 PR stalled: acme/shop#1";
  await expect(receipt(page, later)).toBeVisible();
  // An open stack stays one until its last line is gone, also after a reload.
  await expect(linesOf(stack)).toHaveCount(1);
  await expect(line(4)).toBeChecked();
  for (const number of [2, 3])
    await expect.poll(() => watch.statusOf(number), NEXT_POLL).toBe("cancelled");
  for (const number of [1, 4]) expect(await watch.statusOf(number)).toBe("pending");
  await expect(page.locator("output").getByRole("button", { name: "Undo" })).toHaveCount(0);
  await page.reload();
  await expect(line(4)).toBeChecked();
  await clean.assertClean();
});

test("of a stack, only what fails comes back checked, with its reason, and somebody can be first", async ({
  page,
  api,
  seed,
  swarm,
}) => {
  await setFlag(api, "true");
  const sessions = await sessionRunner(api, swarm, seed!.user.id);
  await sessions.finished("Write the plan");
  const watch = await pullRequestWatch(api);
  await watch.ask(1, 2, 3, 4, 5);
  const fails = new RegExp(`${watch.ids.get(2)}/respond$`);
  await page.route(fails, (route) => route.abort());
  await page.goto("/inbox");
  const stack = stalledCard(page);
  const line = (number: number) =>
    stack.getByRole("listitem").filter({ hasText: `shop#${number}` });
  await line(1).getByRole("checkbox").click();
  await page.keyboard.press("2");
  await page.keyboard.press("ControlOrMeta+Enter");
  await expect(linesOf(stack)).toHaveCount(1);
  await watch.answer(3);
  // The answer that failed waits for the person in the stack. They are at another card already.
  await page.keyboard.press("j");
  await expect(card(page, "Write the plan")).toBeFocused();
  await expect(
    receipt(page, "2 sent. Somebody else answered this first. PR stalled: acme/shop#3"),
  ).toBeVisible(NEXT_POLL);
  const back = receipt(page, "2 sent. 1 is back PR stalled: acme/shop#2");
  await back.getByRole("button", { name: "Show" }).click(NEXT_POLL);
  // 2 questions are no stack any more.
  const failed = card(page, "PR stalled: acme/shop#2");
  await expect(failed).toBeFocused();
  await expect(failed.getByRole("alert")).toHaveText("Not sent. Try again.");
  await expect(back).toHaveCount(0);

  // In an open stack, it comes back to its line. The stack can be there before J, and is next then.
  await watch.ask(6, 7);
  await expect(async () => {
    await page.keyboard.press("j");
    await expect(card(page, "Write the plan")).toBeFocused({ timeout: 500 });
  }).toPass();
  await expect(page.getByRole("button", { name: "2 of 2, open the list" })).toBeVisible(LIVE);
  await page.keyboard.press("k");
  // The person left one out before, and did not see 2 of them yet.
  await expect(linesOf(stack, true)).toHaveCount(1);
  await expect(line(2).getByRole("checkbox")).toBeChecked();
  await expect(stack.getByText("New", { exact: true })).toHaveCount(2);
  await stack.getByText("All 4", { exact: true }).click();
  await expect(linesOf(stack, true)).toHaveCount(4);
  await line(1).getByRole("checkbox").click();
  await page.keyboard.press("1");
  await page.keyboard.press("ControlOrMeta+Enter");
  await expect(linesOf(stack)).toHaveCount(1);
  await expectFreeAnswers(page);
  // An answer for the rest does not go to what comes back, and the line that was left out stays so.
  await expect(stack.getByRole("button", { name: "Pick one" })).toBeVisible();
  await page.keyboard.press("2");
  await expect(stack.getByRole("button", { name: "Send to 1: Close" })).toBeVisible();
  await expect(line(2).getByRole("alert")).toHaveText("Not sent. Try again.", NEXT_POLL);
  await expect(page.getByRole("article")).toHaveCount(1);
  await expect(line(2).getByRole("checkbox")).toBeChecked();
  await expect(line(1).getByRole("checkbox")).not.toBeChecked();
  await expect(stack.getByRole("button", { name: "Pick one" })).toBeVisible();
  await line(1).getByRole("checkbox").click();
  // The same for a thing with an answer of its own, one by one.
  await line(2).getByRole("button").click();
  await hasAnswers(failed);
  await page.keyboard.press("1");
  await page.keyboard.press("ControlOrMeta+Enter");
  await page.keyboard.press("Escape");
  await expect(stack).toBeFocused();
  await expect(linesOf(stack)).toHaveCount(1);
  await page.keyboard.press("2");
  await expect(stack.getByRole("button", { name: "Send to 1: Close" })).toBeVisible();
  await expect(line(2).getByRole("alert")).toHaveText("Not sent. Try again.", NEXT_POLL);
  await expect(page.getByRole("article")).toHaveCount(1);
  await expect(linesOf(stack, true)).toHaveCount(2);
  await expect(stack.getByRole("button", { name: "Pick one" })).toBeVisible();
  for (const number of [4, 5]) expect(await watch.answerOf(number)).toBe("Close");
  for (const number of [6, 7]) expect(await watch.answerOf(number)).toBe("Merge it");
  await page.unroute(fails);
  await page.keyboard.press("2");
  await stack.getByRole("button", { name: "Send to 2: Close" }).click();
  for (const number of [1, 2])
    await expect.poll(() => watch.answerOf(number), NEXT_POLL).toBe("Close");

  // One of the two did not leave: so the line does not say that they are in Done.
  const story = (number: number) => new RegExp(`/items/approval/${watch.ids.get(number)}\\?ended`);
  await page.route(story(2), (route) => route.fulfill({ status: 404, json: {} }));
  const asked = [1, 2].map((number) => page.waitForResponse(story(number)));
  await page.keyboard.press("z");
  await Promise.all(asked);
  await expect(receipt(page, "Too late to take back. 2 pull requests")).toBeVisible();
  await expect(page.getByRole("button", { name: "Show", exact: true })).toHaveCount(0);

  // It went out in the end: in Done, it does not say any more that it was not sent.
  await page.unroute(story(2));
  await page.keyboard.press("q");
  await theList(page).getByRole("tab", { name: "Done" }).click();
  const row = theList(page).getByRole("treeitem", { name: /shop#2\b/ });
  await row.first().click();
  await expect(ending(page, "You answered: Close")).toBeVisible();
  await expect(failed).toBeFocused();
  await expect(failed.getByRole("alert")).toHaveCount(0);
  await sessions.close();
});

test("the things of a stack open one by one, and Escape goes back to the stack", async ({
  page,
  api,
  seed,
  swarm,
  clean,
}) => {
  await setFlag(api, "true");
  const sessions = await sessionRunner(api, swarm, seed!.user.id);
  await sessions.finished("Write the plan");
  const watch = await pullRequestWatch(api);
  await watch.ask(1, 2, 3);
  await page.goto("/inbox");
  const stack = stalledCard(page);
  const single = (number: number) => card(page, `PR stalled: acme/shop#${number}`);
  const plan = card(page, "Write the plan");
  const counter = (text: string) => page.getByRole("button", { name: `${text}, open the list` });
  const filter = page.getByRole("group", { name: "Filter" });

  // A stack has no side panel. An open one comes back with the next single card.
  await expect(stack).toBeFocused();
  await page.keyboard.press("j");
  await expect(plan).toBeFocused();
  await page.keyboard.press("d");
  await expect(sidePanel(page)).toBeVisible();
  await page.keyboard.press("k");
  await expect(stack).toBeVisible();
  await expect(sidePanel(page)).toHaveCount(0);
  await page.keyboard.press("d");
  await expect(page.getByRole("button", { name: "Details", exact: true })).toHaveCount(0);

  await page.keyboard.press("Enter");
  await expect(single(1)).toBeFocused();
  await expect(sidePanel(page)).toBeVisible();
  await expect(counter("1 of 3")).toBeVisible();
  await expect(filter.getByRole("button", { name: "PR stalled 3" })).toBeVisible();
  await page.keyboard.press("j");
  await expect(single(2)).toBeFocused();
  await expect(page.getByRole("article")).toHaveCount(1);
  await page.keyboard.press("Escape");
  await expect(stack).toBeFocused();
  await expect(sidePanel(page)).toHaveCount(0);
  await expect(counter("1 of 2")).toBeVisible();
  await expect(filter.getByRole("button", { name: "All 2" })).toBeVisible();

  // A line that is not checked stays so while the person reads, and a line that comes is new.
  const line = (name: string) => stack.getByRole("checkbox", { name, exact: true });
  await line("shop#2").click();
  await stack.getByRole("button", { name: /^shop#2/ }).click();
  await expect(single(2)).toBeFocused();
  await watch.ask(4);
  await expect(counter("2 of 4")).toBeVisible(LIVE);
  // The pill goes back too.
  await filter.getByRole("button", { name: "Back to PR stalled 4" }).click();
  await expect(stack).toBeFocused();
  await expect(line("shop#2")).not.toBeChecked();
  await expect(line("shop#4 New")).not.toBeChecked();
  await expect(linesOf(stack, true)).toHaveCount(2);

  // Undo of one thing brings it back to its line in the open stack.
  await line("shop#4 New").click();
  await stack.getByRole("button", { name: /^shop#4/ }).click();
  await hasAnswers(single(4));
  await page.keyboard.press("1");
  await page.keyboard.press("ControlOrMeta+Enter");
  await page.keyboard.press("Escape");
  await expect(stack).toBeFocused();
  await expect(linesOf(stack)).toHaveCount(3);
  await page.keyboard.press("z");
  await expect(linesOf(stack)).toHaveCount(4);
  await expect(counter("1 of 2")).toBeVisible();
  await watch.answer(4);
  await expect(linesOf(stack)).toHaveCount(3, LIVE);

  // A link to a thing that left opens it in Done, also when its stack is gone.
  await page.goto(`/inbox?item=approval:${watch.ids.get(4)}&filter=stack:gone`);
  await expect(single(4)).toBeFocused();
  await expect(ending(page, "Answered: Merge it")).toBeVisible();
  await expect(page).not.toHaveURL(/filter=/);
  await page.keyboard.press("Escape");
  await expect(stack).toBeFocused();

  // A click on a line opens that one, and it is still there after a reload.
  await stack.getByRole("button", { name: /^shop#3/ }).click();
  await expect(single(3)).toBeFocused();
  await expect(page.getByRole("article")).toHaveCount(1);
  await page.reload();
  await expect(single(3)).toBeVisible();
  await expect(counter("3 of 3")).toBeVisible();
  await filter.getByRole("button", { name: "Previous filter: All, 2" }).click();
  await expect(stack).toBeFocused();

  // Tab stops at the line that was open. From a line, Enter opens it. After the last one, the page
  // shows all that waits.
  await stack.getByRole("button", { name: "Later" }).focus();
  await page.keyboard.press("Tab");
  await expect(line("shop#3")).toBeFocused();
  await page.keyboard.press("ArrowUp");
  await page.keyboard.press("Enter");
  for (const number of [2, 3, 1]) {
    await hasAnswers(single(number));
    await expect(page.getByRole("article")).toHaveCount(1);
    await page.keyboard.press("1");
    await expect(single(number).getByRole("button", { name: "Send: Merge it" })).toBeVisible();
    await page.keyboard.press("ControlOrMeta+Enter");
  }
  await expect(plan).toBeFocused();
  await expect(filter.getByRole("button", { name: "All 1" })).toBeVisible();
  await expect(page).not.toHaveURL(/filter=/);
  await clean.assertClean();
  await sessions.close();
});

test("answers for other tools are one card, and fast presses of Done do not close it", async ({
  page,
  api,
  seed,
  swarm,
  clean,
}) => {
  await setFlag(api, "true");
  const sessions = await sessionRunner(api, swarm, seed!.user.id);
  for (let n = 1; n <= 6; n += 1)
    await sessions.answeredOverMcp(`Count the shelf ${n}`, `It has ${n} books.`, false);
  await sessions.finished("Write the plan");
  const writes = countWrites(page);
  /** Time stands still in the page: in a slow browser, the presses are fast too. */
  const holdTime = async () => page.clock.pauseAt((await page.evaluate(() => Date.now())) + 1_000);
  await page.clock.install();
  await page.goto("/inbox");
  const stack = card(page, "Answers for your other tools");
  await expect(card(page, "Write the plan")).toBeFocused();
  await holdTime();
  for (let press = 0; press < 10; press += 1) await page.keyboard.press("e");
  await expect(stack).toBeFocused();
  await page.clock.runFor(500);
  await page.keyboard.press("e");
  // It does not hear a press that comes so soon after the one before.
  await page.clock.runFor(200);
  await page.keyboard.press("e");
  await page.clock.resume();
  await expect(page.getByRole("article")).toHaveCount(1);
  await expect(
    stack.getByRole("heading", { name: "6 answers for your other tools" }),
  ).toBeVisible();
  await expect(page.getByText("They move to Done")).toBeVisible();

  // The newest 5 at first. The keyboard goes on with the first one that comes.
  await expect(linesOf(stack, true)).toHaveCount(5);
  const newest = stack.getByRole("listitem").first();
  await expect(newest).toContainText("Count the shelf 6");
  await expect(newest).toContainText("It has 6 books.");
  await stack.getByRole("button", { name: "One by one" }).click();
  await expect(card(page, "Count the shelf 6")).toBeFocused();
  await expect(page.getByRole("button", { name: "1 of 6, open the list" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(stack).toBeFocused();
  await stack.getByRole("button", { name: "Show all 6" }).click();
  await expect(linesOf(stack, true)).toHaveCount(6);
  const last = stack.getByRole("checkbox", { name: "Count the shelf 1" });
  await expect(last).toBeFocused();
  // From one thing back to the stack: all lines still show, and Tab stops at the one that was open.
  await page.keyboard.press("Enter");
  await expect(card(page, "Count the shelf 1")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(stack).toBeFocused();
  await expect(linesOf(stack)).toHaveCount(6);
  await stack.getByRole("button", { name: "Later" }).focus();
  await page.keyboard.press("Tab");
  await expect(last).toBeFocused();
  await page.keyboard.press("Space");
  await expect(last).not.toBeChecked();
  await expect(stack.getByRole("button", { name: "Done with 5" })).toBeEnabled();
  await holdTime();
  // The rest takes its place by itself too.
  await page.keyboard.press("e");
  await page.keyboard.press("e");
  await expect(stack.getByRole("button", { name: "Done with 1" })).toBeDisabled();
  await page.clock.resume();
  await expect(receipt(page, "Done 5 answers")).toBeVisible();
  await stack.getByRole("button", { name: "Done with 1" }).click();
  await expect(page.getByRole("heading", { name: "Nothing needs you" })).toBeVisible();
  await expect(receipt(page, "Done Count the shelf 1")).toBeVisible();

  // One write for all things of an act.
  await expect.poll(() => writes.count, NEXT_POLL).toBe(3);
  for (const count of [1, 5]) {
    await page.keyboard.press("z");
    await expect(page.getByRole("button", { name: `Done with ${count}` })).toBeVisible();
    // The card before is gone, not on its way out.
    await expect(page.getByRole("article")).toHaveCount(1);
    await expect(stack).toBeFocused();
  }
  const all = stack.getByRole("checkbox", { name: "All 6" });
  await expect(all).toHaveAttribute("aria-checked", "mixed");
  await expect(page.getByRole("heading", { name: "Nothing needs you" })).toHaveCount(0);
  await clean.assertClean();
  await sessions.close();
});

test("in the list a stack is one row that unfolds, and the search finds each of its things", async ({
  page,
  api,
  seed,
  swarm,
  clean,
}) => {
  await setFlag(api, "true");
  const sessions = await sessionRunner(api, swarm, seed!.user.id);
  for (let n = 1; n <= 10; n += 1) {
    const id = await sessions.answeredOverMcp(`Count the shelf ${n}`, `It has ${n} books.`, false);
    if (n > 7) await putInLater(swarm, seed!.user.id, id);
  }
  await sessions.finished("Write the plan");
  const stack = card(page, "Answers for your other tools");
  const shelf = (n: number) => card(page, `Count the shelf ${n}`);
  const list = theList(page);
  const rows = list.getByRole("treeitem", { level: 1 });
  const lines = list.getByRole("treeitem", { level: 2 });
  const row = list.getByRole("treeitem", {
    name: /^Answers for your other tools \(7\)\. Other tools\. Finished /,
  });
  const counter = (text: string) => page.getByRole("button", { name: `${text}, open the list` });
  /** The keys are at this row. */
  const isAt = async (part: Locator) =>
    expect(list.getByRole("tree")).toHaveAttribute(
      "aria-activedescendant",
      (await part.getAttribute("id")) as string,
    );
  await page.goto("/inbox");
  await expect(card(page, "Write the plan")).toBeFocused();

  // All numbers count cards. Right and Left unfold the row, and go in and out.
  await page.keyboard.press("q");
  await expect(list.getByRole("tab", { name: "Inbox 2" })).toBeVisible();
  await expect(list.getByRole("group", { name: "To review 2" })).toBeVisible();
  await expect(row).toContainText("Count the shelf 7, Count the shelf 6 and 5 more");
  await expect(row).toHaveAttribute("aria-expanded", "false");
  await page.keyboard.press("j");
  await page.keyboard.press("ArrowRight");
  await expect(row).toHaveAttribute("aria-expanded", "true");
  await expect(lines).toHaveCount(7);
  await isAt(row);
  await page.keyboard.press("ArrowRight");
  await isAt(lines.first());
  await page.keyboard.press("j");
  await isAt(lines.nth(1));
  await page.keyboard.press("ArrowLeft");
  await isAt(row);
  await page.keyboard.press("ArrowLeft");
  await expect(lines).toHaveCount(0);
  await expect(rows).toHaveCount(2);

  // The arrow does the same. A line opens its thing, one by one.
  await list
    .getByRole("button", { name: "Show the things of Answers for your other tools" })
    .click();
  await expect(lines).toHaveCount(7);
  await expect(lines.nth(3)).toContainText("It has 4 books.");
  expect((await lines.nth(3).boundingBox())?.height).toBe(36);
  await lines.nth(3).click();
  await expect(list).toHaveCount(0);
  await expect(shelf(4)).toBeFocused();
  await expect(counter("4 of 7")).toBeVisible();
  // The main menu goes back to the stack too.
  await sidebarEntry(page).getByRole("link").click();
  await expect(stack).toBeVisible();
  await expect(counter("2 of 2")).toBeVisible();

  // What is in Later is in no stack. The row opens the card.
  await page.keyboard.press("q");
  await expect(row).toHaveAttribute("aria-current", "true");
  await list.getByRole("tab", { name: "Later 3" }).click();
  await expect(rows).toHaveCount(3);
  await rows.first().click();
  await expect(shelf(8)).toBeFocused();
  await expect(counter("1 of 3")).toBeVisible();
  await expect(page.getByRole("button", { name: "Back to 2" })).toBeVisible();
  await page.keyboard.press("q");
  await list.getByRole("tab", { name: "Inbox 2" }).click();
  await row.click();
  await expect(stack).toBeFocused();
  await expect(page).not.toHaveURL(/view=/);

  // A match in a stack is a row of its own. From an old thing too, it opens one by one.
  await page.keyboard.press("q");
  await list.getByRole("tab", { name: "Later 3" }).click();
  await rows.first().click();
  await expect(shelf(8)).toBeFocused();
  await page.keyboard.press("/");
  await page.keyboard.type("shelf books");
  await expect(list.getByRole("group", { name: "Inbox 7" })).toBeVisible();
  await expect(list.getByRole("group", { name: "Later 3" })).toBeVisible();
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.type("shelf 2");
  await expect(list.getByRole("group", { name: "Inbox 1" })).toBeVisible();
  await page.keyboard.press("Enter");
  await expect(list).toHaveCount(0);
  await expect(shelf(2)).toBeFocused();
  await expect(counter("6 of 7")).toBeVisible();
  await expect(page).not.toHaveURL(/view=/);
  // Its line is under the first 5 of the stack.
  await page.keyboard.press("Escape");
  await expect(stack).toBeFocused();
  await expect(linesOf(stack, true)).toHaveCount(7);
  await clean.assertClean();
  await sessions.close();
});

test("Z goes back over a stack, and a page that hides sends the answers of all its lines", async ({
  page,
  api,
  seed,
  swarm,
}) => {
  await setFlag(api, "true");
  const sessions = await sessionRunner(api, swarm, seed!.user.id);
  await sessions.finished("Write the plan");
  await askApproval(api, "Merge the cart");
  const watch = await pullRequestWatch(api);
  const numbers = [1, 2, 3, 4, 5];
  await watch.ask(...numbers);
  const calls = { count: 0 };
  let go = () => {};
  const held = new Promise<void>((resolve) => {
    go = resolve;
  });
  await page.route(/\/respond$|\/api\/inbox-state\/bulk$/, async (route) => {
    calls.count += 1;
    await held;
    await route.fallback();
  });
  await page.goto("/inbox");
  const stack = stalledCard(page);
  const [cart, plan] = [card(page, "Merge the cart"), card(page, "Write the plan")];
  const actThreeTimes = async () => {
    await expect(cart).toBeFocused();
    await expect(cart.getByRole("radio", { name: "Approve" })).toBeVisible();
    await page.keyboard.press("a");
    await page.keyboard.press("ControlOrMeta+Enter");
    await expect(stack).toBeFocused();
    await page.keyboard.press("1");
    await expect(stack.getByRole("button", { name: "Send to 5: Merge it" })).toBeVisible();
    await page.keyboard.press("ControlOrMeta+Enter");
    await expect(plan).toBeFocused();
    await page.keyboard.press("e");
    await expect(page.getByRole("heading", { name: "Nothing needs you" })).toBeVisible();
    // The last card is gone, not on its way out.
    await expect(page.getByRole("article")).toHaveCount(0);
  };
  await actThreeTimes();
  await expect(receipt(page, "Done Write the plan 2 more")).toBeVisible();
  await page.keyboard.press("z");
  await expect(plan).toBeFocused();
  await page.keyboard.press("z");
  await expect(stack).toBeFocused();
  await expect(linesOf(stack, true)).toHaveCount(5);
  await page.keyboard.press("z");
  await expect(page.getByRole("article")).toHaveCount(1);
  expect(calls.count).toBe(0);

  await actThreeTimes();
  await page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  // One call for each answer, and one for Done.
  await expect.poll(() => calls.count, { timeout: 1_000 }).toBe(7);
  go();
  for (const number of numbers) await expect.poll(() => watch.answerOf(number)).toBe("Merge it");
  await sessions.close();
});

test("Mute asks first, and then the questions of the workflow are one line at the end of the list", async ({
  page,
  api,
  seed,
  swarm,
  clean,
}) => {
  await setFlag(api, "true");
  const { id: userId } = seed!.user;
  const sessions = await sessionRunner(api, swarm, userId);
  await sessions.finished("Write the plan");
  await askApproval(api, "Merge the cart");
  const watch = await pullRequestWatch(api);
  await watch.ask(1, 2, 3, 4);
  await page.goto("/inbox");
  const stack = stalledCard(page);
  const [cart, plan] = [card(page, "Merge the cart"), card(page, "Write the plan")];
  const list = theList(page);
  const line = list.getByRole("treeitem", { name: /^Muted / });
  const check = page.getByRole("alertdialog", { name: `Mute ${watch.name}?` });
  const more = page.getByRole("button", { name: "More", exact: true });
  const counter = (text: string) => page.getByRole("button", { name: `${text}, open the list` });
  const filter = page.getByRole("group", { name: "Filter" });

  // No workflow asks this one.
  await hasAnswers(cart);
  await page.keyboard.press("m");
  await expect(page.getByRole("alertdialog")).toHaveCount(0);
  await expect(more).toHaveCount(0);

  // Escape keeps all as it is.
  await page.keyboard.press("j");
  await expect(stack).toBeFocused();
  await stack.getByRole("checkbox", { name: "shop#2" }).click();
  await page.keyboard.press("m");
  await expect(check).toContainText(
    "Its questions go to one line at the end of your list. A question that nobody answers in time still ends, and its run stops.",
  );
  await expect(check.getByRole("button", { name: "Mute" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(check).toHaveCount(0);
  await expect(more).toBeFocused();
  await expect(counter("2 of 3")).toBeVisible();
  await expect(page.locator("output").getByRole("button", { name: "Undo" })).toHaveCount(0);

  // The menu says the same. All of them leave at once.
  await more.click();
  await page.getByRole("menuitem", { name: `Mute ${watch.name}` }).click();
  await expect(check.getByRole("button", { name: "Mute" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(plan).toBeFocused();
  await expect(receipt(page, `Muted ${watch.name}`)).toBeVisible();
  await expect(counter("2 of 2")).toBeVisible();
  await expect(filter.getByRole("button", { name: "All 2" })).toBeVisible();
  await page.keyboard.press("q");
  await expect(list.getByRole("group", { name: "Waiting on you 1" })).toBeVisible();
  await expect(list.getByRole("tab", { name: "Inbox 2" })).toBeVisible();
  await expect(line).toHaveCount(1);
  await expect(line).toHaveAccessibleName(`Muted (4). ${watch.name}.`);
  expect(await topOf(line)).toBeGreaterThan(
    await topOf(list.getByRole("treeitem", { name: "Write the plan" })),
  );
  await page.keyboard.press("Escape");
  await expect(list).toHaveCount(0);
  // The stack is gone, not on its way out.
  await expect(page.getByRole("article")).toHaveCount(1);

  // Z brings the stack back, and the line that was not checked is not checked now either.
  await page.keyboard.press("z");
  await expect(stack).toBeFocused();
  await expect(counter("2 of 3")).toBeVisible();
  await expect(linesOf(stack, true)).toHaveCount(3);

  // After the 5 seconds too.
  await page.keyboard.press("m");
  await page.keyboard.press("Enter");
  await expect(plan).toBeFocused();
  await expect.poll(async () => (await mutedFor(swarm, userId)).length, NEXT_POLL).toBe(1);
  await expect(page.locator("output").getByRole("button", { name: "Undo" })).toHaveCount(0);
  await expect(counter("2 of 2")).toBeVisible();
  await page.keyboard.press("z");
  await expect(stack).toBeFocused();
  await expect(counter("2 of 3")).toBeVisible();
  expect(await mutedFor(swarm, userId)).toEqual([]);

  // From one question, all of its workflow go, and Undo opens the stack.
  await page.keyboard.press("Enter");
  await expect(card(page, "PR stalled: acme/shop#1")).toBeFocused();
  await page.keyboard.press("m");
  await check.getByRole("button", { name: "Mute" }).click();
  await expect(plan).toBeFocused();
  await expect(page).not.toHaveURL(/filter=/);
  await page.keyboard.press("z");
  await expect(stack).toBeFocused();
  await expect(counter("2 of 3")).toBeVisible();

  // A reload and another tab show the same.
  await page.keyboard.press("m");
  await page.keyboard.press("Enter");
  await expect(plan).toBeFocused();
  await page.reload();
  await expect(counter("2 of 2")).toBeVisible();
  await page.keyboard.press("q");
  await expect(line).toContainText(watch.name);
  await setMute(swarm, userId, watch.workflowId, "open");
  await expect(line).toHaveCount(0, LIVE);
  await expect(list.getByRole("tab", { name: "Inbox 3" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(list).toHaveCount(0);

  await clean.assertClean();

  // What does not go out comes back, and a line says so.
  await page.keyboard.press("k");
  await expect(stack).toBeFocused();
  await page.route(/\/api\/inbox-state\/bulk$/, (route) => route.abort());
  await page.keyboard.press("m");
  await page.keyboard.press("Enter");
  await expect(counter("2 of 2")).toBeVisible();
  await expect(receipt(page, `Not muted. Try again. ${watch.name}`)).toBeVisible(NEXT_POLL);
  await expect(counter("3 of 3")).toBeVisible();
  await sessions.close();
});

test("after Mute the next card opens, also when a card before it leaves too", async ({
  page,
  baseURL,
  api,
  seed,
}) => {
  await setFlag(api, "true");
  const address = `${baseURL}/pages/${seed!.pages.public.id}`;
  const watch = await pullRequestWatch(api, undefined, `. The page: ${address}`);
  await watch.ask(1, 2);
  await askApproval(api, "Merge the cart");
  await askApproval(api, "Ship the cart");
  await page.goto("/inbox");
  await hasAnswers(card(page, "PR stalled: acme/shop#1"));
  await page.keyboard.press("j");
  const second = card(page, "PR stalled: acme/shop#2");
  // Its panel is in use: a card that leaves by itself would stay now.
  await second.getByRole("link", { name: "e2e public page" }).click();
  await expect(sidePanel(page).getByRole("tab", { selected: true })).toHaveText("e2e public page");
  await second.getByRole("button", { name: "More", exact: true }).click();
  await page.getByRole("menuitem", { name: `Mute ${watch.name}` }).click();
  await page.keyboard.press("Enter");
  await expect(card(page, "Merge the cart")).toBeVisible();
  await expect(page.getByRole("button", { name: "1 of 2, open the list" })).toBeVisible();
});

test("a muted question opens from its line and gets its answer, and Unmute brings the others back", async ({
  page,
  api,
  seed,
  swarm,
  clean,
}) => {
  await setFlag(api, "true");
  const { id: userId } = seed!.user;
  const sessions = await sessionRunner(api, swarm, userId);
  await sessions.finished("Write the plan");
  const watch = await pullRequestWatch(api);
  await watch.ask(1, 2, 3);
  await setMute(swarm, userId, watch.workflowId);
  // The first question ends soon.
  await page.route(/\/api\/inbox\?/, async (route) => {
    const response = await route.fetch({ maxRetries: 2 });
    const body = await response.json();
    const first = (body.items as { id: string; endsAt: string }[]).find(
      ({ id }) => id === `approval:${watch.ids.get(1)}`,
    );
    if (first) first.endsAt = new Date(Date.now() + 5.5 * 3_600_000).toISOString();
    await route.fulfill({ response, json: body });
  });
  await page.goto("/inbox");
  const plan = card(page, "Write the plan");
  const single = (number: number) => card(page, `PR stalled: acme/shop#${number}`);
  const list = theList(page);
  const line = list.getByRole("treeitem", { name: /^Muted / });
  const questions = list.getByRole("treeitem", { name: /^PR stalled/ });
  const counter = (text: string) => page.getByRole("button", { name: `${text}, open the list` });
  await expect(plan).toBeFocused();
  await expect(counter("1 of 1")).toBeVisible();

  // Its line has no act of its own, and nothing under it is selected before it shows.
  await page.keyboard.press("q");
  await expect(line).toHaveAccessibleName(`Muted (3). ${watch.name}, the first one ends in 5h.`);
  await page.keyboard.press("ControlOrMeta+a");
  await expect(selectBar(page)).toContainText("1 selected");
  await page.keyboard.press("Escape");
  await page.keyboard.press("End");
  for (const key of ["x", "e", "l", "Backspace"]) await page.keyboard.press(key);
  await expect(selectBar(page)).toHaveCount(0);
  await expect(page.getByRole("alertdialog")).toHaveCount(0);
  await expect(line).toHaveAttribute("aria-expanded", "false");
  await page.keyboard.press("Enter");
  await expect(line).toHaveAttribute("aria-expanded", "true");
  await expect(questions).toHaveCount(3);
  await expect(questions.nth(1)).toContainText("PR stalled: acme/shop#2");

  // One of them opens as each other question. J and K stay with them, and Escape goes back.
  await questions.nth(1).click();
  await hasAnswers(single(2));
  await expect(counter("2 of 3")).toBeVisible();
  await expect(page.getByRole("button", { name: "Back to 1" })).toBeVisible();
  await expect(single(2).getByRole("button", { name: "Later" })).toBeVisible();
  await expect(page.getByRole("button", { name: "More", exact: true })).toHaveCount(0);
  await page.keyboard.press("m");
  await expect(page.getByRole("alertdialog")).toHaveCount(0);
  await page.keyboard.press("j");
  await expect(single(3)).toBeFocused();
  await page.keyboard.press("j");
  await expect(counter("3 of 3")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(plan).toBeFocused();
  await expect(page).not.toHaveURL(/view=/);

  // A link opens it there too, and it stays after a reload. The list opens at its row.
  await page.goto(`/inbox?item=approval:${watch.ids.get(2)}`);
  await hasAnswers(single(2));
  await expect(page).toHaveURL(/view=muted/);
  await page.reload();
  await hasAnswers(single(2));
  await page.keyboard.press("q");
  await expect(questions.nth(1)).toHaveAttribute("aria-current", "true");
  await page.keyboard.press("Escape");
  await expect(list).toHaveCount(0);

  // The answer goes out, and the next one opens. A new one makes no noise.
  await page.keyboard.press("2");
  await page.keyboard.press("ControlOrMeta+Enter");
  await expect(receipt(page, "Close PR stalled: acme/shop#2")).toBeVisible();
  await expect(single(3)).toBeFocused();
  await expect(page.getByRole("article")).toHaveCount(1);
  await page.keyboard.press("z");
  await expect(single(2)).toBeFocused();
  await expect(page.getByRole("article")).toHaveCount(1);
  await expect(counter("2 of 3")).toBeVisible();
  await hasAnswers(single(2));
  await page.keyboard.press("2");
  await page.keyboard.press("ControlOrMeta+Enter");
  await expect(counter("2 of 2")).toBeVisible();
  await expect.poll(() => watch.answerOf(2), NEXT_POLL).toBe("Close");
  await watch.ask(4);
  await expect(counter("2 of 3")).toBeVisible(LIVE);
  await expect(page.getByRole("button", { name: "Back to 1" })).toBeVisible();

  // The search has a group for them.
  await page.keyboard.press("/");
  await page.keyboard.type("stalled shop#4");
  const found = list.getByRole("group", { name: "Muted 1" });
  await expect(found.getByRole("treeitem")).toContainText("acme/shop#4");
  await page.keyboard.press("Enter");
  await expect(single(4)).toBeFocused();

  // Unmute brings all of them back, and the open one stays open.
  await page.keyboard.press("q");
  await list.getByRole("button", { name: `Unmute ${watch.name}` }).click();
  await expect(receipt(page, `Unmuted ${watch.name}`)).toBeVisible();
  await expect(line).toHaveCount(0);
  await expect(list.getByRole("tab", { name: "Inbox 4" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(single(4)).toBeVisible();
  await expect(page).not.toHaveURL(/view=/);
  expect(await mutedFor(swarm, userId)).toEqual([]);
  await clean.assertClean();
  await sessions.close();
});

test("when only muted questions wait, nothing needs the person, and a failure still does", async ({
  page,
  api,
  seed,
  swarm,
  clean,
}) => {
  await setFlag(api, "true");
  const { id: userId } = seed!.user;
  const [first, second] = [await pullRequestWatch(api), await pullRequestWatch(api)];
  await first.ask(1, 3);
  await second.ask(2);
  await first.fail();
  const failure = card(page, `${first.name} failed`);
  const zero = page.getByRole("heading", { name: "Nothing needs you" });
  const list = theList(page);
  const lines = list.getByRole("treeitem", { name: /^Muted / });
  await expectOnShelf(swarm, userId, "queue", `${first.name} failed`);
  await page.goto("/inbox");
  for (const { name } of [first, second]) {
    await expect(page.getByRole("button", { name: "More", exact: true })).toBeVisible();
    await page.keyboard.press("m");
    await expect(page.getByRole("alertdialog", { name: `Mute ${name}?` })).toBeVisible();
    await page.keyboard.press("Enter");
    await expect(receipt(page, `Muted ${name}`)).toBeVisible();
    await expect(page.getByRole("article")).toHaveCount(1);
  }
  // Its failure stays, and a failure has no Mute.
  await expect(failure).toBeFocused();
  await expect(page.getByRole("button", { name: "1 of 1, open the list" })).toBeVisible();
  await expect(page.getByRole("button", { name: "More", exact: true })).toHaveCount(0);
  await page.keyboard.press("e");
  await expect(zero).toBeVisible();

  // The list still has a line for each workflow. Unmute works also while the mute waits.
  await page.getByRole("button", { name: "3 muted" }).click();
  // The last mute is first, as the server sends them.
  await expect(lines).toContainText([second.name, first.name]);
  const questions = list.getByRole("treeitem", { name: /^PR stalled/ });
  await expect(questions).toHaveCount(3);
  // An act on one of them keeps the list open.
  await page.keyboard.press("End");
  await page.keyboard.press("Backspace");
  await page.getByRole("alertdialog").getByRole("button", { name: "Discard" }).click();
  await expect(questions).toHaveCount(2);
  await list.getByRole("button", { name: `Unmute ${second.name}` }).click();
  await expect(list.getByRole("group", { name: "Waiting on you 1" })).toBeVisible();
  await expect(lines).toHaveCount(1);
  await list.getByRole("treeitem", { name: "PR stalled: acme/shop#2" }).click();
  await expect(card(page, "PR stalled: acme/shop#2")).toBeFocused();
  await expect
    .poll(async () => (await mutedFor(swarm, userId)).map(({ name }) => name), NEXT_POLL)
    .toEqual([first.name]);
  // The story of the open question ends with a 404 when somebody answers it.
  await clean.assertClean();

  // Without a question, the line stays: it is the place of Unmute.
  await first.answer(1);
  await second.answer(2);
  await expect(zero).toBeVisible(LIVE);
  await expect(page.getByRole("button", { name: /muted$/ })).toHaveCount(0, LIVE);
  await page.getByRole("button", { name: "Done", exact: true }).click();
  await list.getByRole("tab", { name: "Inbox 0" }).click();
  await expect(lines).toHaveAccessibleName(`Muted (0). ${first.name}.`);
  await list.getByRole("tree").focus();
  await page.keyboard.press("Tab");
  await expect(list.getByRole("button", { name: `Unmute ${first.name}` })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(lines).toHaveCount(0);
  await expect(list.getByText("Nothing waits for you.")).toBeVisible();
  expect(await mutedFor(swarm, userId)).toEqual([]);
});

test("with an older server, there is no Mute", async ({ page, api, seed, swarm }) => {
  await setFlag(api, "true");
  const watch = await pullRequestWatch(api);
  await watch.ask(1);
  await page.route(/\/api\/inbox\?/, async (route) => {
    const response = await route.fetch({ maxRetries: 2 });
    const { muted, ...json } = await response.json();
    expect(muted).toHaveLength(1);
    await route.fulfill({ response, json });
  });
  await setMute(swarm, seed!.user.id, watch.workflowId);
  await page.goto("/inbox");
  await hasAnswers(card(page, "PR stalled: acme/shop#1"));
  await expect(page.getByRole("button", { name: "More", exact: true })).toHaveCount(0);
  await page.keyboard.press("m");
  await expect(page.getByRole("alertdialog")).toHaveCount(0);
  await page.keyboard.press("?");
  const keys = page.getByRole("dialog", { name: "Keyboard shortcuts" });
  await expect(keys).toContainText("Discard a question");
  await expect(keys).not.toContainText("Mute");
  await page.keyboard.press("Escape");
  await expect(keys).toHaveCount(0);
  await page.keyboard.press("q");
  await expect(theList(page).getByRole("treeitem")).toHaveCount(1);
});

test.describe("the sources of a result", () => {
  // A tap must open the label too.
  test.use({ hasTouch: true });

  test("are small references and checks, and a marker without one does not show", async ({
    page,
    api,
    seed,
    swarm,
    clean,
  }) => {
    await setFlag(api, "true");
    const sessions = await sessionRunner(api, swarm, seed!.user.id);
    const title = `Check the disk ${Date.now()}`;
    await sessions.answered(
      title,
      "No bigger disk is needed. [citation:1] The daily job frees it [citation:2], says <@U0NOBODY> [citation:3].",
    );
    // An older server sends the text, and not the sources.
    await page.goto("/inbox");
    const item = card(page, title);
    const text = "No bigger disk is needed. The daily job frees it, says @someone.";
    await expect(item.getByText(text)).toBeVisible();

    const source = (index: number, label: string, verifies?: string) => {
      const url = `https://example.com/${index}`;
      return { index, kind: "url", ref: url, label, resolvedUrl: url, verified: "true", verifies };
    };
    await page.route(/\/api\/inbox\?/, async (route) => {
      const response = await route.fetch({ maxRetries: 2 });
      const json = await response.json();
      for (const one of json.items) {
        if (one.title === title) {
          one.citations = [source(1, "Disk report"), source(2, "Job log", "the job ran")];
        }
      }
      await route.fulfill({ response, json });
    });
    await page.reload();
    const reference = item.getByRole("link", { name: "Source [1]: Disk report" });
    await expect(reference).toHaveText("[1]");
    await expect(reference).toHaveAttribute("href", "https://example.com/1");
    expect((await reference.boundingBox())!.height).toBeLessThan(24);
    const check = item.getByRole("link", { name: "Verified: the job ran" });
    await expect(check).toHaveAttribute("href", "https://example.com/2");
    await expect(item).not.toContainText(/citation|Sources|<@/);

    // Its name shows under the pointer, and after a tap, which does not leave the page.
    const label = page.getByRole("tooltip").getByRole("link", { name: "Disk report ↗" });
    await reference.hover();
    await expect(label).toBeVisible();
    await page.mouse.move(0, 0, { steps: 5 });
    await expect(label).toBeHidden();
    await reference.tap();
    await expect(label).toBeVisible();
    expect(page.context().pages()).toHaveLength(1);
    await page.keyboard.press("Escape");

    await page.getByRole("button", { name: "1 of 1" }).click();
    const row = theList(page).getByRole("treeitem", { name: new RegExp(`^${title}`) });
    await expect(row).toContainText(text);
    await clean.assertClean();
    await sessions.close();
  });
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
  await expect(receipt(page, `Later, back tomorrow at 09:00 ${title}`)).toBeVisible();
  await page.getByRole("button", { name: "1 later" }).click(NEXT_POLL);
  const list = theList(page);
  await expect(list.getByRole("tab", { name: "Later 1", selected: true })).toBeVisible();
  await expect(list.getByRole("treeitem", { name: title })).toContainText("Back tomorrow at 09:00");
  const bringBack = list.getByRole("button", { name: `Bring back: ${title}` });
  await page.route(/\/api\/inbox-state\/bulk/, (route) => route.abort());
  await bringBack.click();
  await expect(list.getByRole("alert")).toHaveText("Not brought back. Try again.");
  await expect(list.getByRole("tree")).toBeFocused();
  await page.unroute(/\/api\/inbox-state\/bulk/);
  await bringBack.click();
  await expect(receipt(page, `Back in the inbox ${title}`)).toBeVisible();
  await expect(list.getByText("Nothing is in Later.")).toBeVisible();
  // Z stops here, and does not take back what the person did before.
  await page.keyboard.press("z");
  await expect(receipt(page, "This has no Undo.")).toBeVisible();
  // The one that failed is no step: the next Z is for Later.
  const write = page.waitForRequest(/\/api\/inbox-state\/bulk$/);
  await page.keyboard.press("z");
  await write;
  await page.keyboard.press("Escape");
  await expect(list).toHaveCount(0);
  await expect(item).toBeVisible();

  // R writes a reply. It does not close the problem.
  await page.keyboard.press("r");
  const reply = sidePanel(page).getByRole("textbox", { name: "Follow up" });
  await expect(reply).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(sidePanel(page)).toHaveCount(0);
  await expect(item.getByRole("link", { name: "Reply" })).toBeVisible();
  await expect(page.locator("output", { hasText: "Undo" })).toHaveCount(0);

  // Retry: the session runs again, so it is under Working and needs nobody.
  await page.keyboard.press("a");
  await expect(receipt(page, `Started again ${title}`)).toBeVisible();
  await page.getByRole("button", { name: /^\d+ working$/ }).click();
  await expect(list.getByRole("treeitem", { name: `${title}. Dashboard, working.` })).toBeVisible(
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
  for (const name of [
    "Waiting on you 1",
    "Problems 1",
    "To review 1",
    "From people 0",
    "Dashboard 2",
    "Swarm 1",
  ]) {
    await expect(filter.getByRole("button", { name })).toBeVisible();
  }
  await filter.getByRole("button", { name: "To review 1" }).click();
  await expect(card(page, "Write the plan")).toBeVisible();
  await expect(page.getByRole("button", { name: "1 of 1" })).toBeVisible();

  // Back to all: the open item stays open.
  await filter.getByRole("button", { name: "Previous filter: All, 3" }).click();
  await expect(page.getByRole("button", { name: "3 of 3" })).toBeVisible();
  await expect(card(page, "Write the plan")).toBeVisible();
  await expect(filter.getByRole("button", { name: "Previous filter: To review, 1" })).toBeVisible();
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

  // A letter goes to the next row that starts with it, and not to the item behind the list.
  await page.keyboard.press("a");
  await expect(filter.getByRole("button", { name: "All 3" })).toBeFocused();
  await page.keyboard.press("e");
  await page.keyboard.press("P");
  await expect(filter.getByRole("button", { name: "Problems 1" })).toBeFocused();
  await expect(page.getByRole("button", { name: "3 of 3" })).toBeVisible();
  await expect(card(page, "Write the plan")).toBeVisible();
  await page.keyboard.press("Enter");
  await expect(card(page, "Send the plan")).toBeFocused();

  // It is still there after a reload, and after Back.
  const isKept = async () => {
    await expect(card(page, "Send the plan")).toBeVisible();
    await expect(page.getByRole("button", { name: "1 of 1" })).toBeVisible();
    await expect(filter.getByRole("button", { name: "Problems 1" })).toBeVisible();
    await expect(filter.getByRole("button", { name: "Previous filter: All, 3" })).toBeVisible();
  };
  await page.reload();
  await isKept();
  await page.getByRole("link", { name: "Approvals", exact: true }).click();
  await expect(page).toHaveURL(/\/approval-requests/);
  await page.goBack();
  await isKept();

  const queue = theList(page);
  await page.getByRole("button", { name: "1 of 1, open the list" }).click();
  await expect(queue.getByRole("tab", { name: "Inbox 1" })).toBeVisible();
  const failed = queue.getByRole("treeitem", {
    name: /^Send the plan\. Dashboard, failed\. Failed /,
  });
  await expect(failed.getByRole("img", { name: "Failed" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(queue).toHaveCount(0);

  // The last problem leaves: the page says so, and Undo brings it back.
  const clear = page.getByRole("heading", { name: "Problems: all clear" });
  await page.keyboard.press("e");
  await expect(clear).toBeVisible();
  await expect(page.getByText("2 other things need you.")).toBeVisible();
  // The counter stays: it opens the list of all that waits.
  await page.getByRole("button", { name: "0 of 2, open the list" }).click();
  await expect(queue.getByRole("treeitem", { name: /Merge the plan/ })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(queue).toHaveCount(0);
  // The item is gone, not on its way out.
  await expect(page.getByRole("article")).toHaveCount(0);
  await page.keyboard.press("z");
  await expect(card(page, "Send the plan")).toBeVisible();
  await page.keyboard.press("e");
  await expect(clear).toBeVisible();
  await page.getByRole("button", { name: "Show all" }).click();
  await expect(card(page, "Merge the plan")).toBeFocused();
  await expect(filter.getByRole("button", { name: "All 2" })).toBeVisible();
  // A filter with nothing is no way back.
  await expect(filter.getByRole("button", { name: /^Previous filter/ })).toHaveCount(0);

  // A pick in the list gives the focus to the item, too.
  await page.getByRole("button", { name: "1 of 2, open the list" }).click();
  await queue.getByRole("treeitem", { name: /Write the plan/ }).click();
  await expect(card(page, "Write the plan")).toBeFocused();
  await clean.assertClean();
  await sessions.close();
});

test("the list opens at the open item, and the keys go through it to another one", async ({
  page,
  api,
  seed,
  swarm,
  clean,
}) => {
  await setFlag(api, "true");
  await page.setViewportSize({ width: 1280, height: 520 });
  const sessions = await sessionRunner(api, swarm, seed!.user.id);
  const ids: string[] = [];
  for (let n = 1; n <= 12; n += 1) ids.push(await sessions.finished(`Write page ${n}`));
  // The newest one is the first.
  await page.goto(`/inbox?item=task:${ids[5]}`);
  await expect(card(page, "Write page 6")).toBeFocused();

  await page.keyboard.press("q");
  const list = theList(page);
  const tree = list.getByRole("tree", { name: "Inbox" });
  const row = (n: number) =>
    list.getByRole("treeitem", { name: new RegExp(`^Write page ${n}\\.`) });
  /** The keys are at this row. */
  const isAt = async (n: number) => {
    const id = (await row(n).getAttribute("id")) as string;
    await expect(tree).toHaveAttribute("aria-activedescendant", id);
  };
  await expect(tree).toBeFocused();
  await expect(row(6)).toHaveAttribute("aria-current", "true");
  await isAt(6);
  // It is in the middle, with rows on both sides.
  const middle = async (part: Locator) => {
    const { y, height } = (await part.boundingBox())!;
    return y + height / 2;
  };
  const rows = list.getByRole("tabpanel");
  await expect
    .poll(async () => Math.abs((await middle(row(6))) - (await middle(rows))))
    .toBeLessThan(20);

  await page.keyboard.press("j");
  await isAt(5);
  await page.keyboard.press("ArrowDown");
  await isAt(4);
  await page.keyboard.press("k");
  await isAt(5);
  await page.keyboard.press("End");
  await isAt(1);
  await expect(row(1)).toBeInViewport({ ratio: 1 });
  await page.keyboard.press("Home");
  await isAt(12);
  // The name of the lane stays over the rows.
  const lane = list.getByText("To review 12");
  await expect(row(12)).toBeInViewport({ ratio: 1 });
  expect(await middle(lane)).toBeLessThan(await middle(row(12)));
  await page.keyboard.press("End");
  await expect(lane).toBeInViewport({ ratio: 1 });
  // This key belongs to the card behind it.
  await page.keyboard.press("a");
  await page.keyboard.press("ArrowUp");
  await isAt(2);
  await page.keyboard.press("Enter");
  await expect(list).toHaveCount(0);
  await expect(card(page, "Write page 2")).toBeFocused();
  await expect(page.getByRole("button", { name: "11 of 12, open the list" })).toBeVisible();

  // Q closes it too, and the focus goes back.
  await page.keyboard.press("q");
  await isAt(2);
  // It is one stop for Tab.
  await page.keyboard.press("Shift+Tab");
  await expect(list.getByRole("button", { name: "Select" })).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(tree).toBeFocused();
  await page.keyboard.press("q");
  await expect(list).toHaveCount(0);
  await expect(card(page, "Write page 2")).toBeFocused();
  await page.keyboard.press("?");
  await expect(
    page.getByRole("dialog", { name: "Keyboard shortcuts" }).getByText("Open or close the list"),
  ).toBeVisible();
  await clean.assertClean();
  await sessions.close();
});

test("a thing of another shelf opens in the center, and Esc goes back to the queue", async ({
  page,
  api,
  seed,
  swarm,
}) => {
  await setFlag(api, "true");
  const sessions = await sessionRunner(api, swarm, seed!.user.id);
  const list = theList(page);
  const tab = (name: string | RegExp) => list.getByRole("tab", { name });
  const row = (title: string) => list.getByRole("treeitem", { name: new RegExp(`^${title}\\.`) });
  const counter = (text: string) => page.getByRole("button", { name: `${text}, open the list` });
  const invoice = `Let a customer pay ${Date.now()}`;
  try {
    const mr = await mergeRequest(api, swarm, "Pay by invoice");
    await sessions.finished(invoice, mr.vcs);
    await mr.merge();
    for (const title of ["Compare the mail services", "Plan the sale"])
      await putInLater(swarm, seed!.user.id, await sessions.finished(title));
    await sessions.finished("Write the letter");
    await sessions.finished("Write the report");
    const translation = await sessions.start("Translate the help");

    await page.goto("/inbox");
    await expect(card(page, "Write the report")).toBeFocused();
    await page.keyboard.press("j");
    await expect(counter("2 of 2")).toBeVisible();

    // Later: it has its own buttons, and the way back in place of Later.
    await counter("2 of 2").click();
    await expect(tab("Done")).toBeVisible();
    await tab("Later 2").click();
    await expect(row("Plan the sale")).toContainText(/Back on /);
    await row("Compare the mail services").click();
    const mails = card(page, "Compare the mail services");
    await expect(mails).toBeFocused();
    await expect(page.getByRole("article")).toHaveCount(1);
    await expect(mails.getByRole("button", { name: "Done" })).toBeVisible();
    await expect(mails.getByRole("button", { name: "Bring back" })).toBeVisible();
    await expect(mails.getByRole("button", { name: "Later" })).toHaveCount(0);
    await expect(page.getByRole("list", { name: "Timeline" })).toContainText(/Back on /);
    await expect(page).toHaveURL(/view=later/);

    // J and K walk its shelf.
    await expect(counter("1 of 2")).toBeVisible();
    await page.keyboard.press("j");
    await expect(card(page, "Plan the sale")).toBeFocused();
    await page.keyboard.press("j");
    await expect(counter("2 of 2")).toBeVisible();
    await page.keyboard.press("k");
    await expect(mails).toBeFocused();
    await expect(page.getByRole("article")).toHaveCount(1);

    // The main menu and Esc go back to the item that was open. The list opens where the person is.
    await sidebarEntry(page).getByRole("link").click();
    await expect(card(page, "Write the letter")).toBeVisible();
    await expect(counter("2 of 2")).toBeVisible();
    await page.keyboard.press("q");
    await tab("Later 2").click();
    await row("Compare the mail services").click();
    await expect(mails).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(card(page, "Write the letter")).toBeFocused();
    await expect(page).not.toHaveURL(/view=/);

    // Working: it comes back by itself, and stays open when it does.
    await page.keyboard.press("q");
    await tab(/^Working/).click();
    await row("Translate the help").click();
    const help = card(page, "Translate the help");
    await expect(help.getByText("Working", { exact: true }).last()).toBeVisible();
    await expect(help.getByRole("link", { name: "Open session" })).toBeVisible();
    await expect(help.getByRole("link", { name: "Reply" })).toBeVisible();
    await expect(help.getByRole("button")).toHaveCount(0);
    await expect(page.getByText("It comes back when it ends")).toBeVisible();
    await sessions.end(translation);
    await expect(help.getByRole("button", { name: "Done" })).toBeVisible(LIVE);
    await expect(counter("1 of 3")).toBeVisible();
    await expect(page.getByRole("button", { name: /^Back to/ })).toHaveCount(0);

    // Done: a reload and Back keep it.
    await page.keyboard.press("q");
    await tab("Done").click();
    await row(invoice).click();
    const paid = card(page, invoice);
    const isOpen = async () => {
      await expect(paid.getByRole("button", { name: "Bring back" })).toBeVisible();
      await expect(page.getByRole("button", { name: /^1 of \d+\+?, open/ })).toBeVisible();
      await expect(ending(page, "Merged")).toBeVisible();
    };
    await isOpen();
    await page.reload();
    await isOpen();
    await page.getByRole("link", { name: "Approvals", exact: true }).click();
    await expect(page).toHaveURL(/\/approval-requests/);
    await page.goBack();
    await isOpen();

    // The panel closes with its own Escape while it has the focus.
    await page.keyboard.press("o");
    await expect(sidePanel(page).getByRole("tab", { name: invoice })).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(sidePanel(page)).toHaveCount(0);
    await isOpen();
    await expect(page.getByRole("button", { name: "Back to 3" })).toBeVisible();

    // It goes to the queue, and stays open there.
    await page.route(/\/api\/inbox-state\/bulk/, (route) => route.abort());
    await page.keyboard.press("a");
    await expect(receipt(page, "Not brought back. Try again.")).toBeVisible();
    await page.unroute(/\/api\/inbox-state\/bulk/);
    await page.keyboard.press("a");
    await expect(paid.getByRole("button", { name: "Done" })).toBeVisible();
    await expect(page.getByRole("button", { name: /of 4, open the list$/ })).toBeVisible();
    await expect(page).not.toHaveURL(/view=/);

    // The last answer of a shelf goes back to the queue, and Undo opens its thing again.
    await page.keyboard.press("q");
    await tab("Later 2").click();
    await list.getByRole("button", { name: "Bring back: Plan the sale" }).click();
    await expect(tab("Later 1")).toBeVisible();
    await row("Compare the mail services").click();
    await expect(mails).toBeFocused();
    await page.keyboard.press("e");
    await expect(paid).toBeFocused();
    // The answered one is gone, not on its way out.
    await expect(page.getByRole("article")).toHaveCount(1);
    await page.keyboard.press("z");
    await expect(mails.getByRole("button", { name: "Bring back" })).toBeVisible();

    // Its Done went out, and Undo brings it to the queue.
    await page.keyboard.press("e");
    await expect(receipt(page, "Done Compare the mail services")).toBeVisible();
    await expect(receipt(page, "Done Compare the mail services")).toHaveCount(0, NEXT_POLL);
    await page.keyboard.press("z");
    await expect(mails.getByRole("button", { name: "Done" })).toBeVisible(NEXT_POLL);
    await expect(page).not.toHaveURL(/view=/);
  } finally {
    await removeConfig(api, Object.keys(GITLAB));
    await sessions.close();
  }
});

test("what starts again or gets its answer leaves Later", async ({ page, api, seed, swarm }) => {
  await setFlag(api, "true");
  const { id: userId } = seed!.user;
  const sessions = await sessionRunner(api, swarm, userId);
  const openInLater = async (id: string, title: string) => {
    await page.goto(`/inbox?item=${id}&view=later`);
    await expect(card(page, title)).toBeFocused();
  };
  try {
    // It stays in Working after this test: no other test may look for its name.
    const mr = await mergeRequest(api, swarm, "Add a gift card");
    const [invoice, letter, name] = [
      await sessions.failed("Send the invoice", mr.vcs),
      await sessions.finished("Write the letter"),
      await sessions.finished("Name the product"),
    ];
    const question = await askApproval(api, "May it have this name?", { sourceTaskId: name });
    for (const id of [invoice, letter, name]) await putInLater(swarm, userId, id);

    // It failed: the merge request is not the first thing to look at.
    await openInLater(`task:${invoice}`, "Send the invoice");
    const failed = card(page, "Send the invoice");
    await expect(failed.getByText("Failed", { exact: true }).last()).toBeVisible();
    await expect(failed.getByText("Open PR")).toHaveCount(0);
    await failed.getByRole("button", { name: "Retry" }).click();
    await expectOnShelf(swarm, userId, "working", "Send the invoice");

    await openInLater(`task:${letter}`, "Write the letter");
    await page.keyboard.press("r");
    await followUp(sidePanel(page), "Make it short");
    await page.keyboard.press("Enter");
    await expect(receipt(page, "Sent. It is in Working now")).toBeVisible();
    // It stays open, where it is now.
    await expect(page.getByText("It comes back when it ends")).toBeVisible();
    await expect(page).toHaveURL(/view=working/);
    await expectOnShelf(swarm, userId, "working", "Write the letter");

    // An answer that fails before its thing leaves Later stays there, with the reason.
    await openInLater(`approval:${question}`, "May it have this name?");
    const asked = card(page, "May it have this name?");
    await hasAnswers(asked);
    await page.route(/\/api\/inbox-state\/bulk/, (route) => route.abort());
    await page.keyboard.press("a");
    await page.keyboard.press("ControlOrMeta+Enter");
    await receipt(page, "Back in Later May it have this name?")
      .getByRole("button", { name: "Show" })
      .click(NEXT_POLL);
    await expect(asked.getByRole("alert")).toHaveText("Not sent. Try again.");
    await expect(asked.getByRole("button", { name: "Bring back" })).toBeVisible();
    await page.unroute(/\/api\/inbox-state\/bulk/);

    // An answer that does not go out comes back too, and not as something that is over.
    await page.route(/\/respond$/, (route) => route.abort());
    await page.keyboard.press("ControlOrMeta+Enter");
    await receipt(page, "Back in the queue May it have this name?")
      .getByRole("button", { name: "Show" })
      .click(NEXT_POLL);
    await expect(asked.getByRole("alert")).toHaveText("Not sent. Try again.");
    await page.unroute(/\/respond$/);
    await page.keyboard.press("ControlOrMeta+Enter");
    await expectOnShelf(swarm, userId, "working", "Name the product");
  } finally {
    await removeConfig(api, Object.keys(GITLAB));
    await sessions.close();
  }
});

test("an old thing that leaves its shelf says where it went", async ({
  page,
  api,
  seed,
  swarm,
}) => {
  await setFlag(api, "true");
  const { id: userId } = seed!.user;
  const sessions = await sessionRunner(api, swarm, userId);
  try {
    const mr = await mergeRequest(api, swarm, "Pay by invoice");
    const invoice = await sessions.start("Let a customer pay", [mr.vcs]);
    const paid = card(page, "Let a customer pay");
    await page.goto(`/inbox?item=task:${invoice}&view=working`);
    await expect(page.getByText("It comes back when it ends")).toBeVisible();
    await mr.merge();
    await sessions.end(invoice);
    await expect(ending(page, "Merged")).toBeVisible(LIVE);
    await expect(paid.getByRole("button", { name: "Bring back" })).toBeVisible();
    await expect(page).toHaveURL(/view=done/);

    const help = await sessions.start("Translate the help");
    await page.goto(`/inbox?item=task:${help}&view=working`);
    await expect(card(page, "Translate the help")).toBeFocused();
    await api.post(`/api/tasks/${help}/cancel`, { reason: "end of the test" });
    await expect(receipt(page, "It left the inbox")).toBeVisible(LIVE);
    await expect(card(page, "Translate the help")).toHaveCount(0);

    const question = await askApproval(api, "Merge the first one");
    await putInLater(swarm, userId, question, { itemType: "approval" });
    await page.goto(`/inbox?item=approval:${question}&view=later`);
    await expect(card(page, "Merge the first one")).toBeFocused();
    await answerAs(api, question);
    await expect(receipt(page, "Somebody else answered this first.")).toBeVisible(NEXT_POLL);
    await expect(page.getByRole("heading", { name: "Nothing needs you" })).toBeVisible();
  } finally {
    await removeConfig(api, Object.keys(GITLAB));
    await sessions.close();
  }
});

test("a question from Later that waits again does not take the text field away", async ({
  page,
  api,
  seed,
  swarm,
}) => {
  await setFlag(api, "true");
  await withoutChannel(page);
  const id = await askApproval(api, "Which name is best?", {
    questions: [{ id: "name", type: "text", label: "The name", required: true }],
  });
  await putInLater(swarm, seed!.user.id, id, { itemType: "approval", ms: 5_000 });
  await page.goto(`/inbox?item=approval:${id}&view=later`);
  const item = card(page, "Which name is best?");
  const field = item.getByRole("textbox");
  await field.fill("Ac");
  await expect(item.getByRole("button", { name: "Later" })).toBeVisible(NEXT_POLL);
  await expect(field).toBeFocused();
  await page.keyboard.type("me");
  await expect(field).toHaveValue("Acme");
});

test("Bring back leaves the person where they are", async ({ page, api, seed, swarm }) => {
  await setFlag(api, "true");
  const sessions = await sessionRunner(api, swarm, seed!.user.id);
  const [first, second] = ["Compare the mail services", "Plan the sale"];
  const ids: string[] = [];
  for (const title of [first, second]) {
    ids.push(await sessions.finished(title));
    await putInLater(swarm, seed!.user.id, ids.at(-1)!);
  }
  await sessions.finished("Write the letter");
  let send = () => {};
  const sent = new Promise<void>((resolve) => {
    send = resolve;
  });
  await page.route(/\/api\/inbox-state\/bulk/, async (route) => {
    await sent;
    await route.fallback();
  });
  await page.goto(`/inbox?item=task:${ids[0]}&view=later`);
  await expect(card(page, first)).toBeFocused();
  await page.keyboard.press("l");
  await expect(card(page, first).getByRole("button", { name: "Bring back" })).toBeDisabled();
  await page.keyboard.press("j");
  await expect(card(page, second)).toBeFocused();
  send();
  await expect(page.getByRole("button", { name: "1 of 1, open the list" })).toBeVisible();
  await expect(card(page, second)).toBeFocused();
  await expect(page).toHaveURL(/view=later/);
  // The open one stays open, in the queue.
  await page.keyboard.press("l");
  await expect(card(page, second).getByRole("button", { name: "Later" })).toBeVisible();
  await expect(page.getByRole("button", { name: "2 of 3, open the list" })).toBeVisible();
  await expect(page.getByRole("article")).toHaveCount(1);
  await expect(card(page, second)).toBeFocused();
  await sessions.close();
});

test("the list and its search stay open when the first thing comes and the last one leaves", async ({
  page,
  api,
  seed,
  swarm,
}) => {
  await setFlag(api, "true");
  const { id: userId } = seed!.user;
  const sessions = await sessionRunner(api, swarm, userId);
  await putInLater(swarm, userId, await sessions.finished("Compare the mail services"));
  const report = await sessions.start("Write the report");
  const list = theList(page);
  const field = list.getByRole("textbox", { name: "Search the inbox" });
  const nothing = page.getByRole("heading", { name: "Nothing needs you" });
  await withEmptyDone(page);
  await page.goto("/inbox");
  await page.getByRole("button", { name: "1 later" }).click();
  await page.keyboard.press("/");
  await page.keyboard.type("re");
  await expect(list.getByRole("group", { name: /^Working/ })).toContainText("Write the report");
  await sessions.end(report);
  await expect(list.getByRole("group", { name: "Inbox 1" })).toBeVisible(LIVE);
  await page.keyboard.type("port");
  await expect(field).toHaveValue("report");
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  await expect(list).toHaveCount(0);
  await expect(card(page, "Write the report")).toBeFocused();

  await page.keyboard.press("/");
  await page.keyboard.type("report");
  await expect(list.getByText("1 match")).toBeVisible();
  await callAs(swarm, { "X-Swarm-User-Id": userId }, "PATCH", "/api/inbox-state/bulk", {
    userId,
    items: [{ itemType: "to_read", itemId: report, status: "done" }],
  });
  await expect(list.getByText("0 matches")).toBeVisible(LIVE);
  await expect(field).toBeFocused();
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  await expect(nothing).toBeVisible();
  await sessions.close();
});

test("the search finds words in any order on all shelves, and a merge request by its number", async ({
  page,
  api,
  seed,
  swarm,
  clean,
}) => {
  await setFlag(api, "true");
  const sessions = await sessionRunner(api, swarm, seed!.user.id);
  const list = theList(page);
  const field = list.getByRole("textbox", { name: "Search the inbox" });
  const rows = list.getByRole("treeitem");
  try {
    const mr = await mergeRequest(api, swarm, "Pay by invoice");
    await sessions.finished("Let a customer pay", mr.vcs);
    await sessions.finished("Repay the shop");
    await putInLater(swarm, seed!.user.id, await sessions.finished("Plan the payment page"));
    await withEmptyDone(page);
    await page.goto("/inbox");
    await expect(card(page, "Repay the shop")).toBeFocused();

    let reads = 0;
    page.on("request", (request) => {
      if (/\/api\/inbox(\?shelf=(working|later)|\/history)/.test(request.url())) reads += 1;
    });
    await page.keyboard.press("q");
    await expect(rows).toHaveCount(2);
    // A shelf loads when its tab or the search needs it.
    expect(reads).toBe(0);
    await page.keyboard.press("q");
    await expect(list).toHaveCount(0);

    await page.keyboard.press("/");
    await expect(field).toBeFocused();
    await page.keyboard.type("pay");
    await expect(list.getByText("2 matches")).toBeVisible();
    await expect(list.getByRole("tab")).toHaveCount(0);
    await expect(list.getByRole("group", { name: "Inbox 1" })).toContainText("Let a customer pay");
    await expect(list.getByRole("group", { name: "Later 1" })).toContainText("Plan the payment");
    // In the title, and in the start of the result.
    await expect(rows.first().locator("mark")).toHaveText(["pay", "pay"]);
    // Enter opens the first match, so the arrow goes to the second one.
    await page.keyboard.press("ArrowDown");
    await expect(rows.nth(1)).toHaveAttribute("data-cursor", "true");

    await field.fill("page PLAN");
    await expect(rows).toHaveCount(1);
    await expect(rows.locator("mark")).toHaveText(["Plan", "page"]);
    await field.fill(mr.name.replace("shop!", ""));
    await expect(rows).toHaveCount(1);
    await expect(rows).toContainText("Let a customer pay");
    // The result of a thing in Later, which its row does not show.
    await field.fill("result PLAN");
    await expect(list.getByRole("group", { name: "Later 1" })).toBeVisible();
    // The name of the agent.
    await field.fill(`shop ${sessions.name}`);
    await expect(list.getByText("2 matches")).toBeVisible();

    await field.fill("zebra");
    await expect(list.getByText("Nothing matches “zebra”.")).toBeVisible();
    await expect(list.getByText("0 matches")).toBeVisible();

    // Escape clears the search, and then closes the list.
    await page.keyboard.press("Escape");
    await expect(field).toHaveValue("");
    await expect(list.getByRole("tab", { name: "Inbox 2" })).toBeVisible();
    await expect(list.getByRole("tree", { name: "Inbox" })).toBeFocused();
    await expect(list.locator("[aria-current=true]")).toContainText("Repay the shop");
    // The keys go on from the row where they were before a search.
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("/");
    await page.keyboard.type("repay");
    await expect(rows).toHaveCount(1);
    await page.keyboard.press("Escape");
    await expect(rows.nth(1)).toHaveAttribute("data-cursor", "true");
    await page.keyboard.press("Escape");
    await expect(list).toHaveCount(0);
    await expect(card(page, "Repay the shop")).toBeFocused();

    // Enter opens the first match, also from another shelf.
    await page.keyboard.press("/");
    await page.keyboard.type("plan");
    await expect(rows).toHaveCount(1);
    await page.keyboard.press("Enter");
    await expect(card(page, "Plan the payment page")).toBeFocused();
    await expect(page.getByRole("button", { name: "Back to 2" })).toBeVisible();
    await clean.assertClean();
  } finally {
    await removeConfig(api, Object.keys(GITLAB));
    await sessions.close();
  }
});

test("a shelf that does not load says so, and an empty one has no tab", async ({
  page,
  api,
  seed,
  swarm,
}) => {
  await setFlag(api, "true");
  const sessions = await sessionRunner(api, swarm, seed!.user.id);
  await sessions.finished("Write the letter");
  await putInLater(swarm, seed!.user.id, await sessions.finished("Plan the sale"));
  await page.route(/\/api\/inbox\?shelf=later/, (route) => route.abort());
  await withEmptyDone(page);
  await page.goto("/inbox");
  await expect(card(page, "Write the letter")).toBeFocused();
  const list = theList(page);
  await page.keyboard.press("q");
  await list.getByRole("tab", { name: "Later 1" }).click();
  await expect(list.getByText("This list did not load.")).toBeVisible(NEXT_POLL);
  await list.getByRole("textbox").fill("sale");
  await expect(list.getByText("Later: not everything was searched.")).toBeVisible();
  await expect(list.getByText(/^Nothing matches/)).toHaveCount(0);
  await page.unroute(/\/api\/inbox\?shelf=later/);
  await list.getByRole("button", { name: "Try again" }).click();
  await expect(list.getByRole("treeitem", { name: "Plan the sale" })).toBeVisible();

  // Other tests have work that never ends.
  await page.route(/\/api\/inbox\?shelf=queue/, async (route) => {
    const response = await route.fetch({ maxRetries: 2 });
    const json = await response.json();
    json.counts = { ...json.counts, working: 0, later: 0, closed: 0 };
    await route.fulfill({ response, json });
  });
  await page.reload();
  await expect(card(page, "Write the letter")).toBeFocused();
  await page.keyboard.press("q");
  await expect(list.getByRole("tab")).toHaveText(["Inbox 1", "Done"]);
  await list.getByRole("tab", { name: "Done" }).click();
  await expect(list.getByText("What you close comes here.")).toBeVisible();
  await sessions.close();
});

test("the keys of a card work for the row of the list, and the list stays open", async ({
  page,
  api,
  seed,
  swarm,
}) => {
  await setFlag(api, "true");
  const sessions = await sessionRunner(api, swarm, seed!.user.id);
  for (let n = 1; n <= 3; n += 1)
    await sessions.answeredOverMcp(`Count the shelf ${n}`, `It has ${n} books.`, false);
  await sessions.finished("Write the plan");
  await askApproval(api, "Merge the cart");
  await askApproval(api, "Merge the menu");
  await (await pullRequestWatch(api)).ask(1, 2, 3);
  await page.goto("/inbox");
  await expect(card(page, "Merge the cart")).toBeFocused();
  const list = theList(page);
  const tree = list.getByRole("tree");
  const rows = list.getByRole("treeitem");
  // An open menu hides the list from a role.
  const isAt = (title: string) =>
    expect(page.locator("[data-kb=true] [data-cursor=true]")).toContainText(title);
  await page.keyboard.press("q");
  await expect(rows).toHaveCount(5);

  await page.keyboard.press("e");
  await expect(receipt(page, "A question has no Done.")).toBeVisible();
  // A menu that closes changes nothing.
  await page.keyboard.press("l");
  await expect(page.getByRole("menuitem").first()).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menu")).toHaveCount(0);
  await expect(tree).toBeFocused();
  // Its row keeps the ring, and not the open card.
  await page.keyboard.press("End");
  await page.keyboard.press("l");
  await expect(page.getByRole("menuitem").first()).toBeFocused();
  await isAt("Answers for your other tools (3)");
  await page.keyboard.press("Escape");
  await expect(tree).toBeFocused();
  await page.keyboard.press("Home");
  await page.keyboard.press("l");
  await page.getByRole("menuitem", { name: /^Tomorrow/ }).click();
  await expect(receipt(page, "Later, back tomorrow at 09:00 Merge the cart")).toBeVisible();
  await expect(rows).toHaveCount(4);
  await isAt("Merge the menu");

  // Discard asks first, and says which question or which stack it is.
  const check = page.getByRole("alertdialog", { name: "Discard this question?" });
  await page.keyboard.press("Backspace");
  await expect(check).toContainText("Merge the menu");
  await check.getByRole("button", { name: "Keep" }).click();
  await expect(check).toHaveCount(0);
  await expect(tree).toBeFocused();
  await page.keyboard.press("Backspace");
  await expect(check.getByRole("button", { name: "Discard" })).toBeFocused();
  await page.keyboard.press("Backspace");
  await expect(rows).toHaveCount(3);
  await isAt("PR stalled (3)");
  await page.keyboard.press("Backspace");
  const checkAll = page.getByRole("alertdialog", { name: "Discard 3 questions?" });
  await expect(checkAll).toContainText("PR stalled");
  await checkAll.getByRole("button", { name: "Keep" }).click();
  await expect(tree).toBeFocused();
  // Step by step, and the keys go to what comes back.
  await page.keyboard.press("z");
  await isAt("Merge the menu");
  await page.keyboard.press("z");
  await isAt("Merge the cart");
  await expect(rows).toHaveCount(5);
  await page.keyboard.press("?");
  const keys = page.getByRole("dialog", { name: "Keyboard shortcuts" });
  await expect(keys.getByText("As on a card, for all that is selected")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(keys).toHaveCount(0);
  await expect(tree).toBeFocused();

  // What fails comes back, with its reason in its row.
  await page.route(/\/api\/inbox-state\/bulk$/, (route) => route.abort());
  await page.keyboard.press("End");
  await page.keyboard.press("e");
  await expect(receipt(page, "Done 3 answers")).toBeVisible();
  await expect(rows).toHaveCount(4);
  await isAt("Write the plan");
  await expect(rows.last().getByRole("alert")).toHaveText("Not sent. Try again.", NEXT_POLL);
  await expect(rows).toHaveCount(5);
  await page.keyboard.press("Escape");
  await expect(card(page, "Merge the cart")).toBeFocused();
  await sessions.close();
});

test("in the list the keys go on with the next row, and the list stays while it has more", async ({
  page,
  api,
  seed,
  swarm,
}) => {
  await setFlag(api, "true");
  const { id: userId } = seed!.user;
  const sessions = await sessionRunner(api, swarm, userId);
  // Other tests left their things in Done.
  const suffix = Date.now();
  const title = (n: number) => `Write book ${n} ${suffix}`;
  const ids: string[] = [];
  for (let n = 1; n <= 4; n += 1) {
    ids.push(await sessions.finished(title(n)));
    await putInLater(swarm, userId, ids.at(-1)!);
  }
  const question = `Is this book good? ${suffix}`;
  await askApproval(api, question);
  const list = theList(page);
  const rows = list.getByRole("treeitem");
  const group = (name: string) => list.getByRole("group", { name });
  const isAt = (text: string) =>
    expect(list.locator("[data-kb=true] [data-cursor=true]")).toContainText(text);

  // An open old thing that comes back from the list stays open, also when that fails.
  await page.goto(`/inbox?item=task:${ids[1]}&view=later`);
  const second = card(page, title(2));
  await expect(second).toBeFocused();
  await page.route(/\/api\/inbox-state\/bulk$/, (route) => route.abort(), { times: 1 });
  await page.keyboard.press("q");
  await page.keyboard.press("l");
  await expect(receipt(page, "Not brought back. Try again.")).toBeVisible();
  await page.keyboard.press("q");
  await expect(second.getByRole("alert")).toHaveText("Not brought back. Try again.");
  await page.keyboard.press("q");
  await page.keyboard.press("l");
  await page.keyboard.press("q");
  await expect(second.getByRole("button", { name: "Later" })).toBeVisible();
  await expect(page.getByRole("article")).toHaveCount(1);
  await expect(second).toBeFocused();
  await expect(page).not.toHaveURL(/view=/);

  // In a search, what leaves is soon in another group. The keys do not follow it.
  await page.keyboard.press("/");
  await page.keyboard.type(`${suffix}`);
  await expect(rows).toHaveCount(5);
  await page.keyboard.press("ArrowDown");
  await isAt(title(2));
  await page.keyboard.press("e");
  await page.keyboard.press("Home");
  await isAt(question);
  await page.keyboard.press("Backspace");
  await expect(page.getByRole("alertdialog").getByRole("button").last()).toBeFocused();
  await page.keyboard.press("Backspace");
  // Nothing waits any more, and the search has more.
  await expect(rows).toHaveCount(3);
  await isAt(title(1));
  await expect(group("Done 2")).toBeVisible(NEXT_POLL);
  await isAt(title(1));
  await page.keyboard.press("l");
  await expect(group("Inbox 1")).toBeVisible();
  await isAt(title(3));
  await page.keyboard.press("l");
  await expect(group("Inbox 2")).toBeVisible();
  await isAt(title(4));

  // After a click on a tab, no row has a mark: the first press only shows it.
  await page.keyboard.press("Escape");
  await list.getByRole("tab", { name: "Later 1" }).click();
  await page.keyboard.press("l");
  await isAt(title(4));
  await page.keyboard.press("l");
  await expect(list.getByText("Nothing is in Later.")).toBeVisible();
  await list.getByRole("tab", { name: "Inbox 3" }).click();
  await page.keyboard.press("Home");
  for (let press = 0; press < 3; press += 1) await page.keyboard.press("e");
  await expect(list).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Nothing needs you" })).toBeVisible();
  await sessions.close();
});

test("while the list closes, Q opens it again, and no other key acts on its rows", async ({
  page,
  api,
  seed,
  swarm,
}) => {
  await setFlag(api, "true");
  const sessions = await sessionRunner(api, swarm, seed!.user.id);
  for (const what of ["letter", "plan"]) await sessions.finished(`Write the ${what}`);
  await page.goto("/inbox");
  await expect(card(page, "Write the plan")).toBeFocused();
  const rows = theList(page).getByRole("treeitem");
  await page.keyboard.press("q");
  await page.keyboard.press("ArrowDown");
  await expect(rows.nth(1)).toHaveAttribute("data-cursor", "true");
  // Now it takes some seconds to close.
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Animation.enable");
  await cdp.send("Animation.setPlaybackRate", { playbackRate: 0.05 });
  await page.keyboard.press("q");
  await expect(theList(page)).toHaveAttribute("data-state", "closed");
  await page.keyboard.press("e");
  await page.keyboard.press("q");
  await expect(theList(page)).toHaveAttribute("data-state", "open");
  await expect(rows).toHaveCount(2);
  await expect(receipt(page, "Done")).toHaveCount(0);
  await sessions.close();
});

test("fast presses on Done in the list do not close a stack", async ({
  page,
  api,
  seed,
  swarm,
}) => {
  await setFlag(api, "true");
  const sessions = await sessionRunner(api, swarm, seed!.user.id);
  for (let n = 1; n <= 4; n += 1)
    await sessions.answeredOverMcp(`Count the shelf ${n}`, `It has ${n} books.`, false);
  for (const what of ["wall", "door", "roof", "gate"]) await sessions.finished(`Paint the ${what}`);
  /** Time stands still in the page: in a slow browser, the presses are fast too. */
  const holdTime = async () => page.clock.pauseAt((await page.evaluate(() => Date.now())) + 1_000);
  await page.clock.install();
  await page.goto("/inbox");
  await expect(card(page, "Paint the gate")).toBeFocused();
  const list = theList(page);
  const rows = list.getByRole("treeitem", { level: 1 });
  const isAt = (title: string) =>
    expect(list.locator("[data-kb=true] [data-cursor=true]")).toContainText(title);
  await page.keyboard.press("q");
  await expect(rows).toHaveCount(5);

  // Two rows leave at once, and the pointer did it: the row after them shows a ring.
  for (const n of [0, 1]) {
    await rows.nth(n).hover();
    await checkboxOf(rows.nth(n)).click();
  }
  await selectBar(page).getByRole("button", { name: "Done" }).click();
  await expect(rows).toHaveCount(3);
  await isAt("Paint the door");
  // With nothing selected, Done has nothing to do.
  await list.getByRole("button", { name: "Select", exact: true }).click();
  await page.keyboard.press("e");
  await page.keyboard.press("Escape");
  await expect(rows).toHaveCount(3);

  await holdTime();
  for (let press = 0; press < 6; press += 1) await page.keyboard.press("e");
  await expect(rows).toHaveCount(1);
  await isAt("Answers for your other tools (4)");
  await page.clock.resume();
  await page.keyboard.press("Enter");
  await expect(list).toHaveCount(0);
  const all = card(page, "Answers for your other tools").getByRole("button", {
    name: "Done with 4",
  });
  await expect(all).toBeVisible();

  // Undo of one line does not change the checks of the others on the open card.
  await page.keyboard.press("q");
  await expect(rows).toHaveCount(1);
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("j");
  await page.keyboard.press("e");
  await expect(list.getByRole("treeitem", { level: 2 })).toHaveCount(3);
  await page.keyboard.press("z");
  await expect(list.getByRole("treeitem", { level: 2 })).toHaveCount(4);
  await page.keyboard.press("q");
  await expect(all).toBeVisible();
  await sessions.close();
});

test("the line with Undo stands over the open list, and a click on Undo keeps the list open", async ({
  page,
  api,
  seed,
  swarm,
}) => {
  await setFlag(api, "true");
  const sessions = await sessionRunner(api, swarm, seed!.user.id);
  for (let n = 1; n <= 12; n += 1) await sessions.finished(`Write page ${n}`);
  await page.setViewportSize({ width: 1440, height: 790 });
  await page.goto("/inbox");
  await expect(card(page, "Write page 12")).toBeFocused();
  await page.keyboard.press("d");
  await expect(sidePanel(page)).toBeVisible();
  const list = theList(page);
  const rows = list.getByRole("treeitem");
  await page.keyboard.press("q");
  await expect(rows).toHaveCount(12);
  await page.keyboard.press("j");
  await page.keyboard.press("e");
  await expect(rows).toHaveCount(11);
  const line = receipt(page, "Done Write page 11");
  // The list covers no word of it.
  await line.getByText("Write page 11").click({ trial: true });
  await line.getByRole("button", { name: "Undo" }).click();
  await expect(rows).toHaveCount(12);

  // The keys go on, at the row that came back.
  await page.keyboard.press("e");
  await expect(rows).toHaveCount(11);
  await line.getByText("Write page 11").click({ trial: true });
  const place = await line.boundingBox();
  await page.keyboard.press("q");
  await expect(list).toHaveCount(0);
  // It has the same place on the page.
  expect(await line.boundingBox()).toEqual(place);
  await sessions.close();
});

test("things of the list are selected by key, checkbox, range and lane, and a stack is its things", async ({
  page,
  api,
  seed,
  swarm,
  clean,
}) => {
  await setFlag(api, "true");
  const sessions = await sessionRunner(api, swarm, seed!.user.id);
  for (let n = 1; n <= 4; n += 1)
    await sessions.answeredOverMcp(`Count the shelf ${n}`, `It has ${n} books.`, false);
  for (const what of ["wall", "door", "roof"]) await sessions.finished(`Paint the ${what}`);
  await askApproval(api, "Merge the cart");
  await askApproval(api, "Merge the menu");
  await withEmptyDone(page);
  await page.goto("/inbox");
  await expect(card(page, "Merge the cart")).toBeFocused();

  // From a card, X opens the list with it selected.
  await page.keyboard.press("x");
  const list = theList(page);
  const tree = list.getByRole("tree", { name: "Inbox" });
  const bar = selectBar(page).first();
  const row = (name: string) => list.getByRole("treeitem", { name });
  const lane = (name: string) => checkboxOf(list.getByRole("group", { name }));
  const isSelected = (name: string, on: boolean) =>
    expect(row(name)).toHaveAttribute("aria-selected", String(on));
  await expect(tree).toHaveAttribute("aria-multiselectable", "true");
  await expect(tree).toBeFocused();
  await expect(bar.getByRole("status")).toHaveText("1 selected");
  await isSelected("Merge the cart", true);
  await isSelected("Merge the menu", false);
  await expect(row("Merge the cart")).toHaveAttribute("aria-current", "true");
  await expect(lane("Waiting on you 2")).toHaveAttribute("data-state", "indeterminate");
  await expect(list.getByRole("tab")).toHaveCount(0);

  // The key, a click on the row, and the checkbox do the same, and nothing opens.
  await page.keyboard.press("j");
  await page.keyboard.press("x");
  await expect(lane("Waiting on you 2")).toHaveAttribute("data-state", "checked");
  await row("Paint the roof").click();
  await expect(bar).toContainText("3 selected");
  await checkboxOf(row("Paint the roof")).click();
  await expect(bar).toContainText("2 selected");
  await lane("Waiting on you 2").click();
  await expect(list.getByRole("tab", { name: "Inbox 6" })).toBeVisible();

  // Under the pointer, the checkbox takes the place of the tile. A range goes over two lanes.
  await expect(checkboxOf(row("Merge the menu"))).toBeHidden();
  await row("Merge the menu").hover();
  // A press next to it counts too.
  await checkboxOf(row("Merge the menu")).click({ position: { x: -3, y: 8 } });
  await row("Paint the door").click({ modifiers: ["Shift"] });
  await expect(bar).toContainText("3 selected");
  await isSelected("Paint the wall", false);
  await expect(lane("To review 4")).toHaveAttribute("data-state", "indeterminate");
  await checkboxOf(row("Paint the wall")).click({ modifiers: ["Shift"] });
  await expect(bar).toContainText("4 selected");

  // A stack is its things. One line is out, and the stack has a mixed box.
  const stack = row("Answers for your other tools");
  await stack.click();
  await expect(bar).toContainText("8 selected");
  await page.keyboard.press("ArrowRight");
  const lines = list.getByRole("treeitem", { level: 2 });
  await expect(lines).toHaveCount(4);
  await lines.nth(1).click();
  await expect(bar).toContainText("7 selected");
  await expect(checkboxOf(stack)).toHaveAttribute("data-state", "indeterminate");
  await expect(stack).toHaveAttribute("aria-selected", "false");
  // A range to one of its lines does not take the stack over it.
  await bar.getByRole("button", { name: "Clear" }).click();
  await list.getByRole("button", { name: "Select", exact: true }).click();
  await expect(bar).toContainText("0 selected");
  await expect(bar.getByRole("button", { name: "Done" })).toBeDisabled();
  await row("Paint the wall").click();
  await lines.nth(1).click({ modifiers: ["Shift"] });
  await expect(bar).toContainText("3 selected");
  // After Clear, a range starts at the row of the keys.
  await page.keyboard.press("Escape");
  await page.keyboard.press("Home");
  await row("Merge the menu").click({ modifiers: ["Shift"] });
  await expect(bar).toContainText("2 selected");

  // Cmd+A takes all things. In the search, it takes the text.
  await page.keyboard.press("ControlOrMeta+a");
  await expect(bar).toContainText("9 selected");
  await expect(bar.getByRole("button", { name: "Done 7" })).toBeVisible();
  await expect(bar.getByRole("button", { name: "Discard 2" })).toBeVisible();
  await expect(bar.getByRole("button", { name: "Later", exact: true })).toBeVisible();
  // The search takes the place of the bar, and its letters are no keys of the list.
  await page.keyboard.press("/");
  await page.keyboard.type("paint the");
  await expect(list.getByRole("textbox", { name: "Search the inbox" })).toHaveValue("paint the");
  await page.keyboard.press("ControlOrMeta+a");
  await expect(selectBar(page)).toHaveCount(0);

  // Escape clears the selection, then the search, and then it closes the list.
  await expect(list.getByText("3 matches")).toBeVisible();
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("ControlOrMeta+a");
  await expect(bar).toContainText("3 selected");
  await page.keyboard.press("Escape");
  await expect(selectBar(page)).toHaveCount(0);
  await expect(list.getByText("3 matches")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(list.getByRole("textbox", { name: "Search the inbox" })).toHaveValue("");
  await page.keyboard.press("?");
  const keys = page.getByRole("dialog", { name: "Keyboard shortcuts" });
  await expect(keys.getByText("Select. From a card, it opens the list")).toBeVisible();
  await expect(keys.getByText("Clear the selection, then the search")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(keys).toHaveCount(0);
  await expect(tree).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(list).toHaveCount(0);
  await expect(card(page, "Merge the cart")).toBeFocused();
  await clean.assertClean();
  await sessions.close();
});

test("Done, Later and Discard take many things, each with one line and one Undo", async ({
  page,
  api,
  seed,
  swarm,
  clean,
}) => {
  await setFlag(api, "true");
  const sessions = await sessionRunner(api, swarm, seed!.user.id);
  const agentId = seed!.agents.workerB;
  await api.put(`/api/agents/${agentId}/credential-status`, { ready: false, missing: ["E2E_KEY"] });
  try {
    for (let n = 1; n <= 3; n += 1)
      await sessions.answeredOverMcp(`Count the shelf ${n}`, `It has ${n} books.`, false);
    await sessions.finished("Write the plan");
    await sessions.failed("Send the letter");
    const ids = [
      await askApproval(api, "Merge the cart"),
      await askApproval(api, "Merge the menu"),
    ];
    const writes = countWrites(page);
    await page.goto("/inbox");
    const cart = card(page, "Merge the cart");
    await expect(cart).toBeFocused();
    const list = theList(page);
    const tree = list.getByRole("tree");
    const rows = list.getByRole("treeitem");
    const bar = selectBar(page).first();
    await page.keyboard.press("q");
    await expect(rows).toHaveCount(6);
    await page.keyboard.press("ControlOrMeta+a");
    await expect(bar).toContainText("8 selected");

    // Done leaves the questions and the agent without keys out, and they stay selected.
    await bar.getByRole("button", { name: "Done 5" }).click();
    await expect(rows).toHaveCount(3);
    await expect(bar).toContainText("3 selected");
    await expect(receipt(page, "Done 5 things")).toBeVisible();
    await expect(tree).toBeFocused();
    await expect(bar.getByRole("button", { name: "Done" })).toBeDisabled();
    await page.keyboard.press("e");
    await expect(page.getByText("A question has no Done.")).toBeVisible();
    // One Undo for all of them. The open card stays open.
    await page.keyboard.press("z");
    await expect(rows).toHaveCount(6);
    await expect(bar).toContainText("8 selected");
    await expect(tree).toBeFocused();
    await expect(list.locator("[aria-current=true]")).toContainText("Merge the cart");
    expect(writes.count).toBe(0);

    // Discard asks first, also when the key comes twice.
    const check = page.getByRole("alertdialog", { name: "Discard 2 questions?" });
    await bar.getByRole("button", { name: "Discard 2" }).click();
    await expect(check).toContainText(
      "Nobody can answer them after this. The agents get no answer.",
    );
    await check.getByRole("button", { name: "Keep" }).click();
    await expect(check).toHaveCount(0);
    await expect(tree).toBeFocused();
    await expect(bar).toContainText("8 selected");
    await page.keyboard.press("Backspace");
    await expect(check.getByRole("button", { name: "Discard" })).toBeFocused();
    await page.keyboard.press("Backspace");
    await expect(receipt(page, "Questions discarded 2 questions")).toBeVisible();
    await expect(bar).toContainText("6 selected");
    await expect(tree).toBeFocused();
    await page.keyboard.press("z");
    await expect(bar).toContainText("8 selected");
    // The open card was one of them: it opens again.
    await expect(list.locator("[aria-current=true]")).toContainText("Merge the cart");

    // Later has one time for all. A menu that closes changes nothing.
    await page.keyboard.press("l");
    await expect(page.getByRole("menuitem").first()).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("menu")).toHaveCount(0);
    await expect(tree).toBeFocused();
    await bar.getByRole("button", { name: "Later" }).click();
    await page.getByRole("menuitem", { name: /^Tomorrow/ }).click();
    await expect(page.getByRole("heading", { name: "Nothing needs you" })).toBeVisible();
    await expect(page.getByRole("article")).toHaveCount(0);
    const later = receipt(page, "Later, back tomorrow at 09:00 8 things");
    await later.getByRole("button", { name: "Undo" }).click();
    await expect(cart).toBeFocused();
    await expect(page.getByRole("button", { name: "1 of 6, open the list" })).toBeVisible();

    await page.keyboard.press("q");
    await page.keyboard.press("Home");
    await page.keyboard.press("x");
    await page.keyboard.press("j");
    await page.keyboard.press("x");
    await page.keyboard.press("Backspace");
    await page.keyboard.press("Enter");
    await expect(check).toHaveCount(0);
    await expect(rows).toHaveCount(4);
    for (const id of ids)
      await expect
        .poll(async () => {
          const path = `/api/approval-requests/${id}`;
          const { approvalRequest } = await api.get<{ approvalRequest: { status: string } }>(path);
          return approvalRequest.status;
        }, NEXT_POLL)
        .toBe("cancelled");
    await clean.assertClean();
  } finally {
    await api.put(`/api/agents/${agentId}/credential-status`, { ready: true });
    await sessions.close();
  }
});

test("of many things, only what fails comes back, selected and with its reason", async ({
  page,
  api,
  seed,
  swarm,
}) => {
  await setFlag(api, "true");
  const sessions = await sessionRunner(api, swarm, seed!.user.id);
  const ids: string[] = [];
  for (const what of ["letter", "invoice", "plan"])
    ids.push(await sessions.finished(`Write the ${what}`));
  const fails = [ids[1]!];
  for (let n = 1; n <= 3; n += 1)
    fails.push(await sessions.answeredOverMcp(`Count the shelf ${n}`, `It has ${n} books.`, false));
  // So many marks that each thing goes out alone.
  await page.route(/\/api\/inbox\?shelf=queue/, async (route) => {
    const response = await route.fetch({ maxRetries: 2 });
    const json = await response.json();
    for (const item of json.items) item.marks = Array(150).fill(item.marks[0]);
    await route.fulfill({ response, json });
  });
  await page.route(/\/api\/inbox-state\/bulk$/, (route) =>
    fails.some((id) => route.request().postData()?.includes(id)) ? route.abort() : route.fallback(),
  );
  await page.goto("/inbox");
  await expect(card(page, "Write the plan")).toBeFocused();
  const list = theList(page);
  const invoice = list.getByRole("treeitem", { name: "Write the invoice" });
  await page.keyboard.press("q");
  await page.keyboard.press("ControlOrMeta+a");
  // The list stays open: this one is not selected.
  await list.getByRole("treeitem", { name: "Write the letter" }).click();
  await page.keyboard.press("e");
  await expect(list.getByRole("treeitem")).toHaveCount(1);
  await expect(selectBar(page)).toHaveCount(0);
  await expect(receipt(page, "1 sent. 4 are back 4 things")).toBeVisible(NEXT_POLL);
  await expect(list.getByRole("treeitem")).toHaveCount(3);
  for (const row of [
    invoice,
    list.getByRole("treeitem", { name: "Answers for your other tools" }),
  ]) {
    await expect(row).toHaveAttribute("aria-selected", "true");
    await expect(row.getByRole("alert")).toHaveText("Not sent. Try again.");
  }
  await expect(selectBar(page).first()).toContainText("4 selected");
  await sessions.close();
});

test("what leaves or changes while it is selected is not selected any more", async ({
  page,
  api,
  seed,
  swarm,
}) => {
  await setFlag(api, "true");
  const { id: userId } = seed!.user;
  const sessions = await sessionRunner(api, swarm, userId);
  const rose = await sessions.finished("Water the rose");
  const fern = await sessions.finished("Water the fern");
  await sessions.finished("Water the lily");
  await putInLater(swarm, userId, await sessions.finished("Water the tree"));
  let isNew = false;
  await page.route(/\/api\/inbox\?shelf=queue/, async (route) => {
    const response = await route.fetch({ maxRetries: 2 });
    const json = await response.json();
    for (const item of json.items)
      if (isNew && item.id === `task:${fern}`) item.at = new Date().toISOString();
    await route.fulfill({ response, json });
  });
  await page.goto("/inbox");
  await expect(card(page, "Water the lily")).toBeFocused();
  const list = theList(page);
  const bar = selectBar(page).first();
  await page.keyboard.press("/");
  await page.keyboard.type("water");
  await expect(list.getByText("4 matches")).toBeVisible();
  // The search finds things of two shelves. Each act takes its own.
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("ControlOrMeta+a");
  await expect(bar).toContainText("4 selected");
  await expect(bar.getByRole("button", { name: "Later 3" })).toBeVisible();
  await expect(bar.getByRole("button", { name: "Bring back 1" })).toBeVisible();
  isNew = true;
  await callAs(swarm, { "X-Swarm-User-Id": userId }, "PATCH", "/api/inbox-state/bulk", {
    userId,
    items: [{ itemType: "to_read", itemId: rose, status: "done" }],
  });
  await expect(bar).toContainText("2 selected", LIVE);
  await expect(list.getByRole("treeitem", { name: "Water the fern" })).toHaveAttribute(
    "aria-selected",
    "false",
  );
  await expect(bar.getByRole("button", { name: "Done 1" })).toBeVisible();
  await sessions.close();
});

test("many things come back from Later and from Done at once", async ({
  page,
  api,
  seed,
  swarm,
}) => {
  await setFlag(api, "true");
  const { id: userId } = seed!.user;
  const sessions = await sessionRunner(api, swarm, userId);
  const list = theList(page);
  const rows = list.getByRole("treeitem");
  const bar = selectBar(page).first();
  const suffix = Date.now();
  // Other tests left their things in Done.
  await page.route(HISTORY, async (route) => {
    const response = await route.fetch({ maxRetries: 2 });
    const json = await response.json();
    json.items = json.items.filter(({ title }: { title: string }) => title.includes(`${suffix}`));
    await route.fulfill({ response, json });
  });
  try {
    for (const what of ["cart", "menu"]) {
      const mr = await mergeRequest(api, swarm, `Change the ${what}`);
      await sessions.finished(`Repair the ${what} ${suffix}`, mr.vcs);
      await mr.merge();
    }
    const asked = `Which name is best ${suffix}?`;
    await api.post(`/api/approval-requests/${await askWhichName(api, asked)}/respond`, {
      responses: { name: "acme" },
    });
    await callAs(swarm, { "X-Swarm-User-Id": userId }, "PATCH", "/api/inbox-state/bulk", {
      userId,
      items: [
        {
          itemType: "to_read",
          itemId: await sessions.finished(`Paint the shop ${suffix}`),
          status: "done",
        },
      ],
    });
    for (const what of ["letter", "invoice", "plan"])
      await putInLater(swarm, userId, await sessions.finished(`Write the ${what}`));
    await sessions.finished("Write the report");
    await page.goto("/inbox");
    await expect(card(page, "Write the report")).toBeFocused();
    await page.keyboard.press("q");
    await list.getByRole("tab", { name: "Later 3" }).click();
    await expect(rows).toHaveCount(3);
    await list.getByRole("button", { name: "Select", exact: true }).click();
    // This tab has no lanes, whose checkboxes take many.
    await bar.getByRole("button", { name: "Select all" }).click();
    await expect(bar).toContainText("3 selected");
    await expect(bar.getByRole("button")).toHaveText([/Bring back/, /Clear/]);

    // What fails stays here, selected.
    await page.route(/\/api\/inbox-state\/bulk$/, (route) => route.abort(), { times: 1 });
    await bar.getByRole("button", { name: "Bring back" }).click();
    await expect(receipt(page, "Not brought back. Try again. 3 things")).toBeVisible();
    await expect(rows.first().getByRole("alert")).toHaveText("Not brought back. Try again.");
    await expect(bar).toContainText("3 selected");
    await page.keyboard.press("l");
    await expect(receipt(page, "Back in the inbox 3 things")).toBeVisible();
    await expect(list.getByText("Nothing is in Later.")).toBeVisible();
    await expect(list.getByRole("tab", { name: "Inbox 4" })).toBeVisible();

    // The same in Done. The question does not come back: it has no checkbox, and nothing takes it.
    await list.getByRole("tab", { name: "Done" }).click();
    await expect(rows).toHaveCount(4);
    const question = rows.filter({ hasText: asked });
    await list.getByRole("button", { name: "Select", exact: true }).click();
    await checkboxOf(list.getByRole("group", { name: "Today", exact: true })).click();
    await expect(bar).toContainText("3 selected");
    await expect(checkboxOf(question)).toHaveCount(0);
    await question.click();
    await expect(bar).toContainText("3 selected");
    await page.keyboard.press("Escape");
    await expect(selectBar(page)).toHaveCount(0);
    // A range can end on it, and the next one still starts where the first one did.
    await expect(rows.nth(1)).toContainText(asked);
    await page.keyboard.press("End");
    await page.keyboard.press("x");
    await expect(bar).toContainText("1 selected");
    await question.click({ modifiers: ["Shift"] });
    await expect(bar).toContainText("2 selected");
    await rows.first().click({ modifiers: ["Shift"] });
    await expect(bar).toContainText("3 selected");
    await page.keyboard.press("Escape");
    // All by key. The person stays in the list, and at the open card.
    await page.keyboard.press("ControlOrMeta+a");
    await expect(bar).toContainText("3 selected");
    await page.keyboard.press("l");
    await expect(list.getByRole("tab", { name: "Inbox 7" })).toBeVisible();
    await expect(rows).toHaveCount(1);
    await expect(question).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(card(page, "Write the report")).toBeFocused();

    // X opens the shelf of an old thing, with this thing.
    await putInLater(swarm, userId, await sessions.finished("Write the book"));
    await page.keyboard.press("q");
    await list.getByRole("tab", { name: "Later 1" }).click();
    await rows.click();
    await expect(card(page, "Write the book")).toBeFocused();
    await page.keyboard.press("x");
    await expect(bar).toContainText("1 selected");
    await page.keyboard.press("l");
    await expect(receipt(page, "Back in the inbox Write the book")).toBeVisible();
  } finally {
    await removeConfig(api, Object.keys(GITLAB));
    await sessions.close();
  }
});

test("what left is in Done, by day, with how it ended", async ({
  page,
  api,
  seed,
  swarm,
  clean,
}) => {
  await setFlag(api, "true");
  const sessions = await sessionRunner(api, swarm, seed!.user.id);
  const suffix = Date.now();
  const [name, logo, sale, report, invoice] = ["name", "logo", "sale", "report", "invoice"].map(
    (what) => `Pick the ${what} ${suffix}`,
  ) as [string, string, string, string, string];
  try {
    const mr = await mergeRequest(api, swarm, "Pay by invoice");
    await sessions.finished(invoice, mr.vcs);
    await mr.merge();
    await sessions.finished(report);
    await askWhichName(api, name);
    await askApproval(api, sale);
    await api.post(`/api/approval-requests/${await askWhichName(api, logo)}/respond`, {
      responses: { name: "zenith" },
      respondedBy: "Robin",
    });
    // The merge was yesterday.
    await page.route(/\/api\/inbox\/history\?$/, async (route) => {
      const response = await route.fetch({ maxRetries: 2 });
      const json = await response.json();
      const merged = json.items.find((item: { title: string }) => item.title === invoice);
      const at = Date.parse(merged.ended.at) - 86_400_000;
      merged.ended.at = new Date(at).toISOString();
      json.items = [...json.items.filter((item: unknown) => item !== merged), merged];
      await route.fulfill({ response, json });
    });

    await page.goto("/inbox");
    await hasAnswers(card(page, name));
    await page.keyboard.press("1");
    await page.keyboard.press("ControlOrMeta+Enter");
    await expect(card(page, sale)).toBeFocused();
    await card(page, sale).getByRole("button", { name: "Discard" }).click();
    await page.getByRole("alertdialog").getByRole("button", { name: "Discard" }).click();
    await expect(card(page, report)).toBeFocused();
    await page.keyboard.press("e");

    // The empty page always has the way to it.
    await openDone(page);
    const list = theList(page);
    await expect(list.getByRole("tab", { name: "Done" })).toHaveText("Done");
    const today = list.getByRole("group", { name: "Today", exact: true });
    for (const [title, end] of [
      [name, "You answered: Acme"],
      [logo, "Robin answered: Zenith"],
      // The shared key does not say who it was.
      [sale, "Discarded"],
      [report, "You marked it done"],
    ] as const) {
      const row = today.getByRole("treeitem", { name: title });
      // The acts of this page go out after 5 s, and Done reads itself again.
      await expect(row.getByText(end, { exact: true })).toBeVisible(NEXT_POLL);
      const comesBack = row.getByRole("button", { name: "Bring back" });
      await expect(comesBack).toHaveCount(title === report ? 1 : 0);
    }
    const said = new RegExp(
      `^${report}\\. Dashboard\\. You marked it done, (just now|\\dm ago)\\.$`,
    );
    await expect(today.getByRole("treeitem", { name: said })).toBeVisible();
    const yesterday = list.getByRole("group", { name: "Yesterday", exact: true });
    await expect(yesterday.getByRole("treeitem")).toHaveText(new RegExp(`${invoice}.*Merged`));

    // The search finds how it ended too.
    await page.keyboard.press("/");
    await page.keyboard.type(`${suffix} answered`);
    await expect(list.getByRole("group", { name: "Done 2" })).toBeVisible();
    await clean.assertClean();
  } finally {
    await removeConfig(api, Object.keys(GITLAB));
    await sessions.close();
  }
});

test("Done loads page by page, also over an empty one, and J goes on at the end", async ({
  page,
  api,
  seed,
  swarm,
}) => {
  await setFlag(api, "true");
  const { id: userId } = seed!.user;
  const sessions = await sessionRunner(api, swarm, userId);
  for (let n = 1; n <= 9; n += 1) await sessions.finished(`Write page ${n}`);
  await emptyInbox(swarm, userId);
  // Small pages. The first one is empty.
  let isDown = false;
  let skipsFirst = true;
  let held: Promise<void> | undefined;
  await page.route(HISTORY, async (route) => {
    if (isDown) return route.abort();
    const url = `${route.request().url()}&limit=2`;
    if (url.includes("cursor=")) await held;
    const response = await route.fetch({ url, maxRetries: 2 });
    const json = await response.json();
    if (skipsFirst && !url.includes("cursor=")) json.items = [];
    await route.fulfill({ response, json });
  });
  const list = theList(page);
  const rows = list.getByRole("treeitem");
  const more = list.getByRole("button", { name: "Show 50 more" });
  await page.goto("/inbox");
  await openDone(page);
  await expect(rows).toHaveCount(2);

  // With the keyboard, the first row that comes is the next one.
  await page.keyboard.press("Tab");
  await expect(more).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(rows).toHaveCount(4);
  const tree = list.getByRole("tree", { name: "Done" });
  await expect(tree).toBeFocused();
  const third = (await rows.nth(2).getAttribute("id")) as string;
  await expect(tree).toHaveAttribute("aria-activedescendant", third);
  // A failure says so, and the rows stay.
  isDown = true;
  await more.click();
  const again = list.getByRole("button", { name: "Not loaded. Try again" });
  await expect(again).toBeVisible(NEXT_POLL);
  await expect(rows).toHaveCount(4);
  [isDown, skipsFirst] = [false, false];
  await again.click();
  await expect(rows).toHaveCount(6);

  // At the end of what is loaded, the next page comes.
  const title = (await rows.nth(5).locator("span.truncate").first().textContent()) as string;
  await rows.nth(5).click();
  await expect(card(page, title)).toBeFocused();
  await expect(page.getByRole("button", { name: /^6 of [78]\+?, open the list/ })).toBeVisible();
  const item = new URL(page.url()).searchParams.get("item");
  await page.keyboard.press("j");
  await expect(card(page, title)).toHaveCount(0);
  await page.keyboard.press("k");
  await expect(card(page, title)).toBeFocused();

  // After a reload it is on no loaded page: the server still finds it.
  await page.reload();
  await expect(card(page, title)).toBeVisible();
  await expect(ending(page, "You marked it done")).toBeVisible();
  await expect(page).toHaveURL(/view=done/);
  // The list comes after the thing, and before that K has no one before it.
  await expect(page.getByRole("button", { name: /^Previous: / })).toBeVisible();
  await page.keyboard.press("k");
  await expect(card(page, title)).toHaveCount(0);

  // Also from a link that does not say Done. J loads the pages up to it, and then goes on.
  await page.goto(`/inbox?item=${item}`);
  await expect(card(page, title)).toBeFocused();
  await expect(async () => {
    await page.keyboard.press("j");
    await expect(card(page, title)).toHaveCount(0, { timeout: 500 });
  }).toPass();

  // An act that goes out at the same moment does not stop the next page.
  await page.goto("/inbox");
  await openDone(page);
  await expect(rows).toHaveCount(2);
  let load = () => {};
  held = new Promise((resolve) => {
    load = resolve;
  });
  await more.click();
  await rows.first().getByRole("button", { name: "Bring back" }).click();
  // The list stays open, and the keys go on with the next row.
  await expect(list.getByRole("tab", { name: "Inbox 1" })).toBeVisible();
  await expect(rows).toHaveCount(1);
  await expect(rows).toHaveAttribute("data-cursor", "true");
  load();
  await expect(rows).toHaveCount(4, LIVE);
  await expect(rows.first()).toHaveAttribute("data-cursor", "true");
  // All that is loaded.
  await page.keyboard.press("ControlOrMeta+a");
  await expect(selectBar(page)).toContainText("4 selected");
  await sessions.close();
});

test("the search finds all of Done, also what is on no loaded page", async ({
  page,
  api,
  seed,
  swarm,
  clean,
}) => {
  await setFlag(api, "true");
  const { id: userId } = seed!.user;
  const sessions = await sessionRunner(api, swarm, userId);
  const suffix = Date.now();
  const [invoice, poem] = [`Let a customer pay ${suffix}`, `Write the poem ${suffix}`];
  try {
    const mr = await mergeRequest(api, swarm, "Pay by invoice");
    await sessions.finished(invoice, mr.vcs);
    await emptyInbox(swarm, userId);
    await sessions.finished(`Plan the sale ${suffix}`);
    await sessions.answered(`${poem}\n\nUse the word ocean.`, "It has four lines.");
    await emptyInbox(swarm, userId);
    // A page has one thing. A search has no pages.
    await page.route(/\/api\/inbox\/history\?$/, (route) =>
      route.continue({ url: `${route.request().url()}limit=1` }),
    );
    await page.goto("/inbox");
    await openDone(page);
    const list = theList(page);
    const rows = list.getByRole("treeitem");
    const field = list.getByRole("textbox", { name: "Search the inbox" });
    await expect(rows).toHaveCount(1);

    await page.keyboard.press("/");
    await page.keyboard.type(`${suffix} CUST`);
    await expect(rows).toHaveText([new RegExp(`${invoice}.*You marked it done`)]);
    await expect(rows.locator("mark")).toHaveText(["cust", `${suffix}`]);
    await expect(list.getByRole("group", { name: "Done 1", exact: true })).toBeVisible();
    await expect(list.getByText("1 match", { exact: true })).toBeVisible();
    await field.fill(`#${mr.name.replace("shop!", "")}`);
    await expect(rows).toContainText([`${invoice}You marked it done, ${mr.name}`]);
    await expect(rows.locator("mark")).toHaveText([mr.name.replace("shop!", "")]);
    // A word of the request, which the row does not show.
    await field.fill(`ocean ${suffix}`);
    await expect(rows).toContainText([`${poem}You marked it done, found in the request`]);
    // The server does not know how it ended: this is only what is loaded.
    await field.fill(`marked ${suffix}`);
    const names = "Done: older things are found only by their title and request.";
    await expect(list.getByRole("group", { name: "Done 1+" })).toBeVisible();
    await expect(list.getByText(names)).toBeVisible();
    // The one that is loaded already is not there twice.
    await field.fill(`${suffix}`);
    await expect(list.getByText("3 matches")).toBeVisible();
    await expect(rows).toHaveCount(3);
    await expect(rows.last()).toContainText(invoice);
    await expect(list.getByText(names)).toHaveCount(0);
    await field.fill("zebra ocean");
    await expect(list.getByText("Nothing matches “zebra ocean”.")).toBeVisible();

    // It opens in Done, and stays there after a reload.
    await field.fill(`pay ${suffix}`);
    await expect(rows).toContainText([invoice]);
    // What was found stays while the next word waits for its answer.
    await page.route(/\/api\/inbox\/history\?q=let/, () => {});
    await field.fill(`let pay ${suffix}`);
    await expect(list.getByRole("tree")).toHaveAttribute("aria-busy", "true");
    await expect(rows).toContainText([invoice]);
    await page.keyboard.press("Enter");
    await expect(card(page, invoice)).toBeFocused();
    await expect(page).toHaveURL(/view=done/);
    await page.reload();
    await expect(card(page, invoice)).toBeVisible();
    await expect(ending(page, "You marked it done")).toBeVisible();

    // On a phone, Back shows the search again, at the row.
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/inbox");
    await openDone(page);
    await field.fill(`${suffix}`);
    await rows.filter({ hasText: invoice }).click();
    await expect(card(page, invoice)).toBeVisible();
    await expect(list).toHaveCount(0);
    await page.goBack();
    await expect(field).toHaveValue(`${suffix}`);
    await expect(rows.filter({ hasText: invoice })).toHaveAttribute("data-cursor", "true");
    await clean.assertClean();
  } finally {
    await removeConfig(api, Object.keys(GITLAB));
    await sessions.close();
  }
});

test("only the last words get an answer, the keys stay on their row, and an error says so", async ({
  page,
  api,
  seed,
  swarm,
}) => {
  await setFlag(api, "true");
  const { id: userId } = seed!.user;
  const sessions = await sessionRunner(api, swarm, userId);
  const suffix = Date.now();
  const [sale, poem] = [`Plan the sale ${suffix}`, `Write the poem ${suffix}`];
  await sessions.finished(sale);
  await emptyInbox(swarm, userId);
  // Its title does not have the word: only the server finds it.
  await sessions.answered(`${poem}\n\nIt is for the sale.`, "It has four lines.");
  await emptyInbox(swarm, userId);

  const answers: (() => void)[] = [];
  let isDown = false;
  let isCut = false;
  await page.route(/\/api\/inbox\/history\?q=/, async (route) => {
    if (isDown) return route.abort();
    if (isCut) {
      const response = await route.fetch({ maxRetries: 2 });
      const { items } = await response.json();
      const newer = Array.from({ length: 29 }, (_, i) => ({
        ...items[0],
        id: `task:${i}`,
        seeds: [`task:${i}`],
        ended: { ...items[0].ended, at: new Date().toISOString() },
      }));
      return route.fulfill({ response, json: { items: [...newer, ...items], truncated: true } });
    }
    await new Promise<void>((answer) => answers.push(answer));
    return route.fallback().catch(() => {});
  });
  await page.goto("/inbox");
  await openDone(page);
  const list = theList(page);
  const rows = list.getByRole("treeitem");
  const field = list.getByRole("textbox", { name: "Search the inbox" });
  await expect(rows.first()).toContainText(poem);

  await field.fill(`poem ${suffix}`);
  await expect.poll(() => answers.length).toBe(1);
  const stopped = page.waitForEvent("requestfailed", (request) => /q=poem/.test(request.url()));
  await field.fill(`sale ${suffix}`);
  await stopped;
  await expect.poll(() => answers.length).toBe(2);
  // What is loaded shows at once.
  await expect(rows).toHaveCount(1);
  await expect(rows).toContainText([sale]);
  await expect(list.getByRole("tree")).toHaveAttribute("aria-busy", "true");
  for (const answer of answers) answer();
  await expect(rows).toHaveCount(2);
  await expect(list.getByRole("tree")).not.toHaveAttribute("aria-busy");
  await expect(list.getByText("2 matches")).toBeVisible();
  // The one that left last is first.
  await expect(rows.first()).toContainText(poem);
  await expect(rows.last()).toHaveAttribute("data-cursor", "true");
  await page.keyboard.press("Enter");
  await expect(card(page, sale)).toBeFocused();

  isDown = true;
  await page.keyboard.press("/");
  await field.fill(`plan ${suffix}`);
  const failed = list.getByText("Done: not everything was searched.");
  await expect(failed).toBeVisible(NEXT_POLL);
  await expect(rows).toContainText([sale]);
  [isDown, isCut] = [false, true];
  await list.getByRole("button", { name: "Try again" }).click();
  await expect(list.getByRole("tree")).toBeFocused();
  await expect(list.getByText("Done: older things can match too.")).toBeVisible();
  await expect(failed).toHaveCount(0);
  await expect(list.getByRole("group", { name: "Done 30+" })).toBeVisible();
  await expect(list.getByText("30+ matches")).toBeVisible();
  // More rows came before the one of the keys than the list can show.
  await expect(rows.last()).toHaveAttribute("data-cursor", "true");
  await expect(rows.last()).toBeInViewport({ ratio: 1 });
  await sessions.close();
});

test("a result comes back from Done and stays, and a question that ended does not", async ({
  page,
  api,
  seed,
  swarm,
  clean,
}) => {
  await setFlag(api, "true");
  const { id: userId } = seed!.user;
  const sessions = await sessionRunner(api, swarm, userId);
  const suffix = Date.now();
  const [report, name] = [`Write the report ${suffix}`, `Which name is best ${suffix}?`];
  const id = await sessions.finished(report);
  await api.post(`/api/approval-requests/${await askWhichName(api, name)}/respond`, {
    responses: { name: "acme" },
  });
  await emptyInbox(swarm, userId);

  // A link to a thing that left opens it in Done.
  await page.goto(`/inbox?item=task:${id}`);
  const old = card(page, report);
  const question = card(page, name);
  await expect(old).toBeFocused();
  await expect(page).toHaveURL(/view=done/);
  await expect(ending(page, "You marked it done")).toBeVisible();
  await expect(old.getByRole("link", { name: "Reply" })).toBeVisible();
  await expect(old.getByRole("link", { name: "Open session" })).toBeVisible();
  await expect(old.getByRole("button", { name: "Later" })).toHaveCount(0);

  // The list of Done comes after the thing that a link opens, and before that J has no next one.
  await expect(page.getByRole("button", { name: `Next: ${name}` })).toBeVisible();
  // Its form is gone, but not what was asked.
  await page.keyboard.press("j");
  await expect(question).toBeFocused();
  await expect(question.getByText("The name", { exact: true })).toBeVisible();
  await expect(ending(page, "Answered: Acme")).toBeVisible();
  await expect(question.getByRole("button")).toHaveCount(0);
  await expect(question.getByRole("link", { name: "Open the request" })).toBeVisible();
  await page.reload();
  await expect(ending(page, "Answered: Acme")).toBeVisible();
  await expect(page.getByRole("button", { name: /^Previous: / })).toBeVisible();
  await page.keyboard.press("k");
  await expect(old).toBeFocused();

  // It is in the queue at once. It is unread, so it does not leave again after a quiet day.
  await page.keyboard.press("a");
  await expect(old.getByRole("button", { name: "Done" })).toBeVisible();
  await expect(page.getByRole("button", { name: "1 of 1, open the list" })).toBeVisible();
  await expect(page).not.toHaveURL(/view=/);
  const { items } = await api.get<{ items: Record<string, string>[] }>(
    `/api/inbox-state?userId=${userId}&itemType=to_read&status=open`,
  );
  const mark = items.find((item) => item.itemId === id);
  expect(mark?.lastReadAt).toBe("1970-01-01T00:00:00.000Z");
  await page.keyboard.press("q");
  const done = theList(page).getByRole("tab", { name: "Done" });
  const row = theList(page).getByRole("treeitem", { name: report });
  await done.click();
  await expect(theList(page).getByRole("treeitem", { name })).toBeVisible();
  await expect(row).toHaveCount(0);
  // It leaves again somewhere else, and shows here without a reload.
  await emptyInbox(swarm, userId);
  await expect(row).toBeVisible(LIVE);

  // On a phone, each control is 44 px high.
  const size = page.viewportSize()!;
  await page.setViewportSize({ width: 390, height: 844 });
  await done.click();
  await expect(row).toContainText("You marked it done");
  await expectBigControls(page, theList(page));
  // The bar has the way back from each thing, and stays where it is.
  const bar = phoneBar(page);
  await row.click();
  await expect(bar.getByRole("button", { name: "Bring back" })).toBeVisible();
  const place = await boxOf(bar);
  await page.getByRole("button", { name: `Next: ${name}` }).click();
  await expect(bar.getByRole("link", { name: "Open the request" })).toBeVisible();
  expect(await boxOf(bar)).toEqual(place);
  await expect(page.getByRole("article")).toHaveCount(1);
  await expectBigControls(page);
  await bar.getByRole("button", { name: "Back to the inbox" }).click();
  await openDone(page);
  await expect(row).toBeVisible();
  await page.setViewportSize(size);

  // A reply from there starts it again.
  await row.click();
  // The one from the queue is gone, not on its way out.
  await expect(page.getByRole("article")).toHaveCount(1);
  await expect(old).toBeFocused();
  await page.keyboard.press("r");
  await followUp(sidePanel(page), "Make it short");
  await page.keyboard.press("Enter");
  await expect(receipt(page, "Sent. It is in Working now")).toBeVisible();
  await expect(page.getByText("It comes back when it ends")).toBeVisible();
  await expect(page).toHaveURL(/view=working/);
  await clean.assertClean();
  await sessions.close();
});

test("Undo of an answer that went out shows it in Done, when it left", async ({
  asUser,
  api,
  seed,
}) => {
  await setFlag(api, "true");
  const { user: robin } = await api.post<{ user: { id: string } }>("/api/users", {
    name: "Robin",
    email: `robin-${Date.now()}@example.com`,
  });
  const both = { users: [seed!.user.id, robin.id], policy: "all" };
  await askWhichName(api, "Which logo is best?", both);
  await askWhichName(api);
  const page = await (await asUser(seed!.user.id)).open();
  await page.goto("/inbox");
  for (const title of ["Which logo is best?", "Which name is best?"]) {
    await hasAnswers(card(page, title));
    const sent = page.waitForResponse(/\/respond$/, NEXT_POLL);
    await page.keyboard.press("1");
    await page.keyboard.press("ControlOrMeta+Enter");
    await expect(card(page, title)).toHaveCount(0);
    await sent;
  }
  await expect(page.getByRole("button", { name: "Undo" })).toHaveCount(0);
  await page.keyboard.press("z");
  const line = receipt(page, "Too late to take back. It is in Done. Which name is best?");
  await line.getByRole("button", { name: "Show" }).click();
  await expect(card(page, "Which name is best?")).toBeFocused();
  await expect(ending(page, "You answered: Acme")).toBeVisible();
  await expect(page).toHaveURL(/view=done/);
  await expect(line).toHaveCount(0);

  // This one still waits, for the other person. On a phone, the line stands over the bar.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.keyboard.press("z");
  const still = await boxOf(receipt(page, "Too late to take back. Which logo is best?"));
  const back = await boxOf(phoneBar(page).getByRole("button", { name: "Back to the inbox" }));
  expect(still.y + still.height).toBeLessThanOrEqual(back.y);
  await expect(page.getByRole("button", { name: "Show", exact: true })).toHaveCount(0);
});

test("an older server has the shelf Closed in place of Done", async ({
  page,
  api,
  seed,
  swarm,
}) => {
  await setFlag(api, "true");
  const sessions = await sessionRunner(api, swarm, seed!.user.id);
  const title = `Let a customer pay ${Date.now()}`;
  let reads = 0;
  page.on("request", (request) => {
    if (HISTORY.test(request.url())) reads += 1;
  });
  // The queue has `muted` since the change before the history: a server can have only the first.
  let hasMuted = false;
  await page.route(/\/api\/inbox\?shelf=queue/, async (route) => {
    const response = await route.fetch({ maxRetries: 2 });
    const { muted, ...json } = await response.json();
    await route.fulfill({ response, json: hasMuted ? { ...json, muted } : json });
  });
  await page.route(HISTORY, (route) => route.fulfill({ status: 404, json: {} }));
  try {
    const mr = await mergeRequest(api, swarm, "Pay by invoice");
    await sessions.finished(title, mr.vcs);
    await mr.merge();
    const list = theList(page);
    const row = list.getByRole("treeitem", { name: title });

    // While a server starts again, each route can answer 404. That does not take Done away.
    hasMuted = true;
    await page.goto("/inbox");
    await expect(page.getByRole("button", { name: "Done", exact: true })).toBeVisible();
    await page.route(/shelf=closed/, (route) => route.fulfill({ status: 404, json: {} }));
    await page.getByRole("button", { name: "Done", exact: true }).click();
    await expect(list.getByText("This list did not load.")).toBeVisible(NEXT_POLL);
    await expect(list.getByRole("tab", { name: "Done", exact: true })).toBeVisible();
    await page.unroute(/shelf=closed/);
    reads = 0;

    for (const name of ["1 closed", "Done"]) {
      hasMuted = name === "Done";
      await page.goto("/inbox");
      await page.getByRole("button", { name, exact: true }).click();
      await expect(list.getByRole("tab", { name: "Closed 1" })).toBeVisible();
      await expect(row).toContainText(`Merged, ${mr.name}`);
      // The search looks through what is loaded.
      await page.keyboard.press("/");
      await page.keyboard.type(title);
      await expect(list.getByRole("group", { name: "Closed 1" })).toBeVisible();
      await expect(list.getByText("1 match", { exact: true })).toBeVisible();
      await row.click();
      await expect(card(page, title)).toBeFocused();
      await expect(page).toHaveURL(/view=done/);
      await page.reload();
      await expect(ending(page, "Merged")).toBeVisible();
      expect(reads > 0).toBe(hasMuted);
    }
    await page.keyboard.press("a");
    await expect(card(page, title).getByRole("button", { name: "Done" })).toBeVisible();
  } finally {
    await removeConfig(api, Object.keys(GITLAB));
    await sessions.close();
  }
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
    const dropped = await mergeRequest(api, swarm, "Drop the cart");
    const old = `Drop the old cart ${suffix}`;
    await sessions.finished(old, dropped.vcs);
    await dropped.close();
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

    // The merge request is what to look at first: A opens it, and the item stays.
    const openPr = item.getByRole("link", { name: "Open PR" });
    await expect(openPr).toHaveAttribute("href", mr.url);
    await expect(item.getByRole("button", { name: "Done" })).toBeVisible();
    await page.evaluate(() => {
      window.open = (url) => {
        document.title = `Opened ${url}`;
        return null;
      };
    });
    await page.keyboard.press("a");
    await expect(page).toHaveTitle(`Opened ${mr.url}`);
    await expect(item).toBeVisible();

    await mr.merge();
    await expect(page.getByRole("heading", { name: "Nothing needs you" })).toBeVisible(NEXT_POLL);
    await openDone(page);
    const shelf = theList(page);
    // The two ends look different.
    for (const [title, end] of [
      [second, "Merged"],
      [old, "Closed"],
    ] as const) {
      const row = shelf.getByRole("treeitem", { name: title });
      await expect(row.getByText(end, { exact: true })).toBeVisible();
      await expect(row.getByRole("img", { name: end })).toBeVisible();
    }
    await shelf.getByRole("button", { name: `Bring back: ${second}` }).click();
    await expect(shelf.getByRole("tab", { name: "Inbox 1" })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(shelf).toHaveCount(0);
    await expect(item.getByText("Merged", { exact: true })).toBeVisible();
    await expect(openPr).toHaveCount(0);

    // Done answers for both sessions.
    await page.keyboard.press("e");
    await expect(item).toHaveCount(0);
    await expect
      .poll(async () => {
        const person = { "X-Swarm-User-Id": seed!.user.id };
        const { counts } = await callAs(swarm, person, "GET", "/api/inbox");
        return counts.queue + counts.closed;
      }, NEXT_POLL)
      // Only the one that was closed.
      .toBe(1);

    // From Done, a reply starts one of them again. That one stays open, and not the other one.
    await openDone(page);
    await shelf.getByRole("treeitem", { name: second }).click();
    await expect(item.getByRole("link", { name: /^2 sessions/ })).toBeVisible();
    await expect(item).toBeFocused();
    await page.keyboard.press("r");
    await followUp(sidePanel(page), "Make it short");
    await page.keyboard.press("Enter");
    await expect(receipt(page, "Sent. It is in Working now")).toBeVisible();
    await expect(page.getByText("It comes back when it ends")).toBeVisible();
    await expect(page).toHaveURL(/view=working/);
    await expect(item).toBeVisible();
  } finally {
    await removeConfig(api, Object.keys(GITLAB));
    await sessions.close();
  }
});

test("a question says who asks, what it is about and when it ends", async ({
  page,
  api,
  seed,
  swarm,
  clean,
}) => {
  await setFlag(api, "true");
  const sessions = await sessionRunner(api, swarm, seed!.user.id);
  const suffix = Date.now();
  const [result, workflow] = [`Add a way to pay ${suffix}`, `pull-requests-that-wait-${suffix}`];
  try {
    const mr = await mergeRequest(api, swarm, "Pay by invoice");
    await sessions.finished(result, mr.vcs);
    const title = `PR stalled: acme/${mr.name}`;
    const label = `Two checks failed. Merge it? ${mr.url}`;
    const { id } = await api.post<{ id: string }>("/api/workflows", {
      name: workflow,
      definition: {
        nodes: [
          {
            id: "ask",
            type: "human-in-the-loop",
            config: {
              title,
              questions: [{ id: "go", type: "approval", label, required: true }],
              approvers: { policy: "any" },
              timeout: { seconds: 5 * 3_600 + 600, action: "reject" },
            },
          },
        ],
      },
    });
    await api.post(`/api/workflows/${id}/trigger`, {});
    await page.goto("/inbox");
    const item = card(page, title);
    const asker = item.getByRole("link", { name: workflow });
    await expect(asker).toHaveAttribute("href", `/workflows/${id}`);
    await expect(item.getByRole("img", { name: "GitLab" })).toBeVisible();
    await expect(item.getByRole("link", { name: `${mr.name} Pay by invoice` })).toHaveAttribute(
      "href",
      mr.url,
    );
    await expect(item.getByText("Open", { exact: true })).toBeVisible();
    await expect(item.getByText("ends in 5h")).toBeVisible();
    await expect(page.getByText(`${workflow} continues`)).toBeVisible();

    // The details say it too.
    await page.keyboard.press("d");
    const facts = sidePanel(page).getByRole("region", { name: "Facts" });
    await expect(facts.getByRole("link", { name: workflow })).toBeVisible();
    await expect(facts).toContainText(/Ends(at|tomorrow at) \d\d:\d\d/);

    // A long name gets shorter in a narrow card. The end and Later keep their room.
    const headFits = async (width: number) => {
      await page.setViewportSize({ width, height: 844 });
      const later = item.getByRole("button", { name: "Later" });
      await expect(async () => {
        const boxes = [asker, item.getByText("ends in 5h"), later, item].map((part) =>
          part.boundingBox(),
        );
        const [name, end, button, whole] = (await Promise.all(boxes)).map((box) => box!);
        expect(name!.x + name!.width).toBeLessThan(end!.x);
        expect(end!.x + end!.width).toBeLessThan(button!.x);
        expect(button!.x + button!.width).toBeLessThan(whole!.x + whole!.width);
      }).toPass({ timeout: 5_000 });
    };
    await headFits(1024);
    await page.keyboard.press("d");
    await headFits(820);
    await page.setViewportSize({ width: 1280, height: 720 });

    // Each row has its reason, its state and its time, without a pointer on it.
    await page.getByRole("button", { name: "1 of 2, open the list" }).click();
    const list = theList(page);
    const asked = list.getByRole("treeitem", { name: `${title}. GitLab, open. ends in 5h.` });
    await expect(asked).toContainText(`Pay by invoice: Two checks failed. Merge it? ${mr.name}`);
    await expect(asked.getByRole("img", { name: "Open" })).toBeVisible();
    await expect(asked.getByText("ends in 5h")).toBeVisible();
    const finished = list.getByRole("treeitem", {
      name: new RegExp(`^${result}\\. GitLab, open\\. Finished `),
    });
    await expect(finished).toContainText(`${mr.name}: The result of ${result}`);
    const heightOf = async (row: Locator) => (await row.boundingBox())?.height;
    await expect.poll(() => heightOf(finished)).toBe(40);
    await finished.click();

    // The way back starts with what differs.
    await expect(card(page, result)).toBeFocused();
    const previous = page.getByRole("button", { name: `Previous: ${mr.name} PR stalled` });
    await expect(previous).toContainText(`${mr.name} PR stalled`);
    await page.keyboard.press("k");
    await expect(item).toBeVisible();

    // A phone has room for who asks and the end.
    await headFits(390);
    await expect(item.getByRole("link", { name: `${mr.name} Pay by invoice` })).toBeHidden();
    await expect.poll(() => heightOf(asker)).toBe(44);
    await page.getByRole("button", { name: "1 of 2, open the list" }).click();
    await expect.poll(() => heightOf(asked)).toBe(60);
    await page.keyboard.press("Escape");
    await page.setViewportSize({ width: 1280, height: 720 });

    // The swarm does not name a workflow to a role that does not see Workflows.
    await page.route(/\/api\/inbox\?/, async (route) => {
      const response = await route.fetch({ maxRetries: 2 });
      const json = await response.json();
      for (const one of json.items) if (one.asker) one.asker.name = null;
      await route.fulfill({ response, json });
    });
    await page.reload();
    await expect(item.getByRole("link", { name: `${mr.name} Pay by invoice` })).toBeVisible();
    await expect(asker).toHaveCount(0);
    await page.keyboard.press("d");
    await expect(facts).toContainText("FromWorkflow");
    await clean.assertClean();
  } finally {
    await removeConfig(api, Object.keys(GITLAB));
    await sessions.close();
  }
});

test("an answer for another tool is from Other tools, and work of an agent is from the swarm", async ({
  page,
  api,
  seed,
  swarm,
  clean,
}) => {
  await setFlag(api, "true");
  const sessions = await sessionRunner(api, swarm, seed!.user.id);
  await sessions.answeredOverMcp("Count the invoices", "31 are open.", false);
  await sessions.answeredOverMcp("Sort the invoices", "They are in order.", true);
  await page.goto("/inbox");
  const [byAgent, byTool] = [card(page, "Sort the invoices"), card(page, "Count the invoices")];
  await expect(byAgent.getByRole("img", { name: "Swarm" })).toBeVisible();
  await page.keyboard.press("d");
  const facts = sidePanel(page).getByRole("region", { name: "Facts" });
  await expect(facts).toContainText(`Asked by${sessions.name}`);
  await page.keyboard.press("j");
  await expect(byTool.getByText("Other tools", { exact: true })).toBeVisible();
  await expect(facts).toContainText("FromOther tools");
  await page.keyboard.press("d");
  await page.keyboard.press("f");
  const filter = page.getByRole("group", { name: "Filter" });
  await expect(filter.getByRole("button", { name: "Swarm 1" })).toBeVisible();
  await filter.getByRole("button", { name: "Other tools 1" }).click();
  await expect(page.getByRole("button", { name: "1 of 1" })).toBeVisible();
  await expect(page.locator("main")).not.toContainText("MCP");

  // A phone says who did it in place of that.
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(byTool.getByRole("link", { name: `${sessions.name}, now` })).toBeVisible();
  await expect(byTool.getByText("Other tools", { exact: true })).toBeHidden();
  await clean.assertClean();
  await sessions.close();
});

test("the plus shows only when the queue is cut, and an older server still works", async ({
  page,
  api,
}) => {
  await setFlag(api, "true");
  await askApproval(api, "Merge the first one");
  await askWhichName(api);
  let isOld = false;
  await page.route(/\/api\/inbox\?/, async (route) => {
    const response = await route.fetch({ maxRetries: 2 });
    const { queueTruncated, muted, ...json } = await response.json();
    json.truncated = true;
    if (isOld) {
      const added = ["asker", "about", "question", "choice", "endsAt"];
      for (const item of json.items) for (const key of added) delete item[key];
    }
    const body = isOld ? json : { ...json, queueTruncated, muted };
    await route.fulfill({ response, json: body });
  });
  await page.goto("/inbox");
  const first = card(page, "Merge the first one");
  await expect(first).toBeVisible();
  // What was cut is on another shelf.
  await expect(page.getByRole("button", { name: "1 of 2, open the list" })).toBeVisible();
  await page.keyboard.press("j");
  const name = card(page, "Which name is best?");
  await page.getByRole("button", { name: "2 of 2, open the list" }).click();
  const list = theList(page);
  await expect(list.getByRole("treeitem", { name: /^Which name is best/ })).toContainText(
    "The name",
  );
  await page.keyboard.press("Escape");

  isOld = true;
  await page.reload();
  await expect(name.getByText("Swarm", { exact: true })).toBeVisible();
  await expect(name.getByRole("radio", { name: "Acme" })).toBeVisible();
  await page.getByRole("button", { name: "2 of 2+, open the list" }).click();
  await expect(list.getByRole("tab", { name: "Inbox 2+" })).toBeVisible();
  const row = list.getByRole("treeitem", { name: /^Merge the first one\. Swarm\. Asked/ });
  await expect(row).toContainText("Why: Merge the first one");
  await row.click();
  await hasAnswers(first);
  await page.keyboard.press("a");
  await page.keyboard.press("ControlOrMeta+Enter");
  await expect(receipt(page, "Approved Merge the first one")).toBeVisible();
});

test("what a person says brings a Done item back, without a reload", async ({
  page,
  api,
  seed,
  swarm,
  clean,
}) => {
  await setFlag(api, "true");
  const sessions = await sessionRunner(api, swarm, seed!.user.id);
  const title = `Fix the bug ${Date.now()}`;
  try {
    const mr = await mergeRequest(api, swarm, "Fix the cart");
    await sessions.finished(title, mr.vcs);
    await page.goto("/inbox");
    await expect(card(page, title)).toBeFocused();
    await page.keyboard.press("e");
    const empty = page.getByRole("heading", { name: "Nothing needs you" });
    const sent = page.waitForResponse(/\/api\/inbox-state\/bulk$/);
    await expect(empty).toBeVisible();
    await sent;

    const address = await mr.comment("Private words");
    const item = card(page, `robin commented on ${mr.name}`);
    await expect(item).toBeVisible(LIVE);
    await expect(item.getByRole("link", { name: "Open on GitLab" })).toHaveAttribute(
      "href",
      address,
    );
    await expect(item.getByRole("link", { name: `${mr.name} Fix the cart` })).toBeVisible();
    await expect(page.getByText("Private words")).toHaveCount(0);
    const line = page.getByRole("list", { name: "Timeline" });
    await expect(line.getByText(`robin commented on ${mr.name}`).first()).toBeVisible();

    // It has a filter of its own, and its place in the queue and in the details.
    await page.getByRole("button", { name: "1 of 1" }).click();
    const queue = theList(page);
    await expect(queue.getByRole("group", { name: "From people 1" })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(queue).toHaveCount(0);
    await page.keyboard.press("f");
    await page
      .getByRole("group", { name: "Filter" })
      .getByRole("button", { name: "From people 1" })
      .click();
    await expect(item).toBeVisible();
    await page.keyboard.press("d");
    await expect(sidePanel(page).getByRole("region", { name: "Facts" })).toContainText(
      "From people",
    );
    await page.keyboard.press("d");

    // A opens it at the provider. The session is there too.
    await page.evaluate(() => {
      window.open = (url) => {
        document.title = `Opened ${url}`;
        return null;
      };
    });
    await page.keyboard.press("a");
    await expect(page).toHaveTitle(`Opened ${address}`);
    await page.keyboard.press("o");
    await expect(sidePanel(page).getByRole("tab", { name: title })).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(sidePanel(page)).toHaveCount(0);

    await page.setViewportSize({ width: 390, height: 844 });
    await expectBigControls(page);
    await phoneBar(page).getByRole("button", { name: "Done" }).click();
    await expect(empty).toBeVisible();
    await clean.assertClean();
  } finally {
    await removeConfig(api, Object.keys(GITLAB));
    await sessions.close();
  }
});

test("a comment on a file opens the file in the panel", async ({ page, api, seed, swarm }) => {
  await setFlag(api, "true");
  await fakeAgentFs(page, swarm, { "/plan.md": "# The plan\n\nThree steps." });
  const sessions = await sessionRunner(api, swarm, seed!.user.id);
  await sessions.finished("Write the plan");
  // This swarm has no agent-fs that could tell about a comment.
  await page.route(/\/api\/inbox\?/, async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    for (const item of body.items) {
      const file = { kind: "file", ref: "agent-fs|acme/main/plan.md", title: "plan.md" };
      item.lane = "outside";
      item.source = "file";
      item.title = "Robin commented on plan.md";
      item.main = { ...file, url: null, state: null };
    }
    await route.fulfill({ response, json: body });
  });
  await page.goto("/inbox");
  const item = card(page, "Robin commented on plan.md");
  await expect(item.getByRole("link", { name: "Open file" })).toHaveAttribute(
    "href",
    "/file/~/acme/main/plan.md",
  );
  await page.keyboard.press("a");
  await expect(sidePanel(page).getByRole("heading", { name: "The plan" })).toBeVisible();
  await expect(item).toBeVisible();
  await sessions.close();
});

test("a workflow that failed is a problem until it is Done", async ({ page, api, clean }) => {
  await setFlag(api, "true");
  const name = `nightly-${Date.now()}`;
  const { id } = await api.post<{ id: string }>("/api/workflows", {
    name,
    definition: {
      nodes: [
        {
          id: "a",
          type: "script",
          config: { runtime: "bash", script: "echo hi" },
          inputSchema: {
            type: "object",
            required: ["trigger"],
            properties: { trigger: { type: "object", required: ["ready"] } },
          },
        },
      ],
    },
  });
  await page.goto("/inbox");
  await expect(page.getByRole("heading", { name: "Nothing needs you" })).toBeVisible();
  const { runId } = await api.post<{ runId: string }>(`/api/workflows/${id}/trigger`, {});
  const item = card(page, `${name} failed`);
  await expect(item).toBeVisible(LIVE);
  await expect(item.getByText("Input schema validation failed")).toBeVisible();
  await expect(item.getByRole("img", { name: "Workflow" })).toBeVisible();
  await page.keyboard.press("a");
  await expect(page).toHaveURL(new RegExp(`/workflow-runs/${runId}$`));
  // The address changes before the run is there.
  await expect(item).toHaveCount(0);
  await expect(page.getByRole("heading", { name })).toBeVisible();
  await page.goBack();
  await expect(item).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  await expectBigControls(page);
  // Done is first on each card: a thumb that presses it again and again opens nothing.
  const done = phoneBar(page).getByRole("button", { name: "Done" });
  const openRun = await boxOf(phoneBar(page).getByRole("link", { name: "Open run" }));
  expect((await boxOf(done)).x).toBeLessThan(openRun.x);
  await done.click();
  await expect(item).toHaveCount(0);
  await expect(receipt(page, `Done ${name} failed`)).toBeVisible();

  // It still fails: so it comes back from Done, and stays open.
  await openDone(page);
  const row = theList(page).getByRole("treeitem", { name: `${name} failed` });
  await expect(row).toContainText("You marked it done. Step failed: Input schema", NEXT_POLL);
  await row.click();
  await expect(page).toHaveURL(/view=done/);
  await expect(theList(page)).toHaveCount(0);
  await page.goBack();
  await row.click();
  await expect(page).toHaveURL(/view=done/);
  await phoneBar(page).getByRole("button", { name: "Bring back" }).click();
  await expect(phoneBar(page).getByRole("link", { name: "Open run" })).toBeVisible();
  await expect(item).toHaveCount(1);
  await expect(page).not.toHaveURL(/view=/);
  await clean.assertClean();
});

test("the poll waits while the channel is there, and goes on without it", async ({ page, api }) => {
  await setFlag(api, "true");
  await askApproval(api, "Merge it");
  let tell = () => {};
  let hangUp = async () => {};
  await page.routeWebSocket(/\/api\/realtime\?/, (socket) => {
    const channel = { namespace: "inbox", name: "changed" };
    tell = () => socket.send(JSON.stringify({ type: "channel", ...channel }));
    hangUp = () => socket.close();
    socket.onMessage((raw) => {
      const { id, op, ...asked } = JSON.parse(String(raw));
      if (op !== "subscribe") return;
      expect(asked).toEqual(channel);
      tell();
      socket.send(JSON.stringify({ id, type: "result" }));
    });
  });
  let reads = 0;
  page.on("requestfinished", (request) => {
    if (new URL(request.url()).pathname === "/api/inbox") reads += 1;
  });
  /** Also waits for a read that must not come, and until the page has the answer. */
  const expectReads = async (count: number) => {
    await expect.poll(() => reads).toBe(count);
    await page.waitForTimeout(300);
    expect(reads).toBe(count);
  };
  await page.clock.install();
  await page.goto("/inbox");
  await expect(card(page, "Merge it")).toBeVisible();
  // The first event reads what the page missed before it was connected.
  await page.clock.fastForward(3_000);
  await expectReads(2);
  await page.clock.fastForward(50_000);
  await expectReads(2);
  // Events in a row are one read.
  for (let n = 0; n < 5; n++) tell();
  await page.waitForTimeout(100);
  await page.clock.fastForward(3_000);
  await expectReads(3);
  await page.clock.fastForward(62_000);
  await expectReads(4);

  await withoutChannel(page);
  await hangUp();
  await page.waitForTimeout(300);
  await page.clock.fastForward(11_000);
  await expectReads(5);
});

test("the keys answer the question that is open, and J and K go to the next item", async ({
  page,
  api,
}) => {
  await setFlag(api, "true");
  const first = await askApproval(api, "Merge the first one");
  await askWhichName(api);
  await page.goto("/inbox");
  const merge = card(page, "Merge the first one");
  const name = card(page, "Which name is best?");
  const approve = merge.getByRole("radio", { name: "Approve" });
  const reject = merge.getByRole("radio", { name: "Reject" });
  await expect(merge).toBeFocused();

  // The pointer and the focus are not on the form. A and R only select. The item has the focus
  // before its question is here.
  await expect(approve).toBeVisible();
  await page.keyboard.press("a");
  await expect(approve).toBeChecked();
  await page.keyboard.press("r");
  await expect(reject).toBeChecked();
  await expect(merge).toBeFocused();

  // J goes to the next item and K back. The answer is still there.
  await page.keyboard.press("j");
  await expect(name).toBeFocused();
  await expect(page.getByRole("article")).toHaveCount(1);
  // It is the last one: J does not go into the form either.
  await page.keyboard.press("j");
  await expect(name).toBeFocused();
  await expect(name.getByRole("radio", { name: "Zenith" })).toBeVisible();
  await page.keyboard.press("2");
  await expect(name.getByRole("radio", { name: "Zenith" })).toBeChecked();
  await expect(name.getByRole("button", { name: "Send: Zenith" })).toBeVisible();
  await page.keyboard.press("k");
  await expect(merge).toBeFocused();
  await expect(page.getByRole("article")).toHaveCount(1);
  await expect(reject).toBeChecked();

  // A press beside the item: the keys work, and the next item takes the focus.
  await page.locator("main").click({ position: { x: 8, y: 300 } });
  await expect(page.locator("main:focus")).toHaveCount(1);
  await page.keyboard.press("a");
  await expect(approve).toBeChecked();
  await page.keyboard.press("j");
  await expect(name).toBeFocused();
  await expect(page.getByRole("article")).toHaveCount(1);
  await page.keyboard.press("k");
  await expect(merge).toBeFocused();
  await expect(page.getByRole("article")).toHaveCount(1);

  // The focus and the pointer are in the form. K comes while the item is still on its way out.
  await approve.click();
  await expect(approve).toBeFocused();
  await page.keyboard.press("j");
  await page.keyboard.press("k");
  await expect(page.getByRole("article")).toHaveCount(1);
  await expect(merge).toBeFocused();

  // The open filter keeps the key that sends. J takes the focus from it.
  await page.keyboard.press("f");
  await page.keyboard.press("ControlOrMeta+Enter");
  await page.keyboard.press("Escape");
  await page.keyboard.press("j");
  await expect(name).toBeFocused();
  await expect(page.getByRole("button", { name: "2 of 2" })).toBeVisible();
  await page.keyboard.press("k");
  await expect(merge).toBeFocused();
  await expect(page.getByRole("article")).toHaveCount(1);

  // A text field somewhere else keeps its keys, also when the pointer is on the form.
  await approve.hover();
  await page.evaluate(() => {
    const field = document.querySelector("main")!.appendChild(document.createElement("input"));
    field.focus();
  });
  await page.keyboard.type("r");
  await page.keyboard.press("ControlOrMeta+Enter");
  await expect(approve).toBeChecked();
  await expect(page.getByRole("button", { name: "1 of 2" })).toBeVisible();
  await page.evaluate(() => document.querySelector("main > input")!.remove());

  const { approvalRequest } = await api.get<{ approvalRequest: { status: string } }>(
    `/api/approval-requests/${first}`,
  );
  expect(approvalRequest.status).toBe("pending");
  // Two answers before the next frame: for the browser, the pointer is still on the first item,
  // which is on its way out. The line says the answer and the thing.
  await page.evaluate(async () => {
    const init = { key: "Enter", ctrlKey: true, bubbles: true, cancelable: true };
    const send = () => document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", init));
    send();
    await new Promise((done) => setTimeout(done));
    send();
  });
  await expect(receipt(page, "Zenith Which name is best?")).toBeVisible();
});

test("the next question is loaded before it opens, so a fast answer counts", async ({
  page,
  api,
}) => {
  await setFlag(api, "true");
  await askApproval(api, "Merge the cart");
  const id = await askWhichName(api);
  const loaded = page.waitForResponse(new RegExp(`/api/approval-requests/${id}$`));
  await page.goto("/inbox");
  await hasAnswers(card(page, "Merge the cart"));
  await loaded;
  await page.keyboard.press("a");
  await page.keyboard.press("ControlOrMeta+Enter");
  // Its key comes at once, before a request could end.
  await expect(card(page, "Which name is best?")).toBeFocused();
  await page.keyboard.press("2");
  await page.keyboard.press("ControlOrMeta+Enter");
  await expect(receipt(page, "Zenith Which name is best?")).toBeVisible();
});

test("J goes on while it is held, an answer does not, and ? shows the keys", async ({
  page,
  api,
  seed,
  swarm,
}) => {
  await setFlag(api, "true");
  const sessions = await sessionRunner(api, swarm, seed!.user.id);
  for (const what of ["letter", "invoice", "plan", "report"])
    await sessions.finished(`Write the ${what}`);
  await page.goto("/inbox");
  const counter = (text: string) => page.getByRole("button", { name: `${text}, open the list` });
  await expect(counter("1 of 4")).toBeVisible();
  await expect(page.getByRole("article")).toBeFocused();

  const hold = async (key: string) => {
    for (let time = 0; time < 6; time += 1) {
      await page.keyboard.down(key);
      await page.waitForTimeout(150);
    }
    await page.keyboard.up(key);
  };
  await hold("j");
  await expect(counter("4 of 4")).toBeVisible();
  // As with Caps Lock.
  await page.keyboard.press("K");
  await expect(counter("3 of 4")).toBeVisible();
  await expect(page.getByRole("article")).toHaveCount(1);
  // From a link of the line, the focus goes to the next item too.
  await page.getByRole("link", { name: "This session" }).focus();
  await page.keyboard.press("k");
  await expect(counter("2 of 4")).toBeVisible();
  await expect(page.getByRole("article")).toHaveCount(1);
  await expect(page.getByRole("article")).toBeFocused();
  await page.keyboard.press("j");
  await expect(page.getByRole("article")).toHaveCount(1);
  await hold("a");
  await expect(counter("3 of 3")).toBeVisible();

  const keys = page.getByRole("dialog", { name: "Keyboard shortcuts" });
  await page.keyboard.press("?");
  await expect(keys.getByText("Discard a question")).toBeVisible();
  await page.keyboard.press("k");
  await page.keyboard.press("Escape");
  await expect(keys).toHaveCount(0);
  await expect(counter("3 of 3")).toBeVisible();
  await expect(page.getByRole("article")).toBeFocused();

  // New task gives the focus back, too.
  await page.keyboard.press("n");
  const newTask = page.getByRole("dialog", { name: "New task" });
  await expect(newTask).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(newTask).toHaveCount(0);
  await expect(page.getByRole("article")).toBeFocused();
  await sessions.close();
});

test("the keys work next to the feedback card, and a number answers only one of the two", async ({
  page,
  api,
  swarm,
}) => {
  await setFlag(api, "true");
  await askApproval(api, "Merge the first one");
  const key = "feedback_endpoint";
  await api.put("/api/config", { scope: "global", key, value: FEEDBACK, isSecret: false });
  await stubFeedback(page);
  await openFeedbackPopup(page, swarm);
  try {
    await askWhichName(api);
    await page.goto("/inbox");
    const feedback = page.locator("[data-feedback-popup]");
    await expect(feedback).toBeVisible();
    await expect(card(page, "Merge the first one")).toBeFocused();
    await page.keyboard.press("j");
    const name = card(page, "Which name is best?");
    await expect(name).toBeFocused();
    const picked = name.getByRole("radio", { checked: true });

    // On a score, a number is not for the question.
    await expect(name.getByRole("radio", { name: "Acme" })).toBeVisible();
    await feedback.getByRole("button", { name: "9 out of 10" }).focus();
    await page.keyboard.press("1");
    await expect(picked).toHaveCount(0);

    // Both have a form now. The number answers the one with the focus.
    await feedback.getByRole("button", { name: "9 out of 10" }).click();
    await feedback.getByRole("radio").first().focus();
    await page.keyboard.press("1");
    // Its first question folds to its answer, and the next one opens.
    const people = feedback.getByRole("radio", { name: "2-10" });
    await expect(feedback.getByRole("button", { name: "Expand" })).toHaveCount(1);
    await expect(picked).toHaveCount(0);
    await name.getByRole("heading", { name: "Which name is best?" }).click();
    await page.keyboard.press("2");
    await expect(picked).toHaveText(/Zenith/);
    await expect(people).toBeVisible();
    await expect(people).not.toBeChecked();
    await page.keyboard.press("k");
    await expect(card(page, "Merge the first one")).toBeFocused();

    // Escape closes a menu over the page, then the card, and then the panel.
    await page.keyboard.press("l");
    await expect(page.getByRole("menu")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("menu")).toHaveCount(0);
    await expect(feedback).toBeVisible();
    await page.keyboard.press("d");
    const details = page.getByRole("button", { name: "Details", exact: true });
    await expect(details).toHaveAttribute("aria-pressed", "true");
    await page.keyboard.press("Escape");
    await expect(feedback).toHaveCount(0);
    await expect(details).toHaveAttribute("aria-pressed", "true");
    await page.keyboard.press("Escape");
    await expect(details).toHaveAttribute("aria-pressed", "false");
  } finally {
    await removeConfig(api, [key]);
  }
});

test("a question ends with Discard, which asks first", async ({ page, api, clean }) => {
  await setFlag(api, "true");
  const suffix = Date.now();
  const [alone, ofRun] = [`Pay the invoice ${suffix}`, `Close the old shop ${suffix}`];
  // This one has its form on another page.
  const aloneId = await askApproval(api, alone, {
    questions: [{ id: "key", type: "config", config: { key: "SHOP_KEY", scope: "global" } }],
  });
  const { id: workflowId } = await api.post<{ id: string }>("/api/workflows", {
    name: `shop-watch-${suffix}`,
    definition: {
      nodes: [
        {
          id: "ask",
          type: "human-in-the-loop",
          config: {
            title: ofRun,
            questions: [{ id: "go", type: "approval", label: "Close it?", required: true }],
            approvers: { policy: "any" },
          },
        },
      ],
    },
  });
  const { runId } = await api.post<{ runId: string }>(`/api/workflows/${workflowId}/trigger`, {});
  await page.goto("/inbox");
  await expect(card(page, alone)).toBeFocused();
  const check = page.getByRole("alertdialog", { name: "Discard this question?" });

  // E does not close a question, and says why.
  await page.keyboard.press("e");
  await page.keyboard.press("e");
  const why = "A question has no Done. Answer it, or use Later or Discard.";
  await expect(receipt(page, why).getByText(why)).toHaveCount(1);

  // In the open filter, Backspace takes back no question.
  await page.keyboard.press("f");
  await page.keyboard.press("w");
  await page.keyboard.press("Backspace");
  await expect(check).toHaveCount(0);
  await page.keyboard.press("Escape");

  // On a tab of the panel, Backspace closes the tab.
  await page.keyboard.press("d");
  await sidePanel(page).getByRole("tab", { name: "Details" }).press("Backspace");
  await expect(sidePanel(page)).toHaveCount(0);
  await expect(check).toHaveCount(0);

  // The button. Keep changes nothing.
  await expect(card(page, alone).getByRole("link", { name: "Open the request" })).toBeVisible();
  const button = card(page, alone).getByRole("button", { name: "Discard" });
  await button.click();
  await expect(check).toContainText("The agent gets no answer.");
  await check.getByRole("button", { name: "Keep" }).click();
  await expect(check).toHaveCount(0);
  await expect(button).toBeFocused();

  const statusOf = async (id: string) =>
    (await api.get<{ approvalRequest: { status: string } }>(`/api/approval-requests/${id}`))
      .approvalRequest.status;

  // The key twice. Undo takes it back, and the second time it goes out.
  for (const takesBack of [true, false]) {
    await page.keyboard.press("Backspace");
    await expect(check.getByRole("button", { name: "Discard" })).toBeFocused();
    await page.keyboard.press("Backspace");
    await expect(receipt(page, `Discarded ${alone}`)).toBeVisible();
    await expect(card(page, ofRun)).toBeFocused();
    // The one before is gone, not on its way out.
    await expect(page.getByRole("article")).toHaveCount(1);
    if (!takesBack) continue;
    await page.keyboard.press("z");
    await expect(card(page, ofRun)).toHaveCount(0);
    await expect(card(page, alone)).toBeFocused();
    expect(await statusOf(aloneId)).toBe("pending");
  }

  // The next one belongs to a workflow run, which stops too. Enter says yes.
  await page.keyboard.press("Backspace");
  await expect(check).toContainText("Nobody can answer it after this, and its workflow run stops.");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("heading", { name: "Nothing needs you" })).toBeVisible();
  await expect.poll(() => statusOf(aloneId), NEXT_POLL).toBe("cancelled");
  await expect
    .poll(async () => {
      const { run } = await api.get<{ run: { status: string } }>(`/api/workflow-runs/${runId}`);
      return run.status;
    }, NEXT_POLL)
    .toBe("cancelled");
  await clean.assertClean();
});

test("without the right to it, a question has no Discard", async ({ asUser, api, seed }) => {
  await setFlag(api, "true");
  await askApproval(api, "Pay the invoice");
  const page = await (await asUser(seed!.user.id)).open();
  await page.route("**/api/whoami", async (route) => {
    const response = await route.fetch({ maxRetries: 2 });
    const body = await response.json();
    const verbs = ["approval.respond", "task.create.own"];
    body.grants = { ...body.grants, grantsAll: false, verbs };
    await route.fulfill({ response, json: body });
  });
  await page.goto("/inbox");
  const item = card(page, "Pay the invoice");
  await expect(item.getByRole("button", { name: "Pick one" })).toBeVisible();
  await expect(item.getByRole("button", { name: "Discard" })).toHaveCount(0);
  await page.keyboard.press("Backspace");
  await page.keyboard.press("e");
  await expect(page.getByText("Answer it, or use Later.")).toBeVisible();
  await expect(page.getByRole("alertdialog")).toHaveCount(0);
});

test("a long question is a text with chips, and it does not repeat its reason", async ({
  page,
  baseURL,
  api,
  seed,
}) => {
  await setFlag(api, "true");
  const label = `The cart is slow. Why: two checks failed. PR: https://github.com/acme/shop/pull/212 Detail: ${baseURL}/pages/${seed!.pages.public.id}`;
  const ask = (title: string, description?: string) =>
    askApproval(api, title, {
      questions: [{ id: "go", type: "approval", label, description, required: true }],
    });
  const longId = await ask("Merge the long one");
  await ask("Merge the double one", `**What happened:** ${label}\n\nThe shop waits.`);
  await page.goto("/inbox");
  const long = card(page, "Merge the long one");
  const question = long.getByRole("region", { name: "Your answer" });
  await expect(question.getByRole("link", { name: "shop#212" })).toHaveAttribute(
    "href",
    "https://github.com/acme/shop/pull/212",
  );
  await expect(long.getByRole("link", { name: "e2e public page" })).toBeVisible();
  await expect(long).not.toContainText("http");
  // A screen reader hears the question once, and then the answers.
  await expect(long.getByRole("radiogroup", { name: "Your answer" })).toBeVisible();
  await expect(long.getByRole("region")).toHaveCount(1);

  await page.keyboard.press("j");
  const double = card(page, "Merge the double one");
  await expect(double.getByRole("radiogroup", { name: "Your answer" })).toBeVisible();
  await expect(double.getByText("The cart is slow.")).toHaveCount(1);

  // The page of the request shares the card, and keeps its look.
  await page.goto(`/approval-requests/${longId}`);
  const shared = page.getByRole("region", { name: /^The cart is slow\./ });
  await expect(shared.locator("output")).toHaveText("Needs an answer");
  await expect(page.getByText("of 1 answered")).toBeVisible();
  await expect(page.getByRole("button", { name: "Submit" })).toBeVisible();
});

test("several questions keep Send and their count, and several answers have one line", async ({
  page,
  api,
  clean,
}) => {
  await setFlag(api, "true");
  const options = ["Free", "Team", "Company"].map((label) => ({ value: label, label }));
  await askApproval(api, "Two questions", {
    questions: [
      { id: "plan", type: "single-select", label: "Which plan?", options, required: true },
      { id: "why", type: "text", label: "Why this one?", required: true },
    ],
  });
  await askApproval(api, "Two answers", {
    questions: [
      {
        id: "plans",
        type: "multi-select",
        label: "Which plans?",
        options,
        minSelections: 2,
        required: true,
      },
    ],
  });
  await page.goto("/inbox");
  const form = card(page, "Two questions");
  const picks = card(page, "Two answers");
  const send = form.getByRole("button", { name: "Send", exact: true });
  await expect(form.getByText("0 of 2 answered")).toBeVisible();
  // After another page, the form hears the keys before the inbox does.
  await page.getByRole("link", { name: "Approvals", exact: true }).click();
  await expect(page).toHaveURL(/\/approval-requests/);
  await page.goBack();
  // It does not go out without its answers, and says which one is missing.
  await send.click();
  await expect(form.getByText("Pick one option")).toBeVisible();
  await form.getByRole("radio", { name: "Team" }).click();
  await expect(form.getByText("1 of 2 answered")).toBeVisible();
  // J goes to the next item, and not to the next question.
  await page.keyboard.press("j");
  await expect(picks).toBeFocused();
  await page.keyboard.press("k");
  await expect(form).toBeFocused();
  await expect(form.getByText("1 of 2 answered")).toBeVisible();
  await form.getByRole("tab", { name: /^Question 2/ }).click();
  await form.getByRole("textbox").fill("It has more seats");
  await expect(form.getByText("2 of 2 answered")).toBeVisible();
  await send.click();
  await expect(receipt(page, "Answered Two questions")).toBeVisible();

  await picks.getByRole("button", { name: "Pick at least 2" }).click();
  await expect(picks).toBeVisible();
  for (const name of ["Free", "Team"]) await picks.getByRole("checkbox", { name }).click();
  await picks.getByRole("button", { name: "Send: Free, Team" }).click();
  await expect(receipt(page, "Free, Team Two answers")).toBeVisible();
  await clean.assertClean();
});

test("a live update does not move or lose what the person does", async ({
  page,
  api,
  seed,
  swarm,
}) => {
  await setFlag(api, "true");
  const sessions = await sessionRunner(api, swarm, seed!.user.id);
  const title = `Name the product ${Date.now()}`;
  try {
    const mr = await mergeRequest(api, swarm, "Fix the cart");
    const sourceTaskId = await sessions.finished(title, mr.vcs);
    await mr.approve();
    await askApproval(api, "Which name is best?", {
      sourceTaskId,
      questions: [{ id: "name", type: "text", label: "The name", required: true }],
    });
    // So wide that the panel does not make the item narrow.
    await page.setViewportSize({ width: 1680, height: 900 });
    await page.goto("/inbox");
    const item = card(page, "Which name is best?");
    const panel = sidePanel(page);
    const line = page.getByRole("list", { name: "Timeline" });
    await item.getByRole("textbox").fill("Acme");
    await line.getByRole("button", { name: /earlier$/ }).click();
    await line.getByRole("link", { name: "this session" }).first().click();
    const message = await panelComposer(panel);
    await message.pressSequentially("Make it");
    await page.waitForTimeout(600);
    const place = await topOf(item);

    const other = await askApproval(api, "Merge the other one");
    await expect(page.getByRole("button", { name: "1 of 2" })).toBeVisible(LIVE);
    await expect(message).toBeFocused();
    await message.pressSequentially(" short");
    await expect(message).toHaveText("Make it short");
    await expect(item.getByRole("textbox")).toHaveValue("Acme");
    await expect(line.getByRole("button", { name: /^Hide/ })).toBeVisible();
    expect(await topOf(item)).toBeCloseTo(place, 0);

    // Enter with a modifier sends the message, and not the answer under the pointer.
    await item.getByRole("button", { name: "Send" }).hover();
    const sent = page.waitForResponse(
      (response) => response.request().method() === "POST" && /\/api\/tasks$/.test(response.url()),
    );
    await page.keyboard.press("ControlOrMeta+Enter");
    const { id } = await (await sent).json();
    await expect(item.getByRole("textbox")).toHaveValue("Acme");
    await expect(page.getByRole("button", { name: "1 of 2" })).toBeVisible();

    // Somebody else answers the other one: it leaves the list, and the open item stays.
    await answerAs(api, other);
    await expect(page.getByRole("button", { name: "1 of 1" })).toBeVisible(LIVE);
    await expect(item).toBeVisible();
    await api.post(`/api/tasks/${id}/cancel`, { reason: "end of the test" });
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
    await expect(line.getByText("Moves to Done")).toBeVisible();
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
    const good = card(page, `${title}, part 6`).getByRole("button", { name: "Done" });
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
  const queue = theList(page);
  await queue.getByRole("tab", { name: /^Working/ }).click();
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
  await expect(phoneBar(page).getByRole("button", { name: "Pick one" })).toBeVisible();
  await expectBigControls(page);

  // The list has the filter and New task. The filter opens with a tap, and a tap elsewhere closes it.
  const list = theList(page);
  const filter = page.getByRole("group", { name: "Filter" });
  await expect(filter).toHaveCount(0);
  await expect(page.getByRole("button", { name: "New task" })).toHaveCount(0);
  await page.getByRole("button", { name: "1 of 3, open the list" }).click();
  await filter.getByRole("button", { name: "All 3" }).click();
  const review = filter.getByRole("button", { name: "To review 1" });
  await expect(review).toBeVisible();
  await expectBigControls(page, list);
  await page.mouse.click(330, 700);
  await expect(review).toHaveCount(0);
  await expect(list).toBeVisible();

  // A filter with nothing says so on the page, and not in the list.
  await filter.getByRole("button", { name: "All 3" }).click();
  await filter.getByRole("button", { name: "Problems 0" }).click();
  await expect(list).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Problems: all clear" })).toBeVisible();

  // Else the list stays open and has what the filter shows. Back closes it, and the filter stays.
  await page.getByRole("button", { name: "0 of 3, Problems, open the list" }).click();
  await filter.getByRole("button", { name: "Problems 0" }).click();
  await review.click();
  await expect(list.getByRole("treeitem")).toHaveCount(1);
  await expect(list.getByRole("tab", { name: "Inbox 1" })).toBeVisible();
  await expect(list.getByRole("tree")).toBeFocused();
  await page.goBack();
  await expect(list).toHaveCount(0);
  await page.getByRole("button", { name: "1 of 1, To review, open the list" }).click();
  await list.getByRole("treeitem").click();
  const bar = phoneBar(page);
  const done = await boxOf(bar.getByRole("button", { name: "Done" }));
  await page.mouse.click(done.x + done.width / 2, done.y + done.height / 2);
  await expect(page.getByRole("heading", { name: "To review: all clear" })).toBeVisible();
  await expectBigControls(page);
  // The next press at the same place does nothing: the cards behind the filter did not show yet.
  await page.mouse.click(done.x + done.width / 2, done.y + done.height / 2);
  await page.getByRole("button", { name: "Show all" }).click();
  await expect(card(page, "Merge the phone fix")).toBeVisible();
  await expect(page.getByRole("article")).toHaveCount(1);
  await bar.getByRole("button", { name: "Undo" }).click();
  await expect(card(page, "Write the phone report")).toBeVisible();
  await page.getByRole("button", { name: "3 of 3, open the list" }).click();
  await list.getByRole("treeitem", { name: /Merge the tablet fix/ }).click();
  await expect(list).toHaveCount(0);
  await expect(card(page, "Merge the tablet fix")).toBeVisible();

  await page.getByRole("button", { name: "2 of 3, open the list" }).click();
  await list.getByRole("button", { name: "New task" }).click();
  await expect(list).toHaveCount(0);
  const newTask = page.getByRole("dialog", { name: "New task" });
  await expect(newTask.getByRole("textbox", { name: "New task" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(newTask).toHaveCount(0);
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
  const undo = receipt(page, "back tomorrow").getByRole("button", { name: "Undo" });
  await expect(undo).toBeVisible();
  // The sheet hides the page while it closes, and then the item is on its way out.
  await expect(page.getByRole("article")).toHaveCount(1);
  await expect(result).toHaveCount(0);
  expect((await undo.boundingBox())?.height).toBeGreaterThanOrEqual(44);
  await undo.click();
  await expect(result).toBeVisible();

  // From 768 px on, there is no bar: the header and the card have it all.
  await page.setViewportSize({ width: 768, height: 1024 });
  await expect(phoneBar(page)).toHaveCount(0);
  await expect(filter.getByRole("button", { name: "All 3" })).toBeVisible();
  await expect(page.getByRole("button", { name: "New task" })).toBeVisible();
  await expect(page.getByRole("article")).toHaveCount(1);
  await expect(result.getByRole("button", { name: "Done" })).toBeVisible();
  await result.getByRole("link", { name: "Open session" }).click();
  const panel = page.getByRole("dialog", { name: "Side panel" });
  await expect(panel.getByRole("button", { name: /^Close/ })).toHaveCount(3);
  await panel.getByRole("button", { name: "Close the panel" }).click();
  await sessions.close();
});

test("on a phone, Back goes from an old thing to its row in the list, and stays in the inbox", async ({
  page,
  api,
  seed,
  swarm,
  clean,
}) => {
  await setFlag(api, "true");
  const sessions = await sessionRunner(api, swarm, seed!.user.id);
  await sessions.finished("Write the letter");
  await sessions.finished("Write the report");
  // Too long for one line.
  const long = "Compare the mail services of the shop and of the warehouse";
  for (const title of [long, "Plan the sale"])
    await putInLater(swarm, seed!.user.id, await sessions.finished(title));
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/approval-requests");
  await page.goto("/inbox");
  const letter = card(page, "Write the letter");
  const old = card(page, long);
  const list = theList(page);
  const counter = page.getByRole("button", { name: "2 of 2, open the list" });
  const row = list.getByRole("treeitem", { name: long });
  const toOldThing = async () => {
    await counter.click();
    await list.getByRole("tab", { name: "Later 2" }).click();
    await expect(row.getByText(/^Back on /)).toBeInViewport({ ratio: 0.9 });
    await row.click();
    await expect(list).toHaveCount(0);
    await expect(old).toBeVisible();
    await expect(page.getByRole("article")).toHaveCount(1);
  };

  await page.getByRole("button", { name: /^Next: / }).click();
  await counter.click();
  await expect(list.getByRole("treeitem", { name: "Write the letter" })).toBeVisible();
  await expect(list.getByRole("tree")).toBeFocused();
  await list.getByRole("tab", { name: "Later 2" }).click();
  await expect(list.getByRole("button", { name: "Bring back: Plan the sale" })).toBeVisible();
  await expectBigControls(page, list);
  await page.goBack();
  await expect(list).toHaveCount(0);
  await expect(letter).toBeVisible();

  // The list, the old thing and its session are each one step.
  await toOldThing();
  await expectBigControls(page);
  await expect(counter).toHaveCount(0);
  await page.getByRole("button", { name: /^Next: / }).click();
  await expect(card(page, "Plan the sale")).toBeVisible();
  await expect(page.getByRole("article")).toHaveCount(1);
  await phoneBar(page).getByRole("link", { name: "Open session" }).click();
  const sheet = page.getByRole("dialog", { name: "Side panel" });
  await expect(sheet.getByRole("tab", { name: "Plan the sale" })).toBeVisible();
  await page.goBack();
  await expect(sheet).toHaveCount(0);
  await expect(card(page, "Plan the sale")).toBeVisible();
  // The list is there again, at the row of the open thing.
  const atRow = async (title: string) => {
    await expect(list.getByRole("tab", { name: "Later 2" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    const open = list.getByRole("treeitem", { name: title });
    await expect(open).toHaveAttribute("aria-current", "true");
    const id = await open.getAttribute("id");
    await expect(list.getByRole("tree")).toHaveAttribute("aria-activedescendant", id as string);
  };
  await page.goBack();
  await atRow("Plan the sale");
  await row.click();
  await expect(old).toBeVisible();
  await page.goBack();
  await atRow(long);
  await page.goBack();
  await expect(list).toHaveCount(0);
  await expect(letter).toBeVisible();
  await expect(page).toHaveURL(/\/inbox\?item=[^&]+$/);

  // Also after a reload, Back goes the same way.
  await toOldThing();
  await page.reload();
  await expect(old).toBeVisible();
  await page.goBack();
  await atRow(long);
  await page.goBack();
  await expect(letter).toBeVisible();
  await expect(counter).toBeVisible();

  // Its button goes to the queue at once: nothing is left of it.
  await toOldThing();
  await page.getByRole("button", { name: "Back to 2" }).click();
  await expect(letter).toBeVisible();
  await expect(counter).toBeVisible();
  await expect(page).not.toHaveURL(/view=/);
  await page.goBack();
  await expect(page).toHaveURL(/\/approval-requests/);
  await clean.assertClean();
  await sessions.close();
});

test.describe("with a finger", () => {
  test.use({ viewport: { width: 390, height: 664 }, hasTouch: true, isMobile: true });

  /**
   * The keyboard of a phone leaves this part of the page visible. In Safari `innerHeight` gets
   * smaller too: it is that part and the bars over the keys.
   */
  const keyboard = (page: Page, box: { offsetTop: number; height: number; scale?: number }) =>
    page.evaluate((to) => {
      const innerHeight = Math.min(document.documentElement.clientHeight, to.height + 85);
      Object.defineProperty(window, "innerHeight", { value: innerHeight, configurable: true });
      for (const [key, value] of Object.entries(to))
        Object.defineProperty(window.visualViewport, key, { value, configurable: true });
      window.visualViewport!.dispatchEvent(new Event("resize"));
    }, box);

  test("the page holds still, and the answers keep one place at the bottom", async ({
    page,
    api,
    seed,
    swarm,
  }) => {
    await setFlag(api, "true");
    const sessions = await sessionRunner(api, swarm, seed!.user.id);
    await sessions.finished("Write the short report");
    await sessions.answered("Write the long report", "One more line of the result.\n\n".repeat(12));
    await page.goto("/inbox");
    const viewport = page.locator('meta[name="viewport"]');
    await expect(viewport).toHaveAttribute("content", /maximum-scale=1, user-scalable=no$/);
    // Safari zooms with this event.
    const pinch = () =>
      page.evaluate(() => document.dispatchEvent(new Event("gesturestart", { cancelable: true })));
    expect(await pinch()).toBe(false);

    const bar = phoneBar(page);
    const good = bar.getByRole("button", { name: "Done" });
    await expect(card(page, "Write the long report")).toBeVisible();
    // No empty strip at the right, where another screen has its scrollbar.
    expect((await boxOf(bar)).width).toBe(390);
    const place = await good.boundingBox();
    // The item is taller than the screen, and its answers are in view.
    expect(place!.y + place!.height).toBeLessThanOrEqual(664);
    await expectBigControls(page);

    await good.tap();
    await expect(card(page, "Write the short report")).toBeVisible();
    expect(await good.boundingBox()).toEqual(place);
    // A screen reader goes on with the item that came.
    await expect(card(page, "Write the short report")).toBeFocused();
    await expectFreeReceipt(page);
    await receipt(page, "Done Write the long report").getByRole("button", { name: "Undo" }).tap();
    await expect(card(page, "Write the long report")).toBeVisible();

    // The keyboard of a phone makes the visible part of the page smaller, and can move it.
    await bar.getByRole("link", { name: "Reply" }).tap();
    const panel = page.getByRole("dialog", { name: "Side panel" });
    const edges = [
      panel.getByRole("button", { name: "Back to the inbox" }),
      panel.getByRole("textbox", { name: "Follow up" }),
    ];
    for (const edge of edges) await expect(edge).toBeVisible();
    await keyboard(page, { offsetTop: 90, height: 340 });
    await expect.poll(async () => await panel.boundingBox()).toMatchObject({ y: 90, height: 340 });
    for (const edge of edges) {
      // A control in the middle of an odd height sits on half a pixel.
      const box = (await edge.boundingBox())!;
      expect(box.y).toBeGreaterThanOrEqual(89);
      expect(box.y + box.height).toBeLessThanOrEqual(90 + 341);
    }
    // A zoom is no keyboard.
    for (const box of [{ height: 664 }, { height: 332, scale: 2 }]) {
      await keyboard(page, { offsetTop: 0, ...box });
      await expect.poll(async () => await panel.boundingBox()).toMatchObject({ y: 0, height: 664 });
    }

    // Another page zooms as before.
    await page.goto("/tasks");
    await expect(page.getByRole("main")).toBeVisible();
    await expect(viewport).not.toHaveAttribute("content", /maximum-scale/);
    expect(await pinch()).toBe(true);
    await sessions.close();
  });

  test("a question of any length has Send in the bar, and what fails has a line of its own", async ({
    page,
    api,
    seed,
    swarm,
  }) => {
    await setFlag(api, "true");
    const sessions = await sessionRunner(api, swarm, seed!.user.id);
    await sessions.finished("Write the summary");
    const longId = await askApproval(api, "Which supplier for the lamps?", {
      questions: [
        {
          id: "supplier",
          type: "single-select",
          label: "One of them is cheaper, and the other one is faster. ".repeat(18),
          options: ["Take the cheaper one", "Take the faster one", "Ask both again"].map(
            (label) => ({ value: label, label }),
          ),
          required: true,
        },
      ],
    });
    await askApproval(api, "What is its name?", {
      questions: [{ id: "name", type: "text", label: "The name of the lamp", required: true }],
    });
    let fail = () => {};
    const failed = new Promise<void>((resolve) => {
      fail = resolve;
    });
    await page.route(new RegExp(`${longId}/respond$`), async (route) => {
      await failed;
      await route.abort();
    });
    await page.setViewportSize({ width: 360, height: 740 });
    await page.goto("/inbox");
    const bar = phoneBar(page);
    const lastAnswer = answersOf(page).getByRole("radio", { name: "Ask both again" });
    const pick = bar.getByRole("button", { name: "Pick one" });
    await expect(pick).toBeInViewport({ ratio: 1 });
    await expect(lastAnswer).not.toBeInViewport();
    await expectBigControls(page);
    const place = await boxOf(bar);
    // Without a card before it, Next does not move.
    const next = page.getByRole("button", { name: /^Next: / });
    const nextPlace = await boxOf(next);
    await pick.tap();
    await expect(lastAnswer).toBeInViewport({ ratio: 1 });
    // A second tap does not go away from them.
    await pick.tap();
    await page.waitForTimeout(600);
    await expect(lastAnswer).toBeInViewport({ ratio: 1 });
    // The card moved, and the bar did not.
    expect(await boxOf(bar)).toEqual(place);
    await lastAnswer.tap();
    const send = bar.getByRole("button", { name: "Send: Ask both again" });
    await expect(send).toBeInViewport({ ratio: 1 });
    await send.tap();

    // The next question. While the person writes, the bar stands on the keyboard, under the field.
    const field = answersOf(page).getByRole("textbox");
    await expect(field).toBeVisible();
    await expectFreeReceipt(page);
    expect(await boxOf(bar)).toEqual(place);
    await expectBigControls(page);
    await field.tap();
    await keyboard(page, { offsetTop: 120, height: 380 });
    await expect.poll(async () => (await boxOf(bar)).y + place.height).toBe(500);
    await expect(async () => {
      const [text, top] = [await boxOf(field), (await boxOf(bar)).y];
      expect(text.y).toBeGreaterThanOrEqual(120);
      expect(text.y + text.height).toBeLessThanOrEqual(top);
    }).toPass({ timeout: 3_000 });
    await field.pressSequentially("Luna");
    await keyboard(page, { offsetTop: 0, height: 740 });
    await expect.poll(() => boxOf(bar)).toEqual(place);

    // The answer failed: its line takes room from the stage, and the rows of the bar stay.
    const stage = page.locator("[data-inbox-stage]");
    const free = (await boxOf(stage)).height;
    const send2 = bar.getByRole("button", { name: "Send" });
    const sendPlace = await boxOf(send2);
    fail();
    const failure = receipt(page, "Back in the queue Which supplier for the lamps?");
    await expect(failure).toBeVisible(NEXT_POLL);
    const line = await boxOf(failure);
    expect((await boxOf(stage)).height).toBeCloseTo(free - line.height, 0);
    expect(await boxOf(send2)).toEqual(sendPlace);
    await expectBigControls(page);
    await page.getByRole("button", { name: /^Next: / }).tap();
    await expect(card(page, "Write the summary")).toBeVisible();
    await expect(page.getByRole("article")).toHaveCount(1);
    await expect(next).toHaveCount(0);
    const previous = await boxOf(page.getByRole("button", { name: /^Previous: / }));
    expect(previous.x + previous.width).toBeLessThanOrEqual(nextPlace.x);
    // It does not take the place of Undo.
    await bar.getByRole("button", { name: "Done" }).tap();
    await expect(receipt(page, "Done Write the summary")).toBeVisible();
    await expect(failure).toBeVisible();
    await bar.getByRole("button", { name: "Undo" }).tap();
    await failure.getByRole("button", { name: "Show" }).tap();
    await expect(card(page, "Which supplier for the lamps?").getByRole("alert")).toHaveText(
      "Not sent. Try again.",
    );
    await expect(failure).toHaveCount(0);
    await expect.poll(() => boxOf(bar)).toEqual(place);
    await sessions.close();
  });

  test("the answers of a stack stand at the bottom, also under many lines", async ({
    page,
    api,
  }) => {
    await setFlag(api, "true");
    const watch = await pullRequestWatch(api);
    const numbers = Array.from({ length: 9 }, (_, index) => index + 1);
    await watch.ask(...numbers);
    await page.goto("/inbox");
    const stack = stalledCard(page);
    const bar = phoneBar(page);
    const close = answersOf(page).getByRole("radio", { name: "Close" });
    await expect(linesOf(stack, true)).toHaveCount(9);
    await expect(linesOf(stack).last()).not.toBeInViewport();
    await expect(bar.getByRole("button", { name: "Discard 9" })).toBeInViewport({ ratio: 1 });
    await expectBigControls(page);
    await linesOf(stack).first().tap();
    await expect(close).toBeInViewport({ ratio: 1 });
    // Its answers are in view already: the lines stay where they are, but for the hint.
    const before = await topOf(linesOf(stack).first());
    await bar.getByRole("button", { name: "Pick one" }).tap();
    await expect(answersOf(page).getByText("Pick one option")).toBeInViewport({ ratio: 1 });
    await page.waitForTimeout(600);
    expect(before - (await topOf(linesOf(stack).first()))).toBeLessThanOrEqual(16);
    await close.tap();
    const send = bar.getByRole("button", { name: "Send to 8: Close" });
    await expect(send).toBeInViewport({ ratio: 1 });
    await send.tap();
    await expect(linesOf(stack)).toHaveCount(1);
    await expect(receipt(page, "Close 8 pull requests")).toBeVisible();
    await expectFreeReceipt(page);
    await page.locator("output").getByRole("button", { name: "Undo" }).tap();
    await expect(linesOf(stack)).toHaveCount(9);
    await expect(linesOf(stack, true)).toHaveCount(8);

    // Back from its last thing, the stack starts at that line. Also when it was on its way out.
    await expect(page.getByRole("article")).toHaveCount(1);
    await expect(linesOf(stack).last()).not.toBeInViewport();
    const last = card(page, "PR stalled: acme/shop#9");
    for (const isGone of [false, true]) {
      await stack.getByRole("button", { name: /^shop#9/ }).tap();
      await expect(last).toBeVisible();
      if (isGone) await expect(stack).toHaveCount(0);
      await page.goBack();
      await expect(last).toHaveCount(0);
      await expect(linesOf(stack).last()).toBeInViewport({ ratio: 1 });
    }
  });

  test("many answers of a stack stand under its lines, and Pick one brings them into view", async ({
    page,
    api,
  }) => {
    await setFlag(api, "true");
    const options = Array.from({ length: 7 }, (_, index) => `Send them to the warehouse ${index}`);
    const watch = await pullRequestWatch(api, options);
    await watch.ask(1, 2, 3, 4, 5);
    await page.goto("/inbox");
    const last = answersOf(page).getByRole("radio", { name: options.at(-1) });
    await expect(linesOf(stalledCard(page)).last()).toBeInViewport({ ratio: 1 });
    await expect(last).not.toBeInViewport();
    await phoneBar(page).getByRole("button", { name: "Pick one" }).tap();
    await expect(last).toBeInViewport({ ratio: 1 });
  });

  test("on a phone, the button Select and the bar at the bottom take many things", async ({
    page,
    api,
    seed,
    swarm,
  }) => {
    await setFlag(api, "true");
    const sessions = await sessionRunner(api, swarm, seed!.user.id);
    for (let n = 1; n <= 3; n += 1)
      await sessions.answeredOverMcp(`Count the shelf ${n}`, `It has ${n} books.`, false);
    await sessions.finished("Write the plan");
    await askApproval(api, "Merge the cart");
    await page.goto("/inbox");
    const list = theList(page);
    const rows = list.getByRole("treeitem");
    const [top, acts] = [selectBar(page).first(), selectBar(page).last()];
    await page.getByRole("button", { name: "1 of 3, open the list" }).tap();
    await list.getByRole("button", { name: "Select", exact: true }).tap();
    await expect(top).toContainText("0 selected");
    await rows.filter({ hasText: "Write the plan" }).tap();
    await expect(top).toContainText("1 selected");
    await acts.getByRole("button", { name: "Cancel" }).tap();
    await expect(selectBar(page)).toHaveCount(0);
    await list.getByRole("button", { name: "Select", exact: true }).tap();
    await top.getByRole("button", { name: "Select all" }).tap();
    await expect(top).toContainText("5 selected");
    await expectBigControls(page, acts);
    await acts.getByRole("button", { name: "Done 4" }).tap();
    await expect(rows).toHaveCount(1);
    // Undo stands over the list.
    await receipt(page, "Done 4 things").getByRole("button", { name: "Undo" }).tap();
    await expect(top).toContainText("5 selected");
    await acts.getByRole("button", { name: "Later" }).tap();
    const times = page.getByRole("dialog", { name: "Later: 5 things" });
    await times.getByRole("button", { name: /^Tomorrow/ }).tap();
    await expect(page.getByRole("heading", { name: "Nothing needs you" })).toBeVisible();
    await expect(receipt(page, "Later, back tomorrow at 09:00 5 things")).toBeVisible();
    await sessions.close();
  });

  test("a swipe and a hold on the rows of the list do what the buttons do", async ({
    page,
    api,
    seed,
    swarm,
  }) => {
    await setFlag(api, "true");
    const { id: userId } = seed!.user;
    const sessions = await sessionRunner(api, swarm, userId);
    for (let n = 1; n <= 3; n += 1)
      await sessions.answeredOverMcp(`Count the shelf ${n}`, `It has ${n} books.`, false);
    await sessions.finished("Write the letter");
    await sessions.finished("Write the plan");
    await askApproval(api, "Merge the cart");
    await putInLater(swarm, userId, await sessions.finished("Write the report"));
    await page.goto("/inbox");
    const list = theList(page);
    const row = (name: string) => list.getByRole("treeitem", { name });
    const undo = (text: string) => receipt(page, text).getByRole("button", { name: "Undo" });
    await page.getByRole("button", { name: "1 of 4, open the list" }).tap();
    await expect(row("Write the plan")).toBeVisible();
    // The sheet is up: it does not hear a finger before.
    await expect.poll(() => topOf(list)).toBeLessThan(100);

    // A short way does nothing. Left is Done, and Undo is over the list.
    await swipe(page, row("Write the plan"), -60);
    await expect(row("Write the plan")).toBeVisible();
    await swipe(page, row("Write the plan"), -140, () =>
      expect(row("Write the plan")).toContainText("Done"),
    );
    await expect(row("Write the plan")).toHaveCount(0);
    await undo("Done Write the plan").tap();
    await expect(row("Write the plan")).toBeVisible();

    // A stack goes with all its things, and says how many.
    const stack = row("Answers for your other tools");
    await swipe(page, stack, -140, async () => {
      // Its words fit in the 80 px where it counts.
      const words = (await stack.getByText("Done 3", { exact: true }).boundingBox())!;
      const { x, width } = (await stack.boundingBox())!;
      expect(words.x).toBeGreaterThanOrEqual(x + width - 80);
    });
    await expect(stack).toHaveCount(0);
    await undo("Done 3 answers").tap();
    await expect(stack).toBeVisible();

    // A question stays, and the check opens.
    const cart = row("Merge the cart");
    await swipe(page, cart, -140, () => expect(cart).toContainText("Discard"));
    const check = page.getByRole("alertdialog", { name: "Discard this question?" });
    await expect(check).toContainText("Merge the cart");
    await check.getByRole("button", { name: "Keep" }).tap();
    await expect(check).toHaveCount(0);
    await expect(cart).toBeVisible();

    // Right is Later.
    await swipe(page, row("Write the letter"), 140);
    const times = page.getByRole("dialog", { name: "Later: Write the letter" });
    await times.getByRole("button", { name: /^Tomorrow/ }).tap();
    await expect(times).toHaveCount(0);
    await expect(row("Write the letter")).toHaveCount(0);
    await undo("Later, back tomorrow at 09:00 Write the letter").tap();
    await expect(row("Write the letter")).toBeVisible();

    // In Later, both sides go back to the inbox.
    await list.getByRole("tab", { name: "Later 1" }).tap();
    const report = row("Write the report");
    await swipe(page, report, -140, () => expect(report).toContainText("Bring back"));
    await expect(list.getByText("Nothing is in Later.")).toBeVisible();
    await list.getByRole("tab", { name: "Inbox 5" }).tap();

    // A hold selects, and then a tap does, and a swipe does nothing.
    const [top, acts] = [selectBar(page).first(), selectBar(page).last()];
    const isHeld = () => expect(top).toContainText("1 selected");
    await hold(page, report, isHeld);
    await row("Write the plan").tap();
    await expect(top).toContainText("2 selected");
    await swipe(page, row("Write the letter"), -140);
    await expect(row("Write the letter")).toBeVisible();
    await expect(undo("Done")).toHaveCount(0);
    await acts.getByRole("button", { name: "Cancel" }).tap();
    await expect(selectBar(page)).toHaveCount(0);

    // The acts come up under a finger on the lowest row, and hear nothing of it.
    await stack.getByRole("button", { name: "Show the things of" }).tap();
    await page.setViewportSize({ width: 390, height: 460 });
    const lowest = row("Count the shelf 1");
    const toTheEnd = () => lowest.evaluate((row) => row.scrollIntoView({ block: "end" }));
    await toTheEnd();
    // The line about the report stands over the lowest row for 5 s.
    await expect(receipt(page, "Back in the inbox")).toHaveCount(0, NEXT_POLL);
    // A swipe that asks first leaves the list where it is, also when the keys were at another row.
    const scrolled = () =>
      page.locator("[data-slot=tabs-content]").evaluate((rows) => rows.scrollTop);
    const end = await scrolled();
    await cart.scrollIntoViewIfNeeded();
    await hold(page, cart, isHeld);
    await acts.getByRole("button", { name: "Cancel" }).tap();
    await expect(selectBar(page)).toHaveCount(0);
    await toTheEnd();
    expect(await scrolled()).toBe(end);
    await swipe(page, lowest, 140);
    await expect(page.getByRole("dialog", { name: /^Later: / })).toBeVisible();
    expect(await scrolled()).toBe(end);
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog", { name: /^Later: / })).toHaveCount(0);

    await hold(page, lowest, isHeld);
    await expect(lowest).toBeInViewport({ ratio: 1 });
    await acts.getByRole("button", { name: "Cancel" }).tap();
    await expect(selectBar(page)).toHaveCount(0);
    await expect(lowest).toBeVisible();
    await expect(receipt(page, "Count the shelf")).toHaveCount(0);

    // The acts push the line with Undo up, and it does not cover the held row either.
    const plan = row("Write the plan");
    await plan.scrollIntoViewIfNeeded();
    await swipe(page, plan, -140);
    const line = receipt(page, "Done Write the plan");
    await expect(line).toBeVisible();
    await toTheEnd();
    const held = row("Count the shelf 3");
    await hold(page, held, isHeld);
    await expect
      .poll(async () => {
        const { y, height } = (await held.boundingBox())!;
        return y + height - (await topOf(line));
      })
      .toBeLessThanOrEqual(0);
    await acts.getByRole("button", { name: "Cancel" }).tap();
    await expect(selectBar(page)).toHaveCount(0);
    await page.setViewportSize({ width: 390, height: 664 });

    await page.goBack();
    await expect(list).toHaveCount(0);
    await expect(card(page, "Merge the cart")).toBeVisible();
    await sessions.close();
  });

  test("on a phone, Mute is behind a button, and Back goes from a muted question to its row", async ({
    page,
    api,
    seed,
    swarm,
  }) => {
    await setFlag(api, "true");
    const sessions = await sessionRunner(api, swarm, seed!.user.id);
    await sessions.finished("Write the plan");
    const watch = await pullRequestWatch(api);
    await watch.ask(1, 2, 3);
    await page.goto("/inbox");
    const list = theList(page);
    const line = list.getByRole("treeitem", { name: "Muted (3)" });
    const second = card(page, "PR stalled: acme/shop#2");
    await expect(stalledCard(page)).toBeVisible();
    await expectBigControls(page);
    await stalledCard(page).getByRole("button", { name: "More", exact: true }).tap();
    const entry = page.getByRole("menuitem", { name: `Mute ${watch.name}` });
    // The menu and the dialog grow while they open.
    await expect.poll(async () => (await boxOf(entry)).height).toBeGreaterThanOrEqual(44);
    await entry.tap();
    const check = page.getByRole("alertdialog", { name: `Mute ${watch.name}?` });
    await expect(check).toContainText("one line at the end of your list");
    await expect(() => expectBigControls(page, check)).toPass();
    await check.getByRole("button", { name: "Mute" }).tap();
    await expect(card(page, "Write the plan")).toBeVisible();
    await expectFreeReceipt(page);

    await page.getByRole("button", { name: "1 of 1, open the list" }).tap();
    await expect(line).toBeVisible();
    await expectBigControls(page, list);
    // Its questions open under the edge of a small screen: the list scrolls to them.
    await page.setViewportSize({ width: 360, height: 480 });
    await line.tap();
    await expect(list.getByRole("treeitem", { name: "PR stalled: acme/shop#3" })).toBeInViewport({
      ratio: 1,
    });
    await list.getByRole("treeitem", { name: "PR stalled: acme/shop#2" }).tap();
    await expect(second).toBeVisible();
    await expect(phoneBar(page).getByRole("button", { name: "Back to 1" })).toBeVisible();
    await page.goBack();
    await expect(line).toHaveAttribute("aria-expanded", "true");
    await line.getByRole("button", { name: "Unmute" }).tap();
    await expect(line).toHaveCount(0);
    await expect(list.getByRole("tab", { name: "Inbox 2" })).toBeVisible();
    await page.goBack();
    await expect(list).toHaveCount(0);
    await expect(card(page, "Write the plan")).toBeVisible();
    await sessions.close();
  });

  test("Back from a thing of a stack goes to the stack, and stays in the inbox", async ({
    page,
    api,
    seed,
    swarm,
  }) => {
    await setFlag(api, "true");
    const watch = await pullRequestWatch(api);
    await watch.ask(1, 2, 3);
    const sessions = await sessionRunner(api, swarm, seed!.user.id);
    await putInLater(swarm, seed!.user.id, await sessions.finished("Plan the sale"));
    await page.goto("/approval-requests");
    await page.goto("/inbox");
    const stack = stalledCard(page);
    const second = card(page, "PR stalled: acme/shop#2");
    const openSecond = () => stack.getByRole("button", { name: /^shop#2/ }).tap();
    await linesOf(stack).first().tap();
    await openSecond();
    await expect(second).toBeVisible();
    await page.goBack();
    await expect(stack).toBeVisible();
    await expect(second).toHaveCount(0);
    await expect(page).not.toHaveURL(/filter=/);
    await expect(linesOf(stack, true)).toHaveCount(2);

    // The same from the list. An old thing over it goes back to its row in the list first.
    const list = theList(page);
    await page.getByRole("button", { name: "1 of 1, open the list" }).tap();
    const unfold = list.getByRole("button", { name: "Show the things of PR stalled" });
    await expect(unfold).toBeVisible();
    await expectBigControls(page, list);
    await unfold.tap();
    await list.getByRole("treeitem", { name: /^PR stalled: acme\/shop#2\./ }).tap();
    await expect(second).toBeVisible();
    await page.getByRole("button", { name: "2 of 3, open the list" }).tap();
    const filter = list.getByRole("group", { name: "Filter" });
    await expect(filter).toBeVisible();
    await list.getByRole("tab", { name: "Later 1" }).tap();
    // It works only on what waits.
    await expect(filter).toHaveCount(0);
    await list.getByRole("treeitem", { name: "Plan the sale" }).tap();
    await expect(card(page, "Plan the sale")).toBeVisible();
    await expect(second).toHaveCount(0);
    await page.reload();
    await expect(card(page, "Plan the sale")).toBeVisible();
    await page.goBack();
    await expect(list.getByRole("treeitem", { name: "Plan the sale" })).toBeVisible();
    await page.goBack();
    await expect(list).toHaveCount(0);
    await expect(second).toBeVisible();
    await page.goBack();
    await expect(stack).toBeVisible();
    await expect(second).toHaveCount(0);
    await expect(page).not.toHaveURL(/filter=|view=/);

    // The arrow and the pill in the list go the same way: nothing is left of it.
    await openSecond();
    await expect(page).toHaveURL(/filter=/);
    await phoneBar(page).getByRole("button", { name: "Back to PR stalled 3" }).tap();
    await expect(stack).toBeVisible();
    await expect(page).not.toHaveURL(/filter=/);
    await expect(second).toHaveCount(0);
    await openSecond();
    await expect(page).toHaveURL(/filter=/);
    await page.getByRole("button", { name: "2 of 3, open the list" }).tap();
    await list.getByRole("button", { name: "Back to PR stalled 3" }).tap();
    await expect(list).toHaveCount(0);
    await expect(stack).toBeVisible();
    await expect(page).not.toHaveURL(/filter=/);

    // A tap beside the open filter closes only the filter, and Back keeps the picked one after a reload.
    await page.getByRole("button", { name: "1 of 1, open the list" }).tap();
    await filter.getByRole("button", { name: "All 1" }).tap();
    const waiting = filter.getByRole("button", { name: "Waiting on you 1" });
    await expect(waiting).toBeVisible();
    const row = await boxOf(list.getByRole("treeitem"));
    await page.touchscreen.tap(row.x + row.width - 90, row.y + row.height / 2);
    await expect(waiting).toHaveCount(0);
    await expect(list).toBeVisible();
    await filter.getByRole("button", { name: "All 1" }).tap();
    await waiting.tap();
    await list.getByRole("treeitem").tap();
    await expect(page).toHaveURL(/filter=blocking/);
    await openSecond();
    await expect(second).toBeVisible();
    await page.reload();
    await expect(second).toBeVisible();
    await page.goBack();
    await expect(
      page.getByRole("button", { name: "1 of 1, Waiting on you, open the list" }),
    ).toBeVisible();
    await expect(stack).toBeVisible();
    await page.goBack();
    await expect(page).toHaveURL(/\/approval-requests/);
    await sessions.close();
  });
});

test("a session, a page and the details open next to the item, and the item keeps its place", async ({
  page,
  context,
  baseURL,
  api,
  seed,
  swarm,
  clean,
}) => {
  await setFlag(api, "true");
  const sessions = await sessionRunner(api, swarm, seed!.user.id);
  const title = `Write the overview ${Date.now()}`;
  const file = "/file/~/acme/main/overview.md";
  const id = await sessions.answered(
    title,
    `The page: ${baseURL}/pages/${seed!.pages.public.id}. The file: ${baseURL}${file}`,
  );
  const reads: string[] = [];
  page.on("request", (request) => {
    if (request.method() !== "PATCH" && request.method() !== "PUT") return;
    if (new URL(request.url()).pathname.startsWith("/api/inbox-state")) reads.push(request.url());
  });
  // So wide that the panel does not make the item narrow.
  await page.setViewportSize({ width: 1680, height: 900 });
  await page.goto("/inbox");
  const item = card(page, title);
  const panel = sidePanel(page);
  await expect(item.getByRole("list", { name: "Related" })).toBeVisible();
  await page.waitForTimeout(400);
  const place = await topOf(item);
  await expect(panel).toHaveCount(0);

  // The details: the panel says what is around the item. That is not reading its session.
  await page.keyboard.press("d");
  await expect(panel.getByRole("tab", { name: "Details" })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await expect(panel.getByRole("region", { name: "Session" }).getByText(title)).toBeVisible();
  await expect(panel.getByRole("region", { name: "Related" }).getByRole("link")).toHaveCount(2);
  expect(reads).toEqual([]);

  // The session. It is read now, once.
  await item.getByRole("link", { name: "Open session" }).click();
  await expect(panel.getByRole("tab", { name: title })).toBeFocused();
  await expect(panel.getByText("The page:")).toBeVisible();
  await expect.poll(() => reads.length).toBe(1);
  await expect(page).toHaveURL(new RegExp(`\\?item=task%3A${id}&tab=${id}$`));

  // Wider and narrower with the keyboard, and open: the item stays where it is.
  const edge = panel.getByRole("separator", { name: "Resize the side panel" });
  await edge.press("ArrowLeft");
  await expect(edge).toHaveAttribute("aria-valuenow", "432");
  await page.waitForTimeout(400);
  expect(await topOf(item)).toBeCloseTo(place, 0);

  // Escape closes it, and the focus is on the link again.
  await page.keyboard.press("Escape");
  await expect(panel).toHaveCount(0);
  await expect(item.getByRole("link", { name: "Open session" })).toBeFocused();
  await expect(page).toHaveURL(new RegExp(`\\?item=task%3A${id}$`));
  expect(await topOf(item)).toBeCloseTo(place, 0);

  // A page has a tab, and its text is there. Another click keeps the link.
  const related = item.getByRole("list", { name: "Related" });
  await related.getByRole("link", { name: "e2e public page" }).click();
  await expect(panel.getByRole("tab", { name: "e2e public page" })).toBeFocused();
  await expect(
    panel.frameLocator("iframe").getByRole("heading", { name: "e2e public page" }),
  ).toBeVisible();
  const [other] = await Promise.all([
    context.waitForEvent("page"),
    related.getByRole("link", { name: "e2e public page" }).click({ modifiers: ["ControlOrMeta"] }),
  ]);
  // Not toHaveURL: Chromium can leave out the commit of a tab from a Ctrl+click, and toHaveURL then
  // waits for it until it times out. https://github.com/microsoft/playwright/issues/42142
  await other.waitForURL(new RegExp(`/pages/${seed!.pages.public.id}`), { waitUntil: "commit" });
  await other.close();

  // The panel keeps its width and its tabs after a reload.
  await page.reload();
  await expect(panel.getByRole("tab", { name: "e2e public page" })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await expect(edge).toHaveAttribute("aria-valuenow", "432");
  await expect(card(page, title)).toBeVisible();
  await clean.assertClean();

  // Without agent-fs a file has no tab: its link opens it.
  await related.getByRole("link", { name: "overview.md" }).click();
  await expect(page).toHaveURL(new RegExp(file));
  await page.goBack();
  await expect(panel.getByRole("tab", { name: "e2e public page" })).toBeVisible();
  await sessions.close();
});

test("a file opens in the panel and large, and each tab closes on its own", async ({
  page,
  baseURL,
  api,
  seed,
  swarm,
}) => {
  await setFlag(api, "true");
  await fakeAgentFs(page, swarm, { "/plan.md": "# The plan\n\nThree steps." });
  const sessions = await sessionRunner(api, swarm, seed!.user.id);
  const title = `Write the plan ${Date.now()}`;
  const file = `${baseURL}/file/~/acme/main/plan.md`;
  const id = await sessions.answered(
    title,
    `The file: [plan.md](${file}). The page: ${baseURL}/pages/${seed!.pages.public.id}`,
  );
  await page.goto(`/inbox?item=task:${id}`);
  const item = card(page, title);
  const panel = sidePanel(page);
  const tabs = panel.getByRole("tab");
  const shown = panel.getByRole("tab", { selected: true });

  // The button in the head opens and closes the panel.
  const details = page.getByRole("button", { name: "Details", exact: true });
  await details.click();
  await expect(shown).toHaveText("Details");
  await details.click();
  await expect(panel).toHaveCount(0);

  // A link in the text of the item, and the same file in the line of things: one tab.
  // The pointer leaves at once, so the preview of the link never opens.
  const preview = page.locator('[data-slot="hover-card-content"]');
  await item.getByRole("paragraph").getByRole("link", { name: "plan.md" }).click();
  await page.mouse.move(0, 0);
  await expect(panel.getByRole("heading", { name: "The plan" })).toBeVisible();
  await page.waitForTimeout(600);
  await expect(preview).toHaveCount(0);
  await item.getByRole("list", { name: "Related" }).getByRole("link", { name: "plan.md" }).click();
  await expect(tabs).toHaveText(["Details", "plan.md"]);

  // Large, with the same content. Escape closes the window and not the panel.
  await panel.getByRole("button", { name: "Open large" }).click();
  const large = page.getByRole("dialog", { name: "plan.md" });
  await expect(large.getByRole("heading", { name: "The plan" })).toBeVisible();
  // An open preview of the link goes a moment later, and Escape would close that first.
  await expect(preview).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(large).toHaveCount(0);
  await expect(shown).toHaveText("plan.md");

  // A thing in the timeline and in the details, and a link in a session, open next to the others.
  const line = page.getByRole("list", { name: "Timeline" });
  await line.getByRole("link", { name: "This session" }).click();
  await expect(shown).toHaveText(title);
  await tabs.filter({ hasText: "Details" }).click();
  await panel.getByRole("region", { name: "Session" }).getByRole("link").click();
  await expect(shown).toHaveText(title);
  await expect(panel.getByRole("link", { name: "Open in Sessions" })).toHaveAttribute(
    "href",
    `/sessions/${id}`,
  );
  await panel.getByRole("tabpanel").getByRole("link", { name: "e2e public page" }).click();
  await expect(tabs).toHaveText(["Details", "plan.md", title, "e2e public page"]);

  // The arrow keys go from tab to tab, and Delete closes one.
  await expect(tabs.nth(3)).toBeFocused();
  await page.keyboard.press("ArrowRight");
  await expect(tabs.nth(0)).toBeFocused();
  await page.keyboard.press("ArrowLeft");
  await expect(tabs.nth(3)).toBeFocused();
  await page.keyboard.press("Delete");
  await expect(tabs).toHaveText(["Details", "plan.md", title]);
  await expect(shown).toHaveText(title);
  await expect(shown).toBeFocused();

  // A middle click closes another tab. The text in progress keeps the focus.
  await page.keyboard.press("Escape");
  await item.getByRole("link", { name: "Reply" }).click();
  const field = await followUp(panel, "Make it");
  const body = page.locator("body");
  await body.evaluate((element) => {
    element.addEventListener("paste", () => element.setAttribute("data-pasted", ""), true);
  });
  await tabs.filter({ hasText: "plan.md" }).click({ button: "middle" });
  await expect(tabs).toHaveText(["Details", title]);
  await field.pressSequentially(" short");
  await expect(field).toHaveText("Make it short");
  // On Linux, a middle click also pastes where the focus is.
  await expect(body).not.toHaveAttribute("data-pasted");

  // The details come back with their button.
  await panel.getByRole("button", { name: "Close Details" }).click();
  await expect(tabs).toHaveText([title]);
  await details.click();
  await expect(panel).toHaveCount(0);
  await details.click();
  await expect(shown).toHaveText("Details");

  // The last tab closes the panel, and so does the button.
  await panel.getByRole("button", { name: `Close ${title}` }).click();
  await panel.getByRole("button", { name: "Close Details" }).click();
  await expect(panel).toHaveCount(0);
  await details.click();
  await panel.getByRole("button", { name: "Close the panel" }).click();
  await expect(panel).toHaveCount(0);
  await expect(details).toBeFocused();
  await sessions.close();
});

test("with the panel open, the keyboard goes through the page, and each control is in view", async ({
  page,
  baseURL,
  api,
  seed,
  swarm,
}) => {
  await setFlag(api, "true");
  await page.setViewportSize({ width: 1280, height: 460 });
  const sessions = await sessionRunner(api, swarm, seed!.user.id);
  const ask = `Make the list ${Date.now()}`;
  const thread = "<thread_context>\nSam: The shop opens on Tuesday\n</thread_context>";
  const id = await sessions.answered(
    `${thread}\n\n${ask}`,
    `${"One more line of the result.\n\n".repeat(12)}${baseURL}/pages/${seed!.pages.public.id}`,
  );
  // A session that starts with a thread has the message of the person as its name.
  await page.goto(`/inbox?item=task:${id}&tab=details`);
  await expect(card(page, ask)).toBeFocused();
  const panel = sidePanel(page);
  await expect(panel.getByRole("region", { name: "Session" }).getByRole("link")).toContainText(ask);

  const walk = async (last: Locator) => {
    await expect(last).toBeVisible();
    for (let stop = 0; stop < 40; stop += 1) {
      await page.keyboard.press("Tab");
      // Longer than a move of the page.
      await page.waitForTimeout(400);
      // The strip cuts a pixel of a tab.
      await expect(page.locator(":focus")).toBeInViewport({ ratio: 0.95 });
      if (await last.evaluate((control) => control === document.activeElement)) return;
    }
    throw new Error("The keyboard does not reach the end of the panel");
  };
  await walk(panel.getByRole("region", { name: "Related" }).getByRole("link"));
  await page.goto(`/inbox?item=task:${id}&tab=${id}`);
  await expect(panel.getByRole("tab", { name: ask })).toBeVisible();
  await expect(panel.getByRole("heading", { name: ask })).toBeVisible();
  await panel.getByRole("separator").focus();
  await walk(panel.getByRole("textbox", { name: "Follow up" }));
  await sessions.close();
});

test("a change goes to the session, its item goes to Working, and the next one opens", async ({
  page,
  api,
  seed,
  swarm,
  clean,
}) => {
  await setFlag(api, "true");
  const sessions = await sessionRunner(api, swarm, seed!.user.id);
  const suffix = Date.now();
  const [first, second] = [`Write the letter ${suffix}`, `Write the invoice ${suffix}`];
  await sessions.finished(first);
  await sessions.finished(second);
  await page.goto("/inbox");
  const open = page.getByRole("article");
  await expect(open).toHaveCount(1);
  const title = (await open.getAttribute("aria-label")) as string;
  const next = title === first ? second : first;

  // The keys of the inbox are letters here.
  await page.keyboard.press("r");
  const change = "Add a joke, and keep the end";
  const field = await followUp(sidePanel(page), change);
  await expect(field).toHaveText(change);
  await expect(card(page, title)).toBeVisible();
  const created = page.waitForResponse(
    (response) => response.request().method() === "POST" && /\/api\/tasks$/.test(response.url()),
  );
  await page.keyboard.press("Enter");
  const { id } = await (await created).json();
  await expect(receipt(page, "Sent. It is in Working now")).toBeVisible();
  await expect(card(page, next)).toBeFocused();
  await expect(card(page, title)).toHaveCount(0);
  // The panel stays open, for the new item.
  await expect(
    sidePanel(page).getByRole("region", { name: "Session" }).getByText(next),
  ).toBeVisible();
  await page.getByRole("button", { name: "1 of 1" }).click();
  const queue = theList(page);
  await queue.getByRole("tab", { name: /^Working/ }).click();
  await expect(queue.getByText(title)).toBeVisible();
  await clean.assertClean();
  await api.post(`/api/tasks/${id}/cancel`, { reason: "end of the test" });
  await sessions.close();
});

test("the keys stay with the panel or with the inbox, and a change with its item", async ({
  page,
  api,
  seed,
  swarm,
}) => {
  await setFlag(api, "true");
  const sessions = await sessionRunner(api, swarm, seed!.user.id);
  const suffix = Date.now();
  const [first, second] = [`Write the letter ${suffix}`, `Write the invoice ${suffix}`];
  await sessions.finished(first);
  await sessions.finished(second);
  await page.goto("/inbox");
  const open = page.getByRole("article");
  await expect(open).toHaveCount(1);
  const title = (await open.getAttribute("aria-label")) as string;
  const next = title === first ? second : first;
  const panel = sidePanel(page);
  const isOpen = async (name: string) => {
    await expect(card(page, name)).toBeVisible();
    await expect(open).toHaveCount(1);
  };
  const session = (name: string) => panel.getByRole("tab", { name, selected: true });

  // The session of each item is open.
  await page.keyboard.press("o");
  await expect(session(title)).toBeFocused();
  await page.keyboard.press("j");
  await isOpen(next);
  await page.keyboard.press("o");
  await expect(session(next)).toBeFocused();
  await page.keyboard.press("k");
  await isOpen(title);

  // After a press in the panel, the arrow keys scroll there.
  await panel.getByText(`The result of ${title}`).click();
  await page.keyboard.press("ArrowDown");
  await page.waitForTimeout(400);
  await isOpen(title);
  await card(page, title).getByRole("heading", { name: title }).click();
  await page.keyboard.press("ArrowDown");
  await isOpen(next);
  await page.keyboard.press("ArrowUp");
  await isOpen(title);

  // The next item does not take the focus into its composer, and this one does not later.
  await page.keyboard.press("r");
  await followUp(panel, "Make it short");
  await page.getByRole("button", { name: /^Next: / }).click();
  await isOpen(next);
  await expect(session(next)).toBeVisible();
  await expect(panel.getByRole("textbox", { name: "Follow up" })).toBeVisible();
  await page.keyboard.press("k");
  await isOpen(title);
  const field = panel.getByRole("textbox", { name: "Follow up" });
  await expect(field).toHaveText("Make it short");
  await page.keyboard.press("j");
  await isOpen(next);
  await page.keyboard.press("k");
  await isOpen(title);

  // It does not go out at first. Retry counts as sent.
  await page.keyboard.press("r");
  await expect(field).toBeFocused();
  let failed = false;
  await page.route("**/api/tasks", (route) => {
    if (failed || route.request().method() !== "POST") return route.fallback();
    failed = true;
    return route.abort();
  });
  await page.keyboard.press("Enter");
  await expect(panel.getByText("Not sent")).toBeVisible();
  await isOpen(title);
  const created = page.waitForResponse(
    (response) => response.request().method() === "POST" && /\/api\/tasks$/.test(response.url()),
  );
  await panel.getByRole("button", { name: "Retry" }).click();
  const { id } = await (await created).json();
  await expect(receipt(page, "Sent. It is in Working now")).toBeVisible();
  await isOpen(next);
  await api.post(`/api/tasks/${id}/cancel`, { reason: "end of the test" });
  await sessions.close();
});

test("an item that leaves does not take the text away that the person writes", async ({
  page,
  api,
  seed,
  swarm,
}) => {
  await setFlag(api, "true");
  const sessions = await sessionRunner(api, swarm, seed!.user.id);
  const suffix = Date.now();
  const title = `Write the letter ${suffix}`;
  const id = await sessions.finished(title);
  await withoutChannel(page);
  await page.goto(`/inbox?item=task:${id}`);
  await expect(card(page, title)).toBeFocused();
  await page.keyboard.press("r");
  const field = await followUp(sidePanel(page), "Make it");
  await callAs(swarm, { "X-Swarm-User-Id": seed!.user.id }, "PATCH", "/api/inbox-state/bulk", {
    userId: seed!.user.id,
    items: [{ itemType: "to_read", itemId: id, status: "done" }],
  });
  // The first answer of the list can be older than that. The second one is without the item.
  const list = (response: Response) => new URL(response.url()).pathname === "/api/inbox";
  await page.waitForResponse(list, NEXT_POLL);
  await page.waitForResponse(list, NEXT_POLL);
  await expect(field).toBeFocused();
  await field.pressSequentially(" short");
  await expect(field).toHaveText("Make it short");
  await expect(card(page, title)).toBeVisible();

  // The person is done with it: now it goes.
  await page.keyboard.press("Escape");
  await expect(sidePanel(page)).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Nothing needs you" })).toBeVisible();
  await sessions.close();
});

test("a link opens its item and its tab, and an item that does not wait has a calm page", async ({
  page,
  api,
  seed,
  swarm,
  clean,
}) => {
  await setFlag(api, "true");
  const sessions = await sessionRunner(api, swarm, seed!.user.id);
  const suffix = Date.now();
  const [first, second] = [`Write the letter ${suffix}`, `Write the invoice ${suffix}`];
  const ids = [await sessions.finished(first), await sessions.finished(second)];
  for (const [index, title] of [first, second].entries()) {
    await page.goto(`/inbox?item=task:${ids[index]}&tab=${ids[index]}`);
    await expect(card(page, title)).toBeVisible();
    await expect(sidePanel(page).getByRole("tab", { name: title })).toBeVisible();
    await expect(sidePanel(page).getByText(`The result of ${title}`)).toBeVisible();
  }

  // Its filter does not have it any more.
  await page.goto(`/inbox?item=task:${ids[0]}&filter=blocking`);
  await expect(card(page, first)).toBeVisible();
  await expect(page.getByRole("button", { name: "All 2" })).toBeVisible();
  await expect(page).not.toHaveURL(/filter=/);

  // This one never was in the inbox: the server answers 404.
  await clean.assertClean();
  await page.goto(`/inbox?item=task:${crypto.randomUUID()}&tab=details`);
  await expect(page.getByText("This does not wait for you")).toBeVisible();
  await expect(page.getByRole("article")).toHaveCount(0);
  await expect(sidePanel(page)).toHaveCount(0);
  await page.getByRole("button", { name: "Show what waits" }).click();
  await expect(page.getByRole("article")).toBeVisible();

  // Without an answer of the server, the page does not say so.
  await page.route(/\/api\/inbox\/items\//, (route) => route.abort());
  await page.goto(`/inbox?item=task:${crypto.randomUUID()}`);
  await expect(page.getByText("The inbox did not load")).toBeVisible(NEXT_POLL);
  await page.unroute(/\/api\/inbox\/items\//);
  await page.getByRole("button", { name: "Try again" }).click();
  await expect(page.getByText("This does not wait for you")).toBeVisible();
  await sessions.close();
});

test("a role that does not see Sessions and Pages gets no tab for them", async ({
  asUser,
  baseURL,
  api,
  seed,
  swarm,
}) => {
  await setFlag(api, "true");
  const sessions = await sessionRunner(api, swarm, seed!.user.id);
  const title = `Write the overview ${Date.now()}`;
  const path = `/pages/${seed!.pages.public.id}`;
  const id = await sessions.answered(title, `The page: ${baseURL}${path}`);
  const page = await (await asUser(seed!.user.id)).open();
  await page.route("**/api/whoami", async (route) => {
    const response = await route.fetch({ maxRetries: 2 });
    const body = await response.json();
    body.grants = { ...body.grants, grantsAll: false, sections: ["home", "approvals"] };
    await route.fulfill({ response, json: body });
  });
  await page.goto(`/inbox?item=task:${id}&tab=${id}`);
  await expect(sidePanel(page).getByRole("tab")).toHaveText(["Details"]);
  // The links are what they were: the text opens a new tab, and "Open session" its own page.
  const [other] = await Promise.all([
    page.context().waitForEvent("page"),
    card(page, title).getByRole("paragraph").getByRole("link").click(),
  ]);
  await expect(other).toHaveURL(new RegExp(path));
  await other.close();
  await expect(sidePanel(page).getByRole("tab")).toHaveText(["Details"]);
  await card(page, title).getByRole("link", { name: "Open session" }).click();
  await expect(page).not.toHaveURL(/\/inbox/);
  await sessions.close();
});

test("on a phone, the session opens over the item and gives the place back", async ({
  page,
  baseURL,
  api,
  seed,
  swarm,
}) => {
  await setFlag(api, "true");
  const sessions = await sessionRunner(api, swarm, seed!.user.id);
  const title = `Write the overview ${Date.now()}`;
  const first = await sessions.answered(title, `${baseURL}/pages/${seed!.pages.public.id}`);
  const second = await sessions.finished("Write the letter");
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/approval-requests");
  await page.goto(`/inbox?item=task:${first}`);
  const item = card(page, title);
  const sheet = page.getByRole("dialog", { name: "Side panel" });
  const answers = phoneBar(page);

  // Back can come before the page shows the step of the open session.
  const openSession = answers.getByRole("link", { name: "Open session" });
  await expect(openSession).toBeVisible();
  await page.evaluate(() => {
    const push = history.pushState.bind(history);
    history.pushState = (...step: Parameters<History["pushState"]>) => {
      history.pushState = push;
      push(...step);
      history.back();
    };
  });
  await openSession.click();
  await expect(page).not.toHaveURL(/tab=/);
  await expect(sheet).toHaveCount(0);

  // Back closes the session and stays in the inbox. The arrow goes the same way: nothing is left of it.
  await openSession.click();
  await expect(sheet.getByRole("tab", { name: title })).toBeVisible();
  await expect(page).toHaveURL(/tab=/);
  await page.goBack();
  await expect(sheet).toHaveCount(0);
  await expect(item).toBeVisible();
  await page.goForward();
  await expect(sheet.getByRole("tab", { name: title })).toBeVisible();
  // One arrow is enough for one thing.
  await expect(sheet.getByRole("button", { name: /^Close/ })).toHaveCount(0);
  await sheet.getByRole("button", { name: "Back to the inbox" }).click();
  await expect(sheet).toHaveCount(0);
  await expect(page).not.toHaveURL(/tab=/);
  await expect(answers.getByRole("link", { name: "Open session" })).toBeFocused();
  await page.goBack();
  await expect(page).toHaveURL(/\/approval-requests/);
  await page.goForward();
  await item.getByRole("link", { name: "Page e2e public page" }).click();
  await expect(
    sheet.frameLocator("iframe").getByRole("heading", { name: "e2e public page" }),
  ).toBeVisible();
  await expectBigControls(page, sheet);
  await sheet.getByRole("button", { name: "Back to the inbox" }).click();
  await expect(sheet).toHaveCount(0);
  await expect(item.getByRole("link", { name: "Page e2e public page" })).toBeFocused();

  // A link in the session opens in the sheet too.
  await answers.getByRole("link", { name: "Open session" }).click();
  const session = sheet.getByRole("tabpanel", { name: "Session" });
  await session.getByRole("link", { name: "e2e public page" }).click();
  await expect(sheet.getByRole("tab", { selected: true })).toHaveText("e2e public page");
  // With more than two tabs, each one closes on its own.
  await expect(sheet.getByRole("button", { name: /^Close/ })).toHaveCount(3);
  await expectBigControls(page, sheet);
  await expect(
    sheet.frameLocator("iframe").getByRole("heading", { name: "e2e public page" }),
  ).toBeVisible();
  await sheet.getByRole("button", { name: "Back to the inbox" }).click();
  await expect(sheet).toHaveCount(0);

  await answers.getByRole("link", { name: "Reply" }).click();
  await followUp(sheet, "Make it short");
  const created = page.waitForResponse(
    (response) => response.request().method() === "POST" && /\/api\/tasks$/.test(response.url()),
  );
  await sheet.getByRole("button", { name: "Follow up" }).click();
  const { id } = await (await created).json();
  await expect(sheet).toHaveCount(0);
  await expect(receipt(page, "Sent. It is in Working now")).toBeVisible();
  // The sheet closes with a step back, and the address still names the next item.
  await expect(card(page, "Write the letter")).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`item=task%3A${second}$`));

  // The question of a session is answered while the session is open, and it asks the next one.
  const ofSession = { sourceTaskId: second };
  const before = await askApproval(api, "Send the letter?", ofSession);
  await expect(card(page, "Send the letter?")).toBeVisible(LIVE);
  await page.getByRole("link", { name: "this session" }).first().click();
  await expect(sheet.getByRole("tab", { name: "Write the letter" })).toBeVisible();
  await answerAs(api, before);
  const now = await askApproval(api, "Send it today?", ofSession);
  await expect(page).toHaveURL(new RegExp(`item=approval%3A${now}`), LIVE);
  await page.goBack();
  await expect(sheet).toHaveCount(0);
  await expect(card(page, "Send it today?")).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`item=approval%3A${now}$`));
  await api.post(`/api/tasks/${id}/cancel`, { reason: "end of the test" });
  await sessions.close();
});
