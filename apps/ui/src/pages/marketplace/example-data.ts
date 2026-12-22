import type { ExtensionRegistryListing } from "@/api/types";

/**
 * The example graphs of the extension pages: an event, the extension, and its results. A registry
 * listing carries the same shape as `example`, where the package node has the type `extension`.
 */

export type EventKind = "slack" | "github" | "task" | "schedule" | "tool";

export type ResultKind =
  | "refused"
  | "modified"
  | "message"
  | "report"
  | "incident"
  | "comment"
  | "routed"
  | "item";

export type ResultTone = "blocked" | "allowed" | "done";

export type EdgeTone = "incoming" | ResultTone;

export interface ExampleMetric {
  label: string;
  tone?: "ok" | "error" | "neutral";
}

export interface EventNodeSpec {
  id: string;
  type: "event";
  eventKind: EventKind;
  header: string;
  meta?: string;
  body: string;
  /** Optional code snippet shown inside tool-call cards. */
  code?: string;
  taskState?: "new" | "completed" | "failed";
  origin?: "slack" | "github";
  /** Extra line revealed in the enlarged dialog. */
  detail?: string;
}

export interface PackageNodeSpec {
  id: string;
  type: "package";
  verb: string;
  /** Extra line revealed in the enlarged dialog. */
  detail?: string;
}

export interface ResultNodeSpec {
  id: string;
  type: "result";
  resultKind: ResultKind;
  badge: string;
  tag?: string;
  /** Echo of the stopped or modified subject so the change reads at a glance. */
  preview?: string;
  /** Highlighted addition or replacement made when an event is allowed through. */
  diff?: string;
  metrics?: ExampleMetric[];
  body: string;
  tone: ResultTone;
  /** Extra line revealed in the enlarged dialog. */
  detail?: string;
}

export type ExampleNodeSpec = EventNodeSpec | PackageNodeSpec | ResultNodeSpec;

export interface ExampleEdgeSpec {
  id: string;
  source: string;
  target: string;
  tone: EdgeTone;
  label?: string;
}

export interface ExampleGraphData {
  nodes: ExampleNodeSpec[];
  edges: ExampleEdgeSpec[];
}

/** A node of a listed example, version 1 (`ExtensionExampleV1Schema`). The server checked it. */
type ListedExampleNode =
  | EventNodeSpec
  | ResultNodeSpec
  | (Omit<PackageNodeSpec, "type"> & { type: "extension" });

const RESULT_TONES: Record<ResultKind, ResultTone> = {
  refused: "blocked",
  modified: "allowed",
  message: "done",
  report: "done",
  incident: "done",
  comment: "done",
  routed: "done",
  item: "done",
};

interface SimpleSceneSpec {
  eventKind: EventKind;
  eventHeader: string;
  eventMeta?: string;
  eventBody: string;
  eventCode?: string;
  taskState?: "new" | "completed" | "failed";
  eventOrigin?: "slack" | "github";
  eventDetail?: string;

  packageVerb: string;
  packageDetail?: string;

  resultKind: ResultKind;
  resultBadge: string;
  resultTag?: string;
  resultPreview?: string;
  resultDiff?: string;
  resultMetrics?: ExampleMetric[];
  resultBody: string;
  resultDetail?: string;
}

function simpleGraph(scene: SimpleSceneSpec): ExampleGraphData {
  const tone = RESULT_TONES[scene.resultKind];
  return {
    nodes: [
      {
        id: "event",
        type: "event",
        eventKind: scene.eventKind,
        header: scene.eventHeader,
        meta: scene.eventMeta,
        body: scene.eventBody,
        code: scene.eventCode,
        taskState: scene.taskState,
        origin: scene.eventOrigin,
        detail: scene.eventDetail,
      },
      {
        id: "pkg",
        type: "package",
        verb: scene.packageVerb,
        detail: scene.packageDetail,
      },
      {
        id: "result",
        type: "result",
        resultKind: scene.resultKind,
        badge: scene.resultBadge,
        tag: scene.resultTag,
        preview: scene.resultPreview,
        diff: scene.resultDiff,
        metrics: scene.resultMetrics,
        body: scene.resultBody,
        tone,
        detail: scene.resultDetail,
      },
    ],
    edges: [
      { id: "e-in", source: "event", target: "pkg", tone: "incoming" },
      { id: "e-out", source: "pkg", target: "result", tone },
    ],
  };
}

/** Multi-step and branching examples for complex extensions, grounded in their hooks and assets. */
const COMPLEX_GRAPHS: Record<string, ExampleGraphData> = {
  "task-digest": {
    nodes: [
      {
        id: "schedule",
        type: "event",
        eventKind: "schedule",
        header: "Every day",
        meta: "09:00",
        body: "Tasks of the last 24 hours",
        detail: "Schedule: task-digest-daily",
      },
      {
        id: "manual",
        type: "event",
        eventKind: "task",
        taskState: "new",
        header: "On demand",
        meta: "workflow",
        body: "Manual digest trigger",
        detail: "Workflow: task-digest-report",
      },
      {
        id: "pkg",
        type: "package",
        verb: "Collects",
        detail: "Script: task-digest-collect",
      },
      {
        id: "digest",
        type: "result",
        resultKind: "report",
        badge: "Daily digest",
        metrics: [
          { label: "42 completed", tone: "ok" },
          { label: "3 failed", tone: "error" },
        ],
        body: "Counts grouped by agent",
        tone: "done",
        detail: "Operation: get-tasks",
      },
      {
        id: "guide",
        type: "result",
        resultKind: "routed",
        badge: "Agent guide",
        tag: "skill",
        body: "Agents read and quote the digest",
        tone: "done",
        detail: "Skill: task-digest-guide",
      },
    ],
    edges: [
      { id: "e-sched", source: "schedule", target: "pkg", tone: "incoming" },
      { id: "e-manual", source: "manual", target: "pkg", tone: "incoming" },
      { id: "e-digest", source: "pkg", target: "digest", tone: "done" },
      { id: "e-guide", source: "pkg", target: "guide", tone: "done" },
    ],
  },
};

const SIMPLE_SCENES: Record<string, SimpleSceneSpec> = {
  "slack-reply-gate": {
    eventKind: "slack",
    eventHeader: "#thread",
    eventMeta: "@alex",
    eventBody: "\u201cthanks!\u201d",
    eventDetail: "Hook: pre.task.create",
    packageVerb: "Decides",
    packageDetail: "Uses system-one-decide before waking an agent",
    resultKind: "refused",
    resultBadge: "Dropped",
    resultPreview: "\u201cthanks!\u201d",
    resultBody: "This message needs no answer",
    resultDetail: "Saves tokens by skipping small talk",
  },
  "github-sender-allowlist": {
    eventKind: "github",
    eventHeader: "@unknown-user",
    eventMeta: "commented",
    eventBody: "Issue comment webhook",
    eventDetail: "Hook: pre.task.create",
    packageVerb: "Checks sender",
    packageDetail: "Matches author against repo allowlist",
    resultKind: "refused",
    resultBadge: "Blocked",
    resultPreview: "@unknown-user",
    resultBody: "Sender is not on the allowlist",
    resultDetail: "No task is created for unknown authors",
  },
  "sql-admin-only": {
    eventKind: "tool",
    eventHeader: "db-query",
    eventMeta: "non-admin",
    eventCode: "db-query(sql)",
    eventBody: "On a task that a non-admin created",
    eventDetail: "Hook: pre.tool.call",
    packageVerb: "Checks role",
    packageDetail: "Checks the role of the task creator before the call runs",
    resultKind: "refused",
    resultBadge: "Blocked",
    resultPreview: "db-query(sql)",
    resultBody: "SQL is for admins only",
    resultDetail: "Tool call stops before reaching the database",
  },
  "deploy-awareness": {
    eventKind: "task",
    taskState: "new",
    eventHeader: "New task",
    eventBody: "\u201cCheck why the checkout is slow\u201d",
    eventDetail: "Hook: pre.task.create",
    packageVerb: "Adds note",
    packageDetail: "Checks configured Dokploy compose state",
    resultKind: "modified",
    resultBadge: "Passed",
    resultPreview: "\u201cCheck why the checkout is slow\u201d",
    resultDiff: "+ prod deploy in progress",
    resultBody: "Task starts with deploy context",
    resultDetail: "Original task prompt stays intact",
  },
  "comms-adherence-gate": {
    eventKind: "slack",
    eventHeader: "Draft to Slack",
    eventMeta: "agent",
    eventBody: "\u201cDeployed. All good now!!\u201d",
    eventDetail: "Hook: pre.tool.call",
    packageVerb: "Checks tone",
    packageDetail: "Judges draft against requester comms rules",
    resultKind: "refused",
    resultBadge: "Blocked",
    resultPreview: "\u201cDeployed. All good now!!\u201d",
    resultBody: "Breaks the comms rules of the requester",
    resultDetail: "Runs in shadow mode first, then enforces",
  },
  "notify-on-complete": {
    eventKind: "task",
    taskState: "completed",
    eventHeader: "Task completed",
    eventBody: "\u201cFix the login redirect\u201d",
    eventDetail: "Hook: post.task.completed",
    packageVerb: "Posts",
    packageDetail: "Operation: slack-post",
    resultKind: "message",
    resultBadge: "#eng-updates",
    resultTag: "Slack",
    resultBody: "Posted a summary to #eng-updates",
    resultDetail: "Can also include failed tasks",
  },
  "require-ticket-ref": {
    eventKind: "task",
    taskState: "new",
    eventOrigin: "slack",
    eventHeader: "New task",
    eventMeta: "from Slack",
    eventBody: "\u201cRaise the API rate limit\u201d",
    eventDetail: "Hook: pre.task.create",
    packageVerb: "Checks ref",
    packageDetail: "Looks for a ticket key in the description",
    resultKind: "refused",
    resultBadge: "Blocked",
    resultPreview: "\u201cRaise the API rate limit\u201d",
    resultBody: "The description names no ticket",
    resultDetail: "Keeps every change linked to an issue",
  },
  "require-verification-note": {
    eventKind: "tool",
    eventHeader: "store-progress",
    eventMeta: "completed",
    eventCode: 'status: "completed", output: "Done"',
    eventBody: "The output has no verification marker",
    eventDetail: "Hook: pre.tool.call",
    packageVerb: "Checks note",
    packageDetail: 'Requires marker text (default "Verified:")',
    resultKind: "refused",
    resultBadge: "Blocked",
    resultPreview: "store-progress",
    resultBody: "Add a verification line first",
    resultDetail: "Agent states how it checked the work",
  },
  "slack-agent-router": {
    eventKind: "slack",
    eventHeader: "#support",
    eventMeta: "message",
    eventBody: "\u201cMy invoice is wrong\u201d",
    eventDetail: "Hook: pre.slack.route",
    packageVerb: "Routes",
    packageDetail: "Matches channel and keywords to an agent",
    resultKind: "routed",
    resultBadge: "Routed",
    resultTag: "billing agent",
    resultBody: "Handed to the billing agent",
    resultDetail: "Unmatched messages stay with the Lead",
  },
};

/** The example of a registry listing. Null for none, and for a format that is newer than this page. */
export function listedExample(
  example: ExtensionRegistryListing["example"],
): ExampleGraphData | null {
  if (example?.version !== 1) return null;
  const nodes = (example.nodes ?? []) as ListedExampleNode[];
  return {
    nodes: nodes.map((node) => (node.type === "extension" ? { ...node, type: "package" } : node)),
    edges: (example.edges ?? []) as ExampleEdgeSpec[],
  };
}

/** The example of an extension that ships with the server, or undefined when nobody wrote one. */
export function exampleGraphData(name: string): ExampleGraphData | undefined {
  // A custom extension can have any name, `constructor` included.
  if (Object.hasOwn(COMPLEX_GRAPHS, name)) return COMPLEX_GRAPHS[name];
  const scene = Object.hasOwn(SIMPLE_SCENES, name) ? SIMPLE_SCENES[name] : undefined;
  return scene ? simpleGraph(scene) : undefined;
}
