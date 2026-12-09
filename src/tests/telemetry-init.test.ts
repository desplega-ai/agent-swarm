import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  _getInstallationIdForTests,
  _getInstalledAtForTests,
  _resetTelemetryStateForTests,
  _resolveInstallPreset,
  _resolveIntegrationProvider,
  _resolveIntegrationType,
  emitIntegrationConnected,
  initTelemetry,
  track,
} from "../telemetry";

// initTelemetry no-ops when ANONYMIZED_TELEMETRY=false. The CI env or local
// setup may set this, so force-enable for the duration of this file.
process.env.ANONYMIZED_TELEMETRY = "true";

describe("initTelemetry", () => {
  beforeEach(() => {
    _resetTelemetryStateForTests();
    // Tests below set MCP_BASE_URL to assert classification — clear between
    // tests so cases that expect "unset" don't inherit a prior test's value.
    delete process.env.MCP_BASE_URL;
    delete process.env.DESPLEGA_TELEMETRY_ENV;
  });

  describe("track() ships is_cloud in properties", () => {
    const originalFetch = globalThis.fetch;
    let captured: Record<string, unknown> | null = null;

    beforeEach(() => {
      captured = null;
      globalThis.fetch = (async (_url: string, init?: { body?: string }) => {
        captured = init?.body ? JSON.parse(init.body) : null;
        return new Response(null, { status: 204 });
      }) as typeof fetch;
    });

    afterEach(() => {
      globalThis.fetch = originalFetch;
      delete process.env.MCP_BASE_URL;
    });

    test("cloud MCP_BASE_URL → properties.is_cloud=true", async () => {
      process.env.MCP_BASE_URL = "https://agent-swarm-mcp.desplega.sh";
      await initTelemetry(
        "worker",
        async (key) => (key === "telemetry_installation_id" ? "install_cloud_test" : undefined),
        async () => {},
        { generateIfMissing: true },
      );

      track({ event: "server.started", properties: { port: 3013 } });
      await new Promise((r) => setTimeout(r, 0));

      const properties = (captured as { properties: Record<string, unknown> }).properties;
      expect(properties.is_cloud).toBe(true);
      // Hostname must NOT be emitted — telemetry is anonymous.
      expect(properties.mcp_host).toBeUndefined();
      // Caller's properties preserved alongside the cohort signal.
      expect(properties.port).toBe(3013);
    });
  });

  describe("_resolveInstallPreset", () => {
    test("unrecognized value is omitted (not forwarded, not mapped to a sentinel)", () => {
      // Anything an operator could accidentally put in INSTALL_PRESET
      // (an email, a customer name, a typo) must never reach telemetry.
      expect(_resolveInstallPreset("taras@desplega.ai")).toBeUndefined();
      expect(_resolveInstallPreset("acme-corp")).toBeUndefined();
      expect(_resolveInstallPreset("Dev")).toBeUndefined(); // case-sensitive
      expect(_resolveInstallPreset("unknown")).toBeUndefined();
    });
  });

  describe("_resolveIntegrationType", () => {
    test("never returns a free-form provider value", () => {
      expect(_resolveIntegrationType("someone@example.com")).toBe("other");
      expect(_resolveIntegrationProvider("someone@example.com")).toBeUndefined();
      expect(_resolveIntegrationProvider("https://customer.example.com/api")).toBeUndefined();
    });
  });

  describe("track() ships activation-funnel properties/metadata", () => {
    const originalFetch = globalThis.fetch;
    let captured: Record<string, unknown> | null = null;

    // The dev/CI shell may itself have OPENAI_API_KEY / EMBEDDING_API_KEY set
    // (e.g. for other tooling) — clear before AND after each test so that
    // ambient env never leaks into the "absent" assertions below.
    const clearEnv = () => {
      delete process.env.EMBEDDING_API_KEY;
      delete process.env.OPENAI_API_KEY;
      delete process.env.SLACK_BOT_TOKEN;
      delete process.env.SLACK_APP_TOKEN;
      delete process.env.AGENTMAIL_WEBHOOK_SECRET;
      delete process.env.INSTALL_METHOD;
      delete process.env.INSTALL_PRESET;
    };

    beforeEach(() => {
      captured = null;
      clearEnv();
      globalThis.fetch = (async (_url: string, init?: { body?: string }) => {
        captured = init?.body ? JSON.parse(init.body) : null;
        return new Response(null, { status: 204 });
      }) as typeof fetch;
    });

    afterEach(() => {
      globalThis.fetch = originalFetch;
      clearEnv();
    });

    test("integration.connected omits a free-form PII-looking provider", async () => {
      await initTelemetry(
        "api-server",
        async (key) =>
          key === "telemetry_installation_id" ? "install_integration_test" : undefined,
        async () => {},
        { generateIfMissing: true },
      );

      emitIntegrationConnected("other", "someone@example.com", false);
      await new Promise((r) => setTimeout(r, 0));

      const event = captured as { event: string; properties: Record<string, unknown> };
      expect(event.event).toBe("integration.connected");
      expect(event.properties.type).toBe("other");
      expect(event.properties.provider).toBeUndefined();
      expect(event.properties.first_of_type).toBe(false);
    });
  });

  describe("ANONYMIZED_TELEMETRY=false opt-out covers the new fields too", () => {
    const originalFetch = globalThis.fetch;
    let fetchCalled = false;

    beforeEach(() => {
      fetchCalled = false;
      globalThis.fetch = (async () => {
        fetchCalled = true;
        return new Response(null, { status: 204 });
      }) as typeof fetch;
    });

    afterEach(() => {
      globalThis.fetch = originalFetch;
      process.env.ANONYMIZED_TELEMETRY = "true";
    });

    test("disabled → initTelemetry never mints/persists, track() never fetches", async () => {
      process.env.ANONYMIZED_TELEMETRY = "false";
      const writes: Array<{ key: string; value: string }> = [];
      await initTelemetry(
        "api-server",
        async () => undefined,
        async (key, value) => {
          writes.push({ key, value });
        },
        { generateIfMissing: true },
      );
      expect(_getInstallationIdForTests()).toBeNull();
      expect(_getInstalledAtForTests()).toBeNull();
      expect(writes).toEqual([]);

      track({ event: "server.started", properties: {} });
      await new Promise((r) => setTimeout(r, 0));
      expect(fetchCalled).toBe(false);
    });
  });
});
