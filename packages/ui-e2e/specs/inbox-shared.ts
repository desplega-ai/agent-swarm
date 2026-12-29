import type { Locator, Page } from "@playwright/test";
import { expect, test } from "../fixtures";

// What the inbox spec files (inbox*.spec.ts) share. They are split so that the shards stay level.

const FLAG = "AS_FF_NEW_INBOX";
/** Without live updates, the page asks again every 10 s. An answer goes out after 5 s. */
export const NEXT_POLL = { timeout: 20_000 };
/** An event goes out after 1 s, and the page reads at most every 5 s. */
export const LIVE = { timeout: 7_500 };

type Api = {
  get: <T>(path: string) => Promise<T>;
  put: <T>(path: string, body: unknown) => Promise<T>;
  post: <T>(path: string, body: unknown) => Promise<T>;
  delete: <T>(path: string) => Promise<T>;
};

export async function removeConfig(api: Api, keys: string[]) {
  const { configs } = await api.get<{ configs: { id: string; key: string }[] }>(
    "/api/config?scope=global",
  );
  for (const row of configs) if (keys.includes(row.key)) await api.delete(`/api/config/${row.id}`);
}

/** Sets the flag. `null` removes the key. */
export async function setFlag(api: Api, value: "true" | "false" | null) {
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

export async function askApproval(api: Api, title: string, extra: Record<string, unknown> = {}) {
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
export const askWhichName = (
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

export async function answerAs(api: Api, id: string) {
  await api.post(`/api/approval-requests/${id}/respond`, {
    responses: { go: { approved: true } },
  });
}

/** A workflow that asks the same question about each pull request. */
export async function pullRequestWatch(api: Api, options = ["Merge it", "Close"], more = "") {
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
export const stalledCard = (page: Page) =>
  page.getByRole("article", { name: "PR stalled", exact: true });

/** The lines of an open stack that are checked, or the others. */
export const linesOf = (stack: Locator, checked?: boolean) =>
  stack.getByRole("list").getByRole("checkbox", { checked });

export type Swarm = { apiUrl: string; apiKey: string };
type Marks = { itemType: string; itemId: string }[];

/** Calls the API as an agent, or as a person. */
export async function callAs(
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
export async function sessionRunner(api: Api, swarm: Swarm, userId: string) {
  const name = `inbox-${Date.now()}`;
  const { id: agentId } = await api.post<{ id: string }>("/api/agents", { name, isLead: true });
  const agent = { "X-Agent-ID": agentId };
  const claim = (id: string) =>
    expect
      .poll(async () => (await callAs(swarm, agent, "GET", "/api/poll")).trigger?.taskId)
      .toBe(id);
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
    await claim(id);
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
    /** Answers a message. This lead gets it while the seeded lead is away. */
    answer: async (id: string, output: string) => {
      await claim(id);
      await end(id, { status: "completed", output });
    },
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

export const GITLAB = { GITLAB_WEBHOOK_SECRET: "e2e-inbox", GITLAB_DISABLE: "false" };

/** A merge request, and what GitLab tells the swarm about it. */
export async function mergeRequest(api: Api, swarm: Swarm, title: string) {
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
export const mutedFor = async (swarm: Swarm, userId: string) =>
  (await callAs(swarm, { "X-Swarm-User-Id": userId }, "GET", "/api/inbox")).muted as {
    id: string;
    name: string;
  }[];

/** The person mutes a workflow in another tab, or ends that. */
export const setMute = (swarm: Swarm, userId: string, itemId: string, status = "dismissed") =>
  callAs(swarm, { "X-Swarm-User-Id": userId }, "PATCH", "/api/inbox-state", {
    userId,
    itemType: "workflow",
    itemId,
    status,
  });

/** Other specs share this API: mark their sessions Done, so that the inbox starts empty. */
export async function emptyInbox(swarm: Swarm, userId: string) {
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
export const putInLater = (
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
export const expectOnShelf = (swarm: Swarm, userId: string, shelf: string, title: string) =>
  expect
    .poll(async () => {
      const path = `/api/inbox?shelf=${shelf}&limit=200`;
      const { items } = await callAs(swarm, { "X-Swarm-User-Id": userId }, "GET", path);
      return (items as { title: string }[]).map((item) => item.title);
    }, NEXT_POLL)
    .toContain(title);

/** Counts the writes of Done and Later. */
export function countWrites(page: Page) {
  const writes = { count: 0 };
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === "/api/inbox-state/bulk") writes.count += 1;
  });
  return writes;
}

/** Holds the writes of Done and Later until the returned function runs. */
export async function holdWrites(page: Page) {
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
export function countInboxCalls(page: Page) {
  const calls = { count: 0 };
  page.on("request", (request) => {
    if (/^\/api\/inbox(\/|$)/.test(new URL(request.url()).pathname)) calls.count += 1;
  });
  return calls;
}

/** The page then finds out by itself, every 10 s. */
export const withoutChannel = (page: Page) =>
  page.route(/\/api\/realtime\/ticket$/, (route) => route.abort());

export const sidebarEntry = (page: Page) =>
  page
    .locator('[data-sidebar="menu-item"]')
    .filter({ has: page.locator('a[href="/inbox"], a[href^="/inbox?"]') });

/** The inbox in the search, with the search open. */
export async function searchEntry(page: Page) {
  await page.keyboard.press("ControlOrMeta+k");
  const search = page.getByRole("dialog");
  await search.getByRole("combobox").fill("inbox");
  // The search answered: this entry matches the word at any time.
  await expect(search.getByRole("option").first()).toBeVisible();
  return search.getByRole("option", { name: /^Inbox/ });
}

export const card = (page: Page, title: string) => page.getByRole("article", { name: title });

/** A question is open with its answers. They load after it, and before that a key picks none. */
export async function hasAnswers(question: Locator) {
  await expect(question).toBeFocused();
  await expect(question.getByRole("radio").first()).toBeVisible();
}

export const HISTORY = /\/api\/inbox\/history/;

/** Other tests left their things in Done, and some of them have the same names. */
export const withEmptyDone = (page: Page) =>
  page.route(HISTORY, (route) =>
    route.fulfill({ json: { items: [], nextCursor: null, truncated: false } }),
  );

/** From the empty page, when the last item is gone: that one has a Done button too. */
export async function openDone(page: Page) {
  await expect(page.getByRole("article")).toHaveCount(0);
  await page.getByRole("button", { name: "Done", exact: true }).click();
}

/** The step under a thing that left: how it ended, and when. */
export const ending = (page: Page, text: string) =>
  page
    .getByRole("list", { name: "Timeline" })
    .getByText(new RegExp(`^${text}, (just now|\\dm ago)$`));

/** The list behind the counter. */
export const theList = (page: Page) => page.getByRole("dialog", { name: "What waits for you" });

/** The bar of a phone: the counter, the receipt and the steps, and under them the buttons of the card. */
export const phoneBar = (page: Page) => page.getByRole("region", { name: "Actions" });

/** What a person picks from: in the card, also on a phone. */
export const answersOf = (page: Page) => page.getByRole("region", { name: "Your answer" });

/** Holds the story of an item back until `send`. */
export async function holdStory(page: Page) {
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
export const checkboxOf = (part: Locator) => part.locator("[data-slot=checkbox]").first();

/** The bar of the list while something is selected. */
export const selectBar = (page: Page) => theList(page).getByRole("group", { name: "Selection" });

export const topOf = async (item: Locator) => (await item.boundingBox())?.y ?? 0;
export const boxOf = async (part: Locator) => (await part.boundingBox())!;

/** The line that says what happened, and then to which thing. */
export const receipt = (page: Page, text: string) => page.locator("output", { hasText: text });

/** The lines at the bottom cover no answer. */
export async function expectFreeAnswers(page: Page) {
  await expect(async () => {
    const lines = await boxOf(page.locator("output"));
    const answers = await boxOf(answersOf(page));
    const isOver = lines.y + lines.height <= answers.y;
    expect(isOver || lines.y >= answers.y + answers.height).toBe(true);
  }).toPass({ timeout: 3_000 });
}

/** On a phone, the receipt has a place of its own: under the card, and next to the other buttons. */
export async function expectFreeReceipt(page: Page) {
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

export const sidePanel = (page: Page) => page.getByRole("complementary", { name: "Side panel" });

/** The composer of an open session tab. */
export async function panelComposer(panel: Locator) {
  const field = panel.getByRole("textbox", { name: "Follow up" });
  // The editor replaced the plain field that stands in while it loads.
  await expect(field).toHaveAttribute("contenteditable", "true");
  return field;
}

/** The box for a message on a card. */
export const messageBox = (item: Locator) => item.getByRole("textbox", { name: "Your message" });

/** `fill("")` presses Delete before the editor knows of the selection, and the text can stay. */
export async function clearBox(box: Locator) {
  await box.press("ControlOrMeta+a");
  await box.press("Delete");
}

/** The quotes in that box. */
export const quotesOf = (item: Locator) =>
  item.getByRole("group", { name: "Cited excerpts" }).locator("blockquote");

/** The button at a selected text. */
export const citeButton = (page: Page) => page.getByRole("button", { name: "Cite", exact: true });

/** The messages that people sent into a session after its first task. */
export const messagesOf = async (api: Api, root: string) =>
  (
    await api.get<{ chain: { id: string; task: string; parentTaskId?: string }[] }>(
      `/api/sessions/${root}`,
    )
  ).chain.filter(({ id }) => id !== root);

/** Writes a follow-up in it. */
export async function followUp(panel: Locator, text: string) {
  const field = await panelComposer(panel);
  await expect(field).toBeFocused();
  await field.pressSequentially(text);
  return field;
}

/** Answers for an agent-fs server with one drive. This browser has no key for it yet. */
export async function fakeAgentFs(page: Page, swarm: Swarm, files: Record<string, string>) {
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
export async function expectBigControls(page: Page, root = page.locator("main")) {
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

/** Until the end of the test, the messages go to the lead of the test. */
export const sendSeededLeadAway = (swarm: Swarm, lead: string) =>
  callAs(swarm, { "X-Agent-ID": lead }, "POST", "/close", {});

/** Each inbox spec file calls this once: an empty inbox before a test, the flag off after it. */
export function inboxHooks() {
  test.beforeEach(async ({ api, seed, swarm }) => {
    test.skip(!seed, "remote run without seed");
    await cancelApprovals(api);
    await emptyInbox(swarm, seed!.user.id);
  });

  test.afterEach(async ({ api, seed, swarm }) => {
    if (!seed) return;
    await callAs(swarm, { "X-Agent-ID": seed.agents.lead }, "POST", "/ping", {});
    await setFlag(api, null);
    await cancelApprovals(api);
  });
}
