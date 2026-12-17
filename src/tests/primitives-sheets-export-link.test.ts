import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { closeDb, initDb, upsertSwarmConfig } from "../be/db";
import { createSheet, exportSheetXlsx } from "../be/primitives/sheets/service";
import { buildAgentFsFileLink } from "../utils/constants";

const OWN_KEY = "af_sheet_export_own_key";
const ORG = "org-sheet-export";
const DRIVE = "drive-sheet-export";
const DASHBOARD = "https://dashboard.example.com";

// In-memory agent-fs: raw GET/PUT with If-None-Match / If-Match versions.
const files = new Map<string, { body: string; version: number }>();

const fake = Bun.serve({
  port: 0,
  async fetch(req) {
    if (req.headers.get("authorization") !== `Bearer ${OWN_KEY}`) {
      return new Response("unauthorized", { status: 401 });
    }
    const raw = new URL(req.url).pathname.match(/^\/orgs\/[^/]+\/drives\/[^/]+\/files\/(.+)\/raw$/);
    if (!raw) return new Response("not found", { status: 404 });
    const path = decodeURIComponent(raw[1] ?? "");
    const current = files.get(path);
    if (req.method === "GET") {
      if (!current) return new Response("not found", { status: 404 });
      return new Response(current.body, {
        headers: { "x-agent-fs-version": String(current.version) },
      });
    }
    if (req.headers.get("if-none-match") === "*" && current) {
      return new Response("exists", { status: 409 });
    }
    const ifMatch = req.headers.get("if-match");
    if (ifMatch && String(current?.version) !== ifMatch) {
      return new Response("version mismatch", { status: 409 });
    }
    const version = (current?.version ?? 0) + 1;
    files.set(path, { body: await req.text(), version });
    return Response.json({ path, version }, { headers: { "x-agent-fs-version": String(version) } });
  },
});

const agentId = crypto.randomUUID();
const ENV_KEYS = [
  "APP_URL",
  "DASHBOARD_URL",
  "COMB_ENABLED",
  "AGENT_FS_API_URL",
  "AGENT_FS_LINK_TARGET",
] as const;
const savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));

beforeAll(async () => {
  initDb(":memory:");
  const global = { scope: "global" as const, scopeId: null, isSecret: false };
  await upsertSwarmConfig({
    ...global,
    key: "AGENT_FS_API_URL",
    value: `http://127.0.0.1:${fake.port}`,
  });
  await upsertSwarmConfig({ ...global, key: "AGENT_FS_DEFAULT_ORG_ID", value: ORG });
  await upsertSwarmConfig({ ...global, key: "AGENT_FS_DEFAULT_DRIVE_ID", value: DRIVE });
  await upsertSwarmConfig({
    scope: "agent",
    scopeId: agentId,
    key: "AGENT_FS_API_KEY",
    value: OWN_KEY,
    isSecret: true,
  });
  // Comb on: the dashboard serves agent-fs file links.
  for (const key of ENV_KEYS) delete process.env[key];
  process.env.APP_URL = DASHBOARD;
  process.env.COMB_ENABLED = "true";
  process.env.AGENT_FS_API_URL = `http://127.0.0.1:${fake.port}`;
});

afterAll(() => {
  fake.stop(true);
  closeDb();
  for (const key of ENV_KEYS) {
    const value = savedEnv[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

describe("sheet xlsx export link", () => {
  test("uses the same file link as other agent-fs files (the dashboard when Comb is on)", async () => {
    const sheet = await createSheet({
      agentId,
      path: "sheets/report.sheet.json",
      tabs: [{ name: "Data", rows: [["a", 1]] }],
    });
    const exported = await exportSheetXlsx({
      agentId,
      id: sheet.object.id,
      targetPath: "exports/report.xlsx",
    });
    const expected = buildAgentFsFileLink({ orgId: ORG, driveId: DRIVE, path: exported.path });
    expect(expected).toBe(`${DASHBOARD}/file/~/${ORG}/${DRIVE}/exports/report.xlsx`);
    expect(exported.link).toBe(expected);
  });
});
