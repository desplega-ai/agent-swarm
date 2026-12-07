import { describe, expect, test } from "bun:test";
import type { SwarmConfig } from "../api/types";
import { getIntegrationFields, INTEGRATIONS } from "./integrations-catalog";
import {
  deriveIntegrationStatus,
  type EnvPresence,
  type IntegrationStatus,
} from "./integrations-status";

function row(key: string, value = `value-${key}`, opts: Partial<SwarmConfig> = {}): SwarmConfig {
  return {
    id: `test-${key}`,
    scope: "global",
    scopeId: null,
    key,
    value,
    isSecret: false,
    envPath: null,
    description: null,
    createdAt: "2026-10-24T00:00:00.000Z",
    lastUpdatedAt: "2026-10-24T00:00:00.000Z",
    encrypted: false,
    exportToEnv: true,
    ...opts,
  };
}

function byId(id: string) {
  const def = INTEGRATIONS.find((candidate) => candidate.id === id);
  if (!def) throw new Error(`Catalog missing integration: ${id}`);
  return def;
}

function requiredRows(id: string): SwarmConfig[] {
  return getIntegrationFields(byId(id))
    .filter((field) => field.required)
    .map((field) => row(field.key));
}

function status(id: string, configs: SwarmConfig[], env: EnvPresence = {}): IntegrationStatus {
  return deriveIntegrationStatus(byId(id), configs, env);
}

describe("controls", () => {
  test("one of several required keys is partial", () => {
    expect(status("github", [row("GITHUB_TOKEN"), row("GITHUB_EMAIL")])).toBe("partial");
    expect(status("github", requiredRows("github"))).toBe("configured");
  });
});
