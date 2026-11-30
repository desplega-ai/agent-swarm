import { expect, test } from "../fixtures";

test("Retry does not submit an agent-default execution model as a pin", async ({
  page,
  seed,
  api,
  clean,
}) => {
  test.skip(!seed, "remote run without seed");
  const parentId = seed!.tasks.failed;
  // Simulate a worker's report on a failed task. Creation still reaches the
  // real API, which must not receive an unknown explicit-model override.
  await page.route(`**/api/tasks/${parentId}`, async (route) => {
    const response = await route.fetch();
    const task = await response.json();
    await route.fulfill({
      response,
      json: {
        ...task,
        model: "openrouter/private-example-model",
        resolvedModel: "openrouter/private-example-model",
        modelSource: "profile:agent-default",
        resolvedProfile: "private-example-profile",
      },
    });
  });
  await page.goto(`/tasks/${parentId}`);
  const created = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === "/api/tasks" && response.request().method() === "POST",
  );
  await page.getByRole("button", { name: "Retry", exact: true }).filter({ visible: true }).click();
  const response = await created;
  const body = response.request().postDataJSON();
  expect(body.parentTaskId).toBe(parentId);
  for (const field of [
    "model",
    "modelTier",
    "profile",
    "modelGroup",
    "allowCustomModel",
    "resolvedModel",
    "resolvedProfile",
    "modelSource",
    "modelAlias",
  ]) {
    expect(body).not.toHaveProperty(field);
  }
  expect(response.status()).toBe(201);
  const child = await response.json();
  await expect(page).toHaveURL(`/tasks/${child.id}`);
  const stored = await api.get<{ parentTaskId: string; model?: string }>(`/api/tasks/${child.id}`);
  expect(stored.parentTaskId).toBe(parentId);
  expect(stored.model).toBeUndefined();
  await clean.assertClean();
});

test("Home Retry loads full task provenance before copying a worker-default model", async ({
  page,
  seed,
  api,
  clean,
}) => {
  test.skip(!seed, "remote run without seed");
  const parentId = seed!.tasks.failed;
  await api.put(`/api/tasks/${parentId}/session`, {
    claudeSessionId: "e2e-worker-default-session",
    provider: "opencode",
    model: "openrouter/private-example-model",
  });
  const list = await api.get<{ tasks: { id: string; claudeSessionId?: string }[] }>(
    "/api/tasks?status=failed",
  );
  const summary = list.tasks.find((task) => task.id === parentId);
  expect(summary).toBeDefined();
  expect(summary).not.toHaveProperty("claudeSessionId");
  const parent = await api.get<{ task: string; claudeSessionId: string }>(`/api/tasks/${parentId}`);
  expect(parent.claudeSessionId).toBe("e2e-worker-default-session");

  await page.goto("/");
  const created = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === "/api/tasks" && response.request().method() === "POST",
  );
  await page
    .getByRole("region", { name: "Needs you" })
    .getByRole("button", { name: `Retry ${parent.task}`, exact: true })
    .click();
  const response = await created;
  const body = response.request().postDataJSON();
  expect(body.parentTaskId).toBe(parentId);
  expect(body.task).toBe(parent.task);
  expect(body).not.toHaveProperty("model");
  expect(body).not.toHaveProperty("profile");
  expect(body).not.toHaveProperty("allowCustomModel");
  expect(response.status()).toBe(201);
  await expect(page.getByText("Retry started", { exact: true })).toBeVisible();
  await clean.assertClean();
});
