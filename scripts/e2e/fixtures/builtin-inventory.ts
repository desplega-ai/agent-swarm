import { createHash } from "node:crypto";
import { resolve } from "node:path";
import type { ReadOnlyDb } from "../db";
import { type ApiClient, asRecord, asRecords, asString, expect, expectStatus } from "../http";
import { ALL_CAPABILITIES } from "../sut";

export const inventoryKinds = ["script", "skill", "workflow", "schedule"] as const;
export type InventoryKind = (typeof inventoryKinds)[number];
export type InventoryRow = Record<string, unknown> & { name: string };
export type BuiltinInventory = Record<InventoryKind, InventoryRow[]> & {
  bundledFiles: Record<string, unknown>[];
  visibleSkills: InventoryRow[];
};
export type BuiltinReference = {
  schemaVersion: 1;
  capturedRevision: string;
  engine: "sqlite" | "postgres";
  capture: "legacy-seeders";
  inventory: BuiltinInventory;
};
export type InventoryTarget = { api: ApiClient; db: ReadOnlyDb };

export const inventoryEnv = {
  NODE_ENV: "test",
  DESPLEGA_TELEMETRY_ENV: "test",
  HEARTBEAT_DISABLE: "true",
  OAUTH_REFRESH_SWEEP_DISABLE: "true",
  SEED_AUTOMATIONS_ENABLED: "true",
  // Observe enabled metadata without dispatching timers during a boot test.
  CAPABILITIES: ALL_CAPABILITIES.filter((capability) => capability !== "scheduling").join(","),
};

const tables = {
  script: "scripts",
  skill: "skills",
  workflow: "workflows",
  schedule: "scheduled_tasks",
};
const volatile = new Set([
  "_rowid",
  "id",
  "key",
  "version",
  "createdAt",
  "updatedAt",
  "lastUpdatedAt",
  "lastFetchedAt",
  "nextRunAt",
  "lastRunAt",
  "lastInvokedAt",
  "invocationCount",
]);
const booleans = new Set([
  "enabled",
  "isEnabled",
  "isComplex",
  "isScratch",
  "typeChecked",
  "systemDefault",
  "userInvocable",
  "disableModelInvocation",
  "isBinary",
  "isActive",
]);
const jsonFields = new Set([
  "signatureJson",
  "argsJsonSchema",
  "definition",
  "triggers",
  "cooldown",
  "input",
  "triggerSchema",
  "params",
  "requiredParams",
  "requires",
  "tags",
  "scriptArgs",
  "allowedTools",
]);
const largeFields = new Set(["source", "content", "definition", "taskTemplate"]);

export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") {
    return `{${Object.entries(value)
      .filter(([, item]) => item !== undefined)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

export function digest(value: string): { sha256: string; bytes: number } {
  return {
    sha256: createHash("sha256").update(value).digest("hex"),
    bytes: Buffer.byteLength(value),
  };
}

function normalize(row: Record<string, unknown>, workflowNames: Map<string, string>): InventoryRow {
  const result: Record<string, unknown> = {};
  for (const [key, raw] of Object.entries(row)) {
    if (volatile.has(key)) continue;
    let value = raw;
    if (booleans.has(key) && value !== null) value = value === true || value === 1;
    if (jsonFields.has(key) && typeof value === "string") {
      try {
        value = JSON.parse(value);
      } catch {
        /* Preserve non-JSON metadata exactly. */
      }
    }
    if (key === "workflowId" && typeof value === "string") {
      expect(workflowNames.has(value), `Schedule refers to unknown workflow ${value}`);
      value = { workflow: workflowNames.get(value) };
    }
    if (largeFields.has(key) || (typeof value === "string" && value.length > 256)) {
      value = digest(typeof value === "string" ? value : canonical(value));
    }
    result[key] = value;
  }
  return result as InventoryRow;
}

/** Read only public API output and the isolated database. Large fields use exact UTF-8 digests. */
export async function captureBuiltinInventory(
  target: InventoryTarget,
  agentId?: string,
): Promise<BuiltinInventory> {
  const workflows = target.db.query<Record<string, unknown>>(
    "SELECT * FROM workflows ORDER BY name",
  );
  const workflowNames = new Map(workflows.map((row) => [String(row.id), String(row.name)]));
  const inventory = {} as BuiltinInventory;
  for (const kind of inventoryKinds) {
    const rows =
      kind === "workflow"
        ? workflows
        : target.db.query<Record<string, unknown>>(`SELECT * FROM ${tables[kind]} ORDER BY name`);
    inventory[kind] = rows.map((row) => normalize(row, workflowNames));
    expect(
      new Set(inventory[kind].map((row) => row.name)).size === rows.length,
      `Duplicate ${kind} identity`,
    );
    const path = kind === "schedule" ? "/api/schedules" : `/api/${kind}s`;
    const response = await target.api("GET", path);
    expectStatus(response, [200], `List ${kind} inventory`);
    const apiRows =
      kind === "workflow"
        ? (response.json as unknown[]).map(asRecord)
        : asRecords(response.json, kind === "schedule" ? "schedules" : `${kind}s`);
    expect(
      canonical(apiRows.map((row) => row.id).sort()) ===
        canonical(rows.map((row) => row.id).sort()),
      `The ${kind} API and database disagree`,
    );
  }
  inventory.bundledFiles = target.db
    .query<Record<string, unknown>>(
      'SELECT s.name, f.path, f.content, f."mimeType", f."isBinary", f.size FROM skill_files f JOIN skills s ON s.id = f."skillId" ORDER BY s.name, f.path',
    )
    .map((row) => normalize(row, workflowNames));
  inventory.visibleSkills = [];
  if (agentId) {
    const response = await target.api("GET", "/api/skills", { agentId });
    expectStatus(response, [200], "Read skills as a fresh agent");
    inventory.visibleSkills = asRecords(response.json, "skills")
      .map((row) => {
        const {
          id: _id,
          version: _version,
          createdAt: _created,
          lastUpdatedAt: _updated,
          lastFetchedAt: _fetched,
          managedBy: _managed,
          replaces: _replaces,
          ...visible
        } = row;
        return normalize(visible, workflowNames);
      })
      .sort((a, b) => a.name.localeCompare(b.name));
    expect(
      inventory.visibleSkills.length === inventory.skill.length,
      "A fresh agent cannot see the full seeded skill catalog",
    );
  }
  return inventory;
}

export async function registerInventoryAgent(api: ApiClient): Promise<string> {
  const response = await api("POST", "/api/agents", {
    body: { name: `builtin-inventory-${crypto.randomUUID()}`, role: "worker", status: "offline" },
  });
  expectStatus(response, [201], "Register a fresh inventory agent");
  return asString(asRecord(response.json).id, "Fresh agent ID");
}

export function compareInventory(
  actual: BuiltinInventory,
  expected: BuiltinInventory,
  label: string,
): void {
  for (const field of [...inventoryKinds, "bundledFiles", "visibleSkills"] as const) {
    if (canonical(actual[field]) === canonical(expected[field])) continue;
    const wanted = expected[field];
    const found = actual[field];
    const differences: string[] = [];
    for (const row of wanted) {
      const peer = found.find((item) => item.name === row.name && item.path === row.path);
      if (!peer) {
        differences.push(`${row.name}${row.path ? `/${row.path}` : ""}: missing`);
        continue;
      }
      for (const key of new Set([...Object.keys(row), ...Object.keys(peer)])) {
        if (canonical(row[key]) !== canonical(peer[key]))
          differences.push(`${row.name}.${key}: ${canonical(peer[key])} != ${canonical(row[key])}`);
      }
    }
    for (const row of found) {
      if (!wanted.some((item) => item.name === row.name && item.path === row.path))
        differences.push(`${row.name}: unexpected`);
    }
    throw new Error(`${label}: ${field} differs\n${differences.slice(0, 15).join("\n")}`);
  }
}

export async function loadBuiltinReference(engine: string): Promise<BuiltinReference> {
  const reference = (await Bun.file(
    resolve(import.meta.dir, "builtin-inventory.v1.json"),
  ).json()) as Omit<BuiltinReference, "engine"> & {
    defaults: Record<keyof BuiltinInventory, Record<string, unknown>>;
    engineOverrides: Record<
      string,
      { section: keyof BuiltinInventory; name: string; field: string; value: unknown }[]
    >;
  };
  expect(
    reference.schemaVersion === 1 && reference.capture === "legacy-seeders",
    "Invalid legacy inventory reference",
  );
  expect(engine === "sqlite" || engine === "postgres", `Unsupported inventory engine ${engine}`);
  expect(Array.isArray(reference.engineOverrides[engine]), `No captured reference for ${engine}`);
  for (const section of [...inventoryKinds, "bundledFiles", "visibleSkills"] as const)
    reference.inventory[section] = reference.inventory[section].map((row) => ({
      ...reference.defaults[section],
      ...row,
    })) as InventoryRow[];
  for (const change of reference.engineOverrides[engine]!) {
    const row = reference.inventory[change.section].find((item) => item.name === change.name);
    expect(row, `Unknown dialect override ${change.section}/${change.name}`);
    row[change.field] = change.value;
  }
  return { ...reference, engine };
}
