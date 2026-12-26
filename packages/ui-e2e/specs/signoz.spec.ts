import { expect, test } from "../fixtures";

const regionsUrl = "https://api.signoz.cloud/v2/regions";

test("SigNoz discovers a new region, retries OAuth and installs only on request @local", async ({
  page,
  api,
  clean,
}) => {
  const worker = await api.post<{ id: string }>("/api/agents", {
    name: "signoz-fx",
    harness_provider: "fx",
  });
  await api.post("/api/agents", { name: "signoz-amp", harness_provider: "amp" });
  // Exercise the real registry and agent installs. Stub the external SigNoz services.
  await page.route(regionsUrl, (route) =>
    route.fulfill({
      json: {
        status: "success",
        data: [{ name: "ap3" }, { name: "ap3" }, { name: "us" }, { name: "bad.example/" }],
      },
    }),
  );
  const providerUrl = "https://mcp.ap3.signoz.cloud/oauth/authorize";
  let redirect = "";
  let connected = false;
  await page.route("**/api/mcp-oauth/*/authorize-url?*", (route) => {
    redirect = new URL(route.request().url()).searchParams.get("redirect") ?? "";
    return route.fulfill({ json: { providerUrl } });
  });
  await page.route(providerUrl, (route) =>
    route.fulfill({
      status: 302,
      headers: { location: `${redirect}?oauth=${connected ? "success" : "error"}` },
    }),
  );
  await page.route("**/api/mcp-oauth/*/status", (route) =>
    route.fulfill({ json: { authMethod: connected ? "oauth" : "static", connected } }),
  );

  await page.goto("/integrations/tools");
  const monitoring = page.getByRole("region", { name: "Monitoring" });
  await monitoring.getByRole("link", { name: "Connect SigNoz" }).click();
  const connect = page.getByRole("button", { name: "Connect SigNoz" });
  await expect(connect).toBeDisabled();
  await page.getByRole("combobox", { name: "SigNoz Cloud region" }).click();
  await expect(page.getByRole("option")).toHaveText(["US", "US2", "EU", "EU2", "IN", "IN2", "AP3"]);
  await page.getByRole("option", { name: "AP3" }).click();
  await connect.click();
  await expect(page.getByText(/SigNoz authorization failed/)).toBeVisible();
  await expect(page.getByText(/Manage server → Delete/)).toBeVisible();

  const { servers } = await api.get<{ servers: { id: string; name: string }[] }>(
    "/api/mcp-servers?scope=swarm&search=signoz",
  );
  expect(servers).toHaveLength(1);
  const server = servers[0]!;
  try {
    expect(server).toMatchObject({
      name: "signoz",
      url: "https://mcp.ap3.signoz.cloud/mcp",
      transport: "http",
      headers: null,
      installCount: 0,
    });
    connected = true;
    await connect.click();
    await expect(page).toHaveURL(/\/integrations\/signoz\?oauth=success$/);
    const install = page.getByRole("button", { name: "Install", exact: true });
    await expect(install).toBeDisabled();
    const agent = page.getByRole("combobox", { name: "Agent", exact: true });
    await agent.click();
    await page.getByRole("option", { name: "signoz-amp" }).click();
    await expect(page.getByText(/doesn’t load installed MCP servers/)).toBeVisible();
    await expect(install).toBeDisabled();
    await agent.click();
    await page.getByRole("option", { name: "signoz-fx" }).click();
    await expect(install).toBeEnabled();
    await install.click();
    await expect(page.getByRole("button", { name: "Installed" })).toBeDisabled();
    const installed = await api.get<{ servers: { id: string }[] }>(
      `/api/agents/${worker.id}/mcp-servers`,
    );
    expect(installed.servers.map((s) => s.id)).toContain(server.id);
    await clean.assertClean();
  } finally {
    await api.delete(`/api/mcp-servers/${server.id}`);
  }
});

test("SigNoz keeps the built-in regions when discovery is unavailable @local", async ({ page }) => {
  await page.route(regionsUrl, (route) => route.fulfill({ status: 503 }));
  await page.goto("/integrations/signoz");
  const response = page.waitForResponse(regionsUrl);
  await page.getByRole("combobox", { name: "SigNoz Cloud region" }).click();
  await response;
  await expect(page.getByRole("option")).toHaveText(["US", "US2", "EU", "EU2", "IN", "IN2"]);
  await page.getByRole("option", { name: "EU2" }).click();
  await expect(page.getByRole("button", { name: "Connect SigNoz" })).toBeEnabled();
});

test("Self-hosted SigNoz registers a separate MCP endpoint without Cloud OAuth @local", async ({
  page,
  api,
  clean,
}) => {
  await page.goto("/integrations/signoz");
  await page.getByRole("link", { name: "Add MCP server" }).click();
  const dialog = page.getByRole("dialog", { name: "Add MCP server" });
  await expect(dialog.getByRole("textbox").first()).toHaveValue("signoz-self-hosted");
  await expect(dialog.getByRole("combobox")).toHaveText("http");
  const save = dialog.getByRole("button", { name: "Add server" });
  await expect(save).toBeDisabled();
  await dialog.getByPlaceholder(/^https:\/\//).fill("https://example.com/mcp");
  await save.click();
  await expect(page.getByText("https://example.com/mcp", { exact: true })).toBeVisible();
  const { servers } = await api.get<{ servers: { id: string }[] }>(
    "/api/mcp-servers?search=signoz",
  );
  expect(servers).toHaveLength(1);
  const server = servers[0]!;
  try {
    expect(server).toMatchObject({
      name: "signoz-self-hosted",
      transport: "http",
      url: "https://example.com/mcp",
      headers: null,
      authMethod: "static",
      installCount: 0,
    });
    await page.goto("/integrations/signoz");
    await expect(page.getByRole("combobox", { name: "SigNoz Cloud region" })).toBeVisible();
    await clean.assertClean();
  } finally {
    await api.delete(`/api/mcp-servers/${server.id}`);
  }
});

test("SigNoz leaves a custom MCP server with the same name alone @local", async ({
  page,
  api,
  clean,
}) => {
  const { server } = await api.post<{ server: { id: string } }>("/api/mcp-servers", {
    name: "signoz",
    scope: "swarm",
    transport: "http",
    url: "https://example.com/mcp",
  });
  try {
    await page.goto("/integrations/signoz");
    await expect(page.getByText(/Another MCP server already uses/)).toBeVisible();
    await expect(page.getByRole("button", { name: "Connect SigNoz" })).toHaveCount(0);
    await expect(page.getByRole("link", { name: "Manage server" })).toHaveAttribute(
      "href",
      `/integrations/tools/mcp-servers/${server.id}`,
    );
    await clean.assertClean();
  } finally {
    await api.delete(`/api/mcp-servers/${server.id}`);
  }
});

test.describe("saved SigNoz Cloud server", () => {
  const cloud = {
    id: "cloud",
    name: "signoz",
    url: "https://mcp.eu.signoz.cloud/mcp",
    scope: "swarm",
    transport: "http",
    isEnabled: true,
    installCount: 0,
  };

  test.beforeEach(async ({ page }) => {
    await page.route("**/api/mcp-servers", (route) =>
      route.fulfill({ json: { servers: [cloud], total: 1 } }),
    );
    await page.route("**/api/mcp-oauth/cloud/status", (route) =>
      route.fulfill({ json: { authMethod: "oauth", connected: true } }),
    );
  });

  test("warns about script connections even with no agent installs @local", async ({ page }) => {
    const now = new Date().toISOString();
    await page.route("**/api/mcp-servers/cloud", (route) =>
      route.fulfill({
        json: { ...cloud, authMethod: "static", version: 1, createdAt: now, lastUpdatedAt: now },
      }),
    );
    await page.route("**/api/mcp-oauth/cloud/metadata", (route) =>
      route.fulfill({ json: { requiresOAuth: true } }),
    );
    await page.route("**/api/mcp-oauth/cloud/status", (route) =>
      route.fulfill({ json: { authMethod: "static", connected: false } }),
    );
    await page.route("**/api/script-connections", (route) =>
      route.fulfill({
        json: { connections: [{ kind: "mcp", slug: "signoz-reports", mcpServerId: cloud.id }] },
      }),
    );
    await page.goto("/integrations/tools");
    const card = page.locator('[data-integration-id="signoz"]');
    await expect(card.getByText("1 script connection")).toBeVisible();
    await card.getByRole("link", { name: "Manage SigNoz" }).click();
    await expect(page.getByText(/also deletes linked script connections/)).toBeVisible();
    await page.getByRole("link", { name: "Manage server" }).click();
    await page.getByRole("button", { name: "Delete", exact: true }).click();
    const dialog = page.getByRole("alertdialog");
    await expect(dialog).toContainText("linked script connections");
    await dialog.getByRole("button", { name: "Cancel" }).click();
  });

  for (const first of ["cloud", "private"]) {
    test(`flags a conflicting active server with ${first} first @local`, async ({ page, api }) => {
      const worker = await api.post<{ id: string }>("/api/agents", {
        name: `signoz-conflict-${first}`,
        harness_provider: "codex",
      });
      const servers = [
        { ...cloud, isActive: true },
        { id: "private", name: "signoz", scope: "agent", isActive: true },
      ];
      if (first === "private") servers.reverse();
      await page.route(`**/api/agents/${worker.id}/mcp-servers`, (route) =>
        route.fulfill({ json: { servers, total: servers.length } }),
      );
      await page.goto("/integrations/signoz");
      await page.getByRole("combobox", { name: "Agent", exact: true }).click();
      await page.getByRole("option", { name: `signoz-conflict-${first}` }).click();
      await expect(page.getByText(/already has a different MCP server/)).toBeVisible();
      await expect(page.getByRole("button", { name: "Install", exact: true })).toBeDisabled();
    });
  }

  for (const endpoint of ["mcp-servers", "mcp-oauth/cloud/status"]) {
    test(`drops Configured when refreshing ${endpoint} fails @local`, async ({ page }) => {
      await page.clock.install();
      await page.goto("/integrations/signoz");
      await expect(page.getByText("Configured", { exact: true })).toBeVisible();
      await page.route(`**/api/${endpoint}`, (route) => route.fulfill({ status: 503 }));
      // Refetch after the dashboard's two-second stale time, keeping the cached success.
      await page.clock.fastForward(2500);
      await page.evaluate(() => window.dispatchEvent(new Event("visibilitychange")));
      await expect(page.getByText(/Failed to fetch (OAuth status|MCP servers)/)).toBeVisible({
        timeout: 10000,
      });
      await expect(page.getByText("Partial", { exact: true })).toBeVisible();
      await page.getByRole("link", { name: /All Tools/ }).click();
      await expect(
        page.locator('[data-integration-id="signoz"]').getByText("Partial"),
      ).toBeVisible();
    });
  }
});
