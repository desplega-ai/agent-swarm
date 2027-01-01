import type { Page, Route } from "@playwright/test";
import { expect, test } from "../fixtures";
import { askApproval, NEXT_POLL } from "./inbox-shared";

type Api = Parameters<typeof askApproval>[0];

/** A request that an agent asks in a session of the seeded user, and Ben, who may not read it. */
async function privateRequest(api: Api, ownerId: string, agentId: string) {
  const suffix = Date.now();
  const title = `Release the shop ${suffix}`;
  const { user } = await api.post<{ user: { id: string } }>("/api/users", {
    name: `Ben ${suffix}`,
  });
  await api.put(`/api/users/${user.id}/roles`, { roles: ["admin"] });
  const { id: session } = await api.post<{ id: string }>("/api/tasks", {
    task: `Prepare the release ${suffix}`,
    source: "ui",
    requestedByUserId: ownerId,
    agentId,
    routingReason: "human_pinned",
  });
  const request = await askApproval(api, title, { sourceTaskId: session });
  const share = (users: object[]) =>
    api.put(`/api/sessions/${session}/shares`, { everyone: "none", users });
  const end = async () => {
    await api.post(`/api/approval-requests/${request}/cancel`, {});
    await api.post(`/api/tasks/${session}/cancel`, {});
  };
  return { title, ben: user.id, request, share, end };
}

const noAccess = (page: Page) => page.getByText("You don't have access");

test.beforeEach(({ seed }) => {
  test.skip(!seed, "remote run without seed");
});

test("the page of a request opens with the session, and closes with it", async ({
  api,
  asUser,
  seed,
}) => {
  const { title, ben, request, share, end } = await privateRequest(
    api,
    seed!.user.id,
    seed!.agents.workerB,
  );
  try {
    const page = await (await asUser(ben)).open();
    await page.goto(`/approval-requests/${request}`);
    await expect(noAccess(page)).toBeVisible();
    await expect(page.getByText("Approval request not found")).toHaveCount(0);

    // The next poll takes long. The page stays as it is.
    const slow = await new Promise<Route>((resolve) =>
      page.route(`**/api/approval-requests/${request}`, resolve, { times: 1 }),
    );
    await page.waitForTimeout(300);
    await expect(noAccess(page)).toBeVisible();
    await slow.continue();

    await share([{ userId: ben, access: "read" }]);
    await expect(page.getByRole("heading", { name: title })).toBeVisible(NEXT_POLL);
    await expect(page.getByRole("radio", { name: "Approve" })).toBeVisible();

    await share([]);
    await expect(noAccess(page)).toBeVisible(NEXT_POLL);
    await expect(page.getByText(title)).toHaveCount(0);
  } finally {
    await end();
  }
});

test("a switch of the person hides the list of the last person at once", async ({
  page,
  api,
  seed,
  swarm,
}) => {
  const { title, ben, end } = await privateRequest(api, seed!.user.id, seed!.agents.workerB);
  try {
    await page.goto("/approval-requests");
    await expect(page.getByText(title)).toBeVisible();

    // No answer for Ben arrives, so only the cache can show something. Another tab picks him.
    await page.route("**/api/approval-requests*", () => {});
    await page.evaluate(
      ([key, newValue]) => window.dispatchEvent(new StorageEvent("storage", { key, newValue })),
      [`swarm:v1:${swarm.apiUrl}:current-user`, ben],
    );
    await expect(page.getByText(title)).toHaveCount(0);
  } finally {
    await end();
  }
});
