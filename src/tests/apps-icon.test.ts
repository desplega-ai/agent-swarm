import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { unlink } from "node:fs/promises";
import { parseAppDefinition } from "../apps/definition";
import { createApp, getApp, listApps } from "../apps/store";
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

describe("app title", () => {
  test("is stored, and listed next to the name", async () => {
    const parsed = await parseAppDefinition(
      { ...baseDefinition, title: " AI Visibility " },
      { writerIsUser: true },
    );
    if (!parsed.success) throw new Error(JSON.stringify(parsed.issues));
    const { id } = await createApp({
      name: "ai-visibility-tracker",
      definition: parsed.definition,
    });
    expect((await getApp(id))?.definition.title).toBe("AI Visibility");
    expect(
      (await listApps({ q: "ai visibility" })).map(({ name, title }) => ({ name, title })),
    ).toEqual([{ name: "ai-visibility-tracker", title: "AI Visibility" }]);
  });

  test("rejects an empty title and one over 80 characters", async () => {
    for (const title of ["", "  ", "a".repeat(81), 3]) {
      const parsed = await parseAppDefinition({ ...baseDefinition, title }, { writerIsUser: true });
      expect(parsed.success).toBe(false);
    }
  });
});
