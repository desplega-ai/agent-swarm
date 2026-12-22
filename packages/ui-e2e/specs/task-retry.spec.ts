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
    const response = await route.fetch({ maxRetries: 2 });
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

test("Retry of a group fallback retains the current member and group history", async ({
  page,
  seed,
  api,
  swarm,
  clean,
}) => {
  test.skip(!seed, "remote run without seed");
  const worker = await api.post<{ id: string }>("/api/agents", {
    name: `e2e-retry-group-${crypto.randomUUID()}`,
    harness_provider: "codex",
    isLead: false,
  });
  const group = `e2e-retry-group-${crypto.randomUUID()}`;
  await api.post("/api/model-groups", {
    name: group,
    members: ["codex-smol", "codex-regular", "codex-smart"],
  });
  const root = await api.post<{ id: string }>("/api/tasks", {
    task: "Retry the synthetic group task.",
    agentId: worker.id,
    routingReason: "human_pinned",
    modelGroup: group,
    requestedByUserId: seed!.user.id,
  });
  const agentCall = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`${swarm.apiUrl}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${swarm.apiKey}`,
        "X-Agent-ID": worker.id,
        "Content-Type": "application/json",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    expect(response.ok).toBe(true);
    return response.json();
  };
  await agentCall("GET", "/api/poll");
  const hop = await agentCall("POST", `/api/tasks/${root.id}/supersede`, {
    reason: "provider_fallback",
    errorClass: "model_window",
  });
  const parentId = hop.resumeTaskId as string;
  await agentCall("GET", "/api/poll");
  await agentCall("POST", `/api/tasks/${parentId}/finish`, {
    status: "failed",
    failureReason: "Synthetic task failure",
  });
  await page.goto(`/tasks/${parentId}`);
  const created = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === "/api/tasks" && response.request().method() === "POST",
  );
  await page.getByRole("button", { name: "Retry", exact: true }).filter({ visible: true }).click();
  const response = await created;
  expect(response.status()).toBe(201);
  expect(response.request().postDataJSON()).toMatchObject({
    parentTaskId: parentId,
    profile: "codex-regular",
    continueModelGroup: true,
  });
  expect(response.request().postDataJSON()).not.toHaveProperty("modelGroup");
  expect(response.request().postDataJSON()).not.toHaveProperty("fallbackHops");
  const child = await response.json();
  expect(child.profile).toBe("codex-regular");
  expect(child.modelGroup).toBe(group);
  expect(child.fallbackHops).toHaveLength(1);
  await expect(page).toHaveURL(`/tasks/${child.id}`);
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
