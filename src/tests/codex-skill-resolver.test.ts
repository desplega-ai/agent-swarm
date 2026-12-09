/**
 * Phase 4 unit tests for the Codex slash-command / skill resolver.
 *
 * We populate a temporary skills directory with fake `SKILL.md` files and
 * exercise `resolveCodexPrompt` against several prompt shapes. The resolver is
 * purposefully decoupled from the Codex SDK so these tests run without any
 * adapter / network plumbing.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prependContextPreamble } from "../commands/context-preamble";
import { resolveCodexPrompt } from "../providers/codex-skill-resolver";
import { resolveDevinPrompt } from "../providers/devin-skill-resolver";
import type { ProviderEvent } from "../providers/types";

/** Create a fresh tmp skills dir for each test to avoid cross-test leakage. */
let skillsDir: string;

beforeEach(() => {
  skillsDir = join(
    tmpdir(),
    `codex-skill-resolver-test-${Date.now()}-${Math.random().toString(36).slice(2)}`,
  );
  mkdirSync(skillsDir, { recursive: true });
});

afterEach(() => {
  try {
    rmSync(skillsDir, { recursive: true, force: true });
  } catch {
    // Best-effort cleanup — don't mask real test failures.
  }
});

/** Write `${skillsDir}/<name>/SKILL.md` with the given content. */
async function writeSkill(name: string, content: string): Promise<void> {
  const dir = join(skillsDir, name);
  mkdirSync(dir, { recursive: true });
  await Bun.write(join(dir, "SKILL.md"), content);
}

describe("resolveCodexPrompt", () => {
  test("expands a follow-up skill while preserving parent context and current task", async () => {
    const skillBody = await Bun.file(
      new URL("../../templates/skills/work-on-task/SKILL.md", import.meta.url),
    ).text();
    await writeSkill("work-on-task", skillBody);
    const prompt = "/work-on-task child-id\n\nTask: continue work\n";
    const preamble = "\n---\n## Prior Conversation Context\nParent: parent-id\n\n";

    // The old ordering makes the resolver pass through an unexpanded slash line.
    expect(await resolveCodexPrompt(preamble + prompt, skillsDir)).toBe(preamble + prompt);
    const resolved = await resolveCodexPrompt(prependContextPreamble(prompt, preamble), skillsDir);
    expect(resolved.startsWith(skillBody)).toBe(true);
    expect(resolved).toContain("User request: child-id");
    expect(resolved).toContain(preamble);
    expect(resolved).toContain("Task: continue work");
    expect(resolved).not.toContain("/work-on-task child-id");
  });

  test("inlines known skill and preserves trailing args + body", async () => {
    const skillBody = "You are a task worker. Follow these steps carefully.";
    await writeSkill("work-on-task", skillBody);

    const prompt = "/work-on-task task-123\n\nProceed carefully.";
    const result = await resolveCodexPrompt(prompt, skillsDir);

    // Skill content is at the top.
    expect(result.startsWith(skillBody)).toBe(true);
    // Separator delimits skill from user request.
    expect(result).toContain("\n\n---\n\n");
    // User request section contains both the trailing args and the body.
    expect(result).toContain("User request: task-123");
    expect(result).toContain("Proceed carefully.");
    // The original slash-command line must NOT appear verbatim — the resolver
    // strips it and repackages the remainder as "User request: …".
    expect(result).not.toContain("/work-on-task task-123");
  });

  test("returns prompt unchanged when there is no slash command", async () => {
    const prompt = "Please say hi";
    const result = await resolveCodexPrompt(prompt, skillsDir);
    expect(result).toBe(prompt);
  });

  test("emits raw_stderr warning and leaves prompt unchanged for unknown skill", async () => {
    const events: ProviderEvent[] = [];
    const emit = (event: ProviderEvent) => events.push(event);

    const prompt = "/nonexistent-skill foo";
    const result = await resolveCodexPrompt(prompt, skillsDir, emit);

    expect(result).toBe(prompt);
    expect(events.length).toBe(1);
    const evt = events[0];
    expect(evt?.type).toBe("raw_stderr");
    if (evt?.type === "raw_stderr") {
      expect(evt.content).toContain("nonexistent-skill");
      expect(evt.content).toContain("SKILL.md not found");
    }
  });

  test("inlines skill whose name contains a colon", async () => {
    const skillBody = "Research skill: start by gathering context.";
    await writeSkill("desplega:research", skillBody);

    const prompt = "/desplega:research some topic";
    const result = await resolveCodexPrompt(prompt, skillsDir);

    expect(result.startsWith(skillBody)).toBe(true);
    expect(result).toContain("User request: some topic");
  });

  test("enforces 100,000-char default cap when MAX_SKILL_CHARS is non-finite, non-positive, or non-integer, and honors valid positive integer overrides", async () => {
    const prev = process.env.MAX_SKILL_CHARS;
    try {
      const oversized = "x".repeat(100_050);
      await writeSkill("huge-skill", oversized);

      for (const badVal of ["Infinity", "-Infinity", "NaN", "0", "-50", "12.5", "not-a-number"]) {
        process.env.MAX_SKILL_CHARS = badVal;
        const codexRes = await resolveCodexPrompt("/huge-skill go", skillsDir);
        expect(codexRes.startsWith("x".repeat(100_000) + "\n\n---\n\n")).toBe(true);

        const devinRes = await resolveDevinPrompt("@skills:huge-skill go", skillsDir);
        expect(devinRes.startsWith("x".repeat(100_000) + "\n\n---\n\n")).toBe(true);
      }

      process.env.MAX_SKILL_CHARS = "120";
      const customCodex = await resolveCodexPrompt("/huge-skill go", skillsDir);
      expect(customCodex.startsWith("x".repeat(120) + "\n\n---\n\n")).toBe(true);

      const customDevin = await resolveDevinPrompt("@skills:huge-skill go", skillsDir);
      expect(customDevin.startsWith("x".repeat(120) + "\n\n---\n\n")).toBe(true);
    } finally {
      if (prev === undefined) {
        delete process.env.MAX_SKILL_CHARS;
      } else {
        process.env.MAX_SKILL_CHARS = prev;
      }
    }
  });
});
