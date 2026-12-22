import { expect, test } from "bun:test";
import { createApiClient, pollUntil } from "../../scripts/e2e/http";
import { startSlackMock, stopSlackMock } from "../../scripts/e2e/slack";
import { type Sut, startSut, stopSut } from "../../scripts/e2e/sut";

// Boot seeds the built-in script catalog by typechecking every script with the TypeScript
// compiler: about 8 of the 11 s a SUT takes to become healthy on an idle machine, and well
// past the 30 s test budget on a loaded CI shard. Slack transport selection never reads it.
const BOOT_ENV = { SEED_SCRIPTS_ENABLED: "false" };

test("config reload swaps a live socket for the HTTP receiver and can return to Socket Mode", async () => {
  const slack = await startSlackMock(false);
  let sut: Sut | undefined;
  try {
    sut = await startSut(false, slack.mock.env, {
      SLACK_SIGNING_SECRET: "synthetic-signing-secret",
      HEARTBEAT_DISABLE: "true",
      ...BOOT_ENV,
    });
    await slack.mock.waitForConnection(10_000);
    expect(slack.mock.connectionCount).toBe(1);
    const opened = slack.mock.apiCalls("apps.connections.open").length;
    const api = createApiClient(sut.baseUrl, sut.apiKey);
    const http = await api("PUT", "/api/config", {
      body: { scope: "global", key: "SLACK_MODE", value: "http" },
    });
    expect(http.status).toBe(200);
    expect(await pollUntil(() => slack.mock.connectionCount === 0, 10_000, 50)).toBe(true);
    const reload = await api("POST", "/api/config/reload");
    expect(reload.status).toBe(200);
    expect(reload.json).toMatchObject({ success: true });
    expect(
      (reload.json as { integrationsReinitialized: string[] }).integrationsReinitialized,
    ).toContain("slack");
    // HTTP mode never asks for a socket.
    expect(slack.mock.apiCalls("apps.connections.open").length).toBe(opened);
    expect(slack.mock.connectionCount).toBe(0);
    const socket = await api("PUT", "/api/config", {
      body: { scope: "global", key: "SLACK_MODE", value: "socket" },
    });
    expect(socket.status).toBe(200);
    expect(await pollUntil(() => slack.mock.connectionCount === 1, 10_000, 50)).toBe(true);
    expect(slack.mock.apiCalls("apps.connections.open").length).toBe(opened + 1);
  } finally {
    if (sut) await stopSut(sut, false);
    await stopSlackMock(slack, false);
  }
}, 30_000);

test("HTTP mode boots without a socket and a reload can switch to Socket Mode", async () => {
  const slack = await startSlackMock(false);
  let sut: Sut | undefined;
  try {
    sut = await startSut(false, slack.mock.env, {
      SLACK_MODE: "http",
      SLACK_SIGNING_SECRET: "synthetic-signing-secret",
      HEARTBEAT_DISABLE: "true",
      ...BOOT_ENV,
    });
    const api = createApiClient(sut.baseUrl, sut.apiKey);
    const initialReload = await api("POST", "/api/config/reload");
    expect(initialReload.status).toBe(200);
    expect(
      (initialReload.json as { integrationsReinitialized: string[] }).integrationsReinitialized,
    ).toContain("slack");
    expect(slack.mock.apiCalls("apps.connections.open")).toHaveLength(0);

    const socket = await api("PUT", "/api/config", {
      body: { scope: "global", key: "SLACK_MODE", value: "socket" },
    });
    expect(socket.status).toBe(200);
    expect(await pollUntil(() => slack.mock.connectionCount === 1, 10_000, 50)).toBe(true);
    expect(slack.mock.apiCalls("apps.connections.open")).toHaveLength(1);
  } finally {
    if (sut) await stopSut(sut, false);
    await stopSlackMock(slack, false);
  }
}, 30_000);
