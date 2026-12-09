import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { unlink } from "node:fs/promises";
import { createServer as createHttpServer, type Server } from "node:http";
import { closeDb, createAgent, initDb, updateAgentProfile } from "../be/db";
import type { Agent } from "../types";
import { IdentityFieldBudgetError } from "../utils/identity-field-budget";
import { listenOnFreePort } from "./test-net";

const TEST_DB_PATH = "./test-update-profile-api.sqlite";

// Helper to parse path segments
function getPathSegments(url: string): string[] {
  const pathEnd = url.indexOf("?");
  const path = pathEnd === -1 ? url : url.slice(0, pathEnd);
  return path.split("/").filter(Boolean);
}

// Minimal HTTP handler for profile update endpoint
async function handleRequest(
  req: { method: string; url: string },
  bodyText: string,
): Promise<{ status: number; body: unknown }> {
  const pathSegments = getPathSegments(req.url || "");

  // PUT /api/agents/:id/profile - Update agent profile
  if (
    req.method === "PUT" &&
    pathSegments[0] === "api" &&
    pathSegments[1] === "agents" &&
    pathSegments[2] &&
    pathSegments[3] === "profile"
  ) {
    const agentId = pathSegments[2];

    let body: {
      role?: string;
      description?: string;
      capabilities?: string[];
      claudeMd?: string;
      soulMd?: string;
      identityMd?: string;
    };
    try {
      body = JSON.parse(bodyText);
    } catch {
      return { status: 400, body: { error: "Invalid JSON" } };
    }

    // At least one field must be provided
    if (
      body.role === undefined &&
      body.description === undefined &&
      body.capabilities === undefined &&
      body.claudeMd === undefined &&
      body.soulMd === undefined &&
      body.identityMd === undefined
    ) {
      return {
        status: 400,
        body: {
          error:
            "At least one field (role, description, capabilities, claudeMd, soulMd, or identityMd) must be provided",
        },
      };
    }

    // Validate role length if provided
    if (body.role !== undefined && body.role.length > 100) {
      return { status: 400, body: { error: "Role must be 100 characters or less" } };
    }

    // Validate capabilities if provided
    if (body.capabilities !== undefined && !Array.isArray(body.capabilities)) {
      return { status: 400, body: { error: "Capabilities must be an array of strings" } };
    }

    let agent: Agent | null;
    try {
      agent = await updateAgentProfile(agentId, {
        role: body.role,
        description: body.description,
        capabilities: body.capabilities,
        claudeMd: body.claudeMd,
        soulMd: body.soulMd,
        identityMd: body.identityMd,
      });
    } catch (error) {
      if (error instanceof IdentityFieldBudgetError) {
        return { status: 400, body: { error: error.message } };
      }
      throw error;
    }

    if (!agent) {
      return { status: 404, body: { error: "Agent not found" } };
    }

    return { status: 200, body: agent };
  }

  return { status: 404, body: { error: "Not found" } };
}

// Create test HTTP server
function createTestServer(): Server {
  return createHttpServer(async (req, res) => {
    res.setHeader("Content-Type", "application/json");

    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(chunk);
    }
    const body = Buffer.concat(chunks).toString();

    const result = await handleRequest({ method: req.method || "GET", url: req.url || "/" }, body);

    res.writeHead(result.status);
    res.end(JSON.stringify(result.body));
  });
}

describe("PUT /api/agents/:id/profile", () => {
  let server: Server;
  let baseUrl = "";

  beforeAll(async () => {
    // Clean up any existing test database
    try {
      await unlink(TEST_DB_PATH);
    } catch {
      // File doesn't exist, that's fine
    }

    // Initialize test database
    initDb(TEST_DB_PATH);

    // Start test server
    server = createTestServer();
    const port = await listenOnFreePort(server);
    baseUrl = `http://localhost:${port}`;
    console.log(`Test server listening on port ${port}`);
  });

  afterAll(async () => {
    // Close server
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });

    // Close database
    closeDb();

    // Clean up test database file
    try {
      await unlink(TEST_DB_PATH);
      await unlink(`${TEST_DB_PATH}-wal`);
      await unlink(`${TEST_DB_PATH}-shm`);
    } catch {
      // Files may not exist
    }
  });

  describe("Update Multiple Fields", () => {
    test("should preserve existing fields when updating only some fields", async () => {
      const agentId = "test-agent-partial-update";
      await createAgent({
        id: agentId,
        name: "Test Agent Partial Update",
        isLead: false,
        status: "idle",
      });

      // Set initial profile
      await fetch(`${baseUrl}/api/agents/${agentId}/profile`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          role: "Developer",
          description: "Initial description",
          capabilities: ["javascript"],
        }),
      });

      // Update only the role
      const response = await fetch(`${baseUrl}/api/agents/${agentId}/profile`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ role: "Lead Developer" }),
      });

      expect(response.status).toBe(200);
      const data = (await response.json()) as {
        role?: string;
        description?: string;
        capabilities?: string[];
      };
      expect(data.role).toBe("Lead Developer");
      // Other fields should be preserved (due to COALESCE in the SQL)
      expect(data.description).toBe("Initial description");
      expect(data.capabilities).toEqual(["javascript"]);
    });
  });
});
