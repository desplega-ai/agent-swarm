import { describe, expect, test } from "bun:test";
import { buildAttachmentsSection } from "../commands/attachments-section";

describe("buildAttachmentsSection", () => {
  test("builds a one-shot curl recipe against the provider-agnostic raw route", () => {
    const section = buildAttachmentsSection("task-123", [
      { id: "att-1", name: "IMG_1357.jpeg", mimeType: "image/jpeg", sizeBytes: 2816227 },
    ]);

    expect(section).toContain("IMG_1357.jpeg");
    expect(section).toContain("image/jpeg, 2816227 bytes");
    expect(section).toContain(
      "$MCP_BASE_URL/api/fs/tasks/task-123/files/att-1/raw\" --create-dirs -o '/tmp/attachments/att-1/IMG_1357.jpeg'",
    );
    // No org/drive discovery should be required — the whole point of the fix.
    expect(section).not.toContain("agent-fs");
    expect(section).toContain("X-Agent-ID: $AGENT_ID");
    expect(section).toContain("Authorization: Bearer ");
    expect(section).toContain("AGENT_SWARM_API_KEY:-$API_KEY");
  });

  test("quotes the output path so names from users can't break the command", () => {
    const section = buildAttachmentsSection("task-123", [
      { id: "att-1", name: "Screenshot 2026-09-11 at 1.55 PM.png" },
      { id: "att-2", name: "it's ../../etc/passwd" },
    ]);

    expect(section).toContain("-o '/tmp/attachments/att-1/Screenshot 2026-09-11 at 1.55 PM.png'");
    expect(section).toContain("-o '/tmp/attachments/att-2/it'\\''s .._.._etc_passwd'");
  });
});
