import { normalizeAssetKey } from "../../assets/key";
import {
  assertExtensionScript,
  ExtensionIdentityError,
  extensionAssetIdentity,
} from "../../extensions/identity";
import type { ScheduledTask, Workflow } from "../../types";
import { scrubSecrets } from "../../utils/secret-scrubber";
import { workflowExecutionNodes } from "../../workflows/extension-nodes";
import {
  type AutomationPreflightInput,
  getAutomationSetupStates,
  preflightAutomation,
  renderAutomationTokens,
} from "../automation-preflight";
import { serializeNextRunAt } from "../date-utils";
import { getWorkflow, type UpdateScheduledTaskData, type updateWorkflow } from "../db";
import { getScript } from "../scripts/db";
import { changedAssetFields, checkManagedWrite } from "./managed-lock";

/** A user must repair the automation before enabling or executing it. */
export class AutomationWriteError extends Error {
  constructor(
    message: string,
    public readonly status = 400,
  ) {
    super(message);
    this.name = "AutomationWriteError";
  }
}

const AUDIT_FIELDS = new Set(["updatedBy", "updatedByAgentId", "lastUpdatedAt"]);

/** Full dashboard forms represent absent optional text with an empty string. */
export function normalizeScheduleUserChanges<T extends object>(
  current: ScheduledTask,
  changes: T,
): T {
  const normalized = { ...changes };
  for (const field of ["taskTemplate", "taskType", "description"] as const) {
    if (current[field] == null && Reflect.get(normalized, field) === "") {
      Reflect.deleteProperty(normalized, field);
    }
  }
  return normalized;
}

/** Compare the values that the database stores, including nullable read projections. */
function normalizedChanges(
  kind: "schedule" | "workflow",
  changes: UpdateScheduledTaskData | Parameters<typeof updateWorkflow>[1],
) {
  return Object.fromEntries(
    Object.entries(changes)
      .filter(([field, value]) => value !== undefined && !AUDIT_FIELDS.has(field))
      .map(([field, value]) => {
        if (field === "key") value = normalizeAssetKey(value as string);
        if (kind === "schedule") {
          if ((field === "description" || field === "taskTemplate") && typeof value === "string") {
            value = scrubSecrets(value);
          }
          if (field === "nextRunAt") value = serializeNextRunAt(value as string | null);
        }
        return [field, value];
      }),
  );
}

async function requireSetup(input: AutomationPreflightInput) {
  const result = preflightAutomation(input, await getAutomationSetupStates());
  if (result.state === "needs_setup")
    throw new AutomationWriteError(result.failureReason ?? "This automation needs setup");
}

export async function checkScheduleUserWrite(
  current: ScheduledTask,
  changes: UpdateScheduledTaskData,
): Promise<UpdateScheduledTaskData> {
  const effective = normalizeScheduleUserChanges(current, changes);
  const normalized = normalizedChanges("schedule", effective);
  const stored = Object.fromEntries(
    Object.keys(normalized).map((field) => [field, current[field as keyof ScheduledTask] ?? null]),
  );
  const owner = await checkManagedWrite(
    "schedule",
    current.id,
    changedAssetFields(stored, normalized),
  );
  if (owner && !current.enabled && changes.enabled === true) {
    const schedule = { ...current, ...normalized } as ScheduledTask;
    await requireSetup({ ...schedule, kind: "schedule" });
    await assertScheduleAvailable(schedule);
  }
  return effective;
}

export async function checkWorkflowUserWrite(
  current: Workflow,
  changes: Parameters<typeof updateWorkflow>[1],
): Promise<void> {
  const normalized = normalizedChanges("workflow", changes);
  const stored = Object.fromEntries(
    Object.keys(normalized).map((field) => [field, current[field as keyof Workflow] ?? null]),
  );
  const owner = await checkManagedWrite(
    "workflow",
    current.id,
    changedAssetFields(stored, normalized),
  );
  if (owner && !current.enabled && changes.enabled === true) {
    const workflow = { ...current, ...normalized } as Workflow;
    await requireSetup({ ...workflow, kind: "workflow" });
    await assertWorkflowAvailable(workflow);
  }
}

async function automationIdentity(kind: "schedule" | "workflow", id: string) {
  try {
    return await extensionAssetIdentity(kind, id);
  } catch (error) {
    if (error instanceof ExtensionIdentityError) throw new AutomationWriteError(error.message);
    throw error;
  }
}

function staticReference(value: unknown): value is string {
  return typeof value === "string" && !value.includes("{{");
}

/** Call inside the mutation transaction. Runtime dispatch also rechecks its pinned identity. */
export async function assertScheduleAvailable(schedule: ScheduledTask): Promise<void> {
  const identity = await automationIdentity("schedule", schedule.id);
  const rendered = renderAutomationTokens(schedule, schedule.params ?? {});
  if (rendered.targetType === "script" && rendered.scriptName) {
    const script = await getScript({ name: rendered.scriptName, scope: "global" });
    if (!script) throw new AutomationWriteError(`Script not found: ${rendered.scriptName}`);
    if (identity) await assertExtensionScript(identity, script);
  }
  if (rendered.targetType === "workflow" && rendered.workflowId) {
    const workflow = await getWorkflow(rendered.workflowId);
    if (!workflow) throw new AutomationWriteError(`Workflow not found: ${rendered.workflowId}`);
    if (!workflow.enabled) throw new AutomationWriteError(`Workflow is disabled: ${workflow.name}`);
    await assertWorkflowAvailable(workflow);
  }
}

/** Check static dependencies. Runtime tokens retain their executor validation at execution. */
export async function assertWorkflowAvailable(
  workflow: Workflow,
  callerAgentId?: string,
  visited = new Set<string>(),
  managedOnly = false,
): Promise<void> {
  if (visited.has(workflow.id)) return;
  visited.add(workflow.id);
  const identity = await automationIdentity("workflow", workflow.id);
  if (managedOnly && !identity) return;
  const rendered = renderAutomationTokens(workflow, workflow.params ?? {});
  for (const node of rendered.definition.nodes.flatMap(workflowExecutionNodes)) {
    if (node.type === "swarm-script" && staticReference(node.config.scriptName)) {
      const name = node.config.scriptName;
      const scope = node.config.scope;
      const agentId = workflow.createdByAgentId ?? callerAgentId;
      const agentScript =
        scope !== "global" && agentId && !identity
          ? await getScript({ name, scope: "agent", scopeId: agentId })
          : null;
      const script =
        agentScript ?? (scope === "agent" ? null : await getScript({ name, scope: "global" }));
      if (!script) throw new AutomationWriteError(`Script not found: ${name}`);
      if (identity) await assertExtensionScript(identity, script);
    }
    if (node.type === "sub-workflow" && staticReference(node.config.workflowId)) {
      const child = await getWorkflow(node.config.workflowId);
      if (!child) throw new AutomationWriteError(`Workflow not found: ${node.config.workflowId}`);
      if (!child.enabled) throw new AutomationWriteError(`Workflow is disabled: ${child.name}`);
      if (identity) {
        const owner = await automationIdentity("workflow", child.id);
        if (owner?.extensionId !== identity.extensionId || owner.version !== identity.version)
          throw new AutomationWriteError(
            "A child workflow must belong to the same active installation",
          );
      }
      await assertWorkflowAvailable(child, callerAgentId, visited);
    }
  }
}
