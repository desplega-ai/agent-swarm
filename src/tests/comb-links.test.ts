import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { TaskAttachment } from "../types";
import { buildAgentFsLiveUrl } from "../utils/constants";
import { taskAttachmentDisplayUrl } from "../utils/task-attachment-links";

const ENV_KEYS = [
  "COMB_ENABLED",
  "APP_URL",
  "DASHBOARD_URL",
  "AGENT_FS_API_URL",
  "AGENT_FS_LIVE_URL",
  "AGENT_FS_LINK_TARGET",
  "AGENT_FS_DEFAULT_ORG_ID",
  "AGENT_FS_DEFAULT_DRIVE_ID",
  "AGENT_FS_PROXY",
  "AGENT_FS_PUBLIC_URL",
] as const;
const saved = new Map<string, string | undefined>();

beforeEach(() => {
  for (const key of ENV_KEYS) {
    saved.set(key, process.env[key]);
    delete process.env[key];
  }
  process.env.AGENT_FS_API_URL = "http://agent-fs:7433";
  process.env.AGENT_FS_LIVE_URL = "https://live.example.test/";
  // Comb is on by default with AGENT_FS_API_URL set. Tests that need it off
  // set COMB_ENABLED=false.
  process.env.COMB_ENABLED = "false";
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    const value = saved.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

function agentFsAttachment(overrides: Partial<TaskAttachment> = {}): TaskAttachment {
  return {
    id: "att-1",
    taskId: "task-1",
    kind: "agent-fs",
    name: "notes.md",
    providerId: "agent-fs",
    path: "comb-qa/notes.md",
    orgId: "org-1",
    driveId: "drive-1",
    ...overrides,
  } as TaskAttachment;
}
const COMB = "http://localhost:5274/file/~/org-1/drive-1/comb-qa/notes.md";

describe("taskAttachmentDisplayUrl for agent-fs attachments", () => {
  test("row ids override env ids, and a partial row never mixes with them", () => {
    process.env.COMB_ENABLED = "true";
    process.env.APP_URL = "http://localhost:5274";
    process.env.AGENT_FS_DEFAULT_ORG_ID = "env-org";
    process.env.AGENT_FS_DEFAULT_DRIVE_ID = "env-drive";
    expect(taskAttachmentDisplayUrl(agentFsAttachment())).toBe(COMB);
    expect(
      taskAttachmentDisplayUrl(agentFsAttachment({ orgId: undefined, driveId: undefined })),
    ).toBe("http://localhost:5274/file/~/env-org/env-drive/comb-qa/notes.md");
    expect(taskAttachmentDisplayUrl(agentFsAttachment({ driveId: undefined }))).toBe(
      "agent-fs:comb-qa/notes.md",
    );
  });

  test("a dot segment, raw or encoded, falls back to agent-fs:<path>", () => {
    process.env.COMB_ENABLED = "true";
    process.env.APP_URL = "http://localhost:5274";
    for (const path of ["../../settings", "%2e%2e/%2e%2e/settings", "a/./b.md", "a/.%2E/b.md"]) {
      const file = { path, orgId: "org-1", driveId: "drive-1" };
      expect(buildAgentFsLiveUrl(file)).toBeNull();
      expect(taskAttachmentDisplayUrl(agentFsAttachment({ path }))).toBe(`agent-fs:${path}`);
    }
    // Dots inside a name are not dot segments.
    expect(buildAgentFsLiveUrl({ path: "a/.b/c..md", orgId: "org-1", driveId: "drive-1" })).toBe(
      "https://live.example.test/file/~/org-1/drive-1/a/.b/c..md",
    );
  });
});
