import { expect, test } from "bun:test";
import { modelPickPatch, modelPickValue, NO_MODEL_PICK, parseModelPick } from "./model-pick";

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

test("a schedule edit sends only the pick fields that changed, with a clear as null", () => {
  const group = { profile: "", modelGroup: "codex-pair" };
  // Unchanged (a rename): nothing sent, so a group that lost its member still saves.
  expect(modelPickPatch(group, group)).toEqual({});
  expect(modelPickPatch(group, NO_MODEL_PICK)).toEqual({ modelGroup: null });
  expect(modelPickPatch(group, { profile: "codex-smol", modelGroup: "" })).toEqual({
    profile: "codex-smol",
    modelGroup: null,
  });
  expect(modelPickPatch(NO_MODEL_PICK, group)).toEqual({ modelGroup: "codex-pair" });
});
