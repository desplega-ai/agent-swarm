import { randomUUID } from "node:crypto";
import type { Page } from "@playwright/test";
import { expect, test } from "../fixtures";

/**
 * The composer's `@` list also names people. A pick is a chip, the composer says who the send
 * gives access to, and only the send shares the session. The server rules (who may share, access
 * never goes down) are in the black-box scenario `session-mention-share`.
 */

// A cold session page can take longer than the 5 s expect default on a loaded runner.
const COLD_LOAD = 15_000;

interface Api {
  get<T>(path: string): Promise<T>;
  post<T>(path: string, body: unknown): Promise<T>;
  put<T>(path: string, body: unknown): Promise<T>;
}

async function createPerson(api: Api, first: string) {
  const handle = `${first}${randomUUID().slice(0, 8)}`;
  const name = `${handle} Example`;
  const { user } = await api.post<{ user: { id: string } }>("/api/users", {
    name,
    title: "Design lead",
  });
  return { id: user.id, name, handle };
}

/** A session with no running task: its composer sends follow-ups. */
async function createSession(api: Api, ownerId: string) {
  const { id: agentId } = await api.post<{ id: string }>("/api/agents", {
    name: `mention-share-worker-${randomUUID().slice(0, 8)}`,
    isLead: false,
  });
  const { id } = await api.post<{ id: string }>("/api/tasks", {
    task: "Plan the launch page",
    source: "ui",
    requestedByUserId: ownerId,
    agentId,
    routingReason: "human_pinned",
  });
  return id;
}

const sharedWith = async (api: Api, sessionId: string) =>
  (
    await api.get<{ users: { userId: string; access: string }[] }>(
      `/api/sessions/${sessionId}/shares`,
    )
  ).users.map((user) => [user.userId, user.access]);

const composer = (page: Page) =>
  page.locator('form [role="textbox"][contenteditable="true"]').last();

/** Types text and picks the person from the `@` list, which a space closes. */
async function mention(page: Page, text: string, person: { name: string; handle: string }) {
  const box = composer(page);
  await expect(box).toBeVisible({ timeout: COLD_LOAD });
  await box.click();
  await box.pressSequentially(`${text} @${person.handle}`);
  const option = page
    .getByRole("listbox", { name: "Mention suggestions" })
    .getByRole("option", { name: person.name });
  await expect(option).toContainText("Design lead");
  await option.click();
  await expect(box.locator('[data-type="mention"]')).toHaveText(`@${person.name}`);
}

test.beforeEach(({ seed }) => {
  test.skip(!seed, "remote run without seed");
});

test("the owner's mention shares the session on send, not on pick", async ({
  page,
  api,
  seed,
  asUser,
  clean,
}) => {
  const ana = await createPerson(api, "Ana");
  const sessionId = await createSession(api, seed!.user.id);
  await page.goto(`/sessions/${sessionId}`);

  await mention(page, "Please review with", ana);
  const notice = page.getByText(`${ana.name} will get edit access when you send.`);
  await expect(notice).toBeVisible();
  expect(await sharedWith(api, sessionId)).toEqual([]);

  // Without the chip there is nobody to share with. The pick alone did nothing.
  await composer(page).press("Backspace");
  await composer(page).press("Backspace");
  await expect(notice).toHaveCount(0);
  await mention(page, "", ana);
  await expect(notice).toBeVisible();

  await page.getByRole("button", { name: /^(Follow up|Steer)$/ }).click();
  await expect.poll(() => sharedWith(api, sessionId)).toEqual([[ana.id, "write"]]);
  await expect(notice).toHaveCount(0);
  const sent = page.getByRole("region", { name: "Your message" }).last();
  await expect(sent.locator('[data-slot="person-mention"]')).toHaveText(`@${ana.name}`);
  await clean.assertClean();

  const tab = await (await asUser(ana.id)).open();
  await tab.goto(`/sessions/${sessionId}`);
  await expect(tab.getByText("Plan the launch page").first()).toBeVisible({ timeout: COLD_LOAD });
  await expect(composer(tab)).toBeVisible({ timeout: COLD_LOAD });
});

test("the first message of a new session shares it", async ({ page, api, seed, isMobile }) => {
  const ana = await createPerson(api, "Ana");
  await page.goto("/sessions");
  if (isMobile) await page.getByRole("button", { name: "New session" }).click();
  await mention(page, "Plan a launch with", ana);
  await expect(page.getByText(`${ana.name} will get edit access when you send.`)).toBeVisible();

  const [created] = await Promise.all([
    page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        new URL(response.url()).pathname === "/api/tasks" &&
        response.ok(),
    ),
    page.getByRole("button", { name: "Start session" }).click(),
  ]);
  const { id, requestedByUserId } = (await created.json()) as Record<string, string>;
  expect(requestedByUserId).toBe(seed!.user.id);
  expect(await sharedWith(api, id!)).toEqual([[ana.id, "write"]]);
});

test("an editor's mention says it gives no access, and still sends", async ({
  api,
  seed,
  asUser,
  isMobile,
}) => {
  test.skip(isMobile, "asUser opens a desktop tab");
  const ana = await createPerson(api, "Ana");
  const editor = await createPerson(api, "Sam");
  const sessionId = await createSession(api, seed!.user.id);
  await api.put(`/api/sessions/${sessionId}/shares`, {
    everyone: "none",
    users: [{ userId: editor.id, access: "write" }],
  });
  const tab = await (await asUser(editor.id)).open();
  await tab.goto(`/sessions/${sessionId}`);

  await mention(tab, "Maybe ask", ana);
  await expect(
    tab.getByText(`${ana.name} won't get access. Only the session owner can share it.`),
  ).toBeVisible();
  const [sent] = await Promise.all([
    tab.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        /^\/api\/tasks(\/[^/]+\/steer)?$/.test(new URL(response.url()).pathname),
    ),
    composer(tab).press("Enter"),
  ]);
  expect(sent.ok()).toBe(true);
  expect(await sharedWith(api, sessionId)).toEqual([[editor.id, "write"]]);
});
