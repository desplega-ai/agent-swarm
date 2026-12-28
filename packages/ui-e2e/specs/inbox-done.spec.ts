import type { Locator } from "@playwright/test";
import { expect, test } from "../fixtures";
import { FEEDBACK, openFeedbackPopup, stubFeedback } from "../fixtures/feedback";
import {
  askApproval,
  askWhichName,
  boxOf,
  callAs,
  card,
  checkboxOf,
  citeButton,
  clearBox,
  countWrites,
  emptyInbox,
  ending,
  expectBigControls,
  fakeAgentFs,
  followUp,
  GITLAB,
  HISTORY,
  hasAnswers,
  inboxHooks,
  LIVE,
  mergeRequest,
  messageBox,
  messagesOf,
  NEXT_POLL,
  openDone,
  panelComposer,
  phoneBar,
  putInLater,
  receipt,
  removeConfig,
  selectBar,
  sendSeededLeadAway,
  sessionRunner,
  setFlag,
  sidePanel,
  theList,
  withEmptyDone,
  withoutChannel,
} from "./inbox-shared";

// The new inbox: selecting many things, Done, and what questions say.

inboxHooks();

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
    // An agent without keys has no Done, and a press on it does nothing.
    const agent = rows.filter({ hasText: "credentials" });
    await agent.hover();
    await checkboxOf(agent).click();
    await expect(bar).toContainText("1 selected");
    await expect(bar.getByRole("button", { name: "Done" })).toHaveJSProperty("disabled", true);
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

test("a key counts in the moment when the page learns where the open thing is", async ({
  page,
  api,
  seed,
  swarm,
}) => {
  await setFlag(api, "true");
  const { id: userId } = seed!.user;
  const sessions = await sessionRunner(api, swarm, userId);
  for (const n of [1, 2, 3]) await sessions.finished(`Write page ${n}`);
  await emptyInbox(swarm, userId);
  const person = { "X-Swarm-User-Id": userId };
  const done = await callAs(swarm, person, "GET", "/api/inbox/history?limit=3");
  const [, before, old] = done.items as { id: string; title: string }[];
  // The list has the first two, and the next page never comes.
  await page.route(HISTORY, async (route) => {
    const url = `${route.request().url()}&limit=2`;
    if (!url.includes("cursor=")) await route.fulfill({ response: await route.fetch({ url }) });
  });
  // A link opens the old one. Then the page asks where it is now: that answer has a new title here.
  let answers = 0;
  await page.route(/\/api\/inbox\/items\//, async (route) => {
    const response = await route.fetch();
    const json = await response.json();
    answers += 1;
    if (answers > 1) json.title = "Write it again";
    await route.fulfill({ response, json });
  });
  // The page presses K itself, in the same moment as it shows that title.
  await page.addInitScript(() => {
    new MutationObserver((_changes, observer) => {
      if (!document.querySelector("article h1")?.textContent?.endsWith("again")) return;
      observer.disconnect();
      document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "k", bubbles: true }));
    }).observe(document, { subtree: true, childList: true, characterData: true });
  });
  await page.goto(`/inbox?view=done&item=${old!.id}`);
  await expect(card(page, before!.title)).toBeFocused();
  await sessions.close();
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
  const [reply] = await messagesOf(api, id);
  await api.post(`/api/tasks/${reply!.id}/cancel`, { reason: "end of the test" });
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
  await sendSeededLeadAway(swarm, seed!.agents.lead);
  const sessions = await sessionRunner(api, swarm, seed!.user.id);
  const suffix = Date.now();
  const [first, second] = [`Find the bug ${suffix}`, `Fix the bug ${suffix}`];
  try {
    const mr = await mergeRequest(api, swarm, "Fix the cart");
    const firstId = await sessions.finished(first, mr.vcs);
    const secondId = await sessions.finished(second, mr.vcs);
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

    // The card writes to the session that has a text already, and not to the newest one.
    await page.goto(`/sessions/${firstId}`);
    await page.getByRole("textbox", { name: /^Follow up/ }).pressSequentially("Show it");
    await page.goto("/inbox");
    const field = messageBox(item);
    await expect(field).toHaveText("Show it");
    await expect(item.getByRole("button", { name: "Send" })).toBeVisible();
    // The answer on the card is from the newest one: a quote of it does not go into that text.
    await item.getByText("The result of").dblclick({ position: { x: 10, y: 12 } });
    expect(await page.evaluate(() => `${getSelection()}`)).toContain("The");
    await page.waitForTimeout(200);
    await expect(citeButton(page)).toHaveCount(0);
    await expect(openPr).toBeVisible();
    await page.keyboard.press("o");
    await expect(sidePanel(page).getByRole("tab", { name: first })).toBeFocused();
    await page.keyboard.press("Escape");
    await page.keyboard.press("r");
    await expect(field).toBeFocused();
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.press("Backspace");
    await item.getByRole("heading").click();
    await expect(field).toHaveCount(0);
    await expect(item.getByRole("button", { name: "Done" })).toBeVisible();
    // Without that text, it is the newest one again, for the box and for O.
    await page.keyboard.press("r");
    await page.keyboard.type("Do it again");
    await page.keyboard.press("Enter");
    await expect.poll(() => messagesOf(api, secondId), NEXT_POLL).toHaveLength(1);
    expect(await messagesOf(api, firstId)).toEqual([]);
    const [message] = await messagesOf(api, secondId);
    await sessions.answer(message!.id, "It is done again.");
    await expect(item.getByText("It is done again.")).toBeVisible(NEXT_POLL);
    // The empty page from before can still be on its way out.
    const nothing = page.getByRole("heading", { name: "Nothing needs you" });
    await expect(nothing).toHaveCount(0);

    await mr.merge();
    await expect(nothing).toBeVisible(NEXT_POLL);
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
    // A text in that session is not forgotten in Done.
    const composer = await panelComposer(sidePanel(page));
    await composer.fill("Do it");
    await page.keyboard.press("Escape");
    await expect(sidePanel(page)).toHaveCount(0);
    await page.keyboard.press("e");
    await expect(receipt(page, "Your message is not sent. Send or remove it first.")).toBeVisible();
    await expect(item).toBeVisible();
    await page.keyboard.press("o");
    await expect(composer).toHaveText("Do it");
    await clearBox(composer);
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
