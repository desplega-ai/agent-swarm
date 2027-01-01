import type { Locator, Page, Route } from "@playwright/test";
import { expect, test } from "../fixtures";
import {
  answerAs,
  answersOf,
  askApproval,
  boxOf,
  callAs,
  card,
  citeButton,
  clearBox,
  countInboxCalls,
  countWrites,
  emptyInbox,
  ending,
  expectFreeAnswers,
  expectOnShelf,
  hasAnswers,
  holdWrites,
  inboxHooks,
  LIVE,
  linesOf,
  messageBox,
  messagesOf,
  NEXT_POLL,
  panelComposer,
  pullRequestWatch,
  putInLater,
  quotesOf,
  receipt,
  searchEntry,
  sendSeededLeadAway,
  sessionRunner,
  setFlag,
  sidebarEntry,
  sidePanel,
  stalledCard,
  theList,
  withoutChannel,
} from "./inbox-shared";

// The new inbox: the flag, answering what waits, Undo and stacks.

inboxHooks();

/** The texts of this browser that did not go out, or whose answer did not come. */
const draftsIn = (page: Page) =>
  page.evaluate(() =>
    Object.entries(localStorage)
      .filter(([key]) => key.includes("composer:draft"))
      .join("\n"),
  );

/** The calls for a message from this page get lost. A route can miss the last one of a page. */
const loseMessages = (page: Page) =>
  page.evaluate(() => {
    const { fetch } = window;
    window.fetch = (...call) =>
      String(call[0]).endsWith("/api/tasks") ? new Promise(() => {}) : fetch(...call);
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

test("the card has a long result to its end, and its buttons stay in view", async ({
  page,
  api,
  seed,
  swarm,
}) => {
  await setFlag(api, "true");
  await page.setViewportSize({ width: 1280, height: 600 });
  const sessions = await sessionRunner(api, swarm, seed!.user.id);
  const title = `Write the long report ${Date.now()}`;
  const lines = Array.from({ length: 60 }, (_, i) => `Line ${i + 1} of the report.`);
  await sessions.answered(title, lines.join("\n\n"));
  await page.goto("/inbox");
  const item = card(page, title);
  await expect(item).toBeFocused();
  const [first, last] = [item.getByText(lines[0]!), item.getByText(lines.at(-1)!)];
  const done = item.getByRole("button", { name: "Done" });
  const session = item.getByRole("link", { name: "Open session" });
  await expect(last).not.toBeInViewport();
  await expect(done).toBeInViewport({ ratio: 1 });

  // The side panel changes the size of the card. The text stays where the person reads it.
  const panelIsIn = async () => {
    await panelComposer(sidePanel(page));
    // Longer than its way in, and than the move back to the top of the item.
    await page.waitForTimeout(600);
  };
  await session.click();
  await panelIsIn();
  await page.keyboard.press("Escape");
  await expect(sidePanel(page)).toHaveCount(0);
  await expect(session).toBeFocused();
  await expect(first).toBeInViewport({ ratio: 1 });

  // So does the box for a message, also with a quote. A long text scrolls inside, and it moves
  // nothing on the card.
  const place = await boxOf(first);
  const field = messageBox(item);
  await item.getByText(lines[2]!, { exact: true }).click({ clickCount: 3 });
  await page.keyboard.press("c");
  await expect(quotesOf(item)).toHaveText([lines[2]!]);
  await expect(quotesOf(item)).toBeInViewport({ ratio: 1 });
  await expect(field).toBeFocused();
  expect(await boxOf(first)).toEqual(place);
  for (let line = 0; line < 15; line += 1) {
    await page.keyboard.type("Make it shorter");
    await page.keyboard.press("Shift+Enter");
  }
  await expect(field.locator("p")).toHaveCount(16);
  await expect(field).toBeInViewport({ ratio: 1 });
  const stage = await boxOf(page.locator("[data-inbox-stage]"));
  expect((await boxOf(field)).height).toBeLessThan(stage.height / 3);
  expect(await boxOf(first)).toEqual(place);
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.press("Backspace");
  await item.getByRole("button", { name: "Remove citation 1" }).click();
  // The box is on its way out, and R takes it back.
  await page.keyboard.press("r");
  await page.waitForTimeout(300);
  await expect(field).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(field).toHaveCount(0);
  expect(await boxOf(first)).toEqual(place);
  await page.keyboard.press("End");
  await expect(last).toBeInViewport({ ratio: 1 });
  await expect(done).toBeInViewport({ ratio: 1 });
  await page.keyboard.press("o");
  await panelIsIn();
  await expect(last).toBeInViewport({ ratio: 1 });
  await sessions.close();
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
  const plan = await sessions.finished("Write the plan");
  const question = await askApproval(api, "Merge the cart");
  await page.goto("/inbox");
  await hasAnswers(card(page, "Merge the cart"));
  await page.keyboard.press("a");
  await page.keyboard.press("ControlOrMeta+Enter");
  await expect(card(page, "Write the plan")).toBeFocused();
  await page.keyboard.press("r");
  await page.keyboard.type("Make it shorter");
  await page.keyboard.press("Enter");
  await expect(card(page, "Write the letter")).toBeFocused();
  await page.keyboard.press("e");
  await expect(page.getByRole("heading", { name: "Nothing needs you" })).toBeVisible();
  // An address with the letter would open it in Done.
  await expect(page).not.toHaveURL(/item=/);

  // All three wait for their 5 seconds. The page is gone before the server answers.
  await page.reload();
  const statusOf = async () => {
    const path = `/api/approval-requests/${question}`;
    return (await api.get<{ approvalRequest: { status: string } }>(path)).approvalRequest.status;
  };
  await expect.poll(statusOf).toBe("approved");
  await expect(page.getByRole("heading", { name: "Nothing needs you" })).toBeVisible(NEXT_POLL);
  // This page sends the message again, and then nothing is left of it here. It is one task.
  await expect.poll(() => draftsIn(page), NEXT_POLL).not.toContain("Make it shorter");
  const messages = await messagesOf(api, plan);
  expect(messages).toEqual([expect.objectContaining({ task: "Make it shorter" })]);
  await api.post(`/api/tasks/${messages[0]!.id}/cancel`, { reason: "end of the test" });
  await sessions.close();
});

test("a message goes out from the card with Undo, and the next item opens", async ({
  page,
  api,
  seed,
  swarm,
  clean,
}) => {
  await setFlag(api, "true");
  const userId = seed!.user.id;
  const sessions = await sessionRunner(api, swarm, userId);
  await sessions.finished("Write the letter");
  const id = await sessions.finished("Write the plan");
  const [letter, plan] = [card(page, "Write the letter"), card(page, "Write the plan")];
  const field = messageBox(plan);
  const send = plan.getByRole("button", { name: "Send" });
  const row = answersOf(page).locator(":is(button, a):visible");
  await page.goto("/inbox");
  await expect(plan).toBeFocused();
  await expect(page.getByText("Moves to Done")).toBeVisible();
  const place = await boxOf(plan.getByRole("heading"));
  await page.keyboard.press("r");
  // The buttons change at once, and not again with the first letter. The card does not move, also
  // when a line such as "Not live" takes some of the height.
  await expect(row).toHaveText([/^Send/, /^Open session/]);
  await expect(send).toHaveAttribute("aria-disabled", "true");
  // The box keeps the focus while its editor loads. If not, these letters are keys of the page.
  await page.waitForTimeout(1_000);
  await page.keyboard.type("Make all of it");
  await expect(field).toHaveText("Make all of it");
  await expect(row).toHaveText([/^Send/, /^Open session/]);
  await expect(send).not.toHaveAttribute("aria-disabled");
  await expect(page.getByText("Moves to Working")).toBeVisible();
  expect(await boxOf(plan.getByRole("heading"))).toEqual(place);
  const size = page.viewportSize()!;
  for (const less of [29, 0]) {
    await page.setViewportSize({ ...size, height: size.height - less });
    await page.waitForTimeout(100);
    expect(await boxOf(plan.getByRole("heading"))).toEqual(place);
  }

  // The text stays in view. Done would leave it behind.
  await page.keyboard.press("Escape");
  await expect(plan).toBeFocused();
  await expect(field).toHaveText("Make all of it");
  await page.keyboard.press("e");
  await expect(receipt(page, "Your message is not sent. Send or remove it first.")).toBeVisible();
  await expect(field).toHaveText("Make all of it");
  await expect(plan).toBeFocused();

  // R goes on at the end of the text.
  await page.keyboard.press("r");
  await page.keyboard.type(" shorter");
  await page.keyboard.press("Enter");
  await expect(letter).toBeFocused();
  await receipt(page, "Sent Write the plan").getByRole("button", { name: "Undo" }).click();
  // The one before can still be on its way out.
  await expect(plan).toHaveCount(1);
  await expect(plan).toBeFocused();
  await expect(field).toHaveText("Make all of it shorter");
  await page.waitForTimeout(5_500);
  expect(await messagesOf(api, id)).toEqual([]);

  await page.keyboard.press("a");
  await expect(letter).toBeFocused();
  await expectOnShelf(swarm, userId, "working", "Write the plan");
  const messages = await messagesOf(api, id);
  expect(messages).toEqual([
    expect.objectContaining({ task: "Make all of it shorter", parentTaskId: id }),
  ]);

  // On the last card, a second Enter sends nothing more, and one Undo takes all of it back.
  await page.keyboard.press("r");
  await page.keyboard.type("Thanks");
  await page.keyboard.press("Enter");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("heading", { name: "Nothing needs you" })).toBeVisible();
  const undo = page.locator("output").getByRole("button", { name: "Undo" });
  await expect(undo).toHaveCount(1);
  await undo.click();
  await expect(letter).toHaveCount(1);
  await expect(letter).toBeFocused();
  await expect(undo).toHaveCount(0);

  // The session has no text of it any more.
  await page.goto(`/sessions/${id}`);
  await expect(page.getByRole("textbox", { name: /^Follow up/ })).toHaveText("");
  await clean.assertClean();
  await api.post(`/api/tasks/${messages[0]!.id}/cancel`, { reason: "end of the test" });
  await sessions.close();
});

test("a selected part of an answer or of a reason goes with the message as a quote", async ({
  page,
  api,
  seed,
  swarm,
  clean,
}) => {
  await setFlag(api, "true");
  const sessions = await sessionRunner(api, swarm, seed!.user.id);
  await sessions.failed("Write the letter");
  const answer = "The plan has **three** parts.\n\nThe last one needs a week.";
  const id = await sessions.answered("Write the plan", answer);
  await page.goto(`/inbox?item=task:${id}`);
  const [letter, plan] = [card(page, "Write the letter"), card(page, "Write the plan")];
  const cite = citeButton(page);
  const newTask = page.getByRole("dialog", { name: "New task" });
  const word = plan.getByText("three", { exact: true });
  await expect(plan).toBeFocused();

  // The other keys of the page go on: a double click is easy to make.
  await word.dblclick();
  await expect(cite).toBeVisible();
  await page.keyboard.press("k");
  await expect(letter).toBeFocused();
  await expect(cite).toHaveCount(0);
  await page.keyboard.press("j");
  await expect(plan).toBeFocused();
  await expect(plan).toHaveCount(1);

  // A triple click on the last line also selects the start of the first button.
  await plan.getByText("The last one needs a week.").click({ clickCount: 3 });
  await expect(cite).toBeVisible();
  await page.keyboard.press("c");
  await expect(quotesOf(plan)).toHaveText(["The last one needs a week."]);
  await page.keyboard.type("Why a week?");
  // C right after the click: the box is on its way out.
  await word.dblclick();
  await page.keyboard.press("c");
  await page.keyboard.type(" And why");
  await expect(messageBox(plan)).toHaveText("Why a week? And why");
  await plan.getByText("parts").click({ clickCount: 3 });
  // The menu of the browser takes the release of the right button.
  await page.mouse.down({ button: "right" });
  await cite.click();
  await page.mouse.up({ button: "right" });
  await page.keyboard.type(" three?");
  const quotes = ["The last one needs a week.", "three", "The plan has three parts."];
  await expect(quotesOf(plan)).toHaveText(quotes);
  await expect(quotesOf(plan).last()).toBeInViewport({ ratio: 1 });
  await expect(newTask).toHaveCount(0);
  await page.keyboard.press("Enter");
  await expect(letter).toBeFocused();

  // Escape ends the selection, and then C is New task.
  const reason = letter.locator("[data-outcome-text] p");
  await reason.dblclick({ position: { x: 40, y: 12 } });
  await expect(cite).toBeVisible();
  await page.keyboard.press("Tab");
  await expect(cite).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(cite).toHaveCount(0);
  await page.keyboard.press("c");
  await expect(newTask).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(newTask).toHaveCount(0);
  // A long drag goes on over the buttons, and they are no part of the quote.
  const [from, to] = [
    await boxOf(reason),
    await boxOf(letter.getByRole("button", { name: "Done" })),
  ];
  await page.mouse.move(from.x + 1, from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move(to.x + to.width - 8, to.y + to.height / 2, { steps: 5 });
  await page.mouse.up();
  await page.keyboard.press("c");
  await expect(quotesOf(letter)).toHaveText(["No access for Write the letter"]);
  await expect(messageBox(letter)).toBeFocused();
  // The same for a drag that ends on the title, and the title alone is no quote.
  const title = letter.getByRole("heading");
  await title.click({ clickCount: 3 });
  await expect.poll(() => page.evaluate(() => `${getSelection()}`.trim())).toBe("Write the letter");
  await expect(cite).toHaveCount(0);
  const [low, high] = [await boxOf(reason), await boxOf(title)];
  await page.mouse.move(low.x + low.width - 2, low.y + low.height / 2);
  await page.mouse.down();
  await page.mouse.move(high.x + 2, high.y + high.height / 2, { steps: 5 });
  await page.mouse.up();
  // The person can still copy all of it.
  expect(await page.evaluate(() => `${getSelection()}`)).toContain("Write the letter\n");
  await page.keyboard.press("c");
  await expect(quotesOf(letter)).toHaveText(Array(2).fill("No access for Write the letter"));

  // While the filter is open, a letter goes to its rows.
  const dblclick = () => reason.dblclick({ position: { x: 40, y: 12 } });
  await dblclick();
  await expect(cite).toBeVisible();
  await page.keyboard.press("f");
  await page.keyboard.press("c");
  await expect(page.locator("[data-inbox-filter][aria-expanded=true]")).toBeVisible();
  await expect(quotesOf(letter)).toHaveCount(2);
  await page.keyboard.press("Escape");
  // The list of quotes is low. It goes to a new one, and it stays when one goes.
  for (const count of [3, 4]) {
    await dblclick();
    await expect(cite).toBeVisible();
    await page.keyboard.press("c");
    await expect(quotesOf(letter)).toHaveCount(count);
    await expect(quotesOf(letter).last()).toBeInViewport({ ratio: 1 });
  }
  const list = letter.getByRole("group", { name: "Cited excerpts" });
  await list.evaluate((element) => element.scrollTo(0, 0));
  await letter.getByRole("button", { name: "Remove citation 1" }).click();
  await expect(quotesOf(letter)).toHaveCount(3);
  expect(await list.evaluate((element) => element.scrollTop)).toBe(0);

  await expect.poll(() => messagesOf(api, id), NEXT_POLL).toHaveLength(1);
  const [message] = await messagesOf(api, id);
  expect(message!.task).toBe(
    [...quotes.map((quote) => `> ${quote}`), "Why a week? And why three?"].join("\n\n"),
  );
  await clean.assertClean();
  await api.post(`/api/tasks/${message!.id}/cancel`, { reason: "end of the test" });
  await sessions.close();
});

test("a selection in the side panel stays there when the pointer goes over the card", async ({
  page,
  api,
  seed,
  swarm,
}) => {
  await setFlag(api, "true");
  const sessions = await sessionRunner(api, swarm, seed!.user.id);
  await sessions.answered("Write the plan", "It has three parts.\n\nThe last one needs a week.");
  const plan = card(page, "Write the plan");
  const panel = sidePanel(page);
  await page.goto("/inbox");
  await expect(plan).toBeFocused();
  await page.keyboard.press("o");
  const last = panel.getByText("The last one needs a week.");
  await expect(last).toBeInViewport({ ratio: 1 });
  const [from, over] = [await boxOf(last), await boxOf(plan.getByText("It has three parts."))];
  const middle = from.y + from.height / 2;
  await page.mouse.move(from.x + 150, middle);
  await page.mouse.down();
  await page.mouse.move(over.x + 30, over.y + over.height / 2, { steps: 5 });
  await page.waitForTimeout(100);
  await expect(citeButton(page)).toHaveCount(0);
  await page.mouse.move(from.x + 1, middle, { steps: 5 });
  await page.mouse.up();
  await page.keyboard.press("c");
  const quote = panel.getByRole("group", { name: "Cited excerpts" }).locator("blockquote");
  await expect(quote).toHaveText(/^The last one/);
  await sessions.close();
});

test("a message on its way shows nowhere as not sent, and the next one follows its answer", async ({
  page,
  api,
  seed,
  swarm,
}) => {
  await setFlag(api, "true");
  await sendSeededLeadAway(swarm, seed!.agents.lead);
  const sessions = await sessionRunner(api, swarm, seed!.user.id);
  await sessions.finished("Write the letter");
  const id = await sessions.finished("Write the plan");
  const plan = card(page, "Write the plan");
  await page.goto("/inbox");
  await expect(plan).toBeFocused();
  await page.keyboard.press("r");
  await page.keyboard.type("Make it shorter");
  await page.keyboard.press("Enter");
  await expect(card(page, "Write the letter")).toBeFocused();

  // This page is gone before the answer, and the next one is the session.
  await page.goto(`/sessions/${id}`);
  const composer = page.getByRole("textbox", { name: /^Follow up/ });
  await expect(composer).toHaveAttribute("contenteditable", "true");
  await expect(composer).toHaveText("");
  await expect.poll(() => messagesOf(api, id)).toHaveLength(1);
  const [message] = await messagesOf(api, id);
  await sessions.answer(message!.id, "It has one page now.");

  // The agent answered before the inbox opens again. That read of the session is an old one.
  await page.route(new RegExp(`/api/sessions/${id}(\\?|$)`), async (route) => {
    await page.waitForTimeout(1_500);
    await route.fallback();
  });
  await page.goto("/inbox");
  await expect(plan.getByText("It has one page now.")).toBeVisible();
  expect(await messageBox(plan).count()).toBe(0);
  await page.keyboard.press("r");
  await page.keyboard.type("Yes, do it");
  await page.keyboard.press("Enter");
  await expect.poll(() => messagesOf(api, id), NEXT_POLL).toHaveLength(2);
  const next = (await messagesOf(api, id)).find((one) => one.id !== message!.id);
  expect(next).toMatchObject({ task: "Yes, do it", parentTaskId: message!.id });
  await api.post(`/api/tasks/${next!.id}/cancel`, { reason: "end of the test" });
  await sessions.close();
});

test("a message that fails comes back with its text, and a lost answer makes no second task", async ({
  page,
  api,
  seed,
  swarm,
}) => {
  await setFlag(api, "true");
  await sendSeededLeadAway(swarm, seed!.agents.lead);
  const sessions = await sessionRunner(api, swarm, seed!.user.id);
  await sessions.finished("Write the letter");
  const id = await sessions.finished("Write the plan");
  const [letter, plan] = [card(page, "Write the letter"), card(page, "Write the plan")];
  await page.goto("/inbox");
  await expect(plan).toBeFocused();
  // The message arrives, its answer is lost, and then nothing answers.
  let isDown = false;
  await page.route(`${swarm.apiUrl}/api/**`, async (route) => {
    if (
      !isDown &&
      route.request().method() === "POST" &&
      /\/api\/tasks$/.test(route.request().url())
    )
      isDown = Boolean(await route.fetch());
    return isDown ? route.abort() : route.fallback();
  });
  await page.keyboard.press("r");
  await page.keyboard.type("Make it shorter");
  await page.keyboard.press("Enter");
  await expect(letter).toBeFocused();
  await receipt(page, "Back in the queue Write the plan")
    .getByRole("button", { name: "Show" })
    .click(NEXT_POLL);
  await expect(plan.getByRole("alert")).toHaveText("Not sent. Try again.");
  await expect(messageBox(plan)).toHaveText("Make it shorter");

  // Undo does not make it another message.
  const send = plan.getByRole("button", { name: "Send" });
  await send.click();
  await expect(letter).toBeFocused();
  await page.keyboard.press("z");
  await expect(plan).toHaveCount(1);

  // It has its answer already. A second one is never there.
  const [message] = await messagesOf(api, id);
  await sessions.answer(message!.id, "It has one page now.");
  await page.unroute(`${swarm.apiUrl}/api/**`);
  await expect(plan.getByText("It has one page now.")).toBeVisible(NEXT_POLL);
  await send.click();
  await expect(receipt(page, "The agent has this message already. Write the plan")).toBeVisible(
    NEXT_POLL,
  );
  await expect.poll(() => draftsIn(page)).not.toContain("Make it shorter");
  expect(await messagesOf(api, id)).toHaveLength(1);
  await sessions.close();
});

test("the next visit sends a message that did not arrive", async ({ page, api, seed, swarm }) => {
  await setFlag(api, "true");
  const sessions = await sessionRunner(api, swarm, seed!.user.id);
  const id = await sessions.finished("Write the plan");
  const nothing = page.getByRole("heading", { name: "Nothing needs you" });
  await page.goto("/inbox");
  await expect(card(page, "Write the plan")).toBeFocused();
  await page.keyboard.press("r");
  await page.keyboard.type("Make it shorter");
  await page.keyboard.press("Enter");
  await expect(nothing).toBeVisible();

  await loseMessages(page);
  // The first try of the next visit fails too, and it tries once more.
  await page.route("**/api/tasks", (route) => route.abort(), { times: 1 });
  await page.reload();
  await expect.poll(() => messagesOf(api, id), NEXT_POLL).toHaveLength(1);
  const [message] = await messagesOf(api, id);
  expect(message).toMatchObject({ task: "Make it shorter", parentTaskId: id });
  await expect(nothing).toBeVisible(NEXT_POLL);
  await expect.poll(() => draftsIn(page)).not.toContain("Make it shorter");
  await api.post(`/api/tasks/${message!.id}/cancel`, { reason: "end of the test" });
  await sessions.close();
});

test("the next visit does not send a message when the session went on without it", async ({
  page,
  api,
  seed,
  swarm,
}) => {
  await setFlag(api, "true");
  await sendSeededLeadAway(swarm, seed!.agents.lead);
  const sessions = await sessionRunner(api, swarm, seed!.user.id);
  const id = await sessions.finished("Write the plan");
  const plan = card(page, "Write the plan");
  const texts = async () => (await messagesOf(api, id)).map(({ task }) => task);
  await page.goto("/inbox");
  await expect(plan).toBeFocused();
  await page.keyboard.press("r");
  await page.keyboard.type("Merge it");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("heading", { name: "Nothing needs you" })).toBeVisible();
  await loseMessages(page);
  await page.goto("/agents");
  const rename = { task: "Rename the file first", parentTaskId: id, source: "ui" };
  const { id: next } = await api.post<{ id: string }>("/api/tasks", rename);

  // Now the person decides, and what they send follows the newest answer.
  await page.goto("/inbox");
  await expect(receipt(page, "Not sent. The session has your text.")).toBeVisible(NEXT_POLL);
  expect(await texts()).toEqual(["Rename the file first"]);
  await sessions.answer(next, "It has another name now.");
  await expect(plan.getByText("It has another name now.")).toBeVisible(NEXT_POLL);
  await expect(messageBox(plan)).toHaveText("Merge it");
  await plan.getByRole("button", { name: "Send" }).click();
  await expect.poll(texts, NEXT_POLL).toEqual(["Rename the file first", "Merge it"]);
  const message = (await messagesOf(api, id)).find(({ task }) => task === "Merge it");
  expect(message).toMatchObject({ parentTaskId: next });
  await api.post(`/api/tasks/${message!.id}/cancel`, { reason: "end of the test" });
  await sessions.close();
});

test("the next visit sends nothing when it cannot read the session", async ({
  page,
  api,
  seed,
  swarm,
}) => {
  await setFlag(api, "true");
  const sessions = await sessionRunner(api, swarm, seed!.user.id);
  const id = await sessions.finished("Write the plan");
  const plan = card(page, "Write the plan");
  await page.goto("/inbox");
  await expect(plan).toBeFocused();
  await page.keyboard.press("r");
  await page.keyboard.type("Merge it");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("heading", { name: "Nothing needs you" })).toBeVisible();
  await loseMessages(page);
  await page.goto("/agents");

  const read = new RegExp(`/api/sessions/${id}\\?`);
  await page.route(read, (route) => route.fulfill({ status: 502, body: "Bad gateway" }));
  await page.goto("/inbox");
  await expect(receipt(page, "Not sent. The session has your text.")).toBeVisible();
  await expect(messageBox(plan)).toHaveText("Merge it");
  expect(await messagesOf(api, id)).toEqual([]);

  await page.unroute(read);
  await plan.getByRole("button", { name: "Send" }).click();
  await expect.poll(() => messagesOf(api, id), NEXT_POLL).toHaveLength(1);
  const [message] = await messagesOf(api, id);
  await api.post(`/api/tasks/${message!.id}/cancel`, { reason: "end of the test" });
  await sessions.close();
});

test("the same words are a new message after the person took a failed one away", async ({
  page,
  api,
  seed,
  swarm,
}) => {
  await setFlag(api, "true");
  await sendSeededLeadAway(swarm, seed!.agents.lead);
  const sessions = await sessionRunner(api, swarm, seed!.user.id);
  const id = await sessions.finished("Write the plan");
  const plan = card(page, "Write the plan");
  await page.goto("/inbox");
  await expect(plan).toBeFocused();
  // The swarm has the message, and both answers get lost.
  await page.route("**/api/tasks", async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    await route.fetch();
    await route.abort();
  });
  await page.keyboard.press("r");
  await page.keyboard.type("Go on");
  await page.keyboard.press("Enter");
  await expect(receipt(page, "Not sent. The session has your text.")).toBeVisible(NEXT_POLL);
  const [first] = await messagesOf(api, id);
  await sessions.answer(first!.id, "Part one is there.");
  await page.unroute("**/api/tasks");
  await expect(plan.getByText("Part one is there.")).toBeVisible(NEXT_POLL);

  await clearBox(messageBox(plan));
  await page.keyboard.press("Escape");
  await expect(messageBox(plan)).toHaveCount(0);
  await page.keyboard.press("r");
  await page.keyboard.type("Go on");
  await page.keyboard.press("Enter");
  await expect.poll(() => messagesOf(api, id), NEXT_POLL).toHaveLength(2);
  const next = (await messagesOf(api, id)).find((one) => one.id !== first!.id);
  expect(next).toMatchObject({ task: "Go on", parentTaskId: first!.id });
  await api.post(`/api/tasks/${next!.id}/cancel`, { reason: "end of the test" });
  await sessions.close();
});

test("the people that a message names get access, also after a try that failed", async ({
  page,
  api,
  seed,
  swarm,
}) => {
  await setFlag(api, "true");
  const sessions = await sessionRunner(api, swarm, seed!.user.id);
  await sessions.finished("Write the letter");
  const id = await sessions.finished("Write the plan");
  const names = ["Ana", "Ben"].map((first) => `${first}${Date.now()} Example`);
  const people = await Promise.all(
    names.map((name) => api.post<{ user: { id: string } }>("/api/users", { name })),
  );
  const sharedWith = async () => {
    const path = `/api/sessions/${id}/shares`;
    const { users } = await api.get<{ users: { userId: string; access: string }[] }>(path);
    return users.map(({ userId, access }) => `${userId} ${access}`).sort();
  };
  const pick = async (name: string) => {
    await page.keyboard.type(`@${name.split(" ")[0]}`);
    const list = page.getByRole("listbox", { name: "Mention suggestions" });
    await list.getByRole("option", { name }).click();
  };
  const plan = card(page, "Write the plan");
  await page.goto("/inbox");
  await expect(plan).toBeFocused();
  // The card and the session have one draft, with its people.
  await page.keyboard.press("o");
  await (await panelComposer(sidePanel(page))).click();
  await page.keyboard.type("Show it to ");
  await pick(names[0]!);
  const willGet = (who: string) => `${who} will get edit access when you send.`;
  await expect(sidePanel(page).getByText(willGet(names[0]!))).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(plan.getByText(willGet(names[0]!))).toBeVisible();
  await page.keyboard.press("r");
  await expect(messageBox(plan)).toBeFocused();
  await page.keyboard.type("and ");
  await pick(names[1]!);
  const notice = willGet(names.join(" and "));
  await expect(plan.getByText(notice)).toBeVisible();
  await page.route("**/api/tasks", (route) =>
    route.request().method() === "POST"
      ? route.fulfill({ status: 500, json: { error: "It is broken" } })
      : route.fallback(),
  );
  await plan.getByRole("button", { name: "Send" }).click();
  await receipt(page, "Back in the queue Write the plan")
    .getByRole("button", { name: "Show" })
    .click(NEXT_POLL);
  await expect(plan.getByRole("alert")).toHaveText("It is broken");
  await expect(plan.getByText(notice)).toBeVisible();
  expect(await sharedWith()).toEqual([]);

  // Now the swarm has it, and only a proxy answers. The second try has the same key.
  await page.unroute("**/api/tasks");
  const viaProxy = async (route: Route) => {
    await route.fetch();
    await route.fulfill({ status: 502, body: "Bad gateway" });
  };
  await page.route("**/api/tasks", viaProxy, { times: 1 });
  await plan.getByRole("button", { name: "Send" }).click();
  const both = people.map(({ user }) => `${user.id} write`).sort();
  await expect.poll(sharedWith, NEXT_POLL).toEqual(both);
  await expect.poll(() => draftsIn(page), NEXT_POLL).not.toContain("Show it to");
  // The next message shares nothing: the picks went with this one.
  await expect
    .poll(() =>
      page.evaluate(() => Object.keys(localStorage).filter((key) => /:people$/.test(key))),
    )
    .toEqual([]);
  const messages = await messagesOf(api, id);
  expect(messages).toHaveLength(1);
  await api.post(`/api/tasks/${messages[0]!.id}/cancel`, { reason: "end of the test" });
  await sessions.close();
});

test("a message goes only to the swarm where the person wrote it, and in their name", async ({
  page,
  api,
  seed,
  swarm,
}) => {
  await setFlag(api, "true");
  const robin = `Robin ${Date.now()}`;
  const email = `${robin.replace(" ", "-")}@example.com`;
  await api.post("/api/users", { name: robin, email });
  const sessions = await sessionRunner(api, swarm, seed!.user.id);
  const id = await sessions.finished("Write the plan");
  const other = "http://other-swarm.test";
  const sent: string[] = [];
  await page.route(`${other}/**`, (route) => {
    if (route.request().method() === "POST") sent.push(route.request().url());
    return route.abort();
  });
  await page.goto("/inbox");
  const plan = card(page, "Write the plan");
  await expect(plan).toBeFocused();
  await page.evaluate((apiUrl) => {
    const key = "agent-swarm-connections";
    const config = JSON.parse(localStorage.getItem(key)!);
    config.connections.push({ id: "other", name: "Other swarm", apiUrl, apiKey: "none" });
    localStorage.setItem(key, JSON.stringify(config));
  }, other);
  await page.reload();
  await expect(plan).toBeFocused();
  await page.keyboard.press("r");
  await page.keyboard.type("Make it shorter");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("heading", { name: "Nothing needs you" })).toBeVisible();
  const pick = async (from: string, to: string) => {
    await page.getByRole("button", { name: from, exact: true }).click();
    await page.getByRole("menuitem", { name: to }).click();
  };
  const { connections } = await page.evaluate(() =>
    JSON.parse(localStorage.getItem("agent-swarm-connections")!),
  );
  await pick(connections[0].name, "Other swarm");
  await expect(page.getByText("Write the plan: Not sent. The session has your text.")).toBeVisible(
    NEXT_POLL,
  );

  // It waits here, and only the person sends it.
  await pick("Other swarm", connections[0].name);
  await page.goto("/inbox");
  await expect(messageBox(plan)).toHaveText("Make it shorter");
  expect(sent.filter((url) => url.endsWith("/api/tasks"))).toEqual([]);
  expect(await messagesOf(api, id)).toEqual([]);

  // The same when another person takes this browser.
  await expect(plan).toBeFocused();
  await page.keyboard.press("a");
  await expect(page.getByRole("heading", { name: "Nothing needs you" })).toBeVisible();
  await pick(`Acting as ${seed!.user.name}. Click to switch.`, robin);
  await expect(page.getByText("Write the plan: Not sent. The session has your text.")).toBeVisible(
    NEXT_POLL,
  );
  expect(await messagesOf(api, id)).toEqual([]);
  await sessions.close();
});

test("the card stays while a person writes in it, whatever comes", async ({
  page,
  api,
  seed,
  swarm,
}) => {
  await setFlag(api, "true");
  const sessions = await sessionRunner(api, swarm, seed!.user.id);
  const id = await sessions.finished("Write the plan");
  const letter = await sessions.finished("Write the letter");
  const plan = card(page, "Write the plan");
  const writes = countWrites(page);
  await page.goto("/inbox");
  await expect(card(page, "Write the letter")).toBeFocused();
  await page.keyboard.press("j");
  await expect(plan).toBeFocused();
  await page.keyboard.press("r");
  await page.keyboard.type("Make it");

  // The session works again, and then it asks. All of these letters are keys of the page.
  const task = { task: "Say it to Nova", parentTaskId: id, source: "ui" };
  const { id: other } = await api.post<{ id: string }>("/api/tasks", task);
  await expect(plan.getByText("This does not wait for you any more.")).toBeVisible(NEXT_POLL);
  await page.keyboard.type(" small");
  const question = await askApproval(api, "Send the plan?", { sourceTaskId: id });
  await expect(plan.getByText("The session asks you a question now.")).toBeVisible(NEXT_POLL);
  // The one before it leaves too.
  const place = page.getByRole("button", { name: "2 of 2" });
  await expect(place).toBeVisible();
  const { id: third } = await api.post<{ id: string }>("/api/tasks", {
    ...task,
    parentTaskId: letter,
  });
  await expect(place).toHaveCount(0, NEXT_POLL);
  await page.keyboard.type("er, please");
  await expect(messageBox(plan)).toHaveText("Make it smaller, please");

  // The person stops: now the question has its place.
  await page.keyboard.press("Escape");
  await expect(card(page, "Send the plan?")).toBeVisible();
  await expect(plan).toHaveCount(0);
  const { approvalRequest } = await api.get<{ approvalRequest: { status: string } }>(
    `/api/approval-requests/${question}`,
  );
  expect(approvalRequest.status).toBe("pending");
  await expect(page.locator("output").getByRole("button", { name: "Undo" })).toHaveCount(0);
  expect(writes.count).toBe(0);
  for (const id of [other, third])
    await api.post(`/api/tasks/${id}/cancel`, { reason: "end of the test" });
  await sessions.close();
});

test("a message that fails while its session works says where the text is", async ({
  page,
  api,
  seed,
  swarm,
}) => {
  await setFlag(api, "true");
  const sessions = await sessionRunner(api, swarm, seed!.user.id);
  const letter = await sessions.finished("Write the letter");
  const id = await sessions.finished("Write the plan");
  const plan = card(page, "Write the plan");
  await page.goto("/inbox");
  await expect(plan).toBeFocused();
  await page.keyboard.press("r");
  await page.keyboard.type("Make it shorter");
  const works = (parentTaskId: string) =>
    api.post<{ id: string }>("/api/tasks", { task: "Say it to Nova", parentTaskId, source: "ui" });
  const { id: other } = await works(id);
  await expect(plan.getByText("This does not wait for you any more.")).toBeVisible(NEXT_POLL);
  await page.route("**/api/tasks", (route) =>
    route.request().method() === "POST"
      ? route.fulfill({ status: 500, json: { error: "It is broken" } })
      : route.fallback(),
  );
  await page.keyboard.press("Enter");
  await expect(card(page, "Write the letter")).toBeFocused();

  // No card shows it, so the line stays until the person closes it.
  const line = receipt(page, "Not sent. The session has your text. Write the plan");
  await expect(line).toBeVisible(NEXT_POLL);
  await page.waitForTimeout(5_500);
  await line.getByRole("button", { name: "Close" }).click();
  await expect(line).toHaveCount(0);

  // Later is no message. It has its own reason, also with a text in the box.
  await page.keyboard.press("r");
  await page.keyboard.type("Hello");
  await page.keyboard.press("Escape");
  await page.route(/\/api\/inbox-state\/bulk$/, (route) =>
    route.fulfill({ status: 500, json: { error: "It is broken" } }),
  );
  await page.keyboard.press("l");
  await page.getByRole("menuitem", { name: /^Tomorrow/ }).click();
  const { id: third } = await works(letter);
  await expect(receipt(page, "It is broken Write the letter")).toBeVisible(NEXT_POLL);
  await page.goto(`/sessions/${id}`);
  await expect(page.getByRole("textbox", { name: /^Follow up/ })).toHaveText("Make it shorter");
  for (const id of [other, third])
    await api.post(`/api/tasks/${id}/cancel`, { reason: "end of the test" });
  await sessions.close();
});

test("a message has no files, and a session to read takes none", async ({
  page,
  api,
  seed,
  swarm,
}) => {
  await setFlag(api, "true");
  const sessions = await sessionRunner(api, swarm, seed!.user.id);
  const id = await sessions.finished("Write the plan");
  const plan = card(page, "Write the plan");
  const field = messageBox(plan);
  const session = plan.getByRole("link", { name: "Open session" });
  await page.goto("/inbox");
  await expect(plan).toBeFocused();
  // Next to an empty box, a slow click works too, and the box does not come back after the session.
  await page.keyboard.press("r");
  await expect(field).toBeFocused();
  await session.click({ delay: 500 });
  await panelComposer(sidePanel(page));
  await page.keyboard.press("Escape");
  await expect(sidePanel(page)).toHaveCount(0);
  await expect(session).toBeFocused();
  await expect(field).toHaveCount(0);
  await expect(plan.getByRole("button", { name: "Done" })).toBeVisible();

  await page.keyboard.press("r");
  await page.keyboard.type("Like this");
  await expect(field).toHaveAttribute("contenteditable", "true");
  const paste = (box: Locator) =>
    box.evaluate((element) => {
      const clipboardData = new DataTransfer();
      clipboardData.items.add(new File(["."], "start.png", { type: "image/png" }));
      element.dispatchEvent(
        new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }),
      );
    });
  await paste(field);
  await expect(page.getByText("Files go in the session. Add it here.")).toBeVisible();
  const composer = await panelComposer(sidePanel(page));
  await expect(composer).toBeFocused();
  await expect(composer).toHaveText("Like this");

  // The card cannot send the file, so it leaves the message to the session.
  await paste(composer);
  await expect(field).toHaveCount(0);
  await plan.getByRole("button", { name: "Send in the session" }).click();
  await expect(composer).toBeFocused();
  await expect(sidePanel(page).getByText("start.png")).toBeVisible();
  await expect(plan).toBeVisible();

  const other = await sessions.finished("Write the letter");
  let answer = () => {};
  const opened = new Promise<void>((resolve) => {
    answer = resolve;
  });
  await page.route(new RegExp(`/api/sessions/(${id}|${other})(\\?|$)`), async (route) => {
    const response = await route.fetch();
    if (route.request().url().includes(other)) await opened;
    await route.fulfill({ response, json: { ...(await response.json()), access: "read" } });
  });
  await page.goto(`/inbox?item=task:${id}`);
  await expect(plan.getByText("View only. Shared by ")).toBeVisible();
  await expect(plan.getByRole("button", { name: "Done" })).toBeVisible();
  await expect(plan.getByRole("button", { name: "Send" })).toHaveCount(0);
  // The page learns it while the person writes. Outside of the box, the next letters would be keys.
  await page.goto(`/inbox?item=task:${other}`);
  const letter = card(page, "Write the letter");
  await expect(letter).toBeFocused();
  await page.keyboard.press("r");
  await expect(messageBox(letter)).toBeFocused();
  answer();
  await expect(letter.getByText("View only. Shared by ")).toBeVisible();
  // An empty box without the focus closes after 200 ms.
  await page.waitForTimeout(400);
  await page.keyboard.type("Well done");
  await page.keyboard.press("Enter");
  await expect(messageBox(letter)).toHaveText("Well done");
  // A quote can come before the page knows it too. The person can take it away.
  await clearBox(messageBox(letter));
  await page.keyboard.press("Escape");
  await expect(messageBox(letter)).toHaveCount(0);
  await page.reload();
  await expect(letter).toBeFocused();
  await letter.getByText("The result of").dblclick({ position: { x: 10, y: 12 } });
  await expect(citeButton(page)).toBeVisible();
  await page.keyboard.press("c");
  await expect(letter.getByText("View only. Shared by ")).toBeVisible();
  await expect(quotesOf(letter)).toHaveText(["The"]);
  await letter.getByRole("button", { name: "Remove citation 1" }).click();
  await expect(messageBox(letter)).toHaveCount(0);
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

test("what a result asks for comes first, and the results that ask for nothing are one card", async ({
  page,
  api,
  seed,
  swarm,
  clean,
}) => {
  await setFlag(api, "true");
  const sessions = await sessionRunner(api, swarm, seed!.user.id);
  const nothing = { needs: false, text: null };
  const asks: Record<string, object> = {
    "Compare two offers": { needs: true, text: "Take the `first` one?" },
    "Count the invoices": nothing,
    "Set the reminder": nothing,
    "Write the report": nothing,
  };
  await sessions.answered("Compare two offers", "The first one is cheaper.\n\nSay if I take it.");
  // The server does not know what this one needs.
  await sessions.answered("Name the plan", "It has no name.");
  await sessions.answeredOverMcp("Count the invoices", "31 are open.", false);
  await sessions.answered("Set the reminder", "It comes on Friday.");
  let knows = false;
  await page.route(/\/api\/inbox\?shelf=queue/, async (route) => {
    const response = await route.fetch();
    const json = await response.json();
    if (knows) for (const item of json.items) item.ask = asks[item.title];
    await route.fulfill({ response, json });
  });
  await page.goto("/inbox");
  const reminder = card(page, "Set the reminder");
  await expect(reminder).toBeFocused();
  await expect(page.getByRole("button", { name: "1 of 4, open the list" })).toBeVisible();

  // The answers of the small model come: the open thing stays open, and alone.
  knows = true;
  await sessions.answered("Write the report", "It is ready.");
  await expect(page.getByRole("button", { name: "3 of 4, open the list" })).toBeVisible(LIVE);
  await expect(reminder).toBeFocused();
  await page.goto("/inbox");

  const offer = card(page, "Compare two offers");
  await expect(offer).toBeFocused();
  await expect(offer.getByText("Take the first one?", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "1 of 3, open the list" }).click();
  const rows = theList(page).getByRole("treeitem");
  await expect(rows).toHaveText([
    /Compare two offersTake the first one\?/,
    /Name the planIt has no name\./,
    /Nothing to do \(3\)Write the report, Set the reminder and 1 more/,
  ]);
  await expect(rows.first()).toHaveAccessibleName(/^Compare two offers\. Take the first one\?/);

  await rows.last().click();
  const stack = card(page, "Nothing to do");
  await expect(stack).toBeFocused();
  await expect(
    stack.getByRole("heading", { name: "3 results need nothing from you" }),
  ).toBeVisible();
  await expect(linesOf(stack, true)).toHaveCount(3);
  await page.keyboard.press("e");
  await expect(receipt(page, "Done 3 results")).toBeVisible();
  await expect(stack).toHaveCount(0);
  await page.keyboard.press("z");
  await expect(stack).toBeFocused();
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
