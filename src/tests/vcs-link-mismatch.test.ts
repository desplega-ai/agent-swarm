import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  spyOn,
  test,
} from "bun:test";
import { rm } from "node:fs/promises";
import { IncomingMessage } from "node:http";
import { Socket } from "node:net";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { closeDb, createAgent, createTaskExtended, initDb, startTask } from "../be/db";
import { chatSdkContextKey } from "../tasks/context-key";
import { registerChatReplyTool } from "../tools/chat-reply";
import { registerStoreProgressTool } from "../tools/store-progress";
import { setRequestAuth } from "../utils/request-auth-context";
import { mismatchReason, vcsLinkMismatchWarnings, vcsRefFromUrl } from "../vcs/link-mismatch";
import {
  clearVcsLinkStateCache,
  getVcsLinkStates,
  type VcsLinkRef,
  type VcsLinkState,
} from "../vcs/link-state";
import { startTelegramHarness, type TelegramHarness } from "./chat-sdk-harness";

const NOW = Date.parse("2026-12-11T12:00:00Z");
const PR = (n: number) => `https://github.com/desplega-ai/agent-swarm/pull/${n}`;
const PR1: VcsLinkState = {
  kind: "pull",
  state: "merged",
  ci: "unknown",
  title: "fix: add pyproject.toml workaround for GitHub Actions deployment",
  closedAt: "2025-12-23T04:17:51Z",
};

function lookupOf(states: Record<number, VcsLinkState | null>) {
  return async (ref: VcsLinkRef) => states[ref.number] ?? null;
}

beforeEach(() => clearVcsLinkStateCache());
afterEach(() => clearVcsLinkStateCache());

describe("vcsLinkMismatchWarnings", () => {
  test("the incident: a plan's PR 1 linked to the repo's real PR #1 flags", async () => {
    const text = [
      "Plan, two PRs:",
      `- [#1](${PR(1)}) guard the outbound reply paths against mismatched links`,
      `- [#2](${PR(2)}) writing rule in the reply tool descriptions`,
    ].join("\n");
    const warnings = await vcsLinkMismatchWarnings(text, "agent:a", {
      lookup: lookupOf({ 1: PR1, 2: { ...PR1, title: "chore: bump deps" } }),
      now: NOW,
    });
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toBe(
      `Link check: ${PR(1)} points at desplega-ai/agent-swarm#1 "fix: add pyproject.toml workaround for GitHub Actions deployment" (merged 2025-12-23), but its sentence shares no topic word with that title. Name planned or hypothetical work by its title, never \`#N\`; link only PRs/issues that exist and that you mean.`,
    );
  });

  test("planned-work wording flags an old target even when a word overlaps", async () => {
    const text = `PR 1 of the plan: [#1](${PR(1)}) adds the deployment workaround.`;
    const warnings = await vcsLinkMismatchWarnings(text, "agent:a", {
      lookup: lookupOf({ 1: PR1 }),
      now: NOW,
    });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("its sentence describes planned work");
  });

  test("a correct link whose sentence matches its title does not flag", async () => {
    const text = `[PR #4145](${PR(4145)}) renders citations in mirrored Sessions replies.`;
    const warnings = await vcsLinkMismatchWarnings(text, "agent:a", {
      lookup: lookupOf({
        4145: {
          kind: "pull",
          state: "merged",
          ci: "unknown",
          title: "fix(slack): render citations in mirrored Sessions replies",
          closedAt: "2026-10-01T00:00:00Z",
        },
      }),
      now: NOW,
    });
    expect(warnings).toEqual([]);
  });

  test("open, recently closed and unknown targets never flag", async () => {
    const text = [
      `Merged [#4141](${PR(4141)}), deployed and verified the health endpoint on prod.`,
      `Reviewer approved [#4146](${PR(4146)}), waiting on the human merge queue.`,
      `[#7](${PR(7)}) guard the outbound reply paths against mismatched links`,
    ].join("\n");
    const warnings = await vcsLinkMismatchWarnings(text, "agent:a", {
      lookup: lookupOf({
        4141: { ...PR1, title: "chore: bump deps", closedAt: "2026-12-10T00:00:00Z" },
        4146: { ...PR1, state: "open" },
        7: null,
      }),
      now: NOW,
    });
    expect(warnings).toEqual([]);
  });

  test("no VCS token: the lookup answers unknown, makes no read and flags nothing", async () => {
    const saved = process.env.GITHUB_TOKEN;
    delete process.env.GITHUB_TOKEN;
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async () => {
      throw new Error("no read expected");
    }) as unknown as typeof fetch);
    try {
      const text = `- [#1](${PR(1)}) guard the outbound reply paths against mismatched links`;
      expect(await vcsLinkMismatchWarnings(text, "agent:a", { now: NOW })).toEqual([]);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
      if (saved !== undefined) process.env.GITHUB_TOKEN = saved;
    }
  });

  test("a slow provider answers no warnings instead of holding the reply", async () => {
    let release = () => {};
    const slow = () =>
      new Promise<VcsLinkState | null>((resolve) => {
        release = () => resolve(null);
      });
    const text = `[#1](${PR(1)}) guard the outbound reply paths against mismatched links`;
    try {
      expect(
        await vcsLinkMismatchWarnings(text, "agent:a", { lookup: slow, now: NOW, timeoutMs: 10 }),
      ).toEqual([]);
    } finally {
      // The lookup holds a shared provider slot until it settles: give it back.
      release();
    }
  });

  test("a correct link is judged by its own sentence, not the next one", async () => {
    const text = `[PR #4145](${PR(4145)}) renders citations in mirrored Sessions replies. A follow-up is planned.`;
    const warnings = await vcsLinkMismatchWarnings(text, "agent:a", {
      lookup: lookupOf({
        4145: {
          kind: "pull",
          state: "merged",
          ci: "unknown",
          title: "fix(slack): render citations in mirrored Sessions replies",
          closedAt: "2026-10-01T00:00:00Z",
        },
      }),
      now: NOW,
    });
    expect(warnings).toEqual([]);
  });

  test("an ACP task token reads no VCS metadata, cached titles included", async () => {
    const text = `- [#1](${PR(1)}) guard the outbound reply paths against mismatched links`;
    // A mismatched title already sits in the cache.
    await getVcsLinkStates([vcsRefFromUrl(PR(1))!], lookupOf({ 1: PR1 }));
    let lookups = 0;
    const lookup = async () => {
      lookups++;
      return PR1;
    };
    const req = new IncomingMessage(new Socket());
    setRequestAuth(req, {
      kind: "agent",
      tokenKind: "task",
      agentId: "agent-1",
      taskId: "task-1",
      runtimeId: null,
      tokenId: "token-1",
      expiresAt: new Date(NOW + 60_000).toISOString(),
    });
    try {
      expect(await vcsLinkMismatchWarnings(text, "agent:agent-1", { lookup, now: NOW })).toEqual(
        [],
      );
      clearVcsLinkStateCache();
      expect(await vcsLinkMismatchWarnings(text, "agent:agent-1", { lookup, now: NOW })).toEqual(
        [],
      );
      expect(lookups).toBe(0);
    } finally {
      setRequestAuth(req, null);
    }
    // Control: the same reply under an ordinary credential warns.
    expect(await vcsLinkMismatchWarnings(text, "agent:agent-1", { lookup, now: NOW })).toHaveLength(
      1,
    );
  });

  test("an invalid GitHub host config never rejects, for ordinary links or GitHub ones", async () => {
    const saved = process.env.GITHUB_URL;
    process.env.GITHUB_URL = "not a url";
    try {
      const text = [
        "See https://docs.agent-swarm.dev/docs/guides/repo-merge-policy for the rules.",
        `- [#1](${PR(1)}) guard the outbound reply paths against mismatched links`,
      ].join("\n");
      const warnings = await vcsLinkMismatchWarnings(text, "agent:a", {
        lookup: lookupOf({ 1: PR1 }),
        now: NOW,
      });
      expect(warnings).toHaveLength(1);
    } finally {
      if (saved === undefined) delete process.env.GITHUB_URL;
      else process.env.GITHUB_URL = saved;
    }
  });
});

describe("a link warning on the wire keeps the tool's receipt", () => {
  const dbPath = `/tmp/test-vcs-link-mismatch-${crypto.randomUUID()}.sqlite`;
  const text = `- [#1](${PR(1)}) guard the outbound reply paths against mismatched links`;
  let agentId: string;
  let harness: TelegramHarness;
  let server: McpServer;

  type Wire = {
    content: Array<{ type: string; text: string }>;
    structuredContent: { success: boolean; [key: string]: unknown };
  };
  const call = (name: string, args: unknown, headers: Record<string, string>) =>
    (
      server as unknown as {
        _registeredTools: Record<string, { handler: (a: unknown, m: unknown) => Promise<Wire> }>;
      }
    )._registeredTools[name]!.handler(args, { sessionId: "s", requestInfo: { headers } });
  // The old, unrelated PR #1 sits in the cache, so the tools make no provider read.
  const seedPr1 = () => getVcsLinkStates([vcsRefFromUrl(PR(1))!], lookupOf({ 1: PR1 }));

  beforeAll(async () => {
    initDb(dbPath);
    agentId = (await createAgent({ name: "Link warning test", isLead: false, status: "busy" })).id;
    harness = await startTelegramHarness();
    server = new McpServer({ name: "link-warning-wire", version: "1" });
    registerChatReplyTool(server);
    registerStoreProgressTool(server);
  });
  afterAll(async () => {
    await harness.stop();
    closeDb();
    await Promise.all(["", "-wal", "-shm"].map((suffix) => rm(dbPath + suffix, { force: true })));
  });

  test("chat-reply: the text channel carries the warning and the message id", async () => {
    const task = await createTaskExtended("a chat task with a stale link", {
      agentId,
      source: "chat",
      contextKey: chatSdkContextKey("telegram:991109"),
    });
    await seedPr1();
    const result = await call(
      "chat-reply",
      { text },
      { "x-agent-id": agentId, "x-source-task-id": task.id },
    );
    expect(result.structuredContent.success).toBe(true);
    const messageId = result.structuredContent.messageId;
    expect(typeof messageId).toBe("string");
    const wire = result.content[0]!.text;
    expect(wire).toContain(`Link check: ${PR(1)}`);
    expect(wire).toContain(`"messageId": "${messageId}"`);
    expect(wire).toContain('"threadId": "telegram:991109"');
  });

  test("store-progress: the text channel carries the warning and the task status", async () => {
    const task = await createTaskExtended("Link warning receipt", { agentId, source: "system" });
    await startTask(task.id);
    await seedPr1();
    const result = await call(
      "store-progress",
      { taskId: task.id, status: "completed", output: text },
      { "x-agent-id": agentId },
    );
    expect(result.structuredContent.success).toBe(true);
    const wire = result.content[0]!.text;
    expect(wire).toContain(`Link check: ${PR(1)}`);
    expect(wire).toContain(`"id": "${task.id}"`);
    expect(wire).toContain('"status": "completed"');
  });
});

describe("mismatchReason", () => {
  test("a line with fewer than two topic words is not enough evidence", () => {
    expect(mismatchReason(`Merged [#1](${PR(1)})`, PR1, NOW)).toBeNull();
  });
});

describe("vcsRefFromUrl", () => {
  test.each([
    [PR(12), { provider: "github", repo: "desplega-ai/agent-swarm", kind: "pull", number: 12 }],
    [
      "https://github.com/acme/app/issues/3#issuecomment-1",
      { provider: "github", repo: "acme/app", kind: "issue", number: 3 },
    ],
    [
      "https://gitlab.com/g/sub/app/-/merge_requests/5",
      { provider: "gitlab", repo: "https://gitlab.com/g/sub/app", kind: "pull", number: 5 },
    ],
    [
      "https://bitbucket.org/ws/app/pull-requests/4",
      { provider: "bitbucket", repo: "ws/app", kind: "pull", number: 4 },
    ],
    [
      "https://dev.azure.com/o/p/_git/r/pullrequest/9",
      {
        provider: "azure-devops",
        repo: "https://dev.azure.com/o/p/_git/r",
        kind: "pull",
        number: 9,
      },
    ],
  ])("%s", (url, ref) => {
    expect(vcsRefFromUrl(url)).toEqual(ref as VcsLinkRef);
  });

  test.each([
    "https://github.com/acme/app",
    "https://github.com/acme/app/commit/abc1234",
    "https://example.com/acme/app/pull/1",
  ])("%s is not a PR or issue", (url) => {
    expect(vcsRefFromUrl(url)).toBeNull();
  });

  test("on GitHub Enterprise, public github.com links are not read; the GHES host is", () => {
    const saved = process.env.GITHUB_URL;
    process.env.GITHUB_URL = "https://ghe.corp";
    try {
      expect(vcsRefFromUrl(PR(1))).toBeNull();
      expect(vcsRefFromUrl("https://ghe.corp/acme/app/pull/2")).toEqual({
        provider: "github",
        repo: "acme/app",
        kind: "pull",
        number: 2,
      });
    } finally {
      if (saved === undefined) delete process.env.GITHUB_URL;
      else process.env.GITHUB_URL = saved;
    }
  });
});
