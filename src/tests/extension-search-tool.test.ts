import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { registerExtensionSearchTool } from "../tools/extension-search";

/**
 * Ranking, limits and texts of `extension-search` on answers that the shipped catalog does not
 * hold. The routes, the registry and RBAC run in scripts/e2e/scenarios/extension-registry.ts.
 */

type Row = Record<string, unknown>;

function item(name: string, listing: Row = {}, extra: Row = {}) {
  return {
    name,
    installed: null,
    updateAvailable: false,
    listing: { title: name, description: "", operations: [], needs: [], assets: [], ...listing },
    ...extra,
  };
}

let catalog: unknown[];
let registry: () => Response;
let requested: string[];
let savedEnv: NodeJS.ProcessEnv;
let fetchSpy: ReturnType<typeof spyOn<typeof globalThis, "fetch">>;

beforeEach(() => {
  catalog = [];
  registry = () => Response.json({ status: "ok", message: null, extensions: [] });
  requested = [];
  savedEnv = { APP_URL: process.env.APP_URL, AS_FF_MARKETPLACE: process.env.AS_FF_MARKETPLACE };
  process.env.APP_URL = "https://swarm.example.com/";
  delete process.env.AS_FF_MARKETPLACE;
  fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (input: string | URL) => {
    const url = new URL(String(input));
    requested.push(url.pathname + url.search);
    return url.pathname.endsWith("/catalog") ? Response.json({ extensions: catalog }) : registry();
  }) as typeof fetch);
});

afterEach(() => {
  fetchSpy.mockRestore();
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

async function search(args: Row = {}) {
  const server = new McpServer({ name: "extension-search", version: "1" });
  registerExtensionSearchTool(server);
  const { _registeredTools } = server as unknown as {
    _registeredTools: Record<
      string,
      {
        handler: (
          args: Row,
          extra: unknown,
        ) => Promise<{ isError: boolean; structuredContent: Row }>;
      }
    >;
  };
  const { isError, structuredContent } = await _registeredTools["extension-search"]!.handler(
    { limit: 5, ...args },
    { sessionId: "s", requestInfo: { headers: { "x-agent-id": crypto.randomUUID() } } },
  );
  const extensions = (structuredContent.extensions ?? []) as Row[];
  return {
    isError,
    ...structuredContent,
    extensions,
    names: extensions.map((e) => e.name),
  } as Row & {
    extensions: Row[];
    names: unknown[];
  };
}

describe("extension-search", () => {
  test("a built-in extension: state, plain operations, labels only and the link", async () => {
    catalog = [
      item(
        "task-digest",
        {
          title: "Task digest",
          description: "Daily digest\n  of tasks",
          operations: ["get-tasks", "kv-namespace:ext:digest", "future-op"],
          needs: [{ kind: "secret", label: "Slack token", keys: ["SLACK_BOT_TOKEN"], note: "n" }],
        },
        { installed: { id: "1", version: 2, enabled: true }, updateAvailable: true },
      ),
    ];
    const found = await search({ query: "digests" });
    expect(found).toMatchObject({ isError: false, registry: "ok" });
    expect(found.extensions).toEqual([
      {
        name: "task-digest",
        title: "Task digest",
        description: "Daily digest of tasks",
        source: "built-in",
        installed: true,
        enabled: true,
        updateAvailable: true,
        mayDo: [
          "List and read every task, with only the filters of get-tasks",
          "Use the shared state ext:digest",
          "future-op",
        ],
        needs: ["Slack token"],
        link: "https://swarm.example.com/marketplace/task-digest",
      },
    ]);
  });

  test.each([
    ["disabled", () => Response.json({ status: "disabled", message: "off", extensions: [] })],
    ["unavailable", () => Response.json({ status: "unavailable", message: "x", extensions: [] })],
    ["unavailable", () => new Response("bad gateway", { status: 502 })],
    ["unavailable", () => Response.json({ status: "ok", extensions: [{ name: 1 }] })],
    [
      "unavailable",
      () => {
        throw new Error("connection refused");
      },
    ],
  ])("registry %s: the built-in results stay", async (status, answer) => {
    catalog = [item("task-digest")];
    registry = answer;
    const found = await search({ query: "digest" });
    expect(found).toMatchObject({ isError: false, registry: status, names: ["task-digest"] });
    expect(String(found.message)).toContain("Only built-in ones");
  });

  test("marketplace off: built-in results with no link, and the registry is not asked", async () => {
    process.env.AS_FF_MARKETPLACE = "false";
    const operations = Array.from({ length: 9 }, (_, index) => `op-${index}`);
    catalog = [item("task-digest", { operations })];
    registry = () => Response.json({ status: "ok", extensions: [item("remote-digest")] });
    const found = await search({ query: "digest" });
    expect(found).toMatchObject({
      isError: false,
      registry: "disabled",
      names: ["task-digest"],
      message:
        "Found 1 extension(s). The marketplace page is turned off on this swarm: an admin installs extensions in Settings, Extensions.",
    });
    expect(found.extensions[0]).not.toHaveProperty("link");
    expect((found.extensions[0]?.mayDo as string[]).at(-1)).toBe("1 more");
    expect(requested).toEqual(["/api/extensions/catalog"]);
  });

  test("ranks both lists together, and neither hides the other", async () => {
    catalog = [
      item("notes", { description: "Slack digest of notes" }),
      item("slack-digest"),
      item("other", { description: "slack" }),
      item("unrelated"),
    ];
    // The registry matched "fuzzy" by typo: no word of the query is in it.
    registry = () => Response.json({ status: "ok", extensions: [item("fuzzy"), item("slack-x")] });
    const query = "the Slack digest";
    expect((await search({ query })).names).toEqual([
      "slack-digest",
      "notes",
      "slack-x",
      "other",
      "fuzzy",
    ]);
    expect((await search({ limit: 2 })).names).toEqual(["notes", "fuzzy"]);
    expect(requested).toContain("/api/extensions/registry?q=the+Slack+digest&limit=20");
  });

  test("the category filters the catalog in any case and goes to the registry", async () => {
    catalog = [item("a", { category: "Slack" }), item("b", { category: "Reporting" })];
    expect((await search({ category: "slack" })).names).toEqual(["a"]);
    expect(requested).toContain("/api/extensions/registry?category=slack&limit=20");
  });

  test("long registry answers are cut, and hidden permissions are counted", async () => {
    const operations = Array.from({ length: 30 }, (_, index) => `op-${index}`);
    registry = () =>
      Response.json({
        status: "ok",
        extensions: [item("big", { description: "x".repeat(5_000), operations })],
      });
    const [big] = (await search()).extensions;
    expect(String(big?.description).length).toBeLessThan(250);
    expect(big?.mayDo).toHaveLength(9);
    expect((big?.mayDo as string[]).at(-1)).toBe("22 more, see the link");
  });
});
