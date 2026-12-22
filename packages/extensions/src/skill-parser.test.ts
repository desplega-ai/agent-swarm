import { describe, expect, test } from "bun:test";
import { parseSkillContent } from "./skill-parser";

describe("parseSkillContent", () => {
  test("folded descriptions, quoted values and boolean flags", () => {
    expect(
      parseSkillContent(
        "---\nname: demo-folded\ndescription: >-\n  Folded\n  description\nallowed-tools: bash\ndisable-model-invocation: true\nuser-invocable: false\n---\n# Guide\n",
      ),
    ).toEqual({
      name: "demo-folded",
      description: "Folded description",
      allowedTools: "bash",
      model: undefined,
      effort: undefined,
      context: undefined,
      agent: undefined,
      disableModelInvocation: true,
      userInvocable: false,
      body: "# Guide",
    });

    expect(
      parseSkillContent(
        '---\nname: demo-quoted\ndescription: "Quoted \\"value\\" here"\n---\nBody\n',
      ),
    ).toMatchObject({ name: "demo-quoted", description: 'Quoted "value" here', body: "Body" });

    // A quoted value that is not valid JSON keeps its raw text, quotes included.
    expect(
      parseSkillContent('---\nname: demo-malformed\ndescription: "bad\\escape"\n---\nBody\n'),
    ).toMatchObject({ name: "demo-malformed", description: '"bad\\escape"', body: "Body" });
  });

  test("a missing name fails with the field name", () => {
    expect(() => parseSkillContent("---\ndescription: No name\n---\nBody\n")).toThrow(
      'Skill frontmatter is missing required field: "name"',
    );
  });

  test("ignores --- unless it is alone on its own delimiter line", () => {
    expect(
      parseSkillContent("---\nname: foo---bar\ndescription: Compare A --- B\n---\nBody\n"),
    ).toMatchObject({ name: "foo---bar", description: "Compare A --- B", body: "Body" });

    expect(
      parseSkillContent('---\nname: quoted\ndescription: "Compare A --- B"\n---\nBody\n'),
    ).toMatchObject({ name: "quoted", description: "Compare A --- B", body: "Body" });

    expect(
      parseSkillContent("---\nname: block\ndescription: |\n  Line 1\n  ---\n  Line 2\n---\nBody\n"),
    ).toMatchObject({ name: "block", description: "Line 1\n---\nLine 2\n", body: "Body" });

    expect(
      parseSkillContent("---\nname: body-hr\ndescription: ok\n---\nPart 1\n---\nPart 2\n"),
    ).toMatchObject({ name: "body-hr", description: "ok", body: "Part 1\n---\nPart 2" });

    expect(() => parseSkillContent("---\nname: bad-close\ndescription: ok\n----\nBody\n")).toThrow(
      "unterminated frontmatter",
    );

    expect(() => parseSkillContent("---bad-open\nname: s\ndescription: ok\n---\nBody\n")).toThrow(
      "No frontmatter found",
    );
  });
});
