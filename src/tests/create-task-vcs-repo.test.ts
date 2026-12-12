// POST /api/tasks takes an optional `vcsRepo`, resolved against swarm_repos and stored as
// the registered repo's URL, which the profile check and the worker resolve by equality.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { unlink } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import {
  closeDb,
  createAgent,
  createSwarmRepo,
  getTaskById,
  initDb,
  upsertSwarmConfig,
} from "../be/db";
import { vcsRepoId } from "../be/model-profile-check";
import { handleTasks } from "../http/tasks";
import { setRequestAuth } from "../utils/request-auth-context";
import { listenOnFreePort } from "./test-net";

const TEST_DB_PATH = "./test-create-task-vcs-repo.sqlite";

async function removeDbFiles(path: string): Promise<void> {
  for (const suffix of ["", "-wal", "-shm"]) {
    await unlink(path + suffix).catch(() => undefined);
  }
}

let server: Server;
let baseUrl = "";
let leadId = "";
let nativeWorkerId = "";
const repoIds: Record<string, string> = {};

beforeAll(async () => {
  await removeDbFiles(TEST_DB_PATH);
  initDb(TEST_DB_PATH);
  leadId = (await createAgent({ name: "vcs-repo-lead", isLead: true, status: "idle" })).id;
  nativeWorkerId = (
    await createAgent({
      name: "native-worker",
      isLead: false,
      provider: "opencode",
      status: "idle",
    })
  ).id;
  await upsertSwarmConfig({
    scope: "agent",
    scopeId: nativeWorkerId,
    key: "OPENCODE_ALLOWED_AGENTS",
    value: JSON.stringify([{ id: "project-reviewer", fingerprint: `sha256:${"a".repeat(64)}` }]),
  });
  await createSwarmRepo({ url: "https://github.com/acme/widgets.git", name: "widgets" });
  await createSwarmRepo({ url: "git@gitlab.com:team/sub/tools.git", name: "tools" });
  // A display name that is not the URL's last segment, an unrelated repo that takes
  // its last segment as name, and the same path on another host.
  repoIds.frontend = (
    await createSwarmRepo({ url: "https://github.com/acme/web.git", name: "frontend" })
  ).id;
  repoIds.web = (
    await createSwarmRepo({ url: "https://github.com/other/service.git", name: "web" })
  ).id;
  repoIds.gitlabWeb = (
    await createSwarmRepo({ url: "https://gitlab.com/acme/web.git", name: "web-gitlab" })
  ).id;

  server = createServer((req, res) => {
    setRequestAuth(req, { kind: "operator", fingerprint: "create-task-vcs-repo-test" });
    const url = new URL(req.url ?? "/", "http://localhost");
    const segments = url.pathname.split("/").filter(Boolean);
    void (async () => {
      res.setHeader("Content-Type", "application/json");
      if (await handleTasks(req, res, segments, url.searchParams, undefined)) return;
      res.writeHead(404);
      res.end("{}");
    })();
  });
  baseUrl = `http://localhost:${await listenOnFreePort(server)}`;
});

afterAll(async () => {
  server.close();
  closeDb();
  await removeDbFiles(TEST_DB_PATH);
});

async function createTask(body: Record<string, unknown>) {
  const res = await fetch(`${baseUrl}/api/tasks`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      task: "repo task",
      agentId: leadId,
      routingReason: "human_pinned",
      ...body,
    }),
  });
  return { status: res.status, body: (await res.json()) as Record<string, any> };
}

describe("POST /api/tasks vcsRepo", () => {
  test("explicit approved native selection persists, while denied and harness mismatch requests fail", async () => {
    const accepted = await createTask({
      agentId: nativeWorkerId,
      opencodeAgent: "project-reviewer",
    });
    expect(accepted.status).toBe(201);
    expect(accepted.body.opencodeAgent).toBe("project-reviewer");
    expect((await getTaskById(accepted.body.id))?.opencodeAgent).toBe("project-reviewer");
    expect(
      (await createTask({ agentId: nativeWorkerId, opencodeAgent: "unapproved" })).status,
    ).toBe(403);
    expect((await createTask({ opencodeAgent: "project-reviewer" })).status).toBe(403);
    expect((await createTask({ agentId: nativeWorkerId, opencodeAgent: null })).status).toBe(400);
    expect((await createTask({ agentId: nativeWorkerId, opencodeAgent: " " })).status).toBe(400);
  });
  test("a registered repo by shorthand or URL is stored as its URL", async () => {
    for (const [input, stored] of [
      ["acme/widgets", "https://github.com/acme/widgets"],
      ["https://github.com/acme/widgets.git", "https://github.com/acme/widgets"],
      ["git@gitlab.com:team/sub/tools.git", "git@gitlab.com:team/sub/tools"],
      ["team/sub/tools", "git@gitlab.com:team/sub/tools"],
    ]) {
      const { status, body } = await createTask({ vcsRepo: input });
      expect(status).toBe(201);
      expect(body.vcsRepo).toBe(stored);
      expect((await getTaskById(body.id))?.vcsRepo).toBe(stored);
      // The stored form resolves back to a registered repo, as the worker's lookup does.
      expect(await vcsRepoId(stored)).not.toBeNull();
    }
  });

  test("the same path on two hosts keeps the selected host", async () => {
    for (const [input, id] of [
      ["https://github.com/acme/web.git", repoIds.frontend],
      ["https://gitlab.com/acme/web.git", repoIds.gitlabWeb],
    ]) {
      const { status, body } = await createTask({ vcsRepo: input });
      expect(status).toBe(201);
      expect(body.vcsRepo).toBe(input.replace(/\.git$/, ""));
      expect(await vcsRepoId(body.vcsRepo)).toBe(id);
    }
    // A shorthand that names both is rejected instead of guessing a host.
    const { status, body } = await createTask({ vcsRepo: "acme/web" });
    expect(status).toBe(400);
    expect(body.error).toContain("matches several registered repos");
  });

  test("an unregistered repo is a 400", async () => {
    for (const input of ["acme/unknown", "other/widgets", "https://example.com/acme/widgets"]) {
      const { status, body } = await createTask({ vcsRepo: input });
      expect(status).toBe(400);
      expect(body.error).toContain("Unknown repo");
    }
  });
});
