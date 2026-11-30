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
