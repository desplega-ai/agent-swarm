import { describe, expect, test } from "bun:test";
import { parseAppDefinition } from "../apps/definition";

const definition = await Bun.file(
  new URL("./fixtures/kibo-blocks-definition.json.txt", import.meta.url),
).json();

describe("Kanban / Calendar / ContributionGraph blocks", () => {
  test("the example app with all three blocks passes page validation", async () => {
    const parsed = await parseAppDefinition(definition);
    if (!parsed.success) console.error(parsed.issues);
    expect(parsed.success).toBe(true);
  });
});
