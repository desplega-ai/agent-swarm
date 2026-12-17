import type { APIRequestContext, Page } from "@playwright/test";
import { expect, test } from "../fixtures";
import { deleteUser } from "../fixtures/delete-user";

type Installation = { extension: { id: string; createdBy?: string } };
type Profile = { id: string; revision: number; files: { claudeMd: string; setupScript: string } };

async function followAsset(page: Page, extensionId: string, name: string) {
  await page.goto(`/settings/extensions/${extensionId}`);
  await page
    .getByTestId("extension-active-assets")
    .getByRole("link", { name, exact: true })
    .click();
}

async function fork(page: Page, source: string, copy: string) {
  await page.getByRole("button", { name: "Fork", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: /^Fork / });
  const name = dialog.getByLabel("Name", { exact: true });
  await expect(name).toHaveValue(`${source}-copy`);
  await name.fill(copy);
  const created = page.waitForResponse(
    (r) => r.url().endsWith("/fork") && r.request().method() === "POST",
  );
  await dialog.getByRole("button", { name: "Fork", exact: true }).click();
  const response = await created;
  expect(response.status()).toBe(201);
  return (await response.json()).id as string;
}

test("a managed schedule saves only timing and its fork keeps the package dependency @local", async ({
  api,
  page,
  seed,
  asUser,
  clean,
  swarm,
  request,
}) => {
  test.skip(!seed, "remote run without seed");
  const user = await asUser(seed!.user.id);
  const tab = await user.open();
  const { extension } = await user.api.post<Installation>("/api/extensions/install", {
    template: "task-digest",
  });
  const path = `/api/extensions/${extension.id}`;
  let copyId: string | undefined;
  let removed = false;
  try {
    expect(extension.createdBy).toBe(seed!.user.id);
    await api.post(`${path}/enable`, {});
    const name = "task-digest-daily";
    await tab.goto("/schedules");
    const badge = tab.getByRole("link", { name: "Managed by extension task-digest", exact: true });
    await expect(badge).toHaveAttribute("href", `/settings/extensions/${extension.id}`);
    await badge.click();
    await expect(tab).toHaveURL(new RegExp(`/settings/extensions/${extension.id}$`));
    await tab
      .getByTestId("extension-active-assets")
      .getByRole("link", { name, exact: true })
      .click();
    await expect(tab.getByTestId("managed-by-badge")).toHaveAttribute(
      "href",
      `/settings/extensions/${extension.id}`,
    );
    // The rendered text keeps the case of the extension name. The tag style is uppercase.
    await expect(tab.getByTestId("managed-by-badge")).toHaveText("task-digest", {
      useInnerText: true,
    });
    const url = new URL(tab.url()).pathname;
    expect(url).toMatch(/^\/schedules\/[^/]+$/);
    const remove = tab.getByRole("button", { name: "Delete", exact: true });
    await expect(remove).toHaveCount(0);
    const edit = tab.getByRole("button", { name: "Edit", exact: true });
    await edit.click();
    const dialog = tab.getByRole("dialog", { name: "Edit Schedule" });
    const target = dialog.getByTestId("managed-schedule-target");
    const script = target.getByLabel("Script", { exact: true });
    await expect(script).toHaveValue("task-digest-collect");
    await expect(script).not.toBeEditable();
    const args = target.getByLabel("Script Args (JSON)");
    await expect(args).not.toBeEditable();
    expect(JSON.parse(await args.inputValue())).toEqual({ hours: 24 });
    const cron = dialog.getByLabel(/Cron Expression/);
    await cron.fill("15 7 * * *");
    const saved = tab.waitForResponse(
      (r) =>
        new URL(r.url()).pathname === `/api${url}` &&
        ["PUT", "PATCH"].includes(r.request().method()),
    );
    await dialog.getByRole("button", { name: "Update" }).click();
    const response = await saved;
    expect(response.status()).toBe(200);
    expect(response.request().postDataJSON()).toEqual({
      cronExpression: "15 7 * * *",
      intervalMs: null,
    });
    const mixed = await request.put(`${swarm.apiUrl}/api${url}`, {
      headers: { Authorization: `Bearer ${swarm.apiKey}` },
      data: { cronExpression: "0 3 * * *", scriptArgs: { hours: 8 } },
    });
    expect(mixed.status()).toBe(403);
    expect(await mixed.json()).toMatchObject({
      code: "managed_by_extension",
      extensionId: extension.id,
    });
    await tab.reload();
    await edit.click();
    await expect(cron).toHaveValue("15 7 * * *");
    expect(JSON.parse(await args.inputValue())).toEqual({ hours: 24 });
    await dialog.getByRole("button", { name: "Cancel" }).click();
    const scheduleId = url.slice("/schedules/".length);
    const { assets } = await api.get<{ assets: { kind: string; id: string; name: string }[] }>(
      path,
    );
    const workflow = assets.find((asset) => asset.kind === "workflow");
    const workflowId = workflow?.id;
    expect(workflowId).toBeTruthy();
    await checkForkGate(user, [
      { path: url, name },
      { path: `/workflows/${workflowId}`, name: workflow!.name },
    ]);
    // An operator key has no verified human identity, so automation fork stays hidden and 403s.
    await page.goto(url);
    await expect(page.getByTestId("managed-notice")).toContainText("task-digest");
    await expect(page.getByRole("button", { name: "Fork", exact: true })).toHaveCount(0);
    await page.goto(`/workflows/${workflowId}`);
    await expect(page.getByTestId("managed-notice")).toContainText("task-digest");
    await expect(page.getByRole("button", { name: "Fork", exact: true })).toHaveCount(0);
    await page.goto("/settings/connections");
    await expect(
      api.post(`/api/assets/schedule/${scheduleId}/fork`, { name: `op-${Date.now()}` }),
    ).rejects.toThrow("failed: 403");
    const copy = `digest-local-${Date.now()}`;
    copyId = await fork(tab, name, copy);
    await expect(tab).toHaveURL(new RegExp(`/schedules/${copyId}$`));
    await expect(remove).toBeVisible();
    await expect(tab.getByTestId("managed-by-badge")).toHaveCount(0);
    expect(await user.api.get(`/api/schedules/${copyId}`)).toMatchObject({
      enabled: false,
      managedBy: null,
    });
    await api.post(`${path}/disable`, {});
    await tab.goto(`/settings/extensions/${extension.id}`);
    await tab.getByRole("button", { name: "Delete extension" }).click();
    await expect(
      tab.getByTestId("extension-dependent-copies").getByRole("link", { name: copy }),
    ).toHaveAttribute("href", `/schedules/${copyId}`);
    await tab.goto("/schedules");
    await api.delete(path);
    removed = true;
    await tab.goto(`/schedules/${copyId}`);
    await expect(tab.getByTestId("schedule-dependency-error")).toContainText("task-digest-collect");
  } finally {
    await tab.close();
    if (copyId) await user.api.delete(`/api/schedules/${copyId}`);
    if (!removed) {
      await api.post(`${path}/disable`, {});
      await api.delete(path);
    }
  }
  await clean.assertClean();
});

test("a long extension name leaves the asset name readable in the list @local", async ({
  api,
  page,
  seed,
  clean,
}) => {
  test.skip(!seed, "remote run without seed");
  const longName = "task-digest-for-the-platform-reliability-and-on-call-rotation-team";
  const { extension } = await api.post<Installation>("/api/extensions/install", {
    template: "task-digest",
  });
  const path = `/api/extensions/${extension.id}`;
  try {
    await api.post(`${path}/enable`, {});
    // Only catalog packages install here, so the list response carries the long name.
    // Built-in extensions own schedules too: rename only this extension.
    await page.route(
      (url) => url.pathname === "/api/scheduled-tasks",
      async (route) => {
        const response = await route.fetch();
        const body = await response.json();
        for (const schedule of body.scheduledTasks ?? []) {
          if (schedule.managedBy?.extensionId === extension.id) {
            schedule.managedBy.extensionName = longName;
          }
        }
        await route.fulfill({ response, json: body });
      },
    );
    // At this width the name column cannot hold the name and the full chip.
    await page.setViewportSize({ width: 1024, height: 768 });
    await page.goto("/schedules");
    const badge = page.getByRole("link", { name: `Managed by extension ${longName}` });
    await expect(badge).toHaveText(longName, { useInnerText: true });
    const layout = await badge.evaluate((chip) => {
      const cell = chip.parentElement as HTMLElement;
      const name = cell.firstElementChild as HTMLElement;
      return {
        cell: cell.getBoundingClientRect().width,
        name: name.getBoundingClientRect().width,
        nameText: name.scrollWidth,
        icon: (chip.querySelector("svg") as SVGElement).getBoundingClientRect().width,
      };
    });
    expect(layout.icon).toBeCloseTo(12, 0);
    // The chip gives up its width first. The asset name stays in full.
    expect(layout.name).toBeGreaterThanOrEqual(Math.min(layout.nameText, layout.cell) - 1);
  } finally {
    await page.goto("/settings/connections");
    await api.post(`${path}/disable`, {});
    await api.delete(path);
  }
  await clean.assertClean();
});

test("a managed agent task shows its full instructions read-only @local", async ({
  api,
  page,
  seed,
  swarm,
  request,
  clean,
}) => {
  test.skip(!seed, "remote run without seed");
  const name = `report-${Date.now()}`;
  const task = "Prepare a report from the last seven days.";
  const flag = await api.put<{ id: string }>("/api/config", {
    scope: "global",
    key: "EXTENSION_ALLOW_INLINE_INSTALL",
    value: "true",
    isSecret: false,
  });
  let path: string | undefined;
  try {
    await expect
      .poll(
        async () => {
          const res = await request.post(`${swarm.apiUrl}/api/extensions/install`, {
            headers: { Authorization: `Bearer ${swarm.apiKey}` },
            data: { manifest: {}, files: {} },
          });
          return res.status() === 400 && !(await res.text()).includes("inline_install_disabled");
        },
        { timeout: 15000 },
      )
      .toBe(true);
    const { extension } = await api.post<Installation>("/api/extensions/install", {
      manifest: {
        name,
        description: "Report schedule",
        version: "1.0.0",
        runtime: "api",
        assets: {
          schedules: [
            { name: `${name}-task`, task: "task.md", taskType: "report", intervalMs: 86400000 },
          ],
        },
      },
      files: { "task.md": task },
    });
    path = `/api/extensions/${extension.id}`;
    await api.post(`${path}/enable`, {});
    await followAsset(page, extension.id, `${name}-task`);
    await page.getByRole("button", { name: "Edit", exact: true }).click();
    const template = page.getByTestId("managed-schedule-target").getByLabel("Task Template");
    await expect(template).toHaveValue(task);
    await expect(template).not.toBeEditable();
    await clean.assertClean();
  } finally {
    await page.goto("/settings/connections");
    await api.delete(`/api/config/${flag.id}`);
    if (path) {
      await api.post(`${path}/disable`, {});
      await api.delete(path);
    }
  }
});

test("the Coder preview requires a new selection after a change and copies instructions once @local", async ({
  api,
  asUser,
  page,
  seed,
  swarm,
  request,
}) => {
  test.skip(!seed, "remote run without seed");
  const nonce = Date.now();
  const workerName = `coder-test-${nonce}`;
  const name = "worker-profiles-coder";
  const copy = `local-coder-${nonce}`;
  const workers = async () =>
    (await api.get<{ agents: { id: string }[] }>("/api/agents")).agents.map((a) => a.id).sort();
  const before = await workers();
  const { extension } = await api.post<Installation>("/api/extensions/install", {
    template: "worker-profiles",
  });
  const path = `/api/extensions/${extension.id}`;
  let poolId: string | undefined;
  let controllerId: string | undefined;
  let workerId: string | undefined;
  let copyPath: string | undefined;
  let flagId: string | undefined;
  let disabled = false;
  try {
    await api.post(`${path}/enable`, {});
    expect(await workers()).toEqual(before);
    await followAsset(page, extension.id, name);
    const sheet = page.getByRole("dialog", { name: new RegExp(name) });
    await expect(sheet.getByTestId("managed-by-badge")).toHaveText("worker-profiles", {
      useInnerText: true,
    });
    await expect(sheet.getByText("CLAUDE.md", { exact: true })).toHaveText("CLAUDE.md", {
      useInnerText: true,
    });
    await expect(sheet.getByRole("heading", { name: "Setup script" })).toBeVisible();
    await expect(sheet.getByRole("button", { name: "Edit profile" })).toHaveCount(0);
    const sourcePath = `/api/agent-profiles/${new URL(page.url()).searchParams.get("profile")}`;
    const source = await api.get<Profile>(sourcePath);
    expect(source.files.setupScript).toBeTruthy();
    const id = await fork(page, name, copy);
    copyPath = `/api/agent-profiles/${id}`;
    const detail = page.getByRole("dialog", { name: copy, exact: true });
    await detail.getByRole("button", { name: "Edit profile" }).click();
    const edit = page.getByRole("dialog", { name: `Edit ${copy}` });
    const instructions = edit.getByLabel("CLAUDE.md");
    await expect(instructions).toHaveValue(source.files.claudeMd);
    await instructions.fill("Review the project before each change.");
    await edit.getByRole("button", { name: "Save profile" }).click();
    await expect(detail).toContainText(/Revision\s*2(?!\d)/);
    await expect(detail.getByRole("button", { name: "Delete profile" })).toBeVisible();
    expect(await workers()).toEqual(before);
    await api.post(`${path}/disable`, {});
    disabled = true;
    flagId = (
      await api.put<{ id: string }>("/api/config", {
        scope: "global",
        key: "RUNTIME_POOLS_ENABLED",
        value: "true",
      })
    ).id;
    await expect
      .poll(
        async () =>
          (await api.get<{ runtime_pools: { enabled: boolean } }>("/status")).runtime_pools.enabled,
      )
      .toBe(true);
    controllerId = (
      await api.post<{ controller: { id: string } }>("/api/runtime-controllers", {
        name: `offline-${nonce}`,
        kind: "docker",
        placement: "remote",
      })
    ).controller.id;
    poolId = (
      await api.post<{ pool: { id: string } }>("/api/runtime-pools", {
        name: `offline-${nonce}`,
        kind: "docker",
        placements: [controllerId],
        image: "synthetic-never-launched",
        enabled: false,
        maxRuntimes: 2,
      })
    ).pool.id;
    await page.goto(`/settings/runtime-pools/${poolId}`);
    await page.getByRole("button", { name: "Create agent", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Create agent on this pool" });
    await dialog.getByRole("radio", { name: "Template ID" }).click();
    await dialog.locator("#pool-agent-template").fill("official/coder");
    await dialog.getByRole("radio", { name: "Profile" }).click();
    await expect(dialog.locator("#pool-agent-template")).toHaveCount(0);
    await dialog.getByRole("combobox", { name: /Profile/ }).click();
    await expect(page.getByRole("option", { name: new RegExp(name) })).toBeDisabled();
    await page.getByRole("option", { name: copy }).click();
    const preview = dialog.getByRole("region", { name: "Profile preview" });
    await expect(preview).toContainText("Revision 2");
    const setup = preview.getByRole("switch", { name: "Include setup script" });
    await expect(setup).not.toBeChecked();
    await dialog.locator("#pool-agent-name").fill(workerName);
    const create = dialog.getByRole("button", { name: "Create agent", exact: true });
    const submit = async () => {
      const response = page.waitForResponse(
        (r) =>
          r.url().endsWith(`/api/runtime-pools/${poolId}/agents`) &&
          r.request().method() === "POST",
      );
      await create.click();
      return response;
    };
    // A second editor changes the profile while this preview is still open.
    const reviewed = "Require a test for every change.";
    await api.patch(copyPath, { revision: 2, files: { claudeMd: reviewed } });
    const stale = await submit();
    expect(stale.status()).toBe(409);
    expect(await workers()).toEqual(before);
    await expect(preview).toContainText("This profile changed");
    await expect(create).toBeDisabled();
    await preview.getByRole("button", { name: "Use revision 3" }).click();
    await expect(setup).not.toBeChecked();
    const created = await submit();
    expect(created.status()).toBe(200);
    const { agent } = await created.json();
    workerId = agent.id;
    const body = created.request().postDataJSON();
    expect(body).not.toHaveProperty("templateId");
    expect(body.agentProfile).toMatchObject({ id, revision: 3 });
    expect(body.agentProfile.includeSetupScript).toBeFalsy();
    expect(agent).toMatchObject({
      name: workerName,
      status: "offline",
      runtimePoolId: poolId,
      sourceAgentProfileId: id,
      sourceAgentProfileRevision: 3,
      claudeMd: reviewed,
      setupScript: "",
    });
    await api.patch(copyPath, { revision: 3, files: { claudeMd: "For future workers only." } });
    expect(await api.get(copyPath)).toMatchObject({
      revision: 4,
      files: { claudeMd: "For future workers only." },
    });
    expect(await api.get(sourcePath)).toMatchObject({
      revision: source.revision,
      files: source.files,
      available: false,
    });
    await page.goto(`/agents?view=profiles&profile=${id}`);
    await expect(detail).toContainText(/Revision\s*4(?!\d)/);
    const reads: string[] = [];
    const detailUrl = copyPath;
    page.on("request", (req) => {
      if (req.method() === "GET" && new URL(req.url()).pathname === detailUrl)
        reads.push(req.url());
    });
    await detail.getByRole("button", { name: "Delete profile" }).click();
    const removed = page.waitForResponse(
      (r) => r.request().method() === "DELETE" && new URL(r.url()).pathname === detailUrl,
    );
    await page.getByRole("alertdialog").getByRole("button", { name: "Delete profile" }).click();
    const result = await removed;
    expect(result.status()).toBe(200);
    copyPath = undefined;
    expect(result.request().postDataJSON()).toEqual({ revision: 4 });
    await expect(detail).toBeHidden();
    await expect(page.getByText(name, { exact: true })).toBeVisible();
    await expect(page.getByText(copy, { exact: true })).toHaveCount(0);
    expect(reads).toEqual([]);
    expect(await api.get(`/api/agents/${workerId}`)).toMatchObject({
      claudeMd: reviewed,
      setupScript: "",
      sourceAgentProfileRevision: 3,
    });
    await checkViewerWithoutProfileRead(
      api,
      asUser,
      request,
      swarm,
      seed!.agents.lead,
      name,
      extension.id,
    );
    await checkOlderApi(page, poolId);
  } finally {
    await page.goto("/settings/connections");
    if (workerId) {
      await api.put(`/api/agents/${workerId}/runtime-pool`, { poolId: null });
      await api.post(`/api/agents/${workerId}/delete`, {
        reason: "Remove the offline test worker",
      });
    }
    if (poolId) await api.delete(`/api/runtime-pools/${poolId}`);
    if (controllerId) await api.delete(`/api/runtime-controllers/${controllerId}`);
    if (flagId) await api.delete(`/api/config/${flagId}`);
    if (copyPath) {
      const { revision } = await api.get<Profile>(copyPath);
      const deleted = await request.delete(`${swarm.apiUrl}${copyPath}`, {
        headers: { Authorization: `Bearer ${swarm.apiKey}` },
        data: { revision },
      });
      expect(deleted.status()).toBe(200);
    }
    if (!disabled) await api.post(`${path}/disable`, {});
    await api.delete(path);
  }
});

test("a profile edit keeps capabilities that contain commas @local", async ({
  api,
  page,
  seed,
  swarm,
  request,
}) => {
  test.skip(!seed, "remote run without seed");
  const nonce = Date.now();
  const name = "worker-profiles-coder";
  const copy = `comma-caps-${nonce}`;
  const { extension } = await api.post<Installation>("/api/extensions/install", {
    template: "worker-profiles",
  });
  const path = `/api/extensions/${extension.id}`;
  let copyPath: string | undefined;
  try {
    await api.post(`${path}/enable`, {});
    await followAsset(page, extension.id, name);
    const id = await fork(page, name, copy);
    copyPath = `/api/agent-profiles/${id}`;
    await api.patch(copyPath, {
      revision: 1,
      agentDefaults: { capabilities: ["build, test", "lint"] },
    });
    await page.goto(`/agents?view=profiles&profile=${id}`);
    const detail = page.getByRole("dialog", { name: copy, exact: true });
    await expect(detail).toContainText(/Revision\s*2(?!\d)/);
    await detail.getByRole("button", { name: "Edit profile" }).click();
    const edit = page.getByRole("dialog", { name: `Edit ${copy}` });
    const save = edit.getByRole("button", { name: "Save profile" });
    await expect(save).toBeDisabled();
    await edit.getByLabel("Description").fill("Only description changed");
    const descPatch = page.waitForResponse(
      (r) => r.request().method() === "PATCH" && new URL(r.url()).pathname === copyPath,
    );
    await save.click();
    const descRes = await descPatch;
    expect(descRes.status()).toBe(200);
    expect(descRes.request().postDataJSON()).toEqual({
      revision: 2,
      description: "Only description changed",
    });
    expect(await api.get(copyPath)).toMatchObject({
      revision: 3,
      description: "Only description changed",
      agentDefaults: { capabilities: ["build, test", "lint"] },
    });

    await expect(detail).toContainText(/Revision\s*3(?!\d)/);
    await detail.getByRole("button", { name: "Edit profile" }).click();
    const capabilities = edit.getByLabel("Capabilities", { exact: true });
    await expect(capabilities).toHaveValue("build, test\nlint");
    await capabilities.fill("build, test\ndeploy, verify");
    const capsPatch = page.waitForResponse(
      (r) => r.request().method() === "PATCH" && new URL(r.url()).pathname === copyPath,
    );
    await save.click();
    expect((await capsPatch).status()).toBe(200);
    expect(await api.get(copyPath)).toMatchObject({
      revision: 4,
      agentDefaults: { capabilities: ["build, test", "deploy, verify"] },
    });
  } finally {
    await page.goto("/settings/connections");
    if (copyPath) {
      const { revision } = await api.get<Profile>(copyPath);
      const deleted = await request.delete(`${swarm.apiUrl}${copyPath}`, {
        headers: { Authorization: `Bearer ${swarm.apiKey}` },
        data: { revision },
      });
      expect(deleted.status()).toBe(200);
    }
    await api.post(`${path}/disable`, {});
    await api.delete(path);
  }
});

async function checkViewerWithoutProfileRead(
  api: {
    delete<T>(path: string): Promise<T>;
    post<T>(path: string, body: unknown): Promise<T>;
    put<T>(path: string, body: unknown): Promise<T>;
  },
  asUser: (userId: string) => Promise<{
    api: { get<T>(path: string): Promise<T> };
    open(): Promise<Page>;
  }>,
  request: APIRequestContext,
  swarm: { apiUrl: string; apiKey: string },
  leadId: string,
  profileName: string,
  extensionId: string,
) {
  const nonce = Date.now();
  let roleId: string | undefined;
  let userId: string | undefined;
  let tab: Page | undefined;
  const bad: string[] = [];
  const profileReads: string[] = [];
  try {
    const { user } = await api.post<{ user: { id: string } }>("/api/users", {
      name: `Profile viewer ${nonce}`,
      email: `e2e-profile-viewer-${nonce}@example.com`,
      status: "active",
    });
    userId = user.id;
    await api.put(`/api/users/${userId}/roles`, { roles: ["viewer"] });
    const viewer = await asUser(userId);
    await expect(viewer.api.get("/api/agent-profiles")).rejects.toThrow("failed: 403");
    const viewerTab = await viewer.open();
    tab = viewerTab;
    viewerTab.on("pageerror", (err) => bad.push(`pageerror:${err.message}`));
    viewerTab.on("console", (m) => {
      if (m.type() === "error") bad.push(`console:${m.text()}`);
    });
    viewerTab.on("response", (r) => {
      const { pathname } = new URL(r.url());
      if (pathname.startsWith("/api") && r.status() >= 400) bad.push(`${r.status()} ${pathname}`);
    });
    viewerTab.on("request", (req) => {
      if (new URL(req.url()).pathname.startsWith("/api/agent-profiles"))
        profileReads.push(req.url());
    });
    const gotoAgents = async (path: string) => {
      const ready = viewerTab.waitForResponse(
        (r) => new URL(r.url()).pathname === "/api/whoami" && r.ok(),
      );
      await viewerTab.goto(path);
      await ready;
      await expect(viewerTab.getByText("e2e-worker-a", { exact: true }).first()).toBeVisible();
      await expect(viewerTab.getByRole("radio", { name: "Profiles" })).toHaveCount(0);
    };
    await gotoAgents("/agents");
    await gotoAgents("/agents?view=profiles");
    await expect(viewerTab.getByText(profileName, { exact: true })).toHaveCount(0);
    const roleName = `e2e-profile-list-${nonce}`;
    const role = await api.post<{ id: string }>("/api/rbac/roles", {
      name: roleName,
      areas: { configuration: "view" },
      sections: ["extensions"],
    });
    roleId = role.id;
    await api.put(`/api/users/${userId}/roles`, { roles: [roleName] });
    await expect(viewer.api.get("/api/agent-profiles")).rejects.toThrow("failed: 403");
    // Legacy roles can list Agents without the profile verb. The current role editor ties them together.
    await viewerTab.route("**/api/whoami", async (route) => {
      const response = await route.fetch();
      const body = await response.json();
      body.grants.sections.push("agents");
      await route.fulfill({ response, json: body });
    });
    const refreshed = viewerTab.waitForResponse(
      (r) => new URL(r.url()).pathname === "/api/whoami" && r.ok(),
    );
    await viewerTab.goto(`/settings/extensions/${extensionId}`);
    const { grants } = await (await refreshed).json();
    expect(grants.sections).toEqual(expect.arrayContaining(["agents", "extensions"]));
    expect(grants.verbs).not.toContain("agent_profile.read");
    const assets = viewerTab.getByTestId("extension-active-assets");
    await expect(assets.getByText(profileName, { exact: true })).toBeVisible();
    await expect(assets.getByRole("link", { name: profileName, exact: true })).toHaveCount(0);
    expect(profileReads).toEqual([]);
    expect(bad).toEqual([]);
  } finally {
    await tab?.close();
    if (userId && roleId) await api.put(`/api/users/${userId}/roles`, { roles: ["viewer"] });
    if (userId) await deleteUser(request, swarm, leadId, userId);
    if (roleId) await api.delete(`/api/rbac/roles/${roleId}`);
  }
}

/**
 * v2.19.6 has no fork routes, so a Fork there returns 404. A signed-in admin
 * gets Fork on the schedule and workflow details only from v2.19.7. The local
 * API opens every version gate through dev mode, so the routes turn dev mode
 * off. The supported pass runs first. Its persisted cache then shows Fork on
 * the first render of the v2.19.6 pass, so only the version can remove it.
 */
async function checkForkGate(
  user: { api: { get<T>(path: string): Promise<T> }; open(): Promise<Page> },
  details: { path: string; name: string }[],
) {
  const { grants } = await user.api.get<{ grants?: { roles: string[] } }>("/api/whoami");
  expect(grants?.roles).toContain("admin");
  const tab = await user.open();
  let version = "2.19.7";
  try {
    await tab.route("**/api/stats", async (route) => {
      const response = await route.fetch();
      await route.fulfill({ response, json: { ...(await response.json()), devMode: false } });
    });
    await tab.route("**/health", (route) => route.fulfill({ json: { status: "ok", version } }));
    const fork = tab.getByRole("button", { name: "Fork", exact: true });
    for (const supported of [true, false]) {
      version = supported ? "2.19.7" : "2.19.6";
      for (const { path, name } of details) {
        const health = tab.waitForResponse(
          (r) => new URL(r.url()).pathname === "/health" && r.ok(),
        );
        await tab.goto(path);
        expect(await (await health).json()).toMatchObject({ version });
        await expect(tab.getByRole("heading", { level: 1, name, exact: true })).toBeVisible();
        if (supported) await expect(fork).toBeVisible();
        else await expect(fork).toHaveCount(0);
      }
    }
  } finally {
    await tab.close();
  }
}

async function checkOlderApi(page: Page, poolId: string) {
  // v2.19.6 shipped without ownership, profiles and forks. The local API
  // normally enables all features through dev mode.
  // The persisted cache keeps the dev-mode stats of the earlier pages. They open
  // the gate on the first render, before the routed stats arrive.
  await page.addInitScript(() => localStorage.removeItem("agent-swarm-query-cache-v1"));
  await page.route("**/api/stats", async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...(await response.json()), devMode: false } });
  });
  await page.route("**/health", (route) =>
    route.fulfill({ json: { status: "ok", version: "2.19.6" } }),
  );
  const requests: string[] = [];
  page.on("request", (req) => {
    if (new URL(req.url()).pathname.startsWith("/api/agent-profiles")) requests.push(req.url());
  });
  await page.goto("/agents?view=profiles");
  await expect(page.getByText("e2e-worker-a", { exact: true }).first()).toBeVisible();
  await expect(page.getByRole("radio", { name: "Profiles" })).toHaveCount(0);
  await page.goto(`/settings/runtime-pools/${poolId}`);
  await page.getByRole("button", { name: "Create agent", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Create agent on this pool" });
  await expect(dialog.getByRole("radio", { name: "Profile" })).toHaveCount(0);
  await expect(dialog.locator("#pool-agent-template")).toBeEditable();
  expect(requests).toEqual([]);
}
