import type { EventTriggerMatch, TriggerConfig, Workflow } from "../types";
import { matchesFilter } from "./wait-filter";

type EventTrigger = Extract<TriggerConfig, { type: "event" }>;

const norm = (value: string): string => value.trim().toLowerCase();

function strings(...values: unknown[]): string[] {
  return values.flat().filter((value): value is string => typeof value === "string" && !!value);
}

/**
 * Payload values one match field compares against. On an event that names the
 * label or assignee it added (`label`, `assigned_to`), only that one counts, so
 * `issue.labeled` with `label: "bug"` starts on the delivery that added `bug`.
 */
type TextMatchField = Exclude<keyof EventTriggerMatch, "appId" | "model" | "changed" | "where">;

function candidates(field: TextMatchField, payload: Record<string, unknown>): string[] {
  switch (field) {
    case "repo":
      return strings(payload.repo);
    case "project":
      return strings(payload.project);
    case "status":
      return strings(payload.status);
    case "label":
      return "label" in payload ? strings(payload.label) : strings(payload.labels);
    case "assignee":
      return "assigned_to" in payload
        ? strings(payload.assigned_to, payload.assigned_to_account_id)
        : strings(payload.assignees, payload.assignee, payload.assignee_account_id);
  }
}

/**
 * True when one `event` trigger starts on this payload. A `github.*` trigger
 * also requires the payload `action` to equal the name's last segment: the bus
 * name `github.issue_comment.created` carries every comment action, which
 * `wait` nodes rely on. Row and task events compare `appId` and `model`
 * exactly, `changed` as any-of, and `where` as a wait filter over the payload.
 */
export async function eventTriggerMatches(
  trigger: EventTrigger,
  eventName: string,
  payload: unknown,
): Promise<boolean> {
  if (trigger.eventName !== eventName) return false;
  const record = payload && typeof payload === "object" ? (payload as Record<string, unknown>) : {};
  if (eventName.startsWith("github.") && record.action !== eventName.split(".").pop()) {
    return false;
  }
  const { appId, model, changed, where, ...text } = trigger.match ?? {};
  if (appId !== undefined && record.appId !== appId) return false;
  if (model !== undefined && record.model !== model) return false;
  if (changed !== undefined) {
    const got = Array.isArray(record.changed) ? record.changed : [];
    if (!changed.some((column) => got.includes(column))) return false;
  }
  for (const [field, expected] of Object.entries(text)) {
    if (typeof expected !== "string") continue;
    const want = norm(expected);
    const got = candidates(field as TextMatchField, record);
    if (!got.some((value) => norm(value) === want)) return false;
  }
  // Last: a string `where` runs a sandboxed predicate.
  return where === undefined || (await matchesFilter(record, where));
}

/** True when any of the workflow's `event` triggers for `eventName` starts on this payload. */
export async function workflowEventTriggerMatches(
  workflow: Workflow,
  eventName: string,
  payload: unknown,
): Promise<boolean> {
  for (const trigger of workflow.triggers ?? []) {
    if (trigger.type === "event" && (await eventTriggerMatches(trigger, eventName, payload))) {
      return true;
    }
  }
  return false;
}
