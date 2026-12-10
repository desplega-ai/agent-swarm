import { expect, test } from "../fixtures";

test.use({ video: "on" });

test("types and submits the full worker-local native ID @local", async ({
  page,
  seed,
  api,
  asUser,
  clean,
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
    value: '["team/reviewer"]',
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
  await clean.assertClean();
});
