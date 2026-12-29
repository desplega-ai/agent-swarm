import { randomUUID } from "node:crypto";
import type { Locator } from "@playwright/test";
import { expect, test } from "../fixtures";
import { hold, swipe } from "../fixtures/touch";

/**
 * Sessions v2 (`apps/ui/src/components/sessions-v2/`): the sidebar tree, triage, the move
 * dialog, the Legacy toggle, and the phone screens.
 *
 * - The test API runs with `SWARM_DEV_MODE=true` (`boot/sut.ts`). It is older than
 *   `SESSIONS_V2_MIN_VERSION`, and dev mode opens the version gate.
 * - The `storageState` fixture turns the first-run guide off, so its dialog does not block clicks.
 * - One API serves each Playwright worker. Tests that share a worker, and `--repeat-each`,
 *   reuse it. So a test that changes a session's state starts its own session first, and the
 *   seeded chain stays read-only.
 * - The sidebar tree is flat: `level` gives the depth. A row shows only while its container is
 *   open, so "hidden while folded, visible once open" proves which container holds it.
 */

interface SwarmTarget {
  apiUrl: string;
  apiKey: string;
}

interface StartedSession {
  id: string;
  title: string;
}

/** A new session that `userId` starts: unread, in No group, and the newest row in the Inbox. */
async function startSession(
  api: { post<T>(path: string, body: unknown): Promise<T> },
  userId: string,
  name: string,
): Promise<StartedSession> {
  const title = `e2e v2 ${name} ${randomUUID().slice(0, 8)}`;
  const task = await api.post<{ id: string }>("/api/tasks", {
    task: title,
    source: "ui",
    requestedByUserId: userId,
    tags: ["e2e"],
  });
  return { id: task.id, title };
}

/** The session as `userId` sees it: the read state and the root key that the server stores. */
async function sessionFor(swarm: SwarmTarget, userId: string, rootId: string) {
  const response = await fetch(`${swarm.apiUrl}/api/sessions/${rootId}`, {
    headers: { Authorization: `Bearer ${swarm.apiKey}`, "x-swarm-user-id": userId },
  });
  if (!response.ok) throw new Error(`GET /api/sessions/${rootId} failed: ${response.status}`);
  return (await response.json()) as { root: { key: string }; readState?: string };
}

/** A session row of the tree: level 2, under a section or a top-level group. */
function sessionRow(tree: Locator, name: string): Locator {
  return tree.getByRole("treeitem", { name, level: 2 });
}

/**
 * Open a container row (Inbox, Done, a group), named by its label before the counts. A click
 * on an open container would fold it. The click goes to the visible name, which has no role
 * of its own: a group row shows its "Group actions" and "New session" buttons on hover, and
 * the middle of the row can be one of them.
 */
async function expand(scope: Locator, name: string): Promise<void> {
  const row = scope.getByRole("treeitem", { name: new RegExp(`^${name}(,|$)`), level: 1 });
  await expect(row).toBeVisible();
  if ((await row.getAttribute("aria-expanded")) !== "true") {
    await row.getByText(name, { exact: true }).click();
  }
  await expect(row).toHaveAttribute("aria-expanded", "true");
}

test.describe("desktop", () => {
  test.beforeEach(({ seed, isMobile }) => {
    test.skip(!seed, "remote run without seed");
    test.skip(isMobile, "desktop layout, see the phone test");
  });

  test("cites selected outcome text in a follow-up", async ({ page, api, swarm, seed, clean }) => {
    const { id: agentId } = await api.post<{ id: string }>("/api/agents", {
      name: `citation-worker-${randomUUID().slice(0, 8)}`,
      isLead: false,
    });
    const session = await api.post<{ id: string }>("/api/tasks", {
      task: "Summarize the cleanup work",
      source: "ui",
      requestedByUserId: seed!.user.id,
      agentId,
      routingReason: "human_pinned",
    });
    const output = "The **cleanup goal is paused** for now.\n\nA second passage.";
    const headers = {
      Authorization: `Bearer ${swarm.apiKey}`,
      "Content-Type": "application/json",
      "X-Agent-ID": agentId,
    };
    const poll = await fetch(`${swarm.apiUrl}/api/poll`, { headers });
    expect(poll.ok).toBe(true);
    const response = await fetch(`${swarm.apiUrl}/api/tasks/${session.id}/finish`, {
      method: "POST",
      headers,
      body: JSON.stringify({ status: "completed", output }),
    });
    expect(response.ok).toBe(true);
    expect((await response.json()).task.output).toBe(output);
    await page.goto(`/sessions/${session.id}`);

    const select = (passage: Locator) =>
      passage.evaluate((element) => {
        const range = document.createRange();
        range.selectNodeContents(element);
        const selection = window.getSelection()!;
        selection.removeAllRanges();
        selection.addRange(range);
      });

    await select(page.getByText("cleanup goal is paused", { exact: true }));
    const cite = page.getByRole("button", { name: "Cite", exact: true });
    await cite.click();
    const excerpt = page.getByRole("group", { name: "Cited excerpts" });
    await expect(excerpt).toContainText("cleanup goal is paused");
    const composer = page.getByRole("textbox", { name: "Follow up…" });
    await expect(composer).toBeFocused();
    await composer.fill("What needs to happen next?");

    // The button of the first passage is still closing: it is visible, but C does nothing.
    await expect(cite).toHaveCount(0);
    const secondPassage = page.getByText("A second passage.", { exact: true });
    await secondPassage.click();
    await select(secondPassage);
    await expect(cite).toBeVisible();
    await page.keyboard.press("c");
    await expect(excerpt).toContainText("A second passage.");
    await page.reload();
    await expect(excerpt).toContainText("cleanup goal is paused");
    await expect(composer).toContainText("What needs to happen next?");
    await excerpt.getByRole("button", { name: "Remove citation 2" }).click();
    await expect(excerpt).not.toContainText("A second passage.");

    const sent = page.waitForRequest(
      (request) => request.method() === "POST" && new URL(request.url()).pathname === "/api/tasks",
    );
    await page.getByRole("button", { name: "Follow up", exact: true }).click();
    expect((await sent).postDataJSON().task).toBe(
      "> cleanup goal is paused\n\nWhat needs to happen next?",
    );
    await expect(excerpt).toBeHidden();
    await clean.assertClean();
  });

  test("a lead turn that ends while the person types keeps the composer focused", async ({
    page,
    api,
    seed,
    clean,
  }) => {
    // A lead task that has not ended: the composer is the steer box.
    const session = await api.post<{ id: string }>("/api/tasks", {
      task: "Draft the release notes",
      source: "ui",
      requestedByUserId: seed!.user.id,
      agentId: seed!.agents.lead,
      routingReason: "human_pinned",
    });
    // The test API turns steering off; the dashboard reads the flag from stats.
    await page.route("**/api/stats", async (route) => {
      // The steer box polls stats, so a reused keep-alive socket the API already closed
      // fails as ECONNRESET ("socket hang up"). maxRetries retries exactly that error.
      const response = await route.fetch({ maxRetries: 2 });
      return route.fulfill({
        response,
        json: { ...(await response.json()), steeringEnabled: true },
      });
    });
    await page.goto(`/sessions/${session.id}`);

    const box = page.locator("form").getByRole("textbox");
    await expect(page.getByRole("button", { name: "Steer", exact: true })).toBeVisible();
    await box.click();
    await page.keyboard.type("half a thought");
    const steerEditor = await box.elementHandle();

    // The turn ends: the next poll swaps the steer box for the follow-up dock, a new editor.
    await api.post(`/api/tasks/${session.id}/cancel`, {});
    await expect
      .poll(() => steerEditor!.evaluate((element) => element.isConnected), { timeout: 15_000 })
      .toBe(false);
    await expect(box).toBeFocused();
    await page.keyboard.type(", and more");
    await expect(box).toContainText("half a thought, and more");
    await clean.assertClean();
  });

  test("a follow-up with a file shows in the session while the file uploads", async ({
    page,
    api,
    seed,
    clean,
  }) => {
    const session = await startSession(api, seed!.user.id, "upload");
    await api.post(`/api/tasks/${session.id}/cancel`, {});

    // Hold the upload: the turn must show before it finishes.
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route("**/api/fs/tasks/*/files?*", async (route) => {
      if (route.request().method() !== "POST") return route.fallback();
      await held;
      return route.fulfill({
        status: 201,
        json: { id: randomUUID(), name: "notes.txt", intent: "user-upload" },
      });
    });
    // The test API has no file store: the draft's file list comes back empty.
    await page.route("**/api/fs/tasks/*/files", (route) =>
      route.request().method() === "GET"
        ? route.fulfill({ json: { attachments: [] } })
        : route.fallback(),
    );
    await page.goto(`/sessions/${session.id}`);

    const box = page.locator("form").getByRole("textbox");
    await box.click();
    await page.keyboard.type("see the attached notes");
    await page.locator('input[type="file"]').setInputFiles({
      name: "notes.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("notes"),
    });
    await page.getByRole("button", { name: "Follow up", exact: true }).click();

    const turn = page.getByRole("region", { name: "Your message" }).filter({
      hasText: "see the attached notes",
    });
    await expect(turn).toContainText("Uploading files…");
    await expect(box).not.toContainText("see the attached notes");

    release();
    await expect(turn).not.toContainText("Uploading files…", { timeout: 15_000 });
    await clean.assertClean();
  });

  test("the tree shows the seeded group and its shared session", async ({ page, seed, clean }) => {
    const { title, groupName, teammate } = seed!.sessionChain;
    await page.goto("/sessions");
    const tree = page.getByRole("tree", { name: "Sessions" });
    // Inside its group a row does not name the group ("In <group>"), unlike the Inbox row.
    const inGroup = sessionRow(
      tree,
      `${title}. With you, ${teammate.name}. Shared with ${teammate.name} (can view)`,
    );
    await expect(inGroup).toBeHidden();

    await expand(page.getByRole("group", { name: /^My groups/ }), groupName);
    await expect(inGroup).toBeVisible();
    await clean.assertClean();
  });

  test("opening a session marks it read", async ({ page, api, swarm, seed, clean }) => {
    const session = await startSession(api, seed!.user.id, "read");
    // A running session hides the dot (the spinner says it); a settled one shows it.
    await api.post(`/api/tasks/${session.id}/cancel`, {});
    await page.goto("/sessions");
    const row = sessionRow(page.getByRole("tree", { name: "Sessions" }), session.title);
    await expect(row).toHaveAccessibleName(/^Unread\. /);

    await row.click();
    await expect(page).toHaveURL(new RegExp(`/sessions/${session.id}(\\?|$)`));
    await expect(page.getByRole("heading", { level: 2, name: session.title })).toBeVisible();
    await expect(row).not.toHaveAccessibleName(/^Unread\. /);
    await expect
      .poll(async () => (await sessionFor(swarm, seed!.user.id, session.id)).readState)
      .toBe("read");
    await clean.assertClean();
  });

  test("Delete permanently removes only the selected Done session", async ({
    page,
    api,
    swarm,
    seed,
  }) => {
    const keep = await startSession(api, seed!.user.id, "keep");
    const session = await startSession(api, seed!.user.id, "delete");
    await page.goto(`/sessions/${session.id}`);
    const trash = page.getByRole("button", { name: "Delete session", exact: true });
    await trash.click();
    const dialog = page.getByRole("alertdialog");
    await expect(dialog).toContainText(session.title);
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await trash.click();
    await dialog.getByRole("button", { name: "Delete permanently" }).click();
    await expect(dialog.getByRole("alert")).toContainText("Finish or cancel");
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await api.post(`/api/tasks/${session.id}/cancel`, {});
    await page.getByRole("group", { name: "Triage" }).getByRole("button", { name: "Done" }).click();
    await expect
      .poll(async () => (await sessionFor(swarm, seed!.user.id, session.id)).readState)
      .toBe("done");
    await expand(page.getByRole("tree", { name: "Sessions" }), "Done");
    await trash.click();
    await dialog.getByRole("button", { name: "Delete permanently" }).click();
    await expect(page.getByText("Session deleted", { exact: true })).toBeVisible();
    await expect(page).not.toHaveURL(new RegExp(session.id));
    await page.reload();
    await expect(page.getByText(session.title)).toHaveCount(0);
    const response = await fetch(`${swarm.apiUrl}/api/sessions/${session.id}`, {
      headers: { Authorization: `Bearer ${swarm.apiKey}`, "x-swarm-user-id": seed!.user.id },
    });
    expect(response.status).toBe(404);
    await sessionFor(swarm, seed!.user.id, keep.id);
  });

  test("Done moves the session to Done", async ({ page, api, swarm, seed, clean }) => {
    const session = await startSession(api, seed!.user.id, "done");
    await page.goto(`/sessions/${session.id}`);
    // Opening the session writes the read mark first. Let it land, so the Done write is the last one.
    await expect
      .poll(async () => (await sessionFor(swarm, seed!.user.id, session.id)).readState)
      .toBe("read");
    const tree = page.getByRole("tree", { name: "Sessions" });
    // The Inbox is open. Done and No group start folded.
    const row = sessionRow(tree, session.title);
    await expect(row).toBeVisible();

    const done = page.getByRole("group", { name: "Triage" }).getByRole("button", { name: "Done" });
    await expect(done).toHaveAttribute("aria-pressed", "false");
    await done.click();
    await expect(done).toHaveAttribute("aria-pressed", "true");
    // Out of the Inbox, and in Done: the row comes back when Done opens.
    await expect(row).toBeHidden();
    await expand(tree, "Done");
    await expect(row).toBeVisible();
    await expect
      .poll(async () => (await sessionFor(swarm, seed!.user.id, session.id)).readState)
      .toBe("done");
    await clean.assertClean();
  });

  test("the move dialog moves a session into a group", async ({
    page,
    api,
    swarm,
    seed,
    clean,
  }) => {
    const { groupKey, groupName } = seed!.sessionChain;
    const session = await startSession(api, seed!.user.id, "move");
    await page.goto(`/sessions/${session.id}`);
    await expect(page.getByRole("heading", { level: 2, name: session.title })).toBeVisible();

    await page
      .getByRole("group", { name: "Triage" })
      .getByRole("button", { name: "Move to group" })
      .click();
    const dialog = page.getByRole("dialog", { name: "Move to group" });
    await dialog.getByRole("combobox").fill(groupName);
    await dialog.getByRole("option", { name: groupName, exact: true }).click();
    await expect(dialog).toBeHidden();

    await expect
      .poll(async () => (await sessionFor(swarm, seed!.user.id, session.id)).root.key)
      .toBe(groupKey);
    // The pane header crumb names the new group.
    await expect(
      page
        .getByRole("tabpanel", { name: session.title })
        .getByRole("button", { name: groupName, exact: true }),
    ).toBeVisible();
    // Filed into a group, the session leaves the Inbox and shows under the group only.
    const tree = page.getByRole("tree", { name: "Sessions" });
    await expect(sessionRow(tree, `${session.title}. In ${groupName}.`)).toBeHidden();
    await expand(tree, groupName);
    await expect(sessionRow(tree, session.title)).toHaveCount(1);
    await clean.assertClean();
  });

  test("the pane crumb of a session in a shared Slack thread opens its channel", async ({
    page,
    api,
    seed,
    clean,
  }) => {
    // Two owned roots in one Slack thread: the server nests them as a thread group.
    const run = randomUUID().slice(0, 8);
    const prefix = `e2e v2 thread ${run}`;
    const key = `shared/slack/c0e2e${run}/thread:1729000000.${run}/`;
    const roots: { id: string }[] = [];
    for (const name of ["a", "b"]) {
      roots.push(
        await api.post<{ id: string }>("/api/tasks", {
          task: `${prefix} ${name}`,
          source: "slack",
          key,
          requestedByUserId: seed!.user.id,
          tags: ["e2e"],
        }),
      );
    }
    await page.addInitScript(() =>
      localStorage.setItem("swarm:v1:sessions-v2:shown-sources", "ui,slack"),
    );
    await page.goto(`/sessions/${roots[0]!.id}`);
    const tree = page.getByRole("tree", { name: "Sessions" });
    // The thread's sessions list in their channel, and the folded Slack section hides them.
    // Unread session rows start with "Unread.", so this name is not anchored.
    const rows = tree.getByRole("treeitem", { name: new RegExp(prefix), level: 3 });
    await expect(rows).toHaveCount(0);

    await page
      .getByRole("tabpanel", { name: `${prefix} a` })
      .getByRole("button", { name: new RegExp(`^Slack › ${prefix}`) })
      .click();
    // The crumb opens the channel: both thread sessions are rows of its one list, no thread row.
    await expect(rows).toHaveCount(2);
    await expect(tree.getByRole("treeitem", { name: new RegExp(prefix), level: 4 })).toHaveCount(0);
    await clean.assertClean();
  });

  test("hidden retained pane pauses per-task polling while split panes stay live", async ({
    page,
    api,
    swarm,
    seed,
    clean,
  }) => {
    // Enable steering in stats so /steering-messages polling is exercised too.
    await page.route("**/api/stats", async (route) => {
      const response = await route.fetch({ maxRetries: 2 });
      const body = (await response.json()) as Record<string, unknown>;
      await route.fulfill({ response, json: { ...body, steeringEnabled: true } });
    });

    // Running session A: root in_progress (claimed by a worker) + pending child.
    const { id: workerId } = await api.post<{ id: string }>("/api/agents", {
      name: `live-poll-worker-${randomUUID().slice(0, 8)}`,
      isLead: false,
    });
    const run = randomUUID().slice(0, 8);
    const titleA = `e2e v2 live-a ${run}`;
    const rootA = await api.post<{ id: string }>("/api/tasks", {
      task: titleA,
      source: "ui",
      requestedByUserId: seed!.user.id,
      agentId: workerId,
      routingReason: "human_pinned",
      tags: ["e2e"],
    });
    const pollRes = await fetch(`${swarm.apiUrl}/api/poll`, {
      headers: { Authorization: `Bearer ${swarm.apiKey}`, "X-Agent-ID": workerId },
    });
    expect(pollRes.ok).toBe(true);
    const childA = await api.post<{ id: string }>("/api/tasks", {
      task: `${titleA} pending child`,
      source: "ui",
      requestedByUserId: seed!.user.id,
      parentTaskId: rootA.id,
      tags: ["e2e"],
    });

    // Settled session B to switch to.
    const sessionB = await startSession(api, seed!.user.id, "live-b");
    await api.post(`/api/tasks/${sessionB.id}/cancel`, {});

    const aTaskIds = new Set([rootA.id, childA.id]);
    const isPerTaskRequestForA = (url: string) => {
      const path = new URL(url).pathname;
      for (const id of aTaskIds) {
        if (
          path === `/api/tasks/${id}` ||
          path === `/api/tasks/${id}/session-logs` ||
          path === `/api/tasks/${id}/steering-messages` ||
          path === `/api/fs/tasks/${id}/files`
        ) {
          return true;
        }
      }
      return false;
    };

    const activeReqs: string[] = [];
    let recordingHidden = false;
    const hiddenReqs: string[] = [];
    let recordingSplit = false;
    const splitReqs: string[] = [];
    page.on("request", (req) => {
      if (req.method() !== "GET" || !isPerTaskRequestForA(req.url())) return;
      const path = new URL(req.url()).pathname;
      activeReqs.push(path);
      if (recordingHidden) hiddenReqs.push(path);
      if (recordingSplit) splitReqs.push(path);
    });

    await page.goto(`/sessions/${rootA.id}`);
    await expect(page.getByRole("heading", { level: 2, name: titleA })).toBeVisible();
    // Wait until A's initial live per-task fetches have fired.
    await expect
      .poll(() => ({
        task: activeReqs.some((p) => p === `/api/tasks/${rootA.id}`),
        logs: activeReqs.some((p) => p === `/api/tasks/${rootA.id}/session-logs`),
        steering: activeReqs.some((p) => p === `/api/tasks/${rootA.id}/steering-messages`),
        files: activeReqs.some((p) => p === `/api/fs/tasks/${rootA.id}/files`),
      }))
      .toEqual({ task: true, logs: true, steering: true, files: true });

    // Switch to B via the sidebar so A stays mounted as a hidden kept-alive tab.
    const tree = page.getByRole("tree", { name: "Sessions" });
    await sessionRow(tree, sessionB.title).click();
    await expect(page.getByRole("heading", { level: 2, name: sessionB.title })).toBeVisible();
    await expect(page.locator("[data-session-pane-hidden]")).toHaveCount(1);

    // Wait past any in-flight request, then observe 12 s (>2 poll ticks for 4s/5s intervals).
    await page.waitForTimeout(500);
    recordingHidden = true;
    await page.waitForTimeout(12_000);
    recordingHidden = false;
    expect(hiddenReqs).toEqual([]);

    // Split pane: A visible alongside B keeps A's live per-task polling active.
    await page.goto(`/sessions/${sessionB.id}?tabs=${sessionB.id}&split=${rootA.id}`);
    await expect(page.getByRole("heading", { level: 2, name: sessionB.title })).toBeVisible();
    await expect(page.getByRole("heading", { level: 2, name: titleA })).toBeVisible();
    recordingSplit = true;
    await expect
      .poll(
        () => ({
          task: splitReqs.some((p) => p === `/api/tasks/${rootA.id}`),
          logs: splitReqs.some((p) => p === `/api/tasks/${rootA.id}/session-logs`),
          steering: splitReqs.some((p) => p === `/api/tasks/${rootA.id}/steering-messages`),
          files: splitReqs.some((p) => p === `/api/fs/tasks/${rootA.id}/files`),
        }),
        { timeout: 15_000 },
      )
      .toEqual({ task: true, logs: true, steering: true, files: true });
    recordingSplit = false;
    await clean.assertClean();
  });

  test("marking an open session unread and returning from another tab marks it read", async ({
    page,
    api,
    swarm,
    seed,
    clean,
  }) => {
    const sessionA = await startSession(api, seed!.user.id, "unread-return-a");
    const sessionB = await startSession(api, seed!.user.id, "unread-return-b");
    await api.post(`/api/tasks/${sessionA.id}/cancel`, {});
    await api.post(`/api/tasks/${sessionB.id}/cancel`, {});

    await page.goto(`/sessions/${sessionA.id}`);
    await expect(page.getByRole("heading", { level: 2, name: sessionA.title })).toBeVisible();
    await expect
      .poll(async () => (await sessionFor(swarm, seed!.user.id, sessionA.id)).readState)
      .toBe("read");

    // Mark A unread while open: it must remain unread until we leave and come back.
    const markUnread = page
      .getByRole("group", { name: "Triage" })
      .getByRole("button", { name: "Mark unread" });
    await markUnread.click();
    await expect
      .poll(async () => (await sessionFor(swarm, seed!.user.id, sessionA.id)).readState)
      .toBe("unread");

    // Switch to B (retaining A in the hidden LRU pool), then click A's tab to return.
    const tree = page.getByRole("tree", { name: "Sessions" });
    await sessionRow(tree, sessionB.title).click();
    await expect(page.getByRole("heading", { level: 2, name: sessionB.title })).toBeVisible();
    await page.getByRole("tab", { name: new RegExp(sessionA.title) }).click();
    await expect(page.getByRole("heading", { level: 2, name: sessionA.title })).toBeVisible();

    // Reopening A without any new activity must mark it read again.
    await expect
      .poll(async () => (await sessionFor(swarm, seed!.user.id, sessionA.id)).readState)
      .toBe("read");
    await clean.assertClean();
  });

  test("reopening a watched terminal task shows attachments added and removed elsewhere", async ({
    page,
    api,
    swarm,
    seed,
    clean,
  }) => {
    const { id: workerId } = await api.post<{ id: string }>("/api/agents", {
      name: `att-worker-${randomUUID().slice(0, 8)}`,
      isLead: false,
    });
    const sessionA = await api.post<{ id: string }>("/api/tasks", {
      task: `e2e v2 att-a ${randomUUID().slice(0, 8)}`,
      source: "ui",
      requestedByUserId: seed!.user.id,
      agentId: workerId,
      routingReason: "human_pinned",
      tags: ["e2e"],
    });
    const sessionB = await startSession(api, seed!.user.id, "att-b");
    await api.post(`/api/tasks/${sessionB.id}/cancel`, {});

    const headers = {
      Authorization: `Bearer ${swarm.apiKey}`,
      "Content-Type": "application/json",
      "X-Agent-ID": workerId,
    };
    expect((await fetch(`${swarm.apiUrl}/api/poll`, { headers })).ok).toBe(true);

    // User uploads land on the API's local-fs provider, so they keep the file chip.
    const file1 = {
      id: randomUUID(),
      taskId: sessionA.id,
      kind: "shared-fs",
      providerId: "local-fs",
      name: "alpha-report.txt",
      path: "/files/alpha-report.txt",
      mimeType: "text/plain",
      sizeBytes: 42,
      intent: "user-upload",
      createdAt: "2026-12-17T10:00:00.000Z",
    };
    const file2 = {
      id: randomUUID(),
      taskId: sessionA.id,
      kind: "shared-fs",
      providerId: "local-fs",
      name: "beta-addendum.txt",
      path: "/files/beta-addendum.txt",
      mimeType: "text/plain",
      sizeBytes: 64,
      intent: "user-upload",
      createdAt: "2026-12-17T10:01:00.000Z",
    };

    // Simulate per-task /files returning [file1] while running and at finish.
    let filesGetCount = 0;
    await page.route(`**/api/fs/tasks/${sessionA.id}/files`, (route) => {
      if (route.request().method() !== "GET") return route.fallback();
      filesGetCount++;
      return route.fulfill({ json: { attachments: [file1] } });
    });

    // Control batched attachments returned by GET /api/sessions/:id after completion.
    let batchedAttachments: Array<typeof file1> | null = null;
    await page.route(`**/api/sessions/${sessionA.id}`, async (route) => {
      const response = await route.fetch({ maxRetries: 2 });
      if (!batchedAttachments) return route.fulfill({ response });
      const body = (await response.json()) as {
        root: Record<string, unknown>;
        chain: Array<Record<string, unknown>>;
      };
      const patch = (t: Record<string, unknown>) =>
        t.id === sessionA.id ? { ...t, attachments: batchedAttachments } : t;
      await route.fulfill({
        response,
        json: { ...body, root: patch(body.root), chain: body.chain.map(patch) },
      });
    });

    await page.goto(`/sessions/${sessionA.id}`);
    await expect(page.getByText("alpha-report.txt")).toBeVisible();
    const countBeforeFinish = filesGetCount;
    expect(countBeforeFinish).toBeGreaterThan(0);

    // Finish the watched task so it becomes terminal while the tab is open.
    const finishRes = await fetch(`${swarm.apiUrl}/api/tasks/${sessionA.id}/finish`, {
      method: "POST",
      headers,
      body: JSON.stringify({ status: "completed", output: "Done with alpha." }),
    });
    expect(finishRes.ok).toBe(true);
    await expect(page.getByText("Done with alpha.")).toBeVisible({ timeout: 15_000 });

    // Switch away to B, add file2 remotely via batched detail, and return to A.
    const tree = page.getByRole("tree", { name: "Sessions" });
    await sessionRow(tree, sessionB.title).click();
    await expect(page.getByRole("heading", { level: 2, name: sessionB.title })).toBeVisible();

    batchedAttachments = [file1, file2];
    await page.getByRole("tab", { name: /e2e v2 att-a/ }).click();
    // Wait for the next active-pane session poll (10s) to deliver the updated batched list.
    await expect(page.getByText("beta-addendum.txt")).toBeVisible({ timeout: 15_000 });

    // Remove all files elsewhere; batched [] must clear the stale cached list.
    batchedAttachments = [];
    await expect(page.getByText("alpha-report.txt")).toBeHidden({ timeout: 15_000 });
    await expect(page.getByText("beta-addendum.txt")).toBeHidden();
    await clean.assertClean();
  });

  test("overflowing tab strip closes via middle-click without autoscroll and via right-click menu", async ({
    page,
    api,
    seed,
    clean,
  }) => {
    const run = randomUUID().slice(0, 8);
    const groupKey = `shared/e2e-tabs-${run}/`;
    const sessions = await Promise.all(
      Array.from({ length: 32 }, async (_, i) => {
        const title = `e2e tab ${run} #${String(i + 1).padStart(2, "0")}`;
        const task = await api.post<{ id: string }>("/api/tasks", {
          task: title,
          key: groupKey,
          source: "ui",
          requestedByUserId: seed!.user.id,
          tags: ["e2e"],
        });
        return { id: task.id, title };
      }),
    );

    const allTabsParam = ["view", ...sessions.map((s) => s.id)].join(",");
    await page.goto(`/sessions/${sessions[0]!.id}?view=inbox&tabs=${allTabsParam}`);

    const tablist = page.getByRole("tablist", { name: "Tabs" });
    const tabItems = tablist.getByRole("tab");
    await expect(tabItems).toHaveCount(33);

    // Strip overflows horizontally with 30+ open tabs.
    const overflow = await tablist.evaluate((el) => ({
      scrollWidth: el.scrollWidth,
      clientWidth: el.clientWidth,
    }));
    expect(overflow.scrollWidth).toBeGreaterThan(overflow.clientWidth);

    // Scroll to the middle of the strip and middle-click a tab (with slight pointer jitter).
    const middleTarget = tablist.getByRole("tab", { name: new RegExp(sessions[14]!.title) });
    await middleTarget.scrollIntoViewIfNeeded();
    await expect(middleTarget).toBeVisible();
    const scrollBefore = await tablist.evaluate((el) => el.scrollLeft);
    expect(scrollBefore).toBeGreaterThan(0);

    await page.locator("[contenteditable=true]").focus();
    await page.evaluate(() => {
      document.addEventListener("paste", () => document.body.setAttribute("data-pasted", ""), true);
      (
        window as unknown as { __midMouseDown?: { button: number; defaultPrevented: boolean } }
      ).__midMouseDown = undefined;
      document.addEventListener(
        "mousedown",
        (event) => {
          if (event.button === 1) {
            (
              window as unknown as {
                __midMouseDown?: { button: number; defaultPrevented: boolean };
              }
            ).__midMouseDown = {
              button: event.button,
              defaultPrevented: event.defaultPrevented,
            };
          }
        },
        { once: true },
      );
    });

    const box = await middleTarget.boundingBox();
    expect(box).not.toBeNull();
    const startX = box!.x + box!.width / 2 - 5;
    const midY = box!.y + box!.height / 2;
    await page.mouse.move(startX, midY);
    await page.mouse.down({ button: "middle" });
    // Moving 10 px inside the tab would activate dnd-kit MouseSensor (5 px threshold) if unfiltered.
    await page.mouse.move(startX + 10, midY);
    await page.mouse.up({ button: "middle" });

    const midDown = await page.evaluate(
      () =>
        (window as unknown as { __midMouseDown?: { button: number; defaultPrevented: boolean } })
          .__midMouseDown,
    );
    expect(midDown).toEqual({ button: 1, defaultPrevented: true });
    await expect(middleTarget).toHaveCount(0);
    // On Linux, a middle click also pastes where the focus is.
    await expect(page.locator("body")).not.toHaveAttribute("data-pasted");
    await expect(tabItems).toHaveCount(32);

    // Right-click menu: Close removes only the clicked tab.
    const closeTarget = tablist.getByRole("tab", { name: new RegExp(sessions[15]!.title) });
    await closeTarget.scrollIntoViewIfNeeded();
    await closeTarget.click({ button: "right" });
    await expect(page.getByRole("menuitem", { name: "Close", exact: true })).toBeVisible();
    await expect(page.getByRole("menuitem", { name: "Close others", exact: true })).toBeEnabled();
    await expect(page.getByRole("menuitem", { name: "Close all", exact: true })).toBeEnabled();
    await page.getByRole("menuitem", { name: "Close", exact: true }).click();
    await expect(closeTarget).toHaveCount(0);
    await expect(tabItems).toHaveCount(31);

    // Right-click menu: Close others on an unfocused tab keeps only that tab, focuses it, and drops ?view=.
    const keepTarget = tablist.getByRole("tab", { name: new RegExp(sessions[16]!.title) });
    await keepTarget.scrollIntoViewIfNeeded();
    await keepTarget.click({ button: "right" });
    await page.getByRole("menuitem", { name: "Close others", exact: true }).click();
    await expect(tabItems).toHaveCount(1);
    await expect(keepTarget).toHaveAttribute("aria-selected", "true");
    await expect(page).toHaveURL(new RegExp(`/sessions/${sessions[16]!.id}$`));

    // With only one tab open, Close others is disabled and Close all leaves New session.
    await keepTarget.click({ button: "right" });
    await expect(page.getByRole("menuitem", { name: "Close others", exact: true })).toBeDisabled();
    await page.getByRole("menuitem", { name: "Close all", exact: true }).click();
    await expect(tabItems).toHaveCount(1);
    await expect(tablist.getByRole("tab", { name: "New session" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    await expect(page).toHaveURL(/\/sessions$/);
    await clean.assertClean();
  });

  test("closing the split pane's last tab from its menu focuses the main pane's tab", async ({
    page,
    api,
    seed,
    clean,
  }) => {
    const run = randomUUID().slice(0, 8);
    const [main, side] = await Promise.all(
      ["main", "side"].map((name) =>
        api.post<{ id: string }>("/api/tasks", {
          task: `e2e split focus ${run} ${name}`,
          source: "ui",
          requestedByUserId: seed!.user.id,
          tags: ["e2e"],
        }),
      ),
    );
    const mainTab = page
      .getByRole("tablist", { name: "Tabs" })
      .getByRole("tab", { name: new RegExp(`split focus ${run} main`) });
    const splitTabs = page.getByRole("tablist", { name: "Split pane tabs" });

    for (const item of ["Close", "Close all"]) {
      await page.goto(`/sessions/${main!.id}?tabs=${main!.id}&split=${side!.id}`);
      await splitTabs.getByRole("tab").click({ button: "right" });
      await page.getByRole("menuitem", { name: item, exact: true }).click();
      await expect(splitTabs).toHaveCount(0);
      await expect(mainTab).toBeFocused();
      // The menu restores its focus in a timeout after it closes: the focus must survive it.
      await page.evaluate(() => new Promise((done) => setTimeout(done, 100)));
      await expect(mainTab).toBeFocused();
    }
    await clean.assertClean();
  });
});

test.describe("phone", () => {
  test.beforeEach(({ seed, isMobile }) => {
    test.skip(!seed, "remote run without seed");
    test.skip(!isMobile, "phone layout, runs on the mobile-iphone project");
  });

  test("Delete permanently closes the phone detail screen", async ({ page, api, seed }) => {
    const session = await startSession(api, seed!.user.id, "phone delete");
    await api.post(`/api/tasks/${session.id}/cancel`, {});
    await page.goto(`/sessions/${session.id}`);
    await page.getByRole("button", { name: "Delete session", exact: true }).tap();
    await page.getByRole("alertdialog").getByRole("button", { name: "Delete permanently" }).tap();
    await expect(page.getByText("Session deleted", { exact: true })).toBeVisible();
    await expect(page).not.toHaveURL(new RegExp(session.id));
  });

  test("Tab enters the phone session tree and Enter opens a session", async ({
    page,
    api,
    seed,
    clean,
  }) => {
    const session = await startSession(api, seed!.user.id, "phone keyboard");
    await page.goto("/sessions");
    const tree = page.getByRole("tree", { name: "Sessions" });
    const rows = tree.getByRole("treeitem");
    const container = rows.first();
    const row = sessionRow(tree, session.title);
    await expect(row).toBeVisible();

    await page.getByRole("button", { name: "More", exact: true }).focus();
    await page.keyboard.press("Tab");
    await expect(tree).toBeFocused();
    await expect(tree).toHaveAttribute(
      "aria-activedescendant",
      await container.evaluate((item) => item.id),
    );
    await expect(container).toHaveAttribute("data-cursor", "true");

    await expect(container).toHaveAttribute("aria-expanded", "true");
    await page.keyboard.press("ArrowLeft");
    await expect(container).toHaveAttribute("aria-expanded", "false");
    await page.keyboard.press("ArrowRight");
    await expect(container).toHaveAttribute("aria-expanded", "true");

    const rowId = await row.evaluate((item) => item.id);
    const rowIds = await rows.evaluateAll((items) => items.map((item) => item.id));
    const rowIndex = rowIds.indexOf(rowId);
    for (let i = 0; i < rowIndex; i++) await page.keyboard.press("ArrowDown");
    await expect(tree).toHaveAttribute("aria-activedescendant", rowId);
    await expect(row.locator('[data-cursor="true"]')).toBeVisible();
    await expect(container).not.toHaveAttribute("data-cursor", "true");

    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(new RegExp(`/sessions/${session.id}(\\?|$)`));
    await clean.assertClean();
  });

  test("the list opens the session detail and back returns", async ({ page, api, seed, clean }) => {
    const session = await startSession(api, seed!.user.id, "phone");
    await page.goto("/sessions");
    const tree = page.getByRole("tree", { name: "Sessions" });
    const detail = page.getByRole("region", { name: "Session" });
    const row = sessionRow(tree, session.title);

    await row.tap();
    await expect(page).toHaveURL(new RegExp(`/sessions/${session.id}(\\?|$)`));
    await expect(
      detail.getByRole("button", { name: `${session.title}. Rename session` }),
    ).toBeVisible();
    await expect(tree).toBeHidden();

    await detail.getByRole("button", { name: "Back to sessions" }).tap();
    await expect(page).toHaveURL(/\/sessions(\?|$)/);
    await expect(tree).toBeVisible();
    await expect(detail).toBeHidden();

    // The detail is a history entry, so the browser back button returns too.
    await row.tap();
    await expect(detail).toBeVisible();
    await page.goBack();
    await expect(tree).toBeVisible();
    await expect(detail).toBeHidden();
    await clean.assertClean();
  });

  test("a swipe is Done or Later, and a hold only selects", async ({ page, api, swarm, seed }) => {
    const userId = seed!.user.id;
    const session = await startSession(api, userId, "phone finger");
    const stateOf = async () => (await sessionFor(swarm, userId, session.id)).readState;
    await page.goto("/sessions");
    const row = sessionRow(page.getByRole("tree", { name: "Sessions" }), session.title);
    const bar = page.getByRole("group", { name: "1 selected" });
    await expect(row).toBeVisible();
    await hold(page, row, () => expect(bar).toBeVisible());
    await bar.getByRole("button", { name: "Cancel" }).tap();
    await expect(bar).toHaveCount(0);
    await expect(row).toBeVisible();
    expect(await stateOf()).toBe("unread");

    await swipe(page, row, 140, () => expect(row).toContainText("Later"));
    const times = page.getByRole("dialog", { name: /^Later/ });
    await expect(times.getByRole("button", { name: /^Tomorrow/ })).toBeVisible();
    // Before that, it does not hear a key.
    await expect(times).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(times).toHaveCount(0);
    await swipe(page, row, -140, () => expect(row).toContainText("Done"));
    await expect(row).toBeHidden();
    await expect.poll(stateOf).toBe("done");
  });

  test("a tap on the filter button opens the filter sheet, not search", async ({ page, clean }) => {
    await page.goto("/sessions");
    await page.getByRole("button", { name: /^Filter sessions/ }).tap();
    const sheet = page.getByRole("dialog", { name: "Filter sessions" });
    await expect(sheet).toBeVisible();
    await expect(sheet.getByRole("checkbox", { name: /^Dashboard/ })).toBeChecked();
    await expect(page.getByRole("button", { name: "Cancel" })).toBeHidden();
    await page.keyboard.press("Escape");
    await expect(sheet).toBeHidden();
    await clean.assertClean();
  });

  test("the search icon opens the field in the title row", async ({ page, clean }) => {
    await page.goto("/sessions");
    const title = page.getByRole("heading", { name: "Sessions", level: 1 });
    await expect(title).toBeVisible();
    await page.getByRole("button", { name: "Search sessions" }).tap();
    const field = page.getByRole("textbox", { name: "Search sessions" });
    await expect(field).toBeFocused();
    await expect(title).toBeHidden();
    await page.getByRole("button", { name: "Cancel" }).tap();
    await expect(title).toBeVisible();
    await expect(field).toBeHidden();
    await clean.assertClean();
  });
});
