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
});
