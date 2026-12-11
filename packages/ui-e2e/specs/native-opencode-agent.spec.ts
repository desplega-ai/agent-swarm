import { expect, test } from "../fixtures";

test.use({ video: "on" });

test("types and submits the full worker-local native ID @local", async ({
  page,
  seed,
  api,
  asUser,
  clean,
  swarm,
}, testInfo) => {
  test.skip(!seed, "remote run without seed");
  const worker = await api.post<{ id: string }>("/api/agents", {
    name: "e2e-native-reviewer",
    role: "worker",
    provider: "opencode",
    harnessProvider: "opencode",
  });
  const { user } = await api.post<{ user: { id: string } }>("/api/users", {
    name: "e2e-native-policy-admin",
  });
  await api.put(`/api/users/${user.id}/roles`, { roles: ["admin"] });
  const admin = await asUser(user.id);
  await admin.api.put("/api/config", {
    scope: "agent",
    scopeId: worker.id,
    key: "OPENCODE_ALLOWED_AGENTS",
    value: JSON.stringify([{ id: "team/reviewer", fingerprint: `sha256:${"a".repeat(64)}` }]),
    exportToEnv: false,
  });
  await page.goto("/tasks?new=true");
  const dialog = page.getByRole("dialog", { name: "Create task" });
  await expect(dialog.locator(".ProseMirror")).toBeVisible();
  const description = dialog.getByRole("textbox", { name: "Task description" });
  await description.fill("e2e native OpenCode review");
  await expect(description.locator("p")).toHaveText("e2e native OpenCode review");
  await dialog.getByRole("combobox", { name: "Assign to agent" }).click();
  await page.getByRole("option", { name: "e2e-native-reviewer", exact: true }).click();
  await dialog.getByRole("button", { name: "Advanced settings" }).click();
  const selector = dialog.getByLabel("Native OpenCode agent", { exact: true });
  await selector.pressSequentially("team/reviewer", { delay: 50 });
  await expect(selector).toHaveValue("team/reviewer");
  const before = testInfo.outputPath("native-agent-before-submit.png");
  await page.screenshot({ path: before });
  await testInfo.attach("native-agent-before-submit", { path: before, contentType: "image/png" });
  const response = page.waitForResponse(
    (r) => new URL(r.url()).pathname === "/api/tasks" && r.request().method() === "POST",
  );
  await dialog.getByRole("button", { name: "Create task", exact: true }).click();
  const created = await response;
  expect(created.status()).toBe(201);
  expect(created.request().postDataJSON()).toMatchObject({
    agentId: worker.id,
    opencodeAgent: "team/reviewer",
  });
  const task = await created.json();
  expect(task).toMatchObject({ agentId: worker.id, opencodeAgent: "team/reviewer" });
  await expect(dialog).not.toBeVisible();
  expect(await api.get(`/api/tasks/${task.id}`)).toMatchObject({
    agentId: worker.id,
    opencodeAgent: "team/reviewer",
  });
  await page.goto(`/tasks/${task.id}`);
  await expect(
    page.getByRole("heading", { level: 1, name: "e2e native OpenCode review" }),
  ).toBeVisible();
  const after = testInfo.outputPath("native-agent-after-submit.png");
  await page.screenshot({ path: after });
  await testInfo.attach("native-agent-after-submit", { path: after, contentType: "image/png" });
  // Human Resume is a dispatch request, not a runtime capability assertion.
  // Seed the legacy paused state via the existing task lifecycle routes.
  const runtimeHeaders = {
    Authorization: `Bearer ${swarm.apiKey}`,
    "X-Agent-ID": worker.id,
    "X-OpenCode-Agent-Selection": "1",
  };
  const claim = await page.request.get(`${swarm.apiUrl}/api/poll`, { headers: runtimeHeaders });
  expect((await claim.json()).trigger.taskId).toBe(task.id);
  expect(
    (
      await page.request.post(`${swarm.apiUrl}/api/tasks/${task.id}/pause`, {
        headers: runtimeHeaders,
      })
    ).ok(),
  ).toBe(true);
  await page.reload();
  const resume = page.waitForResponse(
    (r) => r.url().endsWith(`/api/tasks/${task.id}/resume`) && r.request().method() === "POST",
  );
  await page.getByRole("button", { name: "Resume", exact: true }).filter({ visible: true }).click();
  const resumed = await resume;
  expect(resumed.status()).toBe(200);
  expect(await resumed.json()).toMatchObject({
    task: { status: "pending", agentId: worker.id, opencodeAgent: "team/reviewer" },
  });
  const legacyPoll = await page.request.get(`${swarm.apiUrl}/api/poll`, {
    headers: { Authorization: runtimeHeaders.Authorization, "X-Agent-ID": worker.id },
  });
  const legacyTrigger = (await legacyPoll.json()).trigger;
  expect(legacyTrigger?.taskId).not.toBe(task.id);
  if (legacyTrigger?.taskId) await api.post(`/api/tasks/${legacyTrigger.taskId}/cancel`, {});
  const newPoll = await page.request.get(`${swarm.apiUrl}/api/poll`, { headers: runtimeHeaders });
  expect((await newPoll.json()).trigger.task).toMatchObject({
    id: task.id,
    opencodeAgent: "team/reviewer",
  });
  await clean.assertClean();
});
