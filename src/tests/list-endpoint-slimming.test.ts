import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { unlink } from "node:fs/promises";
import { closeDb, createPage, initDb, listAllPages } from "../be/db";
import type { Page } from "../types";

const TEST_DB_PATH = "./test-list-endpoint-slimming.sqlite";

/**
 * Covers the list-endpoint payload slimming: every list query function returns
 * a slim shape (heavy fields stripped) when `slim: true` is passed, and the
 * full shape otherwise. HTTP routes + MCP tools branch on these flags.
 */
describe("list-endpoint slimming", () => {
  beforeAll(async () => {
    for (const suffix of ["", "-wal", "-shm"]) {
      try {
        await unlink(`${TEST_DB_PATH}${suffix}`);
      } catch {}
    }
    initDb(TEST_DB_PATH);
  });

  afterAll(async () => {
    closeDb();
    for (const suffix of ["", "-wal", "-shm"]) {
      try {
        await unlink(`${TEST_DB_PATH}${suffix}`);
      } catch {}
    }
  });

  test("listAllPages — slim drops body and passwordHash", async () => {
    await createPage({
      agentId: "slim-agent-1",
      slug: "slim-page",
      title: "Slim Page",
      contentType: "text/html",
      authMode: "public",
      body: "<html>".concat("x".repeat(5000), "</html>"),
    });

    const slim = await listAllPages(50, 0, { slim: true });
    const slimPage = slim.find((p) => p.slug === "slim-page");
    expect(slimPage).toBeDefined();
    expect((slimPage as unknown as Page).body).toBeUndefined();
    expect((slimPage as unknown as Page).passwordHash).toBeUndefined();
    expect(slimPage?.title).toBe("Slim Page");

    const full = (await listAllPages(50, 0)).find((p) => p.slug === "slim-page");
    expect(full?.body).toContain("x".repeat(5000));
  });
});
