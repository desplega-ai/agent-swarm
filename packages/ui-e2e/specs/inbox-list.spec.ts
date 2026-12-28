import type { Locator } from "@playwright/test";
import { expect, test } from "../fixtures";
import {
  answerAs,
  askApproval,
  callAs,
  card,
  checkboxOf,
  ending,
  expectOnShelf,
  followUp,
  GITLAB,
  hasAnswers,
  inboxHooks,
  LIVE,
  linesOf,
  mergeRequest,
  messageBox,
  mutedFor,
  NEXT_POLL,
  panelComposer,
  pullRequestWatch,
  putInLater,
  receipt,
  removeConfig,
  selectBar,
  sessionRunner,
  setFlag,
  setMute,
  sidebarEntry,
  sidePanel,
  stalledCard,
  theList,
  topOf,
  withEmptyDone,
  withoutChannel,
} from "./inbox-shared";

// The new inbox: Mute, sources, Later, the filter, the list and its search.

inboxHooks();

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
  // The card from Later can still be on its way out.
  await expect(item).toHaveCount(1);

  // R writes a message. It does not close the problem.
  await page.keyboard.press("r");
  await expect(messageBox(item)).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(messageBox(item)).toHaveCount(0);
  await expect(item.getByRole("button", { name: "Reply" })).toBeVisible();
  await expect(page.locator("output").getByRole("button", { name: "Undo" })).toHaveCount(0);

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
    // Of a thing from Later, Done has nothing to say: a press does nothing.
    await rows.nth(1).hover();
    await checkboxOf(rows.nth(1)).click();
    const done = selectBar(page).first().getByRole("button", { name: "Done" });
    await expect(done).toHaveJSProperty("disabled", true);
    await page.keyboard.press("Escape");
    await expect(selectBar(page)).toHaveCount(0);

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

test("Done leaves a thing with a message that is not sent, in the list and in a stack", async ({
  page,
  api,
  seed,
  swarm,
  clean,
}) => {
  await setFlag(api, "true");
  const { id: userId } = seed!.user;
  const sessions = await sessionRunner(api, swarm, userId);
  let newest = "";
  for (let n = 1; n <= 3; n += 1)
    newest = await sessions.answeredOverMcp(`Count the shelf ${n}`, `It has ${n} books.`, false);
  await sessions.finished("Write the letter");
  const planId = await sessions.finished("Write the plan");
  await page.goto("/inbox");
  const list = theList(page);
  const rows = list.getByRole("treeitem");
  const bar = selectBar(page).first();
  const why = receipt(page, "Your message is not sent. Send or remove it first.");
  const whyOfOne = receipt(page, "1 message is not sent. Send or remove it first.");
  const plan = card(page, "Write the plan");
  await expect(plan).toBeFocused();
  await page.keyboard.press("r");
  await page.keyboard.type("Make it shorter");
  await expect(messageBox(plan)).toHaveText("Make it shorter");
  await page.keyboard.press("Escape");
  await expect(plan).toBeFocused();

  // Later takes it with its text.
  await page.keyboard.press("q");
  await expect(rows).toHaveCount(3);
  await page.keyboard.press("e");
  await expect(why).toBeVisible();
  await expect(rows).toHaveCount(3);
  await page.keyboard.press("l");
  await page.getByRole("menuitem", { name: /^Tomorrow/ }).click();
  await expect(rows).toHaveCount(2);
  await page.keyboard.press("z");
  await expect(rows).toHaveCount(3);

  // Of many things, Done takes the others.
  await page.keyboard.press("ControlOrMeta+a");
  await expect(bar).toContainText("5 selected");
  await bar.getByRole("button", { name: "Done 4" }).click();
  await expect(rows).toHaveCount(1);
  await expect(rows).toContainText("Write the plan");
  await expect(receipt(page, "Done 4 things")).toBeVisible();
  await expect(whyOfOne).toBeVisible();
  await expect(bar).toContainText("1 selected");
  await expect(why).toHaveCount(0);
  const none = bar.getByRole("button", { name: "Done" });
  await expect(none).toBeDisabled();
  // It looks off, and a click still says why.
  await none.click({ force: true });
  await expect(why).toBeVisible();
  await page.keyboard.press("z");
  await expect(rows).toHaveCount(3);
  await page.keyboard.press("Escape");
  await expect(selectBar(page)).toHaveCount(0);

  // The same for the checked lines of a stack.
  const stack = card(page, "Answers for your other tools");
  const third = card(page, "Count the shelf 3");
  await rows.filter({ hasText: "Answers for your other tools" }).click();
  await expect(stack).toBeFocused();
  await expect(stack.getByRole("button", { name: "Done with 3" })).toBeVisible();
  // Another window writes the message. The press knows it, also when the number does not yet.
  const other = await page.context().newPage();
  await other.goto(`/sessions/${newest}`);
  await (await panelComposer(other.locator("body"))).pressSequentially("Say where they stand");
  const stored = () => page.evaluate(() => Object.values(localStorage).join());
  await expect.poll(stored).toContain("Say where they stand");
  await other.close();
  await page.keyboard.press("e");
  await expect(receipt(page, "Done 2 answers")).toBeVisible();
  await expect(whyOfOne).toBeVisible();
  await expect(linesOf(stack, true)).toHaveCount(1);
  // Undo brings the checks back, also the one of the line that Done left.
  await page.keyboard.press("z");
  await expect(stack.getByRole("checkbox", { name: "All 3", checked: true })).toBeVisible();
  await stack.getByRole("button", { name: "Done with 2" }).click();
  await expect(receipt(page, "Done 2 answers")).toBeVisible();
  await expect(linesOf(stack, true)).toHaveCount(1);
  await expect(stack.getByRole("button", { name: "Done with 0" })).toBeDisabled();
  await expect(async () => {
    // Just after an act, the stack does not hear a key.
    await page.keyboard.press("e");
    await expect(why).toBeVisible({ timeout: 500 });
  }).toPass();
  await expect
    .poll(async () => {
      const person = { "X-Swarm-User-Id": userId };
      const { items } = await callAs(swarm, person, "GET", "/api/inbox?shelf=queue&limit=200");
      return (items as { title: string }[]).map(({ title }) => title).sort();
    }, NEXT_POLL)
    .toEqual(["Count the shelf 3", "Write the letter", "Write the plan"]);

  // Without the text, Done takes it.
  await page.keyboard.press("Enter");
  await expect(third).toBeFocused();
  await page.keyboard.press("r");
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.press("Backspace");
  await page.keyboard.press("Escape");
  await expect(messageBox(third)).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(stack).toBeFocused();
  await stack.getByRole("button", { name: "Done with 1" }).click();
  await expect(receipt(page, "Done Count the shelf 3")).toBeVisible();

  // From Later, the card has no box. Done does not forget the text there either.
  await putInLater(swarm, userId, planId);
  await page.goto(`/inbox?item=task:${planId}`);
  await expect(page.getByRole("button", { name: "Bring back" })).toBeVisible();
  await expect(messageBox(plan)).toHaveCount(0);
  await expect(plan).toBeFocused();
  await page.keyboard.press("e");
  await expect(why).toBeVisible();
  await expect(plan).toBeVisible();
  await clean.assertClean();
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
