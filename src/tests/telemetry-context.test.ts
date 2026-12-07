import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { unlink } from "node:fs/promises";
import { closeDb, createUser, initDb } from "../be/db";
import { attachRole, detachRole } from "../be/rbac-roles";
import {
  _getOrgIdForTests,
  _resetTelemetryStateForTests,
  initTelemetry,
  setTelemetryOrgDomain,
  track,
} from "../telemetry";
import { emailDomain, userRef } from "../telemetry-context";
import { _resetTelemetryIdentityForTests, computeOrgDomain } from "../telemetry-identity";

// initTelemetry no-ops when ANONYMIZED_TELEMETRY=false, and the CI env may set it.
process.env.ANONYMIZED_TELEMETRY = "true";

const TEST_DB_PATH = "./test-telemetry-context.sqlite";
const PROFILE_KEYS = [
  "SWARM_ORG_TEAM_SIZE",
  "SWARM_ORG_USE_CASE",
  "SWARM_ORG_ACQUISITION_SOURCE",
] as const;

async function removeTestDb(): Promise<void> {
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      await unlink(TEST_DB_PATH + suffix);
    } catch {
      // File does not exist.
    }
  }
}

function memoryConfig(initial: Record<string, string> = {}) {
  const store = new Map(Object.entries(initial));
  const writes: Array<{ key: string; value: string }> = [];
  return {
    store,
    writes,
    get: async (key: string) => store.get(key),
    set: async (key: string, value: string) => {
      writes.push({ key, value });
      store.set(key, value);
    },
  };
}

describe("telemetry context helpers", () => {
  test("user_ref is stable inside an install, differs across installs, and hides the user ID", () => {
    const a = userRef("install_aaaa", "user-1");
    expect(a).toMatch(/^u_[0-9a-f]{32}$/);
    expect(userRef("install_aaaa", "user-1")).toBe(a);
    expect(userRef("install_bbbb", "user-1")).not.toBe(a);
    expect(userRef("install_aaaa", "user-2")).not.toBe(a);
    expect(a).not.toContain("user-1");
  });

  test("emailDomain returns a lowercase hostname and never the local part", () => {
    expect(emailDomain("Jane.Doe@Example.COM")).toBe("example.com");
    expect(emailDomain("a@b@corp.example")).toBe("corp.example");
    expect(emailDomain("admin@localhost")).toBeUndefined();
    expect(emailDomain("no-at-sign")).toBeUndefined();
    expect(emailDomain("@example.com")).toBeUndefined();
    expect(emailDomain(null)).toBeUndefined();
  });
});

describe("telemetry envelope", () => {
  const originalFetch = globalThis.fetch;
  let sent: Array<Record<string, unknown>>;

  beforeEach(() => {
    _resetTelemetryStateForTests();
    delete process.env.SWARM_ORG_ID;
    delete process.env.SWARM_ORG_NAME;
    delete process.env.MCP_BASE_URL;
    process.env.ANONYMIZED_TELEMETRY = "true";
    sent = [];
    globalThis.fetch = (async (_url: string, init?: { body?: string }) => {
      if (init?.body) sent.push(JSON.parse(init.body));
      return new Response(null, { status: 204 });
    }) as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    process.env.ANONYMIZED_TELEMETRY = "true";
    delete process.env.SWARM_ORG_ID;
    delete process.env.SWARM_ORG_NAME;
    _resetTelemetryStateForTests();
  });

  async function tick(): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }

  test("user_ref is set only when there is an actor, and the payload has no @ or raw user ID", async () => {
    process.env.SWARM_ORG_NAME = "Acme Robotics";
    const config = memoryConfig({ telemetry_installation_id: "install_payload" });
    await initTelemetry("api-server", config.get, config.set, { generateIfMissing: true });
    setTelemetryOrgDomain("corp.example");

    track({ event: "server.started", properties: { port: 3013 } });
    track({
      event: "workflow.deleted",
      properties: { workflowId: "wf-1" },
      actor: { userId: "raw-user-id-7f3a" },
    });
    track({
      event: "workflow.deleted",
      properties: { workflowId: "wf-2" },
      actor: { userId: null },
    });
    await tick();

    expect(sent).toHaveLength(3);
    const [system, human, nullActor] = sent as Array<{
      schema_version: number;
      context: Record<string, unknown>;
    }>;
    expect(system?.schema_version).toBe(2);
    expect(system?.context.user_ref).toBeNull();
    expect(system?.context.org_domain).toBe("corp.example");
    expect(system?.context.org_name).toBe("Acme Robotics");
    expect(system?.context.org_id).toMatch(/^org_[0-9a-f]{16}$/);
    expect(human?.context.user_ref).toBe(userRef("install_payload", "raw-user-id-7f3a"));
    expect(nullActor?.context.user_ref).toBeNull();

    for (const payload of sent) {
      const text = JSON.stringify(payload);
      expect(text).not.toContain("@");
      expect(text).not.toContain("raw-user-id-7f3a");
    }
  });

  test("opted out: no network call, no install ID, no org ID minted", async () => {
    process.env.ANONYMIZED_TELEMETRY = "false";
    const config = memoryConfig();
    await initTelemetry("api-server", config.get, config.set, { generateIfMissing: true });
    track({ event: "server.started", properties: { port: 3013 } });
    await tick();
    expect(sent).toEqual([]);
    expect(config.writes).toEqual([]);
    expect(_getOrgIdForTests()).toBeUndefined();
  });
});

describe("org email domain", () => {
  const savedProfile = Object.fromEntries(PROFILE_KEYS.map((key) => [key, process.env[key]]));

  beforeEach(async () => {
    closeDb();
    await removeTestDb();
    initDb(TEST_DB_PATH);
    _resetTelemetryIdentityForTests();
    for (const key of PROFILE_KEYS) delete process.env[key];
  });

  afterEach(async () => {
    for (const key of PROFILE_KEYS) {
      if (savedProfile[key] === undefined) delete process.env[key];
      else process.env[key] = savedProfile[key];
    }
    closeDb();
    await removeTestDb();
  });

  test("comes from the earliest active admin, not the earliest user", async () => {
    const member = await createUser({ name: "Early Member", email: "early@member.example" });
    await detachRole(member.id, "admin");
    await attachRole(member.id, "requester");
    await Bun.sleep(5);
    await createUser({ name: "Later Admin", email: "Boss@Admin.Example" });
    expect(await computeOrgDomain()).toBe("admin.example");
  });
});
