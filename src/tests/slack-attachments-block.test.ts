import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { buildCompletedBlocks, formatAttachmentsBlockForSlack } from "../slack/blocks";
import type { TaskAttachment } from "../types";

// Slack block types are open unions — the builder returns `any`; we read it
// as `any` in the test to inspect the runtime shape.
type SlackBlock = any;

function mkAttachment(overrides: Partial<TaskAttachment>): TaskAttachment {
  return {
    id: crypto.randomUUID(),
    taskId: "00000000-0000-0000-0000-000000000000",
    agentId: null,
    name: overrides.name ?? "attachment.txt",
    kind: overrides.kind ?? "url",
    isPrimary: overrides.isPrimary ?? false,
    createdAt: "2026-05-22T00:00:00.000Z",
    ...overrides,
  };
}

function sectionTexts(blocks: SlackBlock[]): string[] {
  return blocks
    .filter((b: SlackBlock) => b.type === "section")
    .map((b: SlackBlock) => b.text?.text ?? "");
}

// URL fallback assertions must not inherit dashboard or file hosts from the runner.
let originalCombEnabled: string | undefined;
let originalAppUrl: string | undefined;
let originalAgentFsLiveUrl: string | undefined;

beforeEach(() => {
  originalCombEnabled = process.env.COMB_ENABLED;
  delete process.env.COMB_ENABLED;
  originalAppUrl = process.env.APP_URL;
  originalAgentFsLiveUrl = process.env.AGENT_FS_LIVE_URL;
  delete process.env.APP_URL;
  delete process.env.AGENT_FS_LIVE_URL;
});

afterEach(() => {
  if (originalCombEnabled === undefined) delete process.env.COMB_ENABLED;
  else process.env.COMB_ENABLED = originalCombEnabled;
  if (originalAppUrl === undefined) delete process.env.APP_URL;
  else process.env.APP_URL = originalAppUrl;
  if (originalAgentFsLiveUrl === undefined) delete process.env.AGENT_FS_LIVE_URL;
  else process.env.AGENT_FS_LIVE_URL = originalAgentFsLiveUrl;
});

describe("formatAttachmentsBlockForSlack", () => {
  test("renders url kind as a plain URL (no mrkdwn link shortcut)", () => {
    const out = formatAttachmentsBlockForSlack([
      mkAttachment({ kind: "url", name: "report", url: "https://example.com/r.pdf" }),
    ]);
    expect(out).toContain("• *report*");
    expect(out).toContain("https://example.com/r.pdf");
    // Crucially: NOT the mrkdwn `<url|label>` shortcut — that triggers
    // `invalid_blocks` in some Slack configurations and the spec mandates
    // plain URLs so Slack auto-unfurls them.
    expect(out).not.toContain("<https://example.com");
  });

  test("page kind resolves via APP_URL", () => {
    const origAppUrl = process.env.APP_URL;
    process.env.APP_URL = "https://app.example.test";
    try {
      const out = formatAttachmentsBlockForSlack([
        mkAttachment({ kind: "page", pageId: "abc123" }),
      ]);
      expect(out).toContain("https://app.example.test/pages/abc123");
    } finally {
      if (origAppUrl === undefined) {
        delete process.env.APP_URL;
      } else {
        process.env.APP_URL = origAppUrl;
      }
    }
  });

  test("agent-fs falls back to raw path display when org/drive ids are missing", () => {
    const origOrg = process.env.AGENT_FS_DEFAULT_ORG_ID;
    const origDrive = process.env.AGENT_FS_DEFAULT_DRIVE_ID;
    delete process.env.AGENT_FS_DEFAULT_ORG_ID;
    delete process.env.AGENT_FS_DEFAULT_DRIVE_ID;
    try {
      const out = formatAttachmentsBlockForSlack([
        mkAttachment({ kind: "agent-fs", name: "doc", path: "/thoughts/a.md" }),
      ]);
      expect(out).toContain("agent-fs:/thoughts/a.md");
      expect(out).not.toContain("live.agent-fs.dev");
    } finally {
      if (origOrg === undefined) delete process.env.AGENT_FS_DEFAULT_ORG_ID;
      else process.env.AGENT_FS_DEFAULT_ORG_ID = origOrg;
      if (origDrive === undefined) delete process.env.AGENT_FS_DEFAULT_DRIVE_ID;
      else process.env.AGENT_FS_DEFAULT_DRIVE_ID = origDrive;
    }
  });

  test("agent-fs with row-level orgId + driveId emits the live-host URL", () => {
    const origHost = process.env.AGENT_FS_LIVE_URL;
    delete process.env.AGENT_FS_LIVE_URL;
    try {
      const out = formatAttachmentsBlockForSlack([
        mkAttachment({
          kind: "agent-fs",
          name: "doc",
          path: "/thoughts/a.md",
          orgId: "org-1",
          driveId: "drive-1",
        }),
      ]);
      // Live URL strips the leading slash from `path` so the join is clean.
      expect(out).toContain("https://live.agent-fs.dev/file/~/org-1/drive-1/thoughts/a.md");
      expect(out).not.toContain("agent-fs:/thoughts/a.md");
    } finally {
      if (origHost === undefined) delete process.env.AGENT_FS_LIVE_URL;
      else process.env.AGENT_FS_LIVE_URL = origHost;
    }
  });

  test("agent-fs uses AGENT_FS_DEFAULT_* env-var fallback when row has no ids", () => {
    const origOrg = process.env.AGENT_FS_DEFAULT_ORG_ID;
    const origDrive = process.env.AGENT_FS_DEFAULT_DRIVE_ID;
    process.env.AGENT_FS_DEFAULT_ORG_ID = "fallback-org";
    process.env.AGENT_FS_DEFAULT_DRIVE_ID = "fallback-drive";
    try {
      const out = formatAttachmentsBlockForSlack([
        mkAttachment({ kind: "agent-fs", name: "doc", path: "thoughts/a.md" }),
      ]);
      expect(out).toContain(
        "https://live.agent-fs.dev/file/~/fallback-org/fallback-drive/thoughts/a.md",
      );
    } finally {
      if (origOrg === undefined) delete process.env.AGENT_FS_DEFAULT_ORG_ID;
      else process.env.AGENT_FS_DEFAULT_ORG_ID = origOrg;
      if (origDrive === undefined) delete process.env.AGENT_FS_DEFAULT_DRIVE_ID;
      else process.env.AGENT_FS_DEFAULT_DRIVE_ID = origDrive;
    }
  });

  test("agent-fs partial row IDs stay raw even when defaults are configured", () => {
    const origOrg = process.env.AGENT_FS_DEFAULT_ORG_ID;
    const origDrive = process.env.AGENT_FS_DEFAULT_DRIVE_ID;
    process.env.AGENT_FS_DEFAULT_ORG_ID = "fallback-org";
    process.env.AGENT_FS_DEFAULT_DRIVE_ID = "fallback-drive";
    try {
      for (const attachment of [
        mkAttachment({ kind: "agent-fs", path: "thoughts/a.md", orgId: "row-org" }),
        mkAttachment({ kind: "agent-fs", path: "thoughts/a.md", driveId: "row-drive" }),
      ]) {
        const out = formatAttachmentsBlockForSlack([attachment]);
        expect(out).toContain("agent-fs:thoughts/a.md");
        expect(out).not.toContain("live.agent-fs.dev");
        expect(out).not.toContain("fallback-org");
        expect(out).not.toContain("fallback-drive");
      }
    } finally {
      if (origOrg === undefined) delete process.env.AGENT_FS_DEFAULT_ORG_ID;
      else process.env.AGENT_FS_DEFAULT_ORG_ID = origOrg;
      if (origDrive === undefined) delete process.env.AGENT_FS_DEFAULT_DRIVE_ID;
      else process.env.AGENT_FS_DEFAULT_DRIVE_ID = origDrive;
    }
  });

  test("agent-fs row-level org/drive ids win over env-var fallbacks", () => {
    const origOrg = process.env.AGENT_FS_DEFAULT_ORG_ID;
    const origDrive = process.env.AGENT_FS_DEFAULT_DRIVE_ID;
    process.env.AGENT_FS_DEFAULT_ORG_ID = "fallback-org";
    process.env.AGENT_FS_DEFAULT_DRIVE_ID = "fallback-drive";
    try {
      const out = formatAttachmentsBlockForSlack([
        mkAttachment({
          kind: "agent-fs",
          name: "doc",
          path: "thoughts/a.md",
          orgId: "row-org",
          driveId: "row-drive",
        }),
      ]);
      expect(out).toContain("https://live.agent-fs.dev/file/~/row-org/row-drive/thoughts/a.md");
      expect(out).not.toContain("fallback-org");
      expect(out).not.toContain("fallback-drive");
    } finally {
      if (origOrg === undefined) delete process.env.AGENT_FS_DEFAULT_ORG_ID;
      else process.env.AGENT_FS_DEFAULT_ORG_ID = origOrg;
      if (origDrive === undefined) delete process.env.AGENT_FS_DEFAULT_DRIVE_ID;
      else process.env.AGENT_FS_DEFAULT_DRIVE_ID = origDrive;
    }
  });

  test.each([
    ["legacy row (providerId agent-fs)", "agent-fs"],
    ["new row", "shared-fs"],
  ])("worker-volume shared-fs %s shows its path, no link", (_name, providerId) => {
    const keys = ["APP_URL", "AGENT_FS_DEFAULT_ORG_ID", "AGENT_FS_DEFAULT_DRIVE_ID"] as const;
    const saved = keys.map((key) => process.env[key]);
    process.env.APP_URL = "https://app.example.test";
    process.env.AGENT_FS_DEFAULT_ORG_ID = "org";
    process.env.AGENT_FS_DEFAULT_DRIVE_ID = "drive";
    try {
      const out = formatAttachmentsBlockForSlack([
        mkAttachment({
          kind: "shared-fs",
          name: "Lib.antt",
          path: "/workspace/shared/rattle-eval/Lib.antt",
          providerId,
        }),
      ]);
      expect(out).toContain("shared-fs:/workspace/shared/rattle-eval/Lib.antt");
      expect(out).not.toContain("https://");
    } finally {
      keys.forEach((key, i) => {
        if (saved[i] === undefined) delete process.env[key];
        else process.env[key] = saved[i];
      });
    }
  });

  test("local-fs upload displays a swarm raw download URL", () => {
    const origAppUrl = process.env.APP_URL;
    process.env.APP_URL = "https://app.example.test";
    try {
      const out = formatAttachmentsBlockForSlack([
        mkAttachment({
          id: "11111111-1111-1111-1111-111111111111",
          taskId: "22222222-2222-2222-2222-222222222222",
          kind: "shared-fs",
          name: "log",
          path: "/var/log/x.log",
          providerId: "local-fs",
        }),
      ]);
      expect(out).toContain(
        "https://app.example.test/api/fs/tasks/22222222-2222-2222-2222-222222222222/files/11111111-1111-1111-1111-111111111111/raw",
      );
    } finally {
      if (origAppUrl === undefined) delete process.env.APP_URL;
      else process.env.APP_URL = origAppUrl;
    }
  });
});

describe("buildCompletedBlocks trailer", () => {
  const baseOpts = { agentName: "tester", taskId: crypto.randomUUID(), body: "Done." };

  test("includes the body block when minimal=false", () => {
    const blocks = buildCompletedBlocks(baseOpts);
    const texts = sectionTexts(blocks);
    expect(texts.some((t) => t.includes("Done."))).toBe(true);
  });

  test("renders the trailer (attachments) even when minimal=true", () => {
    const blocks = buildCompletedBlocks({
      ...baseOpts,
      minimal: true,
      trailer: "\n\n*Attachments (1):*\n• *report* — https://x.test",
    });
    const texts = sectionTexts(blocks);
    // Header line is always present.
    expect(texts.some((t) => t.includes("tester"))).toBe(true);
    // Trailer rendered — body still suppressed.
    expect(texts.some((t) => t.includes("Attachments (1)"))).toBe(true);
    expect(texts.some((t) => t.includes("Done."))).toBe(false);
  });
});
