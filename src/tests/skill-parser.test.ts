import { describe, expect, test } from "bun:test";
import { parseSkillContent } from "@desplega/extensions/skill-parser";
import { buildSkillContent } from "../be/seed-skills/render";

// ─── Valid Parsing ──────────────────────────────────────────────────────────

describe("parseSkillContent — valid inputs", () => {
  test.each([">", "|", "|-", "|+"])("parses ponytail block description %s", (style) => {
    const lines = [
      "Lazy senior dev mode: the smallest change that fully solves the task, and a",
      "reply a busy human understands in one read. Use on any coding task (writing,",
      "fixing, refactoring, reviewing, choosing dependencies) and when the user says",
      '"ponytail", "be lazy", "simplest solution", "yagni", or complains about',
      "over-engineering or bloat. Levels: lite, full (default), ultra.",
    ];
    const content = `---
name: ponytail
description: ${style}
${lines.map((line) => `  ${line}`).join("\n")}
argument-hint: "[lite|full|ultra|off]"
license: MIT
---
# Ponytail`;

    const result = parseSkillContent(content);
    const separator = style.startsWith(">") ? " " : "\n";
    expect(result.description).toBe(lines.join(separator) + (style.endsWith("-") ? "" : "\n"));
    expect(result.name).toBe("ponytail");
    expect(result.body).toBe("# Ponytail");
  });

  for (const style of ["|", ">", "|-", ">-", "|+", ">+"]) {
    test.each([0, 2])(`preserves following metadata with ${style} at indentation %i`, (indent) => {
      const padding = " ".repeat(indent);
      const result = parseSkillContent(
        `---\n${padding}name: test\n${padding}description: ${style}\n${padding}  Hello\n${padding}    model: part of the description\n\n${padding}model: opus\n${padding}effort: high\n---\nBody`,
      );
      const ending = style.endsWith("-") ? "" : style.endsWith("+") ? "\n\n" : "\n";
      expect(result.description).toBe(`Hello\n  model: part of the description${ending}`);
      expect(result.model).toBe("opus");
      expect(result.effort).toBe("high");
    });
  }

  test("parses minimal frontmatter with body", () => {
    const content = `---
name: my-skill
description: A test skill
---

This is the body.`;

    const result = parseSkillContent(content);
    expect(result.name).toBe("my-skill");
    expect(result.description).toBe("A test skill");
    expect(result.body).toBe("This is the body.");
  });

  test("parses all optional frontmatter fields", () => {
    const content = `---
name: full-skill
description: Full featured skill
allowed-tools: Read,Write,Bash
model: opus
effort: high
context: some-context
agent: worker-123
disable-model-invocation: true
user-invocable: true
---

Body content here.`;

    const result = parseSkillContent(content);
    expect(result.name).toBe("full-skill");
    expect(result.description).toBe("Full featured skill");
    expect(result.allowedTools).toBe("Read,Write,Bash");
    expect(result.model).toBe("opus");
    expect(result.effort).toBe("high");
    expect(result.context).toBe("some-context");
    expect(result.agent).toBe("worker-123");
    expect(result.disableModelInvocation).toBe(true);
    expect(result.userInvocable).toBe(true);
  });

  test("disable-model-invocation only true for literal 'true'", () => {
    const contentTrue = `---
name: disabled
description: Test
disable-model-invocation: true
---
Body`;

    const contentFalse = `---
name: enabled
description: Test
disable-model-invocation: false
---
Body`;

    expect(parseSkillContent(contentTrue).disableModelInvocation).toBe(true);
    expect(parseSkillContent(contentFalse).disableModelInvocation).toBeUndefined();
  });

  test("handles colons in frontmatter values", () => {
    const content = `---
name: colon-skill
description: A skill with: colons in description
---

Body.`;

    const result = parseSkillContent(content);
    expect(result.description).toBe("A skill with: colons in description");
  });

  test("strips YAML double-quoted scalar values", () => {
    const content = `---
name: quoted-skill
description: "Covers the \\"timeMin\\" trap: pass timeMin explicitly."
---

Body.`;

    const result = parseSkillContent(content);
    expect(result.description).toBe('Covers the "timeMin" trap: pass timeMin explicitly.');
  });
});

// ─── buildSkillContent round-trip ───────────────────────────────────────────

describe("buildSkillContent ↔ parseSkillContent", () => {
  test("YAML-unsafe descriptions render quoted and parse back verbatim", () => {
    const description =
      'Covers the "events from a year ago" trap: EVENTS_LIST has no default timeMin.';
    const rendered = buildSkillContent({ name: "round-trip", description }, "Body.");
    expect(rendered).toContain('description: "');
    expect(parseSkillContent(rendered).description).toBe(description);
  });

  test("plain-safe descriptions stay unquoted (seed-hash byte stability)", () => {
    const rendered = buildSkillContent(
      { name: "round-trip", description: "Simple description." },
      "Body.",
    );
    expect(rendered).toContain("description: Simple description.\n");
    expect(parseSkillContent(rendered).description).toBe("Simple description.");
  });

  // A plain scalar YAML resolves as a bool/null/number/timestamp would reach a
  // js-yaml-based harness reader as that type, not as the required string.
  test.each([
    "true",
    "yes",
    "null",
    "123",
    "2026-08-04",
  ])("description %p renders quoted (YAML would resolve it as a non-string)", (description) => {
    const rendered = buildSkillContent({ name: "round-trip", description }, "Body.");
    expect(rendered).toContain(`description: ${JSON.stringify(description)}\n`);
    expect(parseSkillContent(rendered).description).toBe(description);
  });
});

// ─── Invalid Inputs ─────────────────────────────────────────────────────────

describe("parseSkillContent — invalid inputs", () => {
  test("throws if no frontmatter delimiter", () => {
    expect(() => parseSkillContent("No frontmatter here")).toThrow("No frontmatter found");
  });

  test("throws if name is missing", () => {
    const content = `---
description: Missing name
---
Body`;
    expect(() => parseSkillContent(content)).toThrow('missing required field: "name"');
  });

  test("throws if description is missing", () => {
    const content = `---
name: no-desc
---
Body`;
    expect(() => parseSkillContent(content)).toThrow('missing required field: "description"');
  });
});
