import { expect, test } from "bun:test";
import { OPERATOR_FIELDS } from "../../../../packages/extensions/src/operator-fields";
import { canEditField, changedEntries, EDITABLE_FIELDS, refusalFor } from "./managed-assets";

const managed = { extensionId: "e1", extensionName: "digest", state: "managed" as const };

test("the editable fields of a managed asset are the server's operator fields", () => {
  for (const [kind, fields] of Object.entries(OPERATOR_FIELDS)) {
    for (const field of fields) {
      if (field === "nextRunAt") continue;
      expect(canEditField(kind as keyof typeof OPERATOR_FIELDS, managed, field)).toBe(true);
    }
  }
  // Package content stays locked. A detached asset is the user's.
  expect(canEditField("schedule", managed, "scriptArgs")).toBe(false);
  expect(canEditField("skill", managed, "content")).toBe(false);
  expect(canEditField("schedule", { ...managed, state: "replaced" }, "scriptArgs")).toBe(true);
});

test("the UI leaves no field editable that the server locks", () => {
  // The server also leaves the schedule tags editable (LOCK_ONLY_FIELDS).
  const extras: Partial<Record<keyof typeof OPERATOR_FIELDS, string[]>> = { schedule: ["tags"] };
  for (const [kind, fields] of Object.entries(OPERATOR_FIELDS)) {
    const key = kind as keyof typeof OPERATOR_FIELDS;
    const expected = [...fields.filter((field) => field !== "nextRunAt"), ...(extras[key] ?? [])];
    expect([...EDITABLE_FIELDS[key]].sort()).toEqual(expected.sort());
  }
});

test("changedEntries keeps only changed fields, and a changed pair travels whole", () => {
  const initial = {
    name: "a",
    cronExpression: "0 1 * * *",
    intervalMs: null,
    params: { b: 1, a: 2 },
  };
  expect(changedEntries(initial, { ...initial, params: { a: 2, b: 1 } })).toEqual({});
  expect(
    changedEntries(initial, { ...initial, cronExpression: "0 2 * * *" }, [
      ["cronExpression", "intervalMs"],
    ]),
  ).toEqual({ cronExpression: "0 2 * * *", intervalMs: null });
});

test("refusalFor keeps only a refusal of this asset that no detach has outdated", () => {
  const refusal = { kind: "skill" as const, assetId: "a", extensionId: "e1" };
  expect(refusalFor(refusal, "skill", "a", managed)).toBe(refusal);
  // The page loaded before the extension took the asset: the refusal still names the owner.
  expect(refusalFor(refusal, "skill", "a", null)).toBe(refusal);
  // The page stays mounted when the user opens skill b: a's refusal does not follow.
  expect(refusalFor(refusal, "skill", "b", null)).toBeNull();
  expect(refusalFor(refusal, "workflow", "a", managed)).toBeNull();
  // A refreshed detach wins over the old refusal.
  expect(refusalFor(refusal, "skill", "a", { ...managed, state: "replaced" })).toBeNull();
  expect(refusalFor(null, "skill", "a", managed)).toBeNull();
});
