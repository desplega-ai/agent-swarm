import type { APIRequestContext, Page } from "@playwright/test";
import { expect, test } from "../fixtures";

type Installed = { extension: { id: string; identityMode?: string } };
type InstallResult = Installed & {
  autoGranted: string[];
  runtimeOperations: { ungranted: string[]; unsupported: string[] } | null;
};
type Version = { version: number; contentHash: string };
/** The calls of the `api` fixture that these helpers use. */
type Api = {
  get<T>(path: string): Promise<T>;
  post<T>(path: string, body: unknown): Promise<T>;
  put<T>(path: string, body: unknown): Promise<T>;
};

function waitFor(page: Page, path: string, method: string) {
  return page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === path && response.request().method() === method,
  );
}

function toast(page: Page, title: string) {
  return page.locator("[data-sonner-toast]").filter({ hasText: title });
}

/** Code that uses only its own state. */
const OWN_STATE = `await ctx.state.incr("completed");`;
/** Code that calls `ctx.swarm.task_list` (`get-tasks`) and `ctx.swarm.config_get` (`get-config`). */
const TWO_CALLS = `await ctx.swarm.task_list({});
    await ctx.swarm.config_get({});`;
/** Code that calls `get-tasks`, and `ctx.swarm.task_cancel` (`cancel-task`), which no grant allows. */
const UNSUPPORTED = `await ctx.swarm.task_list({});
    await ctx.swarm.task_cancel({ taskId: "t" });`;

/** A hooks-only bundle whose `post.task.completed` hook runs `body`. */
function bundle(name: string, version: string, body: string) {
  return {
    manifest: {
      name,
      description: "Grant test",
      version,
      runtime: "api",
      assets: { hooks: "hooks.ts" },
    },
    files: {
      "hooks.ts": `import type { SwarmExtension } from "swarm-extension";

const manifest = {
  name: "${name}",
  description: "Grant test",
  version: "${version}",
  runtime: "api",
  assets: { hooks: "hooks.ts" },
} as const;

const extension: SwarmExtension<typeof manifest> = (api) => {
  api.on("post.task.completed", async (_event, ctx) => {
    ${body}
  });
};

export default extension;
`,
    },
  };
}

/** Turn on inline installs and wait until the API serves them. Returns the config row id. */
async function allowInlineInstall(
  api: Api,
  request: APIRequestContext,
  swarm: { apiUrl: string; apiKey: string },
): Promise<string> {
  const flag = await api.put<{ id: string }>("/api/config", {
    scope: "global",
    key: "EXTENSION_ALLOW_INLINE_INSTALL",
    value: "true",
    isSecret: false,
  });
  await expect
    .poll(
      async () => {
        const res = await request.post(`${swarm.apiUrl}/api/extensions/install`, {
          headers: { Authorization: `Bearer ${swarm.apiKey}` },
          data: { manifest: {}, files: {} },
        });
        return res.status() === 400 && !(await res.text()).includes("inline_install_disabled");
      },
      { timeout: 15_000 },
    )
    .toBe(true);
  return flag.id;
}

/**
 * Install v1 (own state only), then v2 with `body`, with the operator key. With RBAC on, the
 * operator key may not grant, and inline content is not catalog content: v2 gets no grant. The
 * extension is disabled, so v2 stays staged and v1 stays active.
 */
async function stageWithoutGrants(api: Api, name: string, body: string) {
  const { extension } = await api.post<Installed>(
    "/api/extensions/install",
    bundle(name, "1.0.0", OWN_STATE),
  );
  const staged = await api.post<InstallResult>(
    "/api/extensions/install",
    bundle(name, "2.0.0", body),
  );
  expect(staged.autoGranted).toEqual([]);
  const path = `/api/extensions/${extension.id}`;
  const { versions } = await api.get<{ versions: Version[] }>(`${path}/versions`);
  const v2 = versions.find((item) => item.version === 2);
  expect(v2).toBeTruthy();
  return { id: extension.id, path, v2: v2! };
}

function versionRow(page: Page, version: number) {
  return page.getByRole("row").filter({ has: page.getByText(`v${version}`, { exact: true }) });
}

test("a catalog install grants what its code uses, an admin removes the grant, a viewer sees it read-only, and the operator key grants as the picked admin", async ({
  page: operator,
  api,
  asUser,
  seed,
  clean,
}) => {
  test.skip(!seed, "remote run without seed");
  const roleName = `e2e-ext-viewer-${Date.now()}`;
  const role = await api.post<{ id: string }>("/api/rbac/roles", {
    name: roleName,
    areas: { configuration: "view" },
    sections: ["extensions"],
  });
  const { user: viewer } = await api.post<{ user: { id: string } }>("/api/users", {
    name: "Extension viewer",
    email: `e2e-ext-viewer-${Date.now()}@example.com`,
  });
  await api.put(`/api/users/${viewer.id}/roles`, { roles: [roleName] });
  let path: string | undefined;
  try {
    const admin = await (await asUser(seed!.user.id)).open();
    await admin.goto("/settings/extensions/new");
    const installed = waitFor(admin, "/api/extensions/install", "POST");
    await admin
      .locator('[data-slot="card"]')
      .filter({ hasText: "task-digest" })
      .getByRole("button", { name: "Install", exact: true })
      .click();
    const response = await installed;
    expect(response.status()).toBe(200);
    const result = (await response.json()) as InstallResult;
    path = `/api/extensions/${result.extension.id}`;
    expect(result.extension.identityMode).toBe("principal");
    // Install is consent: catalog content gets what its code uses in the same step.
    expect(result.autoGranted).toEqual(["get-tasks"]);
    await expect(toast(admin, "Installed task-digest v1")).toContainText(
      "Granted get-tasks in the same step.",
    );

    await admin.waitForURL(`**/settings/extensions/${result.extension.id}`);
    const card = admin.getByTestId("extension-runtime-access");
    await expect(card.getByTestId("extension-identity")).toContainText("Runs as itself");
    const row = card.getByTestId("runtime-operation").filter({ hasText: "get-tasks" });
    await expect(row).toContainText("List and read every task");
    await expect(row).toContainText("Granted");
    await expect(row).not.toContainText("not granted");
    await expect(card).not.toContainText("Needs grants");

    // Removing a grant stays manual.
    await row.getByRole("checkbox", { name: "Grant get-tasks to v1" }).uncheck();
    const saved = waitFor(admin, `${path}/runtime-grants`, "PATCH");
    await card.getByRole("button", { name: "Save grants" }).click();
    const change = await saved;
    expect(change.status()).toBe(200);
    const { contentHash, ...removed } = change.request().postDataJSON();
    expect(removed).toEqual({ version: 1, add: [], remove: ["get-tasks"] });
    expect(contentHash).toMatch(/^[0-9a-f]{64}$/);
    await expect(row).toContainText("not granted");
    await expect(card).toContainText("Needs grants");
    await admin.close();

    // A role without extension.grant reads the same state, with no controls.
    const reader = await (await asUser(viewer.id)).open();
    await reader.goto(`/settings/extensions/${result.extension.id}`);
    const readOnly = reader.getByTestId("extension-runtime-access");
    await expect(readOnly).toContainText("Only an admin can change grants.");
    await expect(
      readOnly.getByTestId("runtime-operation").filter({ hasText: "get-tasks" }),
    ).toContainText("not granted");
    await expect(readOnly.getByRole("checkbox")).toHaveCount(0);
    await expect(readOnly.getByRole("button", { name: "Save grants" })).toHaveCount(0);
    await reader.close();

    // A tab on the operator key acts as the admin picked in it, and the grant names that admin.
    await operator.goto(`/settings/extensions/${result.extension.id}`);
    const operatorCard = operator.getByTestId("extension-runtime-access");
    await expect(operatorCard.getByTestId("operator-key-note")).toContainText(
      `You use the operator key as ${seed!.user.name}`,
    );
    const asOperator = waitFor(operator, `${path}/runtime-grants`, "PATCH");
    await operatorCard.getByRole("button", { name: "Grant all used" }).click();
    const granted = await asOperator;
    expect(granted.status()).toBe(200);
    expect(await granted.json()).toMatchObject({
      operations: ["get-tasks"],
      grantedBy: seed!.user.id,
    });
    await expect(operatorCard).not.toContainText("Needs grants");
    await clean.assertClean();
  } finally {
    if (path) await api.delete(path);
    // A holder blocks the role delete, and a user keeps at least one role.
    await api.put(`/api/users/${viewer.id}/roles`, { roles: ["viewer"] });
    await api.delete(`/api/rbac/roles/${role.id}`);
  }
});

test("an admin's grant changes keep another admin's changes, and an admin's activation grants in the same step", async ({
  api,
  asUser,
  seed,
  swarm,
  request,
}) => {
  test.skip(!seed, "remote run without seed");
  const flag = await allowInlineInstall(api, request, swarm);
  let path: string | undefined;
  try {
    const staged = await stageWithoutGrants(api, `e2e-grants-${Date.now()}`, TWO_CALLS);
    path = staged.path;
    const grantsPath = `${path}/runtime-grants`;
    const v2 = (change: { add?: string[]; remove?: string[] }) => ({
      version: 2,
      contentHash: staged.v2.contentHash,
      ...change,
    });
    const stagedGrants = async () =>
      (await api.get<{ staged: { operations: string[] } | null }>(grantsPath)).staged?.operations;
    const admin = await asUser(seed!.user.id);
    // Another admin's tab, through the API: it grants slack-post, which the code does not use.
    await admin.api.patch(grantsPath, v2({ add: ["slack-post"] }));

    const page = await admin.open();
    await page.goto(`/settings/extensions/${staged.id}`);
    const card = page.getByTestId("extension-runtime-access");
    await expect(card).toContainText("Staged v2, not active yet");
    await expect(card.getByTestId("staged-grants-note")).toHaveText(
      "Activating it grants the operations its code uses, in the same step.",
    );
    const rows = card.getByTestId("runtime-grants-v2").getByTestId("runtime-operation");
    const row = (operation: string) => rows.filter({ hasText: operation });
    await expect(rows).toHaveCount(3);
    await expect(row("get-config")).toContainText("not granted");
    await expect(row("slack-post")).toContainText("Granted, not used");

    // A save sends only the ticks that changed something. The admin ticks get-tasks, and unticks
    // and reticks slack-post: that undo leaves nothing to send.
    await row("get-tasks").getByRole("checkbox", { name: "Grant get-tasks to v2" }).check();
    const slackPost = row("slack-post").getByRole("checkbox", { name: "Grant slack-post to v2" });
    await slackPost.uncheck();
    await slackPost.check();
    // The other tab revokes slack-post, and a refetch (a focus) shows it: its row goes away.
    await admin.api.patch(grantsPath, v2({ remove: ["slack-post"] }));
    await expect(async () => {
      await page.evaluate(() => window.dispatchEvent(new Event("visibilitychange")));
      await expect(rows).toHaveCount(2, { timeout: 1_000 });
    }).toPass({ timeout: 15_000 });
    // The save keeps slack-post revoked.
    const saved = waitFor(page, grantsPath, "PATCH");
    await card.getByRole("button", { name: "Save grants" }).click();
    expect((await saved).request().postDataJSON()).toEqual(v2({ add: ["get-tasks"], remove: [] }));
    expect(await stagedGrants()).toEqual(["get-tasks"]);
    await expect(rows).toHaveCount(2);
    await expect(row("get-tasks")).not.toContainText("not granted");

    // Grant all used, with one unused grant and one missing operation: it adds the missing one.
    await admin.api.patch(grantsPath, v2({ add: ["slack-post"] }));
    await page.reload();
    await expect(row("slack-post")).toContainText("Granted, not used");
    const grantedAll = waitFor(page, grantsPath, "PATCH");
    await card.getByRole("button", { name: "Grant all used" }).click();
    expect((await grantedAll).request().postDataJSON()).toEqual(
      v2({ add: ["get-config"], remove: [] }),
    );
    expect(await stagedGrants()).toEqual(["get-config", "get-tasks", "slack-post"]);
    await expect(row("get-config")).not.toContainText("not granted");
    await expect(row("get-tasks")).not.toContainText("not granted");
    await expect(row("slack-post")).toContainText("Granted, not used");

    // A rollback deletes the grants of every other version: v2 is staged again without them.
    const first = waitFor(page, `${path}/activate-version`, "POST");
    await card.getByRole("button", { name: "Activate v2" }).click();
    expect((await first).status()).toBe(200);
    await expect(card).toContainText("Active v2");
    const rolledBack = waitFor(page, `${path}/activate-version`, "POST");
    await versionRow(page, 1).getByRole("button", { name: "Activate" }).click();
    expect((await rolledBack).status()).toBe(200);
    await expect(card).toContainText("Staged v2, not active yet");
    await expect(rows).toContainText(["not granted", "not granted"]);

    // One click: the admin's activation grants what the code uses.
    const activate = waitFor(page, `${path}/activate-version`, "POST");
    await card.getByRole("button", { name: "Activate v2" }).click();
    const activated = await activate;
    expect(activated.status()).toBe(200);
    expect(activated.request().postDataJSON()).toEqual({ version: 2 });
    expect((await activated.json()).autoGranted).toEqual(["get-config", "get-tasks"]);
    // The first activation granted nothing: its toast has no Granted line.
    await expect(
      toast(page, "Activated v2").filter({
        hasText: "Granted get-config, get-tasks in the same step.",
      }),
    ).toBeVisible();
    await expect(page.getByTestId("grants-missing-dialog")).toBeHidden();
    await expect(card).toContainText("Active v2");
    await expect(card).not.toContainText("Staged v2");
    await expect(card.getByTestId("runtime-grants-v2")).not.toContainText("not granted");
    await expect(card).not.toContainText("Needs grants");
    await page.close();
  } finally {
    if (path) await api.delete(path);
    await api.delete(`/api/config/${flag}`);
  }
});

test("an operation that no grant allows keeps a version staged for an admin: grant and activate anyway, or activate without grants", async ({
  api,
  asUser,
  seed,
  swarm,
  request,
}) => {
  test.skip(!seed, "remote run without seed");
  const flag = await allowInlineInstall(api, request, swarm);
  let path: string | undefined;
  try {
    const staged = await stageWithoutGrants(api, `e2e-unsupported-${Date.now()}`, UNSUPPORTED);
    path = staged.path;

    const grantsPath = `${path}/runtime-grants`;
    const v2 = (change: { add?: string[]; remove?: string[] }) => ({
      version: 2,
      contentHash: staged.v2.contentHash,
      ...change,
    });
    const admin = await asUser(seed!.user.id);
    // Another admin's tab, through the API: it prepares get-config, which the code does not use.
    await admin.api.patch(grantsPath, v2({ add: ["get-config"] }));

    const page = await admin.open();
    await page.goto(`/settings/extensions/${staged.id}`);
    const card = page.getByTestId("extension-runtime-access");
    await expect(
      card.getByTestId("runtime-grants-v2").getByTestId("runtime-operation").filter({
        hasText: "cancel-task",
      }),
    ).toContainText("cannot be granted");

    // The admin's activation would grant get-tasks, but cancel-task is left: nothing changes.
    const refused = waitFor(page, `${path}/activate-version`, "POST");
    await card.getByRole("button", { name: "Activate v2" }).click();
    const refusal = await refused;
    expect(refusal.status()).toBe(409);
    expect(await refusal.json()).toMatchObject({
      error: "runtime_grants_missing",
      version: 2,
      operations: ["cancel-task"],
      granted: ["get-config"],
      ungranted: ["get-tasks"],
    });
    const dialog = page.getByTestId("grants-missing-dialog");
    await expect(dialog).toContainText("v2 needs runtime grants");
    await expect(dialog).toContainText("Cannot be granted. Each call stays denied.");
    await expect(dialog.getByTestId("grants-missing-plan")).toContainText(
      "Grant and activate anyway grants get-tasks and activates the version.",
    );

    // While the dialog is open, the other admin swaps get-config for slack-post.
    await admin.api.patch(grantsPath, v2({ add: ["slack-post"], remove: ["get-config"] }));
    // A forced activation grants nothing, so the dialog adds get-tasks first, and only that.
    const granted = waitFor(page, grantsPath, "PATCH");
    const forced = waitFor(page, `${path}/activate-version`, "POST");
    await dialog.getByRole("button", { name: "Grant and activate anyway" }).click();
    expect((await granted).request().postDataJSON()).toEqual(v2({ add: ["get-tasks"] }));
    const done = await forced;
    expect(done.status()).toBe(200);
    expect(done.request().postDataJSON()).toEqual({ version: 2, force: true });
    await expect(dialog).toBeHidden();
    // The other admin's change stands: get-config stays revoked, slack-post stays granted.
    expect((await api.get<{ operations: string[] }>(grantsPath)).operations).toEqual([
      "get-tasks",
      "slack-post",
    ]);
    const active = card.getByTestId("runtime-grants-v2");
    await expect(
      active.getByTestId("runtime-operation").filter({ hasText: "get-tasks" }),
    ).not.toContainText("not granted");
    await expect(card).toContainText("Needs grants");

    // Roll back, then activate v2 without any grant.
    const rolledBack = waitFor(page, `${path}/activate-version`, "POST");
    await versionRow(page, 1).getByRole("button", { name: "Activate" }).click();
    expect((await rolledBack).status()).toBe(200);
    await expect(card).toContainText("Staged v2, not active yet");
    const refusedAgain = waitFor(page, `${path}/activate-version`, "POST");
    await versionRow(page, 2).getByRole("button", { name: "Activate" }).click();
    expect((await refusedAgain).status()).toBe(409);
    const withoutGrants = waitFor(page, `${path}/activate-version`, "POST");
    await dialog.getByRole("button", { name: "Activate without grants" }).click();
    const bare = await withoutGrants;
    expect(bare.status()).toBe(200);
    expect(bare.request().postDataJSON()).toEqual({ version: 2, force: true });
    await expect(dialog).toBeHidden();
    await expect(
      card.getByTestId("runtime-grants-v2").getByTestId("runtime-operation").filter({
        hasText: "get-tasks",
      }),
    ).toContainText("not granted");
    await expect(card).toContainText("Needs grants");
    await page.close();
  } finally {
    if (path) await api.delete(path);
    await api.delete(`/api/config/${flag}`);
  }
});

test("a catalog update of a disabled extension grants the new version and says why it stays staged", async ({
  api,
  asUser,
  seed,
  swarm,
  request,
}) => {
  test.skip(!seed, "remote run without seed");
  const flag = await allowInlineInstall(api, request, swarm);
  let path: string | undefined;
  try {
    // Other content under the catalog name: the catalog install then stores a new version.
    const { extension } = await api.post<Installed>(
      "/api/extensions/install",
      bundle("task-digest", "0.0.1", OWN_STATE),
    );
    path = `/api/extensions/${extension.id}`;

    const page = await (await asUser(seed!.user.id)).open();
    await page.goto("/settings/extensions/new");
    const installed = waitFor(page, "/api/extensions/install", "POST");
    await page
      .locator('[data-slot="card"]')
      .filter({ hasText: "task-digest" })
      .getByRole("button", { name: "Reinstall / update" })
      .click();
    const response = await installed;
    expect(response.status()).toBe(200);
    const result = (await response.json()) as InstallResult & {
      extension: { version: number; activeVersion: number };
    };
    expect(result.extension).toMatchObject({ version: 2, activeVersion: 1 });
    expect(result.autoGranted).toEqual(["get-tasks"]);
    await expect(toast(page, "Installed task-digest v2")).toContainText(
      "Granted get-tasks in the same step.",
    );
    await expect(toast(page, "v2 is staged, not active yet")).toContainText(
      "The extension is disabled, so the new version waits. Activate it under Versions.",
    );

    await page.waitForURL(`**/settings/extensions/${extension.id}`);
    const staged = page.getByTestId("extension-runtime-access").getByTestId("runtime-grants-v2");
    await expect(
      staged.getByTestId("runtime-operation").filter({ hasText: "get-tasks" }),
    ).not.toContainText("not granted");
    await page.close();
  } finally {
    if (path) await api.delete(path);
    await api.delete(`/api/config/${flag}`);
  }
});

test("a legacy install shows the grants of its active version read-only, and a staged version stays editable", async ({
  api,
  asUser,
  seed,
}) => {
  test.skip(!seed, "remote run without seed");
  const { extension } = await api.post<Installed>("/api/extensions/install", {
    template: "task-digest",
  });
  const path = `/api/extensions/${extension.id}`;
  try {
    const page = await (await asUser(seed!.user.id)).open();
    // A new install always runs as itself. Serve this one as a legacy install (from before the
    // extension principal), with a staged v2 that runs as itself once active. The catalog
    // install granted get-tasks: serve both versions without it.
    await page.route(`**${path}`, async (route) => {
      if (route.request().method() !== "GET") return route.fallback();
      const response = await route.fetch({ maxRetries: 2 });
      const body = await response.json();
      const active = {
        ...body.runtimeOperations.active,
        granted: [],
        ungranted: body.runtimeOperations.active.used,
      };
      body.extension.identityMode = "legacy";
      body.runtimeOperations.active = active;
      body.runtimeOperations.staged = { ...active, version: active.version + 1 };
      await route.fulfill({ response, json: body });
    });
    await page.goto(`/settings/extensions/${extension.id}`);
    const card = page.getByTestId("extension-runtime-access");
    await expect(card.getByTestId("extension-identity")).toContainText("Runs as a legacy agent");
    await expect(card).toContainText(
      "It runs as the legacy agent, so grants do not apply now. An upgrade keeps the operations that its code uses today, except those that give an extension less access and those that an admin removed. Any other operation keeps the new version staged.",
    );
    // Its code calls get-tasks without a grant, which a legacy install ignores.
    await expect(card).not.toContainText("Needs grants");
    const active = card.getByTestId("runtime-grants-v1");
    await expect(
      active.getByTestId("runtime-operation").filter({ hasText: "get-tasks" }),
    ).toContainText("Not needed yet");
    await expect(active.getByRole("checkbox")).toHaveCount(0);
    await expect(active.getByRole("button")).toHaveCount(0);

    // The staged version runs as itself once active: its activation grants, and an admin can
    // still prepare its grants by hand.
    await expect(card.getByTestId("staged-grants-note")).toHaveText(
      "Activating it grants the operations its code uses, in the same step.",
    );
    const staged = card.getByTestId("runtime-grants-v2");
    await expect(staged.getByRole("checkbox", { name: "Grant get-tasks to v2" })).toBeVisible();
    await expect(staged.getByRole("button", { name: "Grant all used" })).toBeVisible();
    await page.close();
  } finally {
    await api.delete(path);
  }
});
