import { expect, test } from "../fixtures";

test("SigNoz retries OAuth on the same server and installs only on request @local", async ({
  page,
  api,
  clean,
  seed,
}) => {
  test.skip(!seed, "requires a seeded worker");
  // Exercise the real registry and agent installs. Stub only the external OAuth exchange.
  const providerUrl = "https://mcp.eu2.signoz.cloud/oauth/authorize";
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
  await expect(page.getByRole("option")).toHaveText(["US", "US2", "EU", "EU2", "IN", "IN2"]);
  await page.getByRole("option", { name: "EU2" }).click();
  await connect.click();
  await expect(page.getByText(/SigNoz authorization failed/)).toBeVisible();

  const { servers } = await api.get<{ servers: { id: string; name: string }[] }>(
    "/api/mcp-servers?scope=swarm&search=signoz",
  );
  expect(servers).toHaveLength(1);
  const server = servers[0]!;
  try {
    expect(server).toMatchObject({
      name: "signoz",
      url: "https://mcp.eu2.signoz.cloud/mcp",
      transport: "http",
      headers: null,
      installCount: 0,
    });
    connected = true;
    await connect.click();
    await expect(page).toHaveURL(/\/integrations\/signoz\?oauth=success$/);
    const install = page.getByRole("button", { name: "Install", exact: true });
    await expect(install).toBeDisabled();
    await page.getByRole("combobox", { name: "Agent", exact: true }).click();
    await page.getByRole("option", { name: "e2e-worker-a", exact: true }).click();
    await install.click();
    await expect(page.getByRole("button", { name: "Installed" })).toBeDisabled();
    const installed = await api.get<{ servers: { id: string }[] }>(
      `/api/agents/${seed!.agents.workerA}/mcp-servers`,
    );
    expect(installed.servers.map((s) => s.id)).toContain(server.id);
    await clean.assertClean();
  } finally {
    await api.delete(`/api/mcp-servers/${server.id}`);
  }
});

test("Self-hosted SigNoz registers a separate MCP endpoint without Cloud OAuth @local", async ({
  page,
  api,
  clean,
  seed,
}) => {
  test.skip(!seed, "requires a seeded worker");
  await page.goto("/integrations/signoz");
  await page.getByRole("link", { name: "Add MCP server" }).click();
  const dialog = page.getByRole("dialog", { name: "Add MCP Server" });
  await expect(dialog.getByRole("textbox").first()).toHaveValue("signoz-self-hosted");
  await expect(dialog.getByRole("combobox")).toHaveText("http");
  const save = dialog.getByRole("button", { name: "Save" });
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
    const agentId = seed!.agents.workerA;
    await api.post(`/api/mcp-servers/${server.id}/install`, { agentId });
    const installed = await api.get<{ servers: { id: string }[] }>(
      `/api/agents/${agentId}/mcp-servers`,
    );
    expect(installed.servers.map((s) => s.id)).toContain(server.id);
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
