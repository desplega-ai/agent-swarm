import { expect, test } from "bun:test";
import { OPERATOR_FIELDS } from "../../../../packages/extensions/src/operator-fields";
import { extensionActorId } from "../../../../packages/extensions/src/runtime-operations";
import {
  canEditField,
  changedEntries,
  EDITABLE_FIELDS,
  extensionCreatorId,
  refusalFor,
} from "./managed-assets";

const managed = { extensionId: "e1", extensionName: "digest", state: "managed" as const };

test("the editable fields of a managed asset are the server's operator fields", () => {
  // An agent profile has no edit form in the dashboard, so it is not a kind here.
  for (const kind of Object.keys(EDITABLE_FIELDS) as (keyof typeof EDITABLE_FIELDS)[]) {
    for (const field of OPERATOR_FIELDS[kind]) {
      if (field === "nextRunAt") continue;
      expect(canEditField(kind, managed, field)).toBe(true);
    }
  }
  // Package content stays locked. A detached asset is the user's.
  expect(canEditField("schedule", managed, "scriptArgs")).toBe(false);
  expect(canEditField("skill", managed, "content")).toBe(false);
  expect(canEditField("schedule", { ...managed, state: "replaced" }, "scriptArgs")).toBe(true);
});

test("the UI leaves no field editable that the server locks", () => {
  for (const key of Object.keys(EDITABLE_FIELDS) as (keyof typeof EDITABLE_FIELDS)[]) {
    const fields = OPERATOR_FIELDS[key].filter((field) => field !== "nextRunAt");
    expect([...EDITABLE_FIELDS[key]].sort()).toEqual([...fields].sort());
  }
  // Every other server kind has no operator field: nothing of it is editable anywhere.
  for (const [kind, fields] of Object.entries(OPERATOR_FIELDS)) {
    if (!(kind in EDITABLE_FIELDS)) expect(fields).toEqual([]);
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

test("a task creator names an extension only for the server's extension actor ID", () => {
  const actor = extensionActorId({ extensionId: "8f2c1d9e-ext", version: 3 });
  expect(extensionCreatorId(actor)).toBe("8f2c1d9e-ext");
  expect(extensionCreatorId("agent-1234")).toBeNull();
  expect(extensionCreatorId("ext:legacy")).toBeNull();
  expect(extensionCreatorId("extension:no-version")).toBeNull();
  expect(extensionCreatorId(undefined)).toBeNull();
});
