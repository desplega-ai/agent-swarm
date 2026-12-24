import { randomUUID } from "node:crypto";
import type { Locator, Page } from "@playwright/test";
import { expect, test } from "../fixtures";

/**
 * A person mentioned in a session, in the prompt or in the reply, is a chip with a card.
 * The API hides nothing here: the card shows a viewer without People the name, title and
 * email they already see in the Share dialog, and no link to the profile page.
 */

// A cold session page can take longer than the 5 s expect default on a loaded runner.
const COLD_LOAD = 15_000;

interface Target {
  apiUrl: string;
  apiKey: string;
}

/** Ana, linked to a Slack account, and a finished session that mentions her in both directions. */
async function mentionSession(
  api: { post<T>(path: string, body: unknown): Promise<T> },
  swarm: Target,
  ownerId: string,
) {
  const run = randomUUID().slice(0, 8);
  const slackId = `U0E2E${run.toUpperCase()}`;
  const name = `Ana Ruiz ${run}`;
  const email = `ana-${run}@example.com`;
  const { user } = await api.post<{ user: { id: string } }>("/api/users", {
    name,
    email,
    title: "Design lead",
    identities: [{ kind: "slack", externalId: slackId }],
  });
  const { id: agentId } = await api.post<{ id: string }>("/api/agents", {
    name: `person-chip-worker-${run}`,
    isLead: false,
  });
  const { id } = await api.post<{ id: string }>("/api/tasks", {
    task: `Ask <@${slackId}|${name}> about the launch page`,
    source: "ui",
    requestedByUserId: ownerId,
    agentId,
    routingReason: "human_pinned",
  });
  const headers = {
    Authorization: `Bearer ${swarm.apiKey}`,
    "Content-Type": "application/json",
    "X-Agent-ID": agentId,
  };
  expect((await fetch(`${swarm.apiUrl}/api/poll`, { headers })).ok).toBe(true);
  const output = `<@${slackId}> owns the launch page. <@U0NOBODY> reviews it. Raw: \`<@${slackId}>\`.`;
  const finish = await fetch(`${swarm.apiUrl}/api/tasks/${id}/finish`, {
    method: "POST",
    headers,
    body: JSON.stringify({ status: "completed", output }),
  });
  expect(finish.ok).toBe(true);
  return { id, userId: user.id, name, email, slackId };
}

const reply = (page: Page) => page.locator('[data-slot="swarm-reply"]');
const chipIn = (scope: Locator) => scope.locator('[data-slot="person-mention"]');
const card = (page: Page) => page.locator('[data-slot="hover-card-content"]');

test.beforeEach(({ seed }) => {
  test.skip(!seed, "remote run without seed");
});

test("a mention is a chip whose card opens on hover and on keyboard focus", async ({
  page,
  api,
  swarm,
  seed,
  clean,
  isMobile,
}) => {
  test.skip(isMobile, "a phone has no hover, see the tap test");
  const session = await mentionSession(api, swarm, seed!.user.id);
  await page.goto(`/sessions/${session.id}`);

  // The unknown id stays "@someone", and code keeps the token. Only the known person is a chip.
  await expect(reply(page)).toContainText(
    `@${session.name} owns the launch page. @someone reviews it. Raw: <@${session.slackId}>.`,
    { timeout: COLD_LOAD },
  );
  const chip = chipIn(reply(page));
  await expect(chip).toHaveCount(1);
  await expect(chip).toHaveText(`@${session.name}`);
  const prompt = chipIn(page.getByRole("region", { name: "Your message" }));
  await expect(prompt).toHaveText(`@${session.name}`);

  await prompt.hover();
  await expect(card(page)).toContainText(session.name);
  await expect(card(page)).toContainText("Design lead");
  await expect(card(page)).toContainText(session.email);
  await page.mouse.move(0, 0);
  await expect(card(page)).toHaveCount(0);

  await chip.focus();
  await expect(card(page)).toContainText(session.email);

  // Selected text, as a manual copy takes it, holds the name and no link.
  const selected = await reply(page)
    .locator("[data-outcome-text] p")
    .first()
    .evaluate((element) => {
      window.getSelection()!.selectAllChildren(element);
      return window.getSelection()!.toString();
    });
  expect(selected).toContain(`@${session.name} owns the launch page.`);

  await chip.press("Enter");
  await expect(page).toHaveURL(new RegExp(`/people/${session.userId}`));
  await clean.assertClean();
});

test("a viewer without People gets the card and no profile link", async ({
  api,
  swarm,
  seed,
  asUser,
  isMobile,
}) => {
  test.skip(isMobile, "desktop layout");
  const session = await mentionSession(api, swarm, seed!.user.id);
  const viewer = await api.post<{ user: { id: string } }>("/api/users", {
    name: `e2e-chip-viewer-${randomUUID().slice(0, 8)}`,
  });
  await api.put(`/api/users/${viewer.user.id}/roles`, { roles: ["requester"] });
  await api.put(`/api/sessions/${session.id}/shares`, {
    everyone: "none",
    users: [{ userId: viewer.user.id, access: "read" }],
  });
  const tab = await (await asUser(viewer.user.id)).open();
  await tab.goto(`/sessions/${session.id}`);

  const chip = reply(tab).getByRole("button", { name: `@${session.name}` });
  await expect(chip).toBeVisible({ timeout: COLD_LOAD });
  await chip.press("Enter");
  await expect(card(tab)).toContainText("Design lead");
  await expect(card(tab).getByRole("link", { name: "Open profile" })).toHaveCount(0);
  expect(new URL(tab.url()).pathname).toBe(`/sessions/${session.id}`);
});

test("on a phone a tap opens the card, and the card links to the profile", async ({
  page,
  api,
  swarm,
  seed,
  isMobile,
}) => {
  test.skip(!isMobile, "touch only");
  const session = await mentionSession(api, swarm, seed!.user.id);
  await page.goto(`/sessions/${session.id}`);
  const chip = chipIn(reply(page));
  await expect(chip).toBeVisible({ timeout: COLD_LOAD });

  await chip.tap();
  await expect(card(page)).toContainText(session.email);
  expect(new URL(page.url()).pathname).toBe(`/sessions/${session.id}`);
  await card(page).getByRole("link", { name: "Open profile" }).tap();
  await expect(page).toHaveURL(new RegExp(`/people/${session.userId}`));
});
