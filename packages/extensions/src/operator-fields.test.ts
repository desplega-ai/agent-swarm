import { describe, expect, test } from "bun:test";
import { hashOf, scheduleHash, scriptHash, skillHash, workflowHash } from "./hashes";
import {
  changedFields,
  mergeSettings,
  OPERATOR_FIELDS,
  PACKAGE_FIELDS,
  packageContent,
  sameSettings,
  settingFields,
} from "./operator-fields";
import type { ExtensionAssetKind, ScheduleSpec, ScriptSpec, SkillSpec } from "./specs";

const KINDS: ExtensionAssetKind[] = [
  "script",
  "schedule",
  "workflow",
  "skill",
  "agent-profile",
  "app",
  "page",
];

const schedule: ScheduleSpec = {
  name: "digest-daily",
  description: "Daily digest",
  targetType: "script",
  workflowId: null,
  taskTemplate: null,
  scriptName: "digest-collect",
  cronExpression: "0 9 * * *",
  intervalMs: null,
  timezone: "UTC",
  scriptArgs: { hours: 24 },
};

const workflow = {
  name: "digest-report",
  description: "Collect on demand",
  definition: { nodes: [{ id: "collect", type: "swarm-script", config: { scope: "global" } }] },
  triggers: [] as unknown[],
  cooldown: null as unknown,
  input: { channel: "C1" } as unknown,
  triggerSchema: null as unknown,
};

describe("operator fields", () => {
  test("no field is both package content and an operator setting", () => {
    for (const kind of KINDS) {
      const operator = new Set<string>(OPERATOR_FIELDS[kind]);
      for (const field of PACKAGE_FIELDS[kind]) expect(operator.has(field)).toBe(false);
    }
  });

  test("packageContent selects the package fields and nothing else", () => {
    expect(packageContent("schedule", schedule)).toEqual({
      name: "digest-daily",
      description: "Daily digest",
      targetType: "script",
      workflowId: null,
      taskTemplate: null,
      scriptName: "digest-collect",
      scriptArgs: { hours: 24 },
    });
    expect(packageContent("workflow", workflow)).toEqual({
      name: "digest-report",
      definition: workflow.definition,
      triggerSchema: null,
    });
  });

  test("changedFields lists only the fields that differ", () => {
    const fields = PACKAGE_FIELDS.schedule;
    const before = packageContent("schedule", schedule);
    expect(changedFields(fields, before, { ...before })).toEqual([]);
    expect(
      changedFields(fields, before, {
        ...before,
        description: "Edited",
        scriptArgs: { hours: 24 },
        workflowId: undefined,
      }),
    ).toEqual(["description"]);
    expect(changedFields(fields, before, { ...before, scriptArgs: { hours: 1 } })).toEqual([
      "scriptArgs",
    ]);
  });

  test("the script and skill hashes already cover exactly their package fields", () => {
    const script: ScriptSpec = {
      source: "export default async () => 1;\n",
      description: "d",
      intent: "i",
      signatureJson: "{}",
      argsJsonSchema: null,
      fsMode: "none",
    };
    expect(scriptHash(script)).toBe(hashOf(packageContent("script", script)));
    const skill: SkillSpec = {
      name: "digest-guide",
      description: "d",
      content: "# c\n",
      scope: "global",
      systemDefault: false,
      allowedTools: null,
      model: null,
      effort: null,
      context: null,
      agent: null,
      disableModelInvocation: false,
      userInvocable: true,
      sourceUrl: null,
      sourceRepo: null,
      sourcePath: null,
      sourceBranch: "main",
      sourceHash: null,
      isComplex: false,
    };
    expect(skillHash(skill, [])).toBe(
      hashOf(packageContent("skill", { ...skill, files: [] as unknown[] })),
    );
  });
});

describe("settings merge", () => {
  const timing = { cronExpression: "0 9 * * *", intervalMs: null, timezone: "UTC" };
  const scheduleBase = { ...timing, priority: 50, targetAgentId: null, params: {}, key: "k" };

  test("lifecycle state is not a setting", () => {
    expect(settingFields("schedule")).not.toContain("enabled");
    expect(settingFields("schedule")).not.toContain("nextRunAt");
    expect(settingFields("skill")).toEqual([]);
    expect(
      sameSettings(
        "schedule",
        { ...scheduleBase, enabled: true },
        { ...scheduleBase, nextRunAt: "x" },
      ),
    ).toBe(true);
    expect(sameSettings("schedule", scheduleBase, { ...scheduleBase, targetAgentId: "a" })).toBe(
      false,
    );
  });

  test("an untouched setting takes the new value, a changed one keeps the operator's", () => {
    const next = { ...scheduleBase, cronExpression: "0 7 * * *", priority: 60 };
    expect(mergeSettings("schedule", scheduleBase, scheduleBase, next)).toEqual({
      cronExpression: "0 7 * * *",
      priority: 60,
    });
    const live = { ...scheduleBase, priority: 90 };
    expect(mergeSettings("schedule", scheduleBase, live, next)).toEqual({
      cronExpression: "0 7 * * *",
    });
    expect(mergeSettings("schedule", scheduleBase, scheduleBase, scheduleBase)).toEqual({});
  });

  test("the schedule timing merges as one setting", () => {
    // The operator moved the cron: a new package timezone would move its hour, so it stays.
    const live = { ...scheduleBase, cronExpression: "30 6 * * *" };
    const next = { ...scheduleBase, timezone: "Europe/Madrid", cronExpression: "0 8 * * *" };
    expect(mergeSettings("schedule", scheduleBase, live, next)).toEqual({});
    // Untouched timing takes all three new values, interval included.
    const interval = { ...scheduleBase, cronExpression: null, intervalMs: 60_000 };
    expect(mergeSettings("schedule", scheduleBase, scheduleBase, interval)).toEqual({
      cronExpression: null,
      intervalMs: 60_000,
    });
  });

  test("the workflow input merges per key", () => {
    const base = { description: "d", input: { a: "1", b: "2", c: "3", gone: "x" } };
    // The operator changed b and removed c.
    const live = { description: "d", input: { a: "1", b: "mine", gone: "x" } };
    // The new version changes a and c, adds d and drops gone.
    const next = { description: "d2", input: { a: "10", b: "20", c: "30", d: "40" } };
    expect(mergeSettings("workflow", base, live, next)).toEqual({
      description: "d2",
      input: { a: "10", b: "mine", d: "40" },
    });
  });

  test("an empty input map stays an empty map, not null", () => {
    const empty = { description: "d", input: {} };
    // Both versions ship {}: nothing changes, so uninstall still sees a pristine workflow.
    expect(mergeSettings("workflow", empty, empty, empty)).toEqual({});
    // A new version that declares {} keeps the map when the operator emptied it.
    expect(
      mergeSettings("workflow", { description: "d", input: { a: "1" } }, empty, empty),
    ).toEqual({});
    // A new version that drops input removes an untouched empty map.
    expect(mergeSettings("workflow", empty, empty, { description: "d", input: null })).toEqual({
      input: null,
    });
    // An operator who cleared the input keeps it cleared: uninstall must still see the change.
    const cleared = { description: "d", input: null };
    expect(mergeSettings("workflow", empty, cleared, empty)).toEqual({});
  });
});

describe("package-content hashes", () => {
  test("an operator change keeps the schedule hash, a package change alters it", () => {
    const base = scheduleHash(schedule);
    expect(
      scheduleHash({ ...schedule, cronExpression: "30 7 * * *", timezone: "Europe/Madrid" }),
    ).toBe(base);
    expect(scheduleHash({ ...schedule, cronExpression: null, intervalMs: 60_000 })).toBe(base);
    expect(scheduleHash({ ...schedule, scriptArgs: { hours: 48 } })).not.toBe(base);
    expect(scheduleHash({ ...schedule, description: "Other" })).not.toBe(base);
    expect(scheduleHash({ ...schedule, targetType: "agent-task" })).not.toBe(base);
  });

  test("an operator change keeps the workflow hash, a package change alters it", () => {
    const base = workflowHash(workflow);
    const operatorEdit = {
      ...workflow,
      description: "Mine",
      cooldown: { hours: 2 },
      input: { channel: "C2" },
      triggers: [{ type: "webhook" }],
    };
    expect(workflowHash(operatorEdit)).toBe(base);
    expect(workflowHash({ ...workflow, definition: { nodes: [] } })).not.toBe(base);
    expect(workflowHash({ ...workflow, triggerSchema: { type: "object" } })).not.toBe(base);
  });

  test("the package hash never equals the older full-spec hash of the same content", () => {
    expect(scheduleHash(schedule)).not.toBe(hashOf(schedule));
    expect(workflowHash(workflow)).not.toBe(hashOf(workflow));
  });

  test("package-content digests are stable (stored rows depend on them)", () => {
    expect({ schedule: scheduleHash(schedule), workflow: workflowHash(workflow) }).toEqual({
      schedule: "515a68d8474f32417ca1649fa2165122aa2f0b021a01a3fec8a3a970d9adb2c6",
      workflow: "db999f1262d476c4fb02f3990850826fead25694fe6d3d50fa316f7b491ad630",
    });
  });
});
