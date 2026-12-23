import { randomUUID } from "node:crypto";
import type { Locator, Page } from "@playwright/test";
import { expect, test } from "../fixtures";

/**
 * Opening a long session: the newest turns mount first, older ones on the way up, and the
 * extras of the tasks (files, citations, UI specs, steering messages) after their text.
 */

const PARAGRAPH = "The report covers the checks, the open questions and the next step. ".repeat(4);

interface Swarm {
  apiUrl: string;
  apiKey: string;
}

interface Api {
  get<T>(path: string): Promise<T>;
  post<T>(path: string, body: unknown): Promise<T>;
}

/** Creates tasks for one agent and finishes them, oldest first. */
async function taskRunner(api: Api, swarm: Swarm, userId: string) {
  const { id: agentId } = await api.post<{ id: string }>("/api/agents", {
    name: `open-worker-${randomUUID().slice(0, 8)}`,
    isLead: false,
  });
  const headers = {
    Authorization: `Bearer ${swarm.apiKey}`,
    "Content-Type": "application/json",
    "X-Agent-ID": agentId,
  };
  const start = async (task: string, extra: Record<string, unknown> = {}) => {
    const { id } = await api.post<{ id: string }>("/api/tasks", {
      task,
      source: "ui",
      requestedByUserId: userId,
      agentId,
      routingReason: "human_pinned",
      tags: ["e2e"],
      ...extra,
    });
    expect((await fetch(`${swarm.apiUrl}/api/poll`, { headers })).ok).toBe(true);
    return id;
  };
  const finish = async (id: string, output: string) => {
    const response = await fetch(`${swarm.apiUrl}/api/tasks/${id}/finish`, {
      method: "POST",
      headers,
      body: JSON.stringify({ status: "completed", output }),
    });
    expect(response.ok).toBe(true);
  };
  return { start, finish };
}

/** A finished session of `turns` messages, each with its answer. Returns the task ids. */
async function longSession(
  api: Api,
  swarm: Swarm,
  userId: string,
  turns: number,
  paragraphs: number,
) {
  const { start, finish } = await taskRunner(api, swarm, userId);
  const ids: string[] = [];
  const steps: string[] = [];
  for (let turn = 0; turn < turns; turn++) {
    const id = await start(`Question ${turn} of a long session`, {
      ...(turn > 0 ? { parentTaskId: ids[turn - 1] } : {}),
    });
    ids.push(id);
    await finish(
      id,
      [`Answer ${turn} is here.`, ...Array(paragraphs).fill(PARAGRAPH)].join("\n\n"),
    );
    // Two worker steps in the second turn: they fold into one closed group.
    for (const name of turn === 1 ? ["first", "second"] : []) {
      const step = await start(`The ${name} step`, {
        source: "api",
        parentTaskId: id,
        taskType: name,
      });
      await finish(step, `The ${name} step is done.`);
      steps.push(step);
    }
  }
  // A finished step gives the lead a follow-up, which would keep its turn open.
  const { chain } = await api.get<{ chain: { id: string; finishedAt?: string }[] }>(
    `/api/sessions/${ids[0]}`,
  );
  for (const task of chain) {
    if (!task.finishedAt) await api.post(`/api/tasks/${task.id}/cancel`, {});
  }
  return { rootId: ids[0]!, ids, steps };
}

const answer = (page: Page, turn: number) =>
  page.getByText(`Answer ${turn} is here.`, { exact: true });
const loadOlder = (page: Page) => page.getByRole("button", { name: /^Load older/ });

/** Runs `read` on the element that scrolls the turns. */
function scroller(turn: Locator) {
  const run = <T>(read: (el: Element) => T) =>
    turn.evaluate((node, source) => {
      let el = node.parentElement!;
      while (!/(auto|scroll)/.test(getComputedStyle(el).overflowY)) el = el.parentElement!;
      return new Function("el", `return (${source})(el)`)(el);
    }, read.toString()) as Promise<T>;
  return {
    fromEnd: () => run((el) => el.scrollHeight - el.scrollTop - el.clientHeight),
    overflow: () => run((el) => el.scrollHeight - el.clientHeight),
    top: () => run((el) => el.scrollTop),
    toTop: () =>
      run((el) => {
        el.scrollTop = 0;
      }),
  };
}

test.beforeEach(({ seed, isMobile }) => {
  test.skip(!seed, "remote run without seed");
  test.skip(isMobile, "desktop layout");
});

test("a long session opens at its end with the newest turns, and loads older ones in place", async ({
  page,
  api,
  swarm,
  seed,
  clean,
}) => {
  const turns = 16;
  const { rootId } = await longSession(api, swarm, seed!.user.id, turns, 8);
  await page.goto(`/sessions/${rootId}`);
  await expect(answer(page, turns - 1)).toBeVisible();
  await expect(loadOlder(page)).toHaveText("Load older (12)");
  await expect(answer(page, 11)).toHaveCount(0);
  const view = scroller(answer(page, turns - 1));
  await expect.poll(view.fromEnd).toBeLessThan(2);

  // Near the top: older turns mount, and the turn on screen does not move.
  const first = answer(page, 12);
  await view.toTop();
  const before = (await first.boundingBox())!.y;
  await expect(answer(page, 11)).toHaveCount(1);
  expect(Math.abs((await first.boundingBox())!.y - before)).toBeLessThan(2);
  await expect(loadOlder(page)).toHaveText("Load older (8)");

  // A switch to another session and back keeps the place.
  const place = await view.top();
  expect(place).toBeGreaterThan(0);
  const other = await longSession(api, swarm, seed!.user.id, 1, 1);
  await page.goto(`/sessions/${rootId}?tabs=${rootId},${other.rootId}`);
  await expect(answer(page, turns - 1)).toBeVisible();
  await view.toTop();
  await expect(answer(page, 11)).toHaveCount(1);
  const kept = await view.top();
  await page.getByRole("tab").nth(1).click();
  await expect(answer(page, 0)).toBeVisible();
  await page.getByRole("tab").nth(0).click();
  await expect(first).toBeVisible();
  expect(Math.abs((await view.top()) - kept)).toBeLessThan(2);

  await page.getByRole("button", { name: "Jump to latest" }).click();
  await expect.poll(view.fromEnd).toBeLessThan(2);
  await clean.assertClean();
});

test("the Load older button works from the keyboard and keeps the place", async ({
  page,
  api,
  swarm,
  seed,
  clean,
}) => {
  // Without the observer only the button loads older turns.
  await page.addInitScript(() => {
    window.IntersectionObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
      takeRecords() {
        return [];
      }
    } as unknown as typeof IntersectionObserver;
  });
  const { rootId } = await longSession(api, swarm, seed!.user.id, 14, 8);
  await page.goto(`/sessions/${rootId}`);
  const button = loadOlder(page);
  await expect(button).toHaveText("Load older (10)");
  await button.focus();
  const first = answer(page, 10);
  const before = (await first.boundingBox())!.y;
  await page.keyboard.press("Enter");
  await expect(button).toHaveText("Load older (6)");
  await expect(button).toBeFocused();
  expect(Math.abs((await first.boundingBox())!.y - before)).toBeLessThan(2);
  await page.keyboard.press("Enter");
  await expect(button).toHaveText("Load older (2)");
  await page.keyboard.press("Enter");
  await expect(answer(page, 0)).toHaveCount(1);
  await expect(button).toHaveCount(0);
  await clean.assertClean();
});

test("an old turn with running work mounts after the newest turns", async ({
  page,
  api,
  swarm,
  seed,
  clean,
}) => {
  const { rootId, ids } = await longSession(api, swarm, seed!.user.id, 14, 8);
  const { start } = await taskRunner(api, swarm, seed!.user.id);
  const running = await start("Still at it", { source: "api", parentTaskId: ids[2] });
  await page.goto(`/sessions/${rootId}`);
  const newest = answer(page, 13);
  await expect(newest).toBeVisible();
  await expect(page.locator(`[data-shows-task="${running}"]`)).toHaveCount(1);
  await expect.poll(scroller(newest).fromEnd).toBeLessThan(2);
  await clean.assertClean();
});

test("turns shorter than the screen fill it", async ({ page, api, swarm, seed, clean }) => {
  await page.setViewportSize({ width: 1280, height: 1400 });
  const { rootId } = await longSession(api, swarm, seed!.user.id, 20, 0);
  await page.goto(`/sessions/${rootId}`);
  await expect(answer(page, 19)).toBeVisible();
  await expect.poll(scroller(answer(page, 19)).overflow).toBeGreaterThan(0);
  await expect(answer(page, 19)).toBeInViewport();
  await clean.assertClean();
});

test("a link to a task in an older turn mounts it, unfolds its step and scrolls to it", async ({
  page,
  api,
  swarm,
  seed,
  clean,
}) => {
  const { rootId, steps } = await longSession(api, swarm, seed!.user.id, 14, 8);
  await page.goto(`/sessions/${rootId}?task=${steps[1]}`);
  const step = page.locator(`[data-shows-task="${steps[1]}"]`);
  await expect(step).toBeInViewport({ timeout: 15_000 });
  await expect(page.getByRole("dialog")).toBeVisible();
  // Nothing pulls the view back to the end.
  await page.waitForTimeout(500);
  await expect(step).toBeInViewport();
  await page.getByRole("dialog").getByRole("button", { name: "Close" }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(step).toBeInViewport();
  await expect(page.getByRole("button", { name: "Jump to latest" })).toBeVisible();
  await clean.assertClean();
});

/** The newest task of a session response gets this file. */
const FILE = {
  id: randomUUID(),
  kind: "shared-fs",
  providerId: "local-fs",
  name: "late-report.txt",
  path: "/files/late-report.txt",
  mimeType: "text/plain",
  sizeBytes: 42,
  intent: "user-upload",
  createdAt: "2026-12-17T10:00:00.000Z",
};

/** GET paths of the page that belong to one task's extras. */
function perTaskExtras(page: Page): string[] {
  const paths: string[] = [];
  page.on("request", (request) => {
    const { pathname } = new URL(request.url());
    if (/\/(files|steering-messages|citations)$/.test(pathname)) paths.push(pathname);
  });
  return paths;
}

test("the text shows while the extras still load, and they fill in at the end", async ({
  page,
  api,
  swarm,
  seed,
  clean,
}) => {
  const { rootId, ids } = await longSession(api, swarm, seed!.user.id, 8, 8);
  const newest = ids.at(-1)!;
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let extrasRequests = 0;
  await page.route(`**/api/sessions/${rootId}/extras`, async (route) => {
    extrasRequests++;
    const response = await route.fetch({ maxRetries: 2 });
    const body = await response.json();
    body.tasks[newest].attachments = [{ ...FILE, taskId: newest }];
    await held;
    await route.fulfill({ response, json: body });
  });
  const waterfall = perTaskExtras(page);

  await page.goto(`/sessions/${rootId}`);
  await expect(answer(page, 7)).toBeVisible();
  const view = scroller(answer(page, 7));
  await expect.poll(view.fromEnd).toBeLessThan(2);
  await expect.poll(() => extrasRequests).toBe(1);
  await expect(page.getByText(FILE.name)).toHaveCount(0);

  release();
  await expect(page.getByText(FILE.name)).toBeVisible();
  // The view stays at the end: the late file moved nothing out of it.
  await expect.poll(view.fromEnd).toBeLessThan(2);
  expect(extrasRequests).toBe(1);
  expect(waterfall).toEqual([]);
  await clean.assertClean();
});

test("failed extras leave the text, and the next poll brings them", async ({
  page,
  api,
  swarm,
  seed,
}) => {
  const { rootId, ids } = await longSession(api, swarm, seed!.user.id, 4, 2);
  const newest = ids.at(-1)!;
  await page.route(`**/api/sessions/${rootId}/extras`, (route) =>
    route.fulfill({ status: 500, json: { error: "extras are down" } }),
  );
  // The full response, which only a poll asks for.
  await page.route(`**/api/sessions/${rootId}`, async (route) => {
    const response = await route.fetch({ maxRetries: 2 });
    const body = await response.json();
    for (const task of body.chain) {
      if (task.id === newest) task.attachments = [{ ...FILE, taskId: newest }];
    }
    await route.fulfill({ response, json: body });
  });
  const waterfall = perTaskExtras(page);
  await page.goto(`/sessions/${rootId}`);
  await expect(answer(page, 3)).toBeVisible();
  await expect(page.getByText(FILE.name)).toBeVisible({ timeout: 20_000 });
  await expect(answer(page, 3)).toBeVisible();
  expect(waterfall).toEqual([]);
});

test("a running task loads its text, then its transcript, then the extras", async ({
  page,
  api,
  swarm,
  seed,
}) => {
  const { start } = await taskRunner(api, swarm, seed!.user.id);
  const title = `Watch this run ${randomUUID().slice(0, 8)}`;
  const id = await start(title);
  const order: string[] = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (request.method() !== "GET") return;
    if (url.pathname === `/api/sessions/${id}`) order.push(`task ${url.search}`);
    if (url.pathname === `/api/tasks/${id}/session-logs`) order.push("transcript");
    if (url.pathname === `/api/sessions/${id}/extras`) order.push("extras");
  });
  // A transcript that never answers and extras that fail do not hold the task back.
  await page.route(`**/api/tasks/${id}/session-logs*`, () => {});
  await page.route(`**/api/sessions/${id}/extras`, (route) => route.abort());
  await page.goto(`/sessions/${id}`);
  await expect(page.locator('[data-slot="swarm-turn"]')).toBeVisible();
  await expect(page.getByRole("heading", { level: 2, name: title })).toBeVisible();
  // The session can load twice: once more when the dashboard user is known.
  await expect
    .poll(() => [...new Set(order)].slice(0, 3))
    .toEqual(["task ?view=core", "transcript", "extras"]);
});
