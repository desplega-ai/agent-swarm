import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { unlink } from "node:fs/promises";
import { parseAppDefinition } from "../apps/definition";
import { closeDb, initDb } from "../be/db";
import { AppIconSchema } from "../types";

const TEST_DB_PATH = `/private/tmp/test-apps-icon-${process.pid}.sqlite`;

const baseDefinition = {
  models: {},
  queries: {},
  actions: {},
  pages: {
    main: {
      title: "Main",
      root: "root",
      elements: { root: { type: "Stack", props: {}, children: [] } },
    },
  },
  defaultPage: "main",
};

beforeAll(() => {
  initDb(TEST_DB_PATH);
});

afterAll(async () => {
  closeDb();
  for (const suffix of ["", "-wal", "-shm"])
    await unlink(`${TEST_DB_PATH}${suffix}`).catch(() => {});
});

async function parseWithIcon(icon: unknown) {
  return parseAppDefinition({ ...baseDefinition, icon }, { writerIsUser: true });
}

describe("app icon url variant", () => {
  test("rejects http, javascript:, credentials, and links over 2048 characters", async () => {
    const bad = [
      "http://example.com/icon.png",
      "javascript:alert(1)",
      "https://user:pass@example.com/icon.png",
      `https://example.com/${"a".repeat(2048)}`,
    ];
    for (const url of bad) {
      expect(AppIconSchema.safeParse({ type: "url", url }).success).toBe(false);
      expect((await parseWithIcon({ type: "url", url })).success).toBe(false);
    }
  });
});

describe("app icon agent-fs variant", () => {
  test("rejects a relative path, a .. segment, and a single drive ID", async () => {
    const bad = [
      { type: "agent-fs", path: "apps/abc/icon.png" },
      { type: "agent-fs", path: "/apps/../secrets/icon.png" },
      { type: "agent-fs", path: "/apps/abc/icon.png", orgId: "org-1" },
      { type: "agent-fs", path: "/apps/abc/icon.png", driveId: "drive-1" },
    ];
    for (const icon of bad) {
      expect(AppIconSchema.safeParse(icon).success).toBe(false);
      expect((await parseWithIcon(icon)).success).toBe(false);
    }
  });
});
