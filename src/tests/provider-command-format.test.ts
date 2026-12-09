import { describe, expect, test } from "bun:test";
import { ClaudeAdapter } from "../providers/claude-adapter";
import { CodexAdapter } from "../providers/codex-adapter";
import { createProviderAdapter } from "../providers/index";
import { OpencodeAdapter } from "../providers/opencode-adapter";
import { PiMonoAdapter } from "../providers/pi-mono-adapter";

describe("ProviderAdapter.formatCommand", () => {
  const claude = new ClaudeAdapter();
  const pi = new PiMonoAdapter();
  const codex = new CodexAdapter();
  const opencode = new OpencodeAdapter();

  test("claude formats commands with / prefix", () => {
    expect(claude.formatCommand("work-on-task")).toBe("/work-on-task");
    expect(claude.formatCommand("review-offered-task")).toBe("/review-offered-task");
    expect(claude.formatCommand("swarm-chat")).toBe("/swarm-chat");
  });

  test("pi formats commands with /skill: prefix", () => {
    expect(pi.formatCommand("work-on-task")).toBe("/skill:work-on-task");
    expect(pi.formatCommand("review-offered-task")).toBe("/skill:review-offered-task");
    expect(pi.formatCommand("swarm-chat")).toBe("/skill:swarm-chat");
  });

  test("codex formats commands with / prefix (skill resolver inlines SKILL.md at runtime)", () => {
    // Codex returns the same `/<name>` shape as Claude. The leading slash is
    // a marker that `resolveCodexPrompt` looks for to inline the matching
    // SKILL.md from `~/.codex/skills/<name>/SKILL.md` before the prompt
    // reaches the Codex SDK.
    expect(codex.formatCommand("work-on-task")).toBe("/work-on-task");
    expect(codex.formatCommand("review-offered-task")).toBe("/review-offered-task");
    expect(codex.formatCommand("swarm-chat")).toBe("/swarm-chat");
  });

  test("opencode formats commands with / prefix (skill resolver inlines SKILL.md at runtime)", () => {
    expect(opencode.formatCommand("work-on-task")).toBe("/work-on-task");
    expect(opencode.formatCommand("review-offered-task")).toBe("/review-offered-task");
    expect(opencode.formatCommand("swarm-chat")).toBe("/swarm-chat");
  });

  test("createProviderAdapter returns adapters that implement formatCommand", async () => {
    const claudeAdapter = await createProviderAdapter("claude");
    const piAdapter = await createProviderAdapter("pi");
    const codexAdapter = await createProviderAdapter("codex");
    const opencodeAdapter = await createProviderAdapter("opencode");
    expect(typeof claudeAdapter.formatCommand).toBe("function");
    expect(typeof piAdapter.formatCommand).toBe("function");
    expect(typeof codexAdapter.formatCommand).toBe("function");
    expect(typeof opencodeAdapter.formatCommand).toBe("function");
    expect(claudeAdapter.formatCommand("work-on-task")).toBe("/work-on-task");
    expect(piAdapter.formatCommand("work-on-task")).toBe("/skill:work-on-task");
    expect(codexAdapter.formatCommand("work-on-task")).toBe("/work-on-task");
    expect(opencodeAdapter.formatCommand("work-on-task")).toBe("/work-on-task");
  });
});
