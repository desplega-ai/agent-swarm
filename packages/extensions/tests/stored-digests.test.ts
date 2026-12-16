import { expect, test } from "bun:test";
import {
  hashOf,
  legacyScheduleHash,
  legacyWorkflowHash,
  scheduleHash,
  scriptHash,
  skillHash,
  workflowHash,
} from "@desplega/extensions/hashes";
import {
  assetContentDigest,
  recoveryContentMatches,
  reviewRevisionOf,
  stableOperatorValues,
} from "@desplega/extensions/replacement-policy";
import type { ExtensionManifest, ExtensionVersion } from "@desplega/extensions/schemas";
import type {
  ScheduleSpec,
  ScriptSpec,
  SkillSpec,
  WorkflowContent,
} from "@desplega/extensions/specs";
import {
  bundleContentHash,
  type ExtensionCatalogLookup,
  verifyExtensionSnapshot,
} from "@desplega/extensions/store";

// Databases store these digests. The expected values come from the implementation at
// commit 63c530ad5f, before the package extraction. Do not regenerate them with this package.
// Locale order and code unit order differ for these keys and paths.
const mixedCase = { mode: "lite", Mode: "full", _scope: "team" };

const script: ScriptSpec = {
  source: "export default async () => 'ok';\n",
  description: "Daily report",
  intent: "Summarize the day",
  signatureJson: '{"args":{}}',
  argsJsonSchema: null,
  fsMode: "none",
};
const schedule: ScheduleSpec = {
  name: "daily-report",
  description: null,
  targetType: "script",
  workflowName: null,
  taskTemplate: null,
  taskType: null,
  tags: [],
  scriptName: "daily-report",
  requiredParams: [],
  requires: [],
  cronExpression: "0 9 * * *",
  intervalMs: null,
  timezone: "UTC",
  scriptArgs: mixedCase,
};
const workflow: WorkflowContent = {
  name: "daily-review",
  description: "Review",
  definition: { nodes: [{ id: "start", type: "agent-task", config: mixedCase }] },
  triggers: [],
  cooldown: undefined,
  input: null,
  triggerSchema: null,
  requiredParams: ["channel"],
  requires: ["slack"],
};
const skill: SkillSpec = {
  name: "daily-notes",
  description: "Notes",
  content: "# Notes\n",
  scope: "swarm",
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
  isComplex: true,
};
const manifest: ExtensionManifest = {
  version: "1.0.0",
  runtime: "api",
  name: "swarm-reports",
  description: "Reports",
  assets: {
    scripts: [
      { file: "scripts/daily.ts", name: "swarm-reports-daily", description: "Daily report" },
      { file: "scripts/Weekly.ts", name: "swarm-reports-weekly", description: "Weekly report" },
    ],
  },
};
const files = {
  "scripts/Weekly.ts": "export default async () => 'weekly';\n",
  "scripts/daily.ts": "export default async () => 'daily';\n",
};

const BUNDLE_DIGEST = "7c8de09970af203e5a42e9ae8c6a41b25664907faa9bfd0ae3321ef78a5ef190";
// Production wrote this bundle digest before the code unit format existed.
const LEGACY_BUNDLE_DIGEST = "6ac73202081e847fe829c6748660a42d8880e7adcc345afe42effc85510ad22f";

test("asset and bundle digests keep their stored formats", () => {
  expect({
    agentProfile: hashOf({ payload: { files: mixedCase, note: undefined }, description: "Worker" }),
    script: scriptHash(script),
    legacySchedule: legacyScheduleHash(schedule),
    schedule: scheduleHash(schedule),
    legacyWorkflow: legacyWorkflowHash(workflow),
    workflow: workflowHash(workflow),
    skill: skillHash(skill, [
      { path: "files/b.md", content: "b" },
      { path: "files/B.md", content: "B" },
    ]),
    bundle: bundleContentHash(manifest, files),
  }).toEqual({
    agentProfile: "310dac65a08045f5b4b98b02a1c7b14d9c2f95dc46ce4f8e519fc26b49397549",
    script: "13a7967c27ff12f77c5943cbd3f50942cbd942808a7f3db29500d7cfb83df0fe",
    legacySchedule: "87fec646b84a3f5bb22b82e870b74c159cbda3f5d1d39e86dd97ff77d1d86740",
    schedule: "80dec848b91774bf1fa8086a276dcb1fbf0f39b5bd8b31318e942659569f63d6",
    legacyWorkflow: "d6a3ef78e25077a3998a14b87d3af609f0223e79456392ac306f518943678012",
    workflow: "f3cfd17ae5b00826072d77b71cef554531dcebeae38f4febaf8e2549175b1f2e",
    skill: "a52d462df9b87f11b0424d3f9c87237fe2076763f4d2eaaf2fa81036a6fcbb14",
    bundle: BUNDLE_DIGEST,
  });
});

/** PostgreSQL `jsonb` returns object keys sorted by length, then by bytes. */
function jsonbText(value: unknown): string {
  return JSON.stringify(value, (_key, item) =>
    item && typeof item === "object" && !Array.isArray(item)
      ? Object.fromEntries(
          Object.entries(item).sort(([a], [b]) => a.length - b.length || (a < b ? -1 : 1)),
        )
      : item,
  );
}

function snapshot(
  manifestJson: string,
  contentHash: string,
  bundleFiles: Record<string, string> = files,
): ExtensionVersion {
  return {
    id: "version-1",
    extensionId: "ext-1",
    version: 1,
    manifestJson,
    filesJson: JSON.stringify(bundleFiles),
    contentHash,
    changedByAgentId: null,
    changedAt: "2026-01-01T00:00:00.000Z",
    changeReason: null,
  };
}

test("snapshot verification accepts only digests of a known serialization", () => {
  const original = JSON.stringify(manifest);
  const reordered = jsonbText(manifest);
  const builtin = { id: "ext-1", source: "builtin" as const, name: manifest.name };
  const catalog = { ...builtin, source: "catalog" as const };
  const lookup: ExtensionCatalogLookup = (name) =>
    name === manifest.name
      ? { manifestFile: "manifest.json", manifest, files, readme: null }
      : null;
  const edited = { ...files, "scripts/daily.ts": "export default async () => 'edited';\n" };

  expect({
    reorderedBundle: verifyExtensionSnapshot(snapshot(reordered, BUNDLE_DIGEST), builtin),
    otherInstallation: verifyExtensionSnapshot(snapshot(reordered, BUNDLE_DIGEST), {
      ...builtin,
      id: "ext-2",
    }),
    editedFile: verifyExtensionSnapshot(snapshot(reordered, BUNDLE_DIGEST, edited), builtin),
    legacyOriginalOrder: verifyExtensionSnapshot(snapshot(original, LEGACY_BUNDLE_DIGEST), catalog),
    legacyBuiltin: verifyExtensionSnapshot(snapshot(original, LEGACY_BUNDLE_DIGEST), builtin),
    legacyReorderedUnproven: verifyExtensionSnapshot(
      snapshot(reordered, LEGACY_BUNDLE_DIGEST),
      catalog,
    ),
    legacyReorderedCatalog: verifyExtensionSnapshot(
      snapshot(reordered, LEGACY_BUNDLE_DIGEST),
      catalog,
      lookup,
    ),
  }).toEqual({
    reorderedBundle: true,
    otherInstallation: false,
    editedFile: false,
    legacyOriginalOrder: true,
    legacyBuiltin: false,
    legacyReorderedUnproven: false,
    legacyReorderedCatalog: true,
  });
});

test("schedule reviews survive a timer tick and jsonb ordering but expire on a settings edit", () => {
  function fingerprints(params: Record<string, unknown>, nextRunAt: string) {
    const content = {
      package: { ...schedule },
      identity: { scheduleType: "recurring" },
      markers: {},
      operator: stableOperatorValues("schedule", { params, nextRunAt, enabled: true }),
    };
    return {
      review: reviewRevisionOf({
        extension: { id: "installation", name: "reports", version: 3, snapshotHash: "active" },
        asset: { id: "asset", kind: "schedule", name: schedule.name, trackingId: "link" },
        content,
      }),
      recovery: assetContentDigest(content),
    };
  }
  const first = fingerprints({ destination: "review", mode: "short" }, "2026-01-01T10:00:00Z");
  const tick = fingerprints({ mode: "short", destination: "review" }, "2026-01-02T10:00:00Z");
  const edit = fingerprints({ destination: "archive", mode: "short" }, "2026-01-02T10:00:00Z");
  expect(tick).toEqual(first);
  expect(edit.review).not.toBe(tick.review);
  expect(edit.recovery).not.toBe(tick.recovery);
});

test("an independent recovery schedule must be disabled and preserve the original target and settings", () => {
  const original = {
    identity: {},
    markers: {},
    package: { name: "nightly", workflowId: "workflow-1" },
    operator: { enabled: true, params: { count: 10 } },
  };
  function accepts(enabled: boolean, workflowId: string, count: number) {
    return recoveryContentMatches(
      "schedule",
      original,
      {
        ...original,
        package: { name: "backup", workflowId },
        operator: { enabled, params: { count } },
      },
      () => {
        throw new Error("Schedules have no skill frontmatter");
      },
    );
  }
  expect(accepts(false, "workflow-1", 10)).toBe(true);
  expect(accepts(true, "workflow-1", 10)).toBe(false);
  expect(accepts(false, "workflow-2", 10)).toBe(false);
  expect(accepts(false, "workflow-1", 9)).toBe(false);
});
