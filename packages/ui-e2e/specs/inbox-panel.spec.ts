import type { Locator, Page, Response } from "@playwright/test";
import { expect, test } from "../fixtures";
import { hold, swipe } from "../fixtures/touch";
import {
  answerAs,
  answersOf,
  askApproval,
  boxOf,
  callAs,
  card,
  citeButton,
  expectBigControls,
  expectFreeReceipt,
  fakeAgentFs,
  followUp,
  GITLAB,
  holdStory,
  inboxHooks,
  LIVE,
  linesOf,
  mergeRequest,
  messageBox,
  NEXT_POLL,
  panelComposer,
  phoneBar,
  pullRequestWatch,
  putInLater,
  quotesOf,
  receipt,
  removeConfig,
  selectBar,
  sessionRunner,
  setFlag,
  sidePanel,
  stalledCard,
  theList,
  topOf,
  withoutChannel,
} from "./inbox-shared";

// The new inbox: live updates, the phone layout and the side panel.

inboxHooks();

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
  // One pick is the whole answer: the question is a line now, and the next one is open.
  await expect(form.getByRole("button", { name: "Which plan? Team" })).toBeVisible();
  await expect(form.getByRole("textbox")).toBeVisible();
  // J goes to the next item, and not to the next question.
  await page.keyboard.press("j");
  await expect(picks).toBeFocused();
  await page.keyboard.press("k");
  await expect(form).toBeFocused();
  await expect(form.getByText("1 of 2 answered")).toBeVisible();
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

test("many questions are a list with one open, and each has its reason and its answer", async ({
  page,
  api,
  clean,
}) => {
  await setFlag(api, "true");
  const options = ["Review", "Merge anyway", "Take it over", "Close it"].map((label) => ({
    value: label,
    label,
  }));
  const questions = Array.from({ length: 21 }, (_, n) => ({
    id: `pr-${n + 1}`,
    type: "single-select",
    label: `[shop#${n + 1}](https://github.com/acme/shop/pull/${n + 1}): Repair **part ${n + 1}**`,
    description: `Waits for ${n + 1} days.`,
    options,
    required: false,
  }));
  const requestId = await askApproval(api, "Stalled pull requests (21)", { questions });
  await askApproval(api, "The next list", { questions });
  await page.goto("/inbox");
  const form = card(page, "Stalled pull requests (21)");
  const lines = form.getByRole("list", { name: "Questions" }).getByRole("listitem");
  const open = (n: number) => form.getByText(`Waits for ${n} days.`);
  const count = (n: number) => form.getByText(`${n} of 21 answered`);
  await expect(lines).toHaveCount(21);
  // The reason stands once, with its question. The others are lines without marks.
  await expect(open(1)).toHaveCount(1);
  await expect(form.getByText(/^Waits for/)).toHaveCount(1);
  await expect(lines.nth(1)).toHaveText("shop#2: Repair part 2");
  await expect(form.getByRole("link", { name: "shop#1" })).toHaveAttribute(
    "href",
    "https://github.com/acme/shop/pull/1",
  );
  const [first, second] = [await boxOf(lines.nth(1)), await boxOf(lines.nth(2))];
  expect(second.y - first.y).toBe(first.height);
  // The list goes under the bar.
  const skip = form.getByRole("button", { name: "Skip all" });
  await expect(skip).toBeInViewport({ ratio: 1 });
  await expect(lines.last()).not.toBeInViewport();

  // A key and a click both answer, and the next question opens. An arrow leaves one out.
  await page.keyboard.press("2");
  await expect(lines.first()).toHaveText(/part 1Merge anyway$/);
  await expect(open(2)).toBeVisible();
  await page.keyboard.press("ArrowDown");
  await expect(open(3)).toBeVisible();
  await form.getByRole("radio", { name: "Close it" }).click();
  await expect(lines.nth(2)).toHaveText(/part 3Close it$/);
  await expect(open(4)).toBeVisible();
  await expect(count(2)).toBeVisible();
  await lines.nth(9).click();
  await page.keyboard.press("1");
  await expect(open(11)).toBeVisible();
  const send = form.getByRole("button", { name: "Send 3 answers" });
  await expect(send).toBeVisible();

  // An answer can go away again.
  await lines.nth(2).click();
  await expect(form.getByRole("radio", { name: "Close it" })).toBeChecked();
  await form.getByRole("button", { name: "Clear" }).click();
  await expect(count(2)).toBeVisible();
  await expect(open(3)).toBeVisible();
  // To the end: the last question is whole over the bar.
  await lines.nth(19).click();
  await page.keyboard.press("ArrowDown");
  await expect(open(21)).toBeInViewport({ ratio: 1 });
  const close = form.getByRole("radio", { name: "Close it" });
  const bar = await boxOf(form.getByRole("button", { name: "Send 2 answers" }));
  const last = await boxOf(close);
  expect(last.y + last.height).toBeLessThan(bar.y);
  await page.keyboard.press("ControlOrMeta+Enter");
  const sent = receipt(page, "Answered Stalled pull requests (21)");
  await expect(sent).toBeVisible();
  // Its line does not cover the buttons of the next long list.
  const nextSkip = card(page, "The next list").getByRole("button", { name: "Skip all" });
  await expect(async () => {
    const [line, button] = [await boxOf(sent), await boxOf(nextSkip)];
    expect(line.y + line.height).toBeLessThanOrEqual(button.y);
  }).toPass({ timeout: 3_000 });
  await expect
    .poll(async () => {
      const { approvalRequest } = await api.get<{ approvalRequest: { responses: unknown } }>(
        `/api/approval-requests/${requestId}`,
      );
      return approvalRequest.responses;
    }, NEXT_POLL)
    .toEqual({ "pr-1": "Merge anyway", "pr-10": "Review" });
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

    // Reply opens a box in the card, and an empty one closes.
    const item = card(page, "Write the long report");
    const field = messageBox(item);
    const reply = bar.getByRole("button", { name: "Reply" });
    const send = bar.getByRole("button", { name: "Send" });
    const close = bar.getByRole("button", { name: "Close" });
    const title = item.getByRole("heading");
    // The card stands still again.
    await title.tap({ trial: true });
    const titlePlace = await boxOf(title);
    await reply.tap();
    await expect(field).toBeFocused();
    await expect(field).toBeInViewport({ ratio: 1 });
    // Send waits for a text, and a tap on it leaves the keyboard open.
    await expect(send).toHaveAttribute("aria-disabled", "true");
    await send.tap({ force: true });
    await page.waitForTimeout(300);
    await expect(field).toBeFocused();
    await expect(close).toBeVisible();
    await expect(bar.getByRole("link", { name: "Open session" })).toBeVisible();
    await expect(good).toHaveCount(0);
    expect(await boxOf(title)).toEqual(titlePlace);
    await title.tap();
    await expect(field).toHaveCount(0);
    await expect(good).toBeVisible();
    // The menu of iOS ends 60 px over or under a selection. The button stands behind it.
    const cite = citeButton(page);
    const lines = item.getByText("One more line of the result.");
    const stage = await boxOf(page.locator("[data-inbox-stage]"));
    const select = (line: Locator) =>
      line.evaluate((element) => window.getSelection()!.selectAllChildren(element));
    // Safari does not say when the finger leaves a handle.
    await lines.first().dispatchEvent("pointerdown", { pointerType: "touch" });
    // With no room over and under a long one, the button stands on the text, clear of both ends.
    const all = item.locator("[data-outcome-text]");
    const view = page.locator("[data-inbox-stage] > div").first();
    await view.evaluate((element) => element.scrollTo(0, element.scrollHeight));
    await select(all);
    await expect(async () => {
      const [text, button] = [await boxOf(all), await boxOf(cite)];
      const end = Math.min(text.y + text.height, stage.y + stage.height);
      expect(button.y - text.y).toBeGreaterThanOrEqual(60);
      expect(end - button.y - button.height).toBeGreaterThanOrEqual(60);
    }).toPass({ timeout: 3_000 });
    for (const [line, side] of [
      [lines.first(), "under"],
      [lines.last(), "over"],
    ] as const) {
      await select(line);
      await expect(async () => {
        const [text, button] = [await boxOf(line), await boxOf(cite)];
        const isUnder = button.y > text.y;
        expect(isUnder).toBe(side === "under");
        const [over, under] = isUnder ? [text, button] : [button, text];
        expect(under.y - over.y - over.height).toBeGreaterThanOrEqual(60);
        expect(button.y).toBeGreaterThanOrEqual(stage.y);
        expect(button.y + button.height).toBeLessThanOrEqual(stage.y + stage.height);
      }).toPass({ timeout: 3_000 });
    }
    // The keyboard leaves room for the quote.
    await cite.tap();
    await expect(field).toBeFocused();
    await keyboard(page, { offsetTop: 0, height: 300 });
    await expect(quotesOf(item)).toBeInViewport({ ratio: 1 });
    await keyboard(page, { offsetTop: 0, height: 664 });
    await item.getByRole("button", { name: "Remove citation 1" }).tap();
    await expect(field).toHaveCount(0);
    // The keyboard takes room. Who saw the end of the answer still sees it, over the box.
    const end = item.getByText("One more line of the result.").last();
    await page.keyboard.press("End");
    await expect(end).toBeInViewport({ ratio: 1 });
    await reply.tap();
    await expect(field).toBeFocused();
    await keyboard(page, { offsetTop: 0, height: 380 });
    await expect.poll(async () => (await boxOf(bar)).y).toBeLessThan(380);
    await expect(end).toBeInViewport({ ratio: 1 });
    const [line, box] = [await boxOf(end), await boxOf(field)];
    expect(line.y + line.height).toBeLessThanOrEqual(box.y);
    await keyboard(page, { offsetTop: 0, height: 664 });
    // Enter is a new line here, and the bar sends.
    await expect(field).toHaveAttribute("contenteditable", "true");
    await field.pressSequentially("Make it short");
    await field.press("Enter");
    await field.pressSequentially("And add a joke");
    await expect(bar.getByRole("button", { name: /^(Done|Reply)$/ })).toHaveCount(0);
    await expectBigControls(page);
    await send.tap();
    await expect(card(page, "Write the short report")).toBeVisible();
    await expectFreeReceipt(page);
    await receipt(page, "Sent Write the long report").getByRole("button", { name: "Undo" }).tap();
    await expect(field.locator("p")).toHaveText(["Make it short", "And add a joke"]);
    // Close only takes the keyboard away.
    await expect(close).toHaveCount(0);
    await field.tap();
    await close.tap();
    await expect(close).toHaveCount(0);
    await expect(field).not.toBeFocused();
    await expect(field.locator("p")).toHaveCount(2);

    // The keyboard of a phone makes the visible part of the page smaller, and can move it.
    await bar.getByRole("link", { name: "Open session" }).tap();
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

  test("a sheet with a field stands on the keyboard", async ({ page, api, seed, swarm }) => {
    await setFlag(api, "true");
    const sessions = await sessionRunner(api, swarm, seed!.user.id);
    await sessions.answered("Write the report", "It is ready.");
    await page.goto("/inbox");
    const field = page.getByRole("textbox", { name: "New task" });
    await page.getByRole("button", { name: /open the list$/ }).tap();
    await page.getByRole("button", { name: "New task" }).tap();
    const sheet = page.getByRole("dialog", { name: "New task" });
    await field.tap();
    await expect(field).toBeFocused();
    const tell = (event: string, visible: Record<string, number>, innerHeight: number) =>
      page.evaluate(
        ([event, visible, innerHeight]) => {
          for (const [key, value] of Object.entries(visible))
            Object.defineProperty(window.visualViewport, key, { value, configurable: true });
          window.visualViewport!.dispatchEvent(new Event(event));
          Object.defineProperty(window, "innerHeight", { value: innerHeight, configurable: true });
        },
        [event, visible, innerHeight] as const,
      );
    // The sheet slides in, and the tap on the field can return before the slide ends. Take its
    // place only when it stands at the bottom of the screen.
    await expect
      .poll(async () => {
        const box = await boxOf(sheet);
        return box.y + box.height;
      })
      .toBe(664);
    // Safari on iOS 27 tells the height, moves the page up to the field, and tells that at the end.
    const place = await boxOf(sheet);
    await tell("resize", { height: 334 }, 664);
    await page.waitForTimeout(100);
    expect(await boxOf(sheet)).toEqual(place);
    await tell("scroll", { offsetTop: 330 }, 334);
    await expect(async () => {
      const [box, text] = [await boxOf(sheet), await boxOf(field)];
      expect(Math.round(box.y + box.height)).toBe(330 + 334);
      expect(box.y).toBeGreaterThan(330);
      expect(text.y).toBeGreaterThan(330);
    }).toPass({ timeout: 3_000 });
    await sessions.close();
  });

  test("a keyboard that changes its height leaves the end of the answer over the box", async ({
    page,
    api,
    seed,
    swarm,
  }) => {
    await setFlag(api, "true");
    const sessions = await sessionRunner(api, swarm, seed!.user.id);
    await sessions.answered("Write the report", "One more line of the result.\n\n".repeat(6));
    const item = card(page, "Write the report");
    const end = item.getByText("One more line of the result.").last();
    await page.goto("/inbox");
    // All of it is in view, so the person never scrolls.
    await expect(end).toBeInViewport({ ratio: 1 });
    // The editor is here before the first tap, so the focus goes to it at once. In Safari, a second
    // change of the focus while the keyboard comes leaves an empty strip over the keyboard.
    await page.evaluate(async () => {
      const editor = () =>
        performance.getEntriesByType("resource").find(({ name }) => /composer-editor/.test(name));
      while (!editor()) await new Promise((resolve) => setTimeout(resolve, 50));
      await import(editor()!.name);
      const { dataset } = document.body;
      document.addEventListener("focusin", ({ target }) => {
        const field = target as Element;
        if (field.matches("textarea, [role=textbox]"))
          dataset.fields = `${dataset.fields ?? ""}${field.tagName} `;
      });
    });
    await phoneBar(page).getByRole("button", { name: "Reply" }).tap();
    await expect(messageBox(item)).toBeFocused();
    await expect(page.locator("body")).toHaveAttribute("data-fields", "DIV ");
    // From letters to signs, and back.
    const bar = phoneBar(page);
    for (const height of [380, 350, 380, 382]) {
      await keyboard(page, { offsetTop: 0, height });
      // The first resize waits for Safari to settle. Check each layout only
      // once the action bar has reached the requested keyboard edge.
      await expect(async () => {
        const actions = await boxOf(bar);
        expect(Math.round(actions.y + actions.height)).toBe(height);
        const [line, box] = [await boxOf(end), await boxOf(messageBox(item))];
        expect(line.y + line.height).toBeLessThanOrEqual(box.y);
      }).toPass({ timeout: 3_000 });
      await expect(end).toBeInViewport({ ratio: 1 });
    }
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
    const sheet = page.getByRole("dialog", { name: /^Later: / });
    // It is up: for 15 ms after the finger, before a person sees it, Escape still closes the list.
    await expect(sheet).toBeInViewport({ ratio: 1 });
    expect(await scrolled()).toBe(end);
    await page.keyboard.press("Escape");
    await expect(sheet).toHaveCount(0);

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

  test("a swipe does not take a message that is not sent, and says why", async ({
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
    await page.goto("/inbox");
    const list = theList(page);
    const bar = phoneBar(page);
    const row = (name: string) => list.getByRole("treeitem", { name });
    const why = receipt(page, "Your message is not sent. Send or remove it first.");
    const write = async (title: string) => {
      const field = messageBox(card(page, title));
      await bar.getByRole("button", { name: "Reply" }).tap();
      await expect(field).toHaveAttribute("contenteditable", "true");
      await field.pressSequentially("Make it shorter");
      await bar.getByRole("button", { name: "Close" }).tap();
    };
    const openList = async () => {
      await page.getByRole("button", { name: /open the list$/ }).tap();
      await expect.poll(() => topOf(list)).toBeLessThan(100);
    };
    await write("Write the plan");
    await openList();
    const plan = row("Write the plan");
    await swipe(page, plan, -140);
    await expect(why).toBeVisible();
    await expect(plan).toBeVisible();

    // Alone in a selection, Done looks off, and a tap says why.
    await expect(why).toHaveCount(0, NEXT_POLL);
    const [top, acts] = [selectBar(page).first(), selectBar(page).last()];
    await hold(page, plan, () => expect(top).toContainText("1 selected"));
    const done = acts.getByRole("button", { name: "Done" });
    await expect(done).toBeDisabled();
    await done.tap({ force: true });
    await expect(why).toBeVisible();
    await acts.getByRole("button", { name: "Cancel" }).tap();

    // A stack says how many lines go, and stays with the others.
    const stack = row("Answers for your other tools");
    await stack.tap();
    await bar.getByRole("button", { name: "One by one" }).tap();
    await expect(card(page, "Count the shelf 3")).toBeVisible();
    await write("Count the shelf 3");
    await page.keyboard.press("j");
    await write("Count the shelf 2");
    await page.getByRole("button", { name: "Back to Answers for your other tools 3" }).tap();
    await openList();
    await swipe(page, stack, -140, () => expect(stack).toContainText("Done 1"));
    await expect(receipt(page, "Done Count the shelf 1")).toBeVisible();
    // The row did not leave first: it would come back after 1.2 s.
    expect((await boxOf(stack)).height).toBeGreaterThanOrEqual(44);
    await expect(
      receipt(page, "2 messages are not sent. Send or remove them first."),
    ).toBeVisible();
    await expect(stack).toContainText("Answers for your other tools (2)");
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
  await item.getByRole("link", { name: "Open session" }).click();
  await (await panelComposer(panel)).click();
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

  // The card and the session have one message, with its quotes.
  await page.keyboard.press("r");
  await page.keyboard.type("Add a joke");
  await page.keyboard.press("Escape");
  await page.keyboard.press("o");
  const field = await panelComposer(sidePanel(page));
  await expect(field).toHaveText("Add a joke");
  const result = sidePanel(page).getByText(`The result of ${title}`);
  await result.evaluate((element) => window.getSelection()!.selectAllChildren(element));
  await page.keyboard.press("c");
  await expect(sidePanel(page).getByRole("group", { name: "Cited excerpts" })).toBeVisible();
  // There is one box at a time: the one of the open session, and then the one of the card.
  await expect(messageBox(open)).toHaveCount(0);
  await expect(page.getByRole("dialog", { name: "Outcome selection" })).toHaveCount(0);
  await expect(field).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(messageBox(open)).toHaveText("Add a joke");
  await expect(open.getByRole("group", { name: "Cited excerpts" })).toHaveText(
    `The result of ${title}`,
  );
  // The keys of the inbox are letters in both.
  await page.keyboard.press("r");
  await page.keyboard.type(", and keep");
  await expect(messageBox(open)).toHaveText("Add a joke, and keep");
  await page.keyboard.press("Escape");
  await page.keyboard.press("o");
  await (await panelComposer(sidePanel(page))).click();
  await page.keyboard.press("ControlOrMeta+ArrowRight");
  await followUp(sidePanel(page), " the end");
  await expect(field).toHaveText("Add a joke, and keep the end");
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
  await (await panelComposer(panel)).click();
  await followUp(panel, "Make it short");
  await page.getByRole("button", { name: /^Next: / }).click();
  await isOpen(next);
  await expect(session(next)).toBeVisible();
  await expect(panel.getByRole("textbox", { name: "Follow up" })).toBeVisible();
  await page.keyboard.press("k");
  await isOpen(title);
  const field = panel.getByRole("textbox", { name: "Follow up" });
  await expect(field).toHaveText("Make it short");
  // The card knows it too, and does not take the focus.
  await expect(
    card(page, title).getByRole("button", { name: "Send in the session" }),
  ).toBeVisible();
  await page.keyboard.press("j");
  await isOpen(next);
  await page.keyboard.press("k");
  await isOpen(title);

  // It does not go out at first. Retry counts as sent.
  await field.click();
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
  await page.keyboard.press("o");
  await (await panelComposer(sidePanel(page))).click();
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

  await answers.getByRole("link", { name: "Open session" }).click();
  await (await panelComposer(sheet)).click();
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
