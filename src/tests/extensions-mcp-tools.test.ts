import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { unlink } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { closeDb, createAgent, getDbClient, initDb } from "../be/db";
import { getExtensionById } from "../be/extensions/db";
import { stopExtensionRuntime } from "../extensions/lifecycle";
import { handleCore } from "../http/core";
import { handleExtensions } from "../http/extensions";
import { getPathSegments, parseQueryParams } from "../http/utils";
import { registerExtensionActivateVersionTool } from "../tools/extension-activate-version";
import { registerExtensionCatalogTool } from "../tools/extension-catalog";
import { registerExtensionDeleteTool } from "../tools/extension-delete";
import { registerExtensionDisableTool } from "../tools/extension-disable";
import { registerExtensionEnableTool } from "../tools/extension-enable";
import { registerExtensionInstallTool } from "../tools/extension-install";
import { registerExtensionListTool } from "../tools/extension-list";
import { refreshSecretScrubberCache } from "../utils/secret-scrubber";
import {
  loadBundleFixture,
  resetFixtureCatalog,
  useFixtureCatalog,
} from "./fixtures/extensions/load";

const TEST_DB_PATH = "./test-extensions-mcp-tools.sqlite";
const API_KEY = "test-extensions-mcp-tools-key-1234567890";
const API_URL = "http://extensions-mcp-tools.test";

type RegisteredTool = {
  handler: (args: unknown, extra: unknown) => Promise<unknown>;
};

type ToolResult = {
  content: Array<{ type: string; text: string }>;
  isError?: boolean;
  structuredContent: Record<string, unknown>;
};

async function removeDbFiles(): Promise<void> {
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      await unlink(TEST_DB_PATH + suffix);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
}

function buildToolServer() {
  const server = new McpServer({ name: "extensions-mcp-tools", version: "1" });
  registerExtensionDeleteTool(server);
  registerExtensionEnableTool(server);
  registerExtensionDisableTool(server);
  registerExtensionActivateVersionTool(server);
  registerExtensionCatalogTool(server);
  registerExtensionInstallTool(server);
  registerExtensionListTool(server);
  const tools = (server as unknown as { _registeredTools: Record<string, RegisteredTool> })
    ._registeredTools;
  return {
    catalog: tools["extension-catalog"]!,
    install: tools["extension-install"]!,
    list: tools["extension-list"]!,
    enable: tools["extension-enable"]!,
    disable: tools["extension-disable"]!,
    activate: tools["extension-activate-version"]!,
    delete: tools["extension-delete"]!,
  };
}

function meta(agentId: string) {
  return { sessionId: "extensions-mcp-tools", requestInfo: { headers: { "x-agent-id": agentId } } };
}

function headersRecord(headers: HeadersInit | undefined): Record<string, string> {
  if (!headers) return {};
  if (headers instanceof Headers) return Object.fromEntries(headers.entries());
  if (Array.isArray(headers)) return Object.fromEntries(headers);
  return headers as Record<string, string>;
}

async function dispatchExtensionsApi(url: string, init: RequestInit = {}): Promise<Response> {
  const parsedUrl = new URL(url);
  const headers = Object.fromEntries(
    Object.entries(headersRecord(init.headers)).map(([key, value]) => [
      key.toLowerCase(),
      String(value),
    ]),
  );
  const body = init.body === undefined ? undefined : String(init.body);
  const req = Readable.from(body ? [Buffer.from(body)] : []) as IncomingMessage;
  req.method = init.method ?? "GET";
  req.url = `${parsedUrl.pathname}${parsedUrl.search}`;
  req.headers = headers;

  let status = 200;
  let text = "";
  const res = {
    headersSent: false,
    writableEnded: false,
    setHeader() {},
    writeHead(code: number) {
      status = code;
      this.headersSent = true;
      return this;
    },
    end(chunk?: unknown) {
      if (chunk !== undefined) text += String(chunk);
      this.writableEnded = true;
      return this;
    },
  } as unknown as ServerResponse;

  const agentId = headers["x-agent-id"];
  if (!(await handleCore(req, res, agentId, API_KEY))) {
    const pathSegments = getPathSegments(req.url || "");
    const queryParams = parseQueryParams(req.url || "");
    if (!(await handleExtensions(req, res, pathSegments, queryParams, agentId))) {
      res.writeHead(404);
      res.end("Not Found");
    }
  }

  return new Response(text, { status, headers: { "Content-Type": "application/json" } });
}

let leadId: string;
let workerId: string;
let savedEnv: NodeJS.ProcessEnv;
let savedFetch: typeof globalThis.fetch;

beforeAll(async () => {
  savedEnv = { ...process.env };
  savedFetch = globalThis.fetch;
  await removeDbFiles();
  initDb(TEST_DB_PATH);
  process.env.AGENT_SWARM_API_KEY = API_KEY;
  delete process.env.API_KEY;
  process.env.MCP_BASE_URL = API_URL;
  refreshSecretScrubberCache();
  leadId = (await createAgent({ name: "extensions-mcp-lead", isLead: true, status: "idle" })).id;
  workerId = (await createAgent({ name: "extensions-mcp-worker", isLead: false, status: "idle" }))
    .id;
  globalThis.fetch = (async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.startsWith(`${API_URL}/api/extensions`)) return dispatchExtensionsApi(url, init);
    return savedFetch(input, init);
  }) as typeof globalThis.fetch;
});

/** Replace the `minimal` catalog entry with a changed hooks file, as a new template release would. */
async function useChangedMinimal(suffix: string): Promise<void> {
  const bundle = await loadBundleFixture("minimal");
  bundle.files["hooks.ts"] += suffix;
  await useFixtureCatalog({ minimal: bundle });
}

afterAll(async () => {
  resetFixtureCatalog();
  await stopExtensionRuntime();
  globalThis.fetch = savedFetch;
  closeDb();
  await removeDbFiles();
  for (const key of Object.keys(process.env)) {
    if (!(key in savedEnv)) delete process.env[key];
  }
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  refreshSecretScrubberCache();
});

beforeEach(async () => {
  await stopExtensionRuntime();
  await getDbClient().run("DELETE FROM extensions");
  await useFixtureCatalog(["minimal", "post-logger"]);
  delete process.env.EXTENSION_ALLOW_INLINE_INSTALL;
});

describe("extension MCP HTTP proxy tools", () => {
  test("typecheck diagnostics reach the error details", async () => {
    const tools = buildToolServer();
    const broken = await loadBundleFixture("minimal");
    broken.files["hooks.ts"] = "export default 42;";
    await useFixtureCatalog({ minimal: broken });
    const result = (await tools.install.handler(
      { template: "minimal" },
      meta(leadId),
    )) as ToolResult;

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      success: false,
      message: "Extension rejected by typecheck.",
    });
    expect(String(result.structuredContent.details)).toContain("TS");
  });

  test("extension-install sends an inline bundle only for leads and only with the flag on", async () => {
    const tools = buildToolServer();
    const bundle = await loadBundleFixture("minimal");
    const inline = { manifest: bundle.manifest, files: bundle.files };

    const off = (await tools.install.handler(inline, meta(leadId))) as ToolResult;
    expect(off.isError).toBe(true);
    expect(JSON.stringify(off.structuredContent)).toContain("inline_install_disabled");

    process.env.EXTENSION_ALLOW_INLINE_INSTALL = "true";
    const worker = (await tools.install.handler(inline, meta(workerId))) as ToolResult;
    expect(worker.isError).toBe(true);
    expect(JSON.stringify(worker.structuredContent)).toContain("Forbidden");
    expect(await getDbClient().query("SELECT id FROM extensions")).toEqual([]);

    const lead = (await tools.install.handler(inline, meta(leadId))) as ToolResult;
    expect(lead.isError).toBe(false);
    expect(lead.structuredContent).toMatchObject({
      success: true,
      name: "minimal",
      createdByAgentId: leadId,
      enabled: false,
      status: "disabled",
    });
  });
});

describe("extension lifecycle MCP tools", () => {
  test("lead enables, activates, disables, and deletes through the shared HTTP routes", async () => {
    const tools = buildToolServer();
    const installed = (await tools.install.handler(
      { template: "minimal" },
      meta(leadId),
    )) as ToolResult;
    const id = String(installed.structuredContent.id);
    const enabled = (await tools.enable.handler({ id }, meta(leadId))) as ToolResult;
    expect(enabled.structuredContent).toMatchObject({
      success: true,
      enabled: true,
      activeVersion: 1,
    });

    const rejected = await dispatchExtensionsApi(`${API_URL}/api/extensions/${id}`, {
      method: "DELETE",
      headers: { "x-agent-id": leadId, authorization: `Bearer ${API_KEY}` },
    });
    expect(rejected.status).toBe(409);
    const blocked = (await tools.delete.handler({ id }, meta(leadId))) as ToolResult;
    expect(blocked.isError).toBe(true);
    expect(blocked.structuredContent).toMatchObject({ success: false });
    expect(blocked.content[0]?.text).toContain("Disable");
    expect(await getExtensionById(id)).not.toBeNull();

    await useChangedMinimal("\n// next lifecycle version\n");
    await tools.install.handler({ template: "minimal" }, meta(leadId));
    const activated = (await tools.activate.handler(
      { id, version: 2 },
      meta(leadId),
    )) as ToolResult;
    expect(activated.structuredContent).toMatchObject({
      success: true,
      activeVersion: 2,
      enabled: true,
    });
    const disabled = (await tools.disable.handler({ id }, meta(leadId))) as ToolResult;
    expect(disabled.structuredContent).toMatchObject({ success: true, enabled: false });
    const deleted = (await tools.delete.handler({ id }, meta(leadId))) as ToolResult;
    expect(deleted.isError).toBe(false);
    expect(deleted.structuredContent).toMatchObject({ success: true, id, deleted: true });
    expect(await getExtensionById(id)).toBeNull();
  });

  test("workers cannot mutate the extension lifecycle", async () => {
    const tools = buildToolServer();
    const installed = (await tools.install.handler(
      { template: "minimal" },
      meta(leadId),
    )) as ToolResult;
    const id = String(installed.structuredContent.id);
    for (const tool of [tools.enable, tools.disable, tools.activate, tools.delete]) {
      const result = (await tool.handler({ id, version: 1 }, meta(workerId))) as ToolResult;
      expect(result.isError).toBe(true);
      expect(String(result.structuredContent.message)).toContain("Forbidden");
    }
    expect(await getExtensionById(id)).toMatchObject({ enabled: false, activeVersion: 1 });
  });
});
