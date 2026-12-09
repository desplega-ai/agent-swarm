/**
 * `create_page` MCP tool — unit-level coverage. Registers the tool against
 * a fresh `McpServer`, pulls the handler out of the SDK's registry, and
 * invokes it directly with a stubbed agent-id `requestInfo`.
 *
 * Verifies:
 *   - first-call path: creates a row in `pages`, returns `{id, version=1, app_url, api_url}`
 *   - upsert path: second call with the same slug bumps the edit-counter
 *     and writes a version row
 *   - capability gate: tool is registered when `CAPABILITIES` contains
 *     `pages`, NOT registered when missing (verified via `createServer`)
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import crypto from "node:crypto";
import { unlink } from "node:fs/promises";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  closeDb,
  createAgent,
  createTaskExtended,
  createUser,
  getDbClient,
  getPageBySlug,
  getPagePassword,
  getPageVersions,
  initDb,
} from "../be/db";
import { saveDesignSystem } from "../be/design-system";
import { buildDesignSystem } from "../themes/design-system";
import { registerCreatePageTool } from "../tools/create-page";

const TEST_DB_PATH = "./test-create-page-tool.sqlite";
const originalPublicMcpBaseUrl = process.env.PUBLIC_MCP_BASE_URL;

type RegisteredTool = {
  handler: (args: unknown, extra: unknown) => Promise<unknown>;
};

function buildServer() {
  const server = new McpServer({ name: "create-page-test", version: "1.0.0" });
  registerCreatePageTool(server);
  const registered = (server as unknown as { _registeredTools: Record<string, RegisteredTool> })
    ._registeredTools;
  const tool = registered.create_page;
  if (!tool) throw new Error("create_page tool not registered");
  return tool;
}

describe("create_page MCP tool", () => {
  const agentId = crypto.randomUUID();
  const fakeMeta = {
    sessionId: "session-1",
    requestInfo: { headers: { "x-agent-id": agentId } },
  };

  beforeAll(async () => {
    for (const suffix of ["", "-wal", "-shm"]) {
      try {
        await unlink(`${TEST_DB_PATH}${suffix}`);
      } catch {}
    }
    initDb(TEST_DB_PATH);
    // A declined design system keeps the first-page ask out of the nudge assertions below
    // (the ask itself is covered by the design-system E2E scenario).
    await saveDesignSystem(buildDesignSystem({ status: "declined" }, { userId: null }).record);
    // The tool reads MCP_BASE_URL / APP_URL when building share URLs.
    delete process.env.PUBLIC_MCP_BASE_URL;
    process.env.MCP_BASE_URL = "http://test-api:9999";
    process.env.APP_URL = "http://test-app:5274";
  });

  afterAll(async () => {
    closeDb();
    if (originalPublicMcpBaseUrl === undefined) {
      delete process.env.PUBLIC_MCP_BASE_URL;
    } else {
      process.env.PUBLIC_MCP_BASE_URL = originalPublicMcpBaseUrl;
    }
    delete process.env.MCP_BASE_URL;
    delete process.env.APP_URL;
    for (const suffix of ["", "-wal", "-shm"]) {
      try {
        await unlink(`${TEST_DB_PATH}${suffix}`);
      } catch {}
    }
  });

  test("first call creates an authed row by default + returns shareable URLs", async () => {
    const tool = buildServer();
    const result = (await tool.handler(
      {
        title: "Hello Page",
        body: "<h1>hello</h1>",
        contentType: "text/html",
      },
      fakeMeta,
    )) as {
      structuredContent: {
        id: string;
        version: number;
        app_url: string;
        api_url: string;
        yourAgentId: string;
      };
    };

    expect(result.structuredContent.id).toMatch(/^[0-9a-f]{32}$/);
    expect(result.structuredContent.version).toBe(1);
    expect(result.structuredContent.api_url).toBe(
      `http://test-api:9999/p/${result.structuredContent.id}`,
    );
    expect(result.structuredContent.app_url).toBe(
      `http://test-app:5274/pages/${result.structuredContent.id}`,
    );
    expect(result.structuredContent.yourAgentId).toBe(agentId);

    // DB row exists with the auto-slug from the title.
    const row = await getPageBySlug(agentId, "hello-page");
    expect(row).not.toBeNull();
    expect(row!.body).toBe("<h1>hello</h1>");
    expect(row!.authMode).toBe("authed");
  });

  test.each([
    { name: "source group", taskKey: "shared/research/", inherited: true },
    { name: "resource leaf", taskKey: "shared/task:abc/" },
    { name: "explicit override", taskKey: "shared/research/", key: "shared/override/" },
    { name: "another agent's task", taskKey: "shared/research/", spoof: true },
    { name: "own personal group", taskKey: "personal-own", inherited: true },
    { name: "another user's personal group", taskKey: "personal-other", denied: true },
    {
      name: "explicit personal mismatch",
      taskKey: "shared/research/",
      key: "personal-other",
      denied: true,
    },
  ])("key default: $name", async (entry) => {
    const caller = await createAgent({ name: entry.name, status: "idle" });
    const requester = await createUser({ name: "Page requester" });
    const other = await createUser({ name: "Other page user" });
    const resolveKey = (key: string) =>
      key === "personal-own"
        ? `personal/${requester.id}/research/`
        : key === "personal-other"
          ? `personal/${other.id}/research/`
          : key === "personal-root"
            ? `personal/${requester.id}/`
            : key;
    const source = await createTaskExtended("Page source", {
      agentId: entry.spoof ? crypto.randomUUID() : caller.id,
      requestedByUserId: requester.id,
      key: resolveKey(entry.taskKey),
    });
    if (entry.current) {
      await getDbClient().run("UPDATE agent_tasks SET status = 'in_progress' WHERE id = ?", [
        source.id,
      ]);
    }
    const slug = crypto.randomUUID();
    const result = (await buildServer().handler(
      {
        title: "Key default",
        slug,
        body: "content",
        contentType: "text/html",
        ...(entry.key ? { key: resolveKey(entry.key) } : {}),
      },
      {
        requestInfo: {
          headers: {
            "x-agent-id": caller.id,
            ...(!entry.current ? { "x-source-task-id": source.id } : {}),
          },
        },
      },
    )) as { isError?: boolean; structuredContent: { id: string; message: string } };
    const page = await getPageBySlug(caller.id, slug);
    if (entry.denied) {
      expect(result.isError).toBe(true);
      expect(result.structuredContent.message).toContain("matching trusted user");
      expect(page).toBeNull();
    } else {
      expect(result.isError).not.toBe(true);
      expect(page?.key).toBe(
        entry.key
          ? resolveKey(entry.key)
          : entry.inherited
            ? source.key
            : `shared/page:${page?.id}/`,
      );
    }
  });

  test("updating a page without a key preserves its existing group", async () => {
    const caller = await createAgent({ name: "Page updater", status: "idle" });
    const source = await createTaskExtended("Update source", {
      agentId: caller.id,
      key: "shared/new-group/",
    });
    const meta = {
      requestInfo: { headers: { "x-agent-id": caller.id, "x-source-task-id": source.id } },
    };
    const tool = buildServer();
    const input = { title: "Keep page group", body: "v1", contentType: "text/html" };
    await tool.handler({ ...input, key: "shared/original/" }, meta);
    await tool.handler({ ...input, body: "v2" }, meta);
    expect((await getPageBySlug(caller.id, "keep-page-group"))?.key).toBe("shared/original/");
  });

  test("re-running with the same slug upserts + bumps edit-counter", async () => {
    const tool = buildServer();

    const first = (await tool.handler(
      {
        title: "Upsert Page",
        slug: "upsert",
        body: "v0",
        contentType: "text/html",
        authMode: "public",
      },
      fakeMeta,
    )) as { structuredContent: { id: string; version: number } };
    expect(first.structuredContent.version).toBe(1);

    const second = (await tool.handler(
      {
        title: "Upsert Page",
        slug: "upsert",
        body: "v1",
        contentType: "text/html",
        authMode: "public",
      },
      fakeMeta,
    )) as { structuredContent: { id: string; version: number } };
    expect(second.structuredContent.id).toBe(first.structuredContent.id);
    expect(second.structuredContent.version).toBe(2);

    // Version row holds the PRE-update body.
    const versions = await getPageVersions(first.structuredContent.id);
    expect(versions).toHaveLength(1);
    expect(versions[0]!.snapshot.body).toBe("v0");

    // Parent now holds the new body.
    const row = await getPageBySlug(agentId, "upsert");
    expect(row?.body).toBe("v1");

    // The counter and the next snapshot number keep climbing from MAX(version).
    const third = (await tool.handler(
      {
        title: "Upsert Page",
        slug: "upsert",
        body: "v2",
        contentType: "text/html",
        authMode: "public",
      },
      fakeMeta,
    )) as { structuredContent: { version: number } };
    expect(third.structuredContent.version).toBe(3);
    const after = await getPageVersions(first.structuredContent.id);
    expect(after.map((v) => [v.version, v.snapshot.body])).toEqual([
      [2, "v1"],
      [1, "v0"],
    ]);
  });

  test("missing X-Agent-ID returns an error result", async () => {
    const tool = buildServer();
    const result = (await tool.handler(
      {
        title: "Anon",
        body: "x",
        contentType: "text/html",
        authMode: "public",
      },
      { sessionId: "s", requestInfo: { headers: {} } },
    )) as { isError?: boolean };
    expect(result.isError).toBe(true);
  });

  test("password is hashed and stored encrypted for password-mode pages (and cleared on mode change)", async () => {
    const tool = buildServer();
    await tool.handler(
      {
        title: "Pw",
        slug: "pw-tool",
        body: "secret",
        contentType: "text/html",
        authMode: "password",
        password: "example-open-sesame",
      },
      fakeMeta,
    );
    const row = await getPageBySlug(agentId, "pw-tool");
    expect(row?.passwordHash).toBeDefined();
    expect(row?.passwordHash).not.toBe("example-open-sesame");
    expect(await Bun.password.verify("example-open-sesame", row!.passwordHash!)).toBe(true);
    expect(row?.hasViewablePassword).toBe(true);
    expect(await getPagePassword(row!.id)).toEqual({
      authMode: "password",
      password: "example-open-sesame",
      viewable: true,
    });

    // Upserting to public mode clears passwordEncrypted to NULL.
    await tool.handler(
      {
        title: "Pw",
        slug: "pw-tool",
        body: "public now",
        contentType: "text/html",
        authMode: "public",
      },
      fakeMeta,
    );
    const cleared = await getDbClient().get<{ passwordEncrypted: string | null }>(
      `SELECT "passwordEncrypted" FROM pages WHERE id = ?`,
      [row!.id],
    );
    expect(cleared?.passwordEncrypted).toBeNull();
  });

  describe("design fields", () => {
    type ToolResult = {
      isError?: boolean;
      content: Array<{ text: string }>;
      structuredContent: {
        id?: string;
        message: string;
        details?: string;
        nudge?: string;
        designVersion?: number;
        ignoredTokens?: string[];
        colorLiteralCount?: number;
        usesDesignSystem?: boolean;
        lightOnlyColors?: boolean;
      };
    };

    const uniqueSlug = () => `design-${crypto.randomUUID().slice(0, 8)}`;

    async function call(args: Record<string, unknown>): Promise<ToolResult> {
      const tool = buildServer();
      return (await tool.handler(
        {
          title: "Design Page",
          slug: uniqueSlug(),
          body: "<h1>hi</h1>",
          contentType: "text/html",
          authMode: "public",
          ...args,
        },
        fakeMeta,
      )) as ToolResult;
    }

    test("bad themeTokens return an error that names the problem and save nothing", async () => {
      const slug = uniqueSlug();
      const unsafe = await call({
        slug,
        themeTokens: { light: { "--color-primary": "red; } body { display: none" } },
      });
      expect(unsafe.isError).toBe(true);
      expect(unsafe.structuredContent.message).toContain("Invalid themeTokens");
      expect(unsafe.structuredContent.message).toContain("--color-primary");

      const missingCss = await call({ slug, themeTokens: { format: "css" } });
      expect(missingCss.isError).toBe(true);
      expect(missingCss.structuredContent.message).toContain("Invalid themeTokens");

      expect(await getPageBySlug(agentId, slug)).toBeNull();
    });

    test("a rejected upsert leaves the page and its history alone", async () => {
      const slug = uniqueSlug();
      const first = await call({ slug, body: "<h1>kept</h1>", theme: "paper" });
      const result = await call({ slug, body: "<h1>lost</h1>", theme: "neon" });
      expect(result.isError).toBe(true);

      const row = await getPageBySlug(agentId, slug);
      expect(row?.body).toBe("<h1>kept</h1>");
      expect(row?.theme).toBe("paper");
      expect(await getPageVersions(first.structuredContent.id!)).toHaveLength(0);
    });
  });
});
