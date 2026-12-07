import { expect, test } from "bun:test";
import { modelPickValue, parseModelPick } from "./model-pick";

test("a group or profile pick round-trips through the select value, one at a time", () => {
  for (const pick of [
    { profile: "", modelGroup: "smart" },
    { profile: "codex:smol", modelGroup: "" },
    { profile: "", modelGroup: "" },
  ]) {
    expect(parseModelPick(modelPickValue(pick))).toEqual(pick);
  }
  expect(modelPickValue({ profile: "p", modelGroup: "g" })).toBe("group:g");
});
