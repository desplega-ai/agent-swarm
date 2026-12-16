import { workflowExecutionNodes } from "@desplega/extensions/workflow-nodes";
import { normalizeAssetKey } from "../../assets/key";
import {
  assertBuiltinScript,
  assertExtensionScript,
  builtinAssetIdentity,
  ExtensionIdentityError,
  extensionAssetIdentity,
} from "../../extensions/identity";
import type { ScheduledTask, Workflow } from "../../types";
import { scrubSecrets } from "../../utils/secret-scrubber";
import {
  assertForkAvailable,
  assertForkCreator,
  type ForkCaller,
  ForkDependencyError,
  refreshForkDependencies,
} from "../assets/fork-dependencies";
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

function definedChanges(
  changes: UpdateScheduledTaskData | Parameters<typeof updateWorkflow>[1],
): Record<string, unknown> {
  return Object.fromEntries(Object.entries(changes).filter(([, value]) => value !== undefined));
}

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
  transportAgentId?: string,
): Promise<UpdateScheduledTaskData> {
  const caller = await requireForkCreator("schedule", current, changes, transportAgentId);
  const effective = normalizeScheduleUserChanges(current, {
    ...changes,
    ...(caller ? { updatedByAgentId: caller.agentId ?? null } : {}),
  });
  const normalized = normalizedChanges("schedule", effective);
  const stored = Object.fromEntries(
    Object.keys(normalized).map((field) => [field, current[field as keyof ScheduledTask] ?? null]),
  );
  const owner = await checkManagedWrite(
    "schedule",
    current.id,
    changedAssetFields(stored, normalized),
  );
  const fork = await requireRefresh("schedule", {
    ...current,
    ...definedChanges(effective),
    ...normalized,
  } as ScheduledTask);
  if (((owner && !current.enabled) || fork) && changes.enabled === true) {
    const schedule = { ...current, ...definedChanges(effective), ...normalized } as ScheduledTask;
    await requireSetup({ ...schedule, kind: "schedule" });
    await assertScheduleAvailable(schedule, transportAgentId);
  }
  return effective;
}

export async function checkWorkflowUserWrite(
  current: Workflow,
  changes: Parameters<typeof updateWorkflow>[1],
  transportAgentId?: string,
): Promise<ForkCaller | null> {
  const caller = await requireForkCreator("workflow", current, changes, transportAgentId);
  const normalized = normalizedChanges("workflow", changes);
  const stored = Object.fromEntries(
    Object.keys(normalized).map((field) => [field, current[field as keyof Workflow] ?? null]),
  );
  const owner = await checkManagedWrite(
    "workflow",
    current.id,
    changedAssetFields(stored, normalized),
  );
  const fork = await requireRefresh("workflow", {
    ...current,
    ...definedChanges(changes),
    ...normalized,
    ...(caller ? { updatedByAgentId: caller.agentId ?? null } : {}),
  } as Workflow);
  if (((owner && !current.enabled) || fork) && changes.enabled === true) {
    const workflow = {
      ...current,
      ...definedChanges(changes),
      ...normalized,
      ...(caller ? { updatedByAgentId: caller.agentId ?? null } : {}),
    } as Workflow;
    await requireSetup({ ...workflow, kind: "workflow" });
    await assertWorkflowAvailable(workflow, transportAgentId);
  }
  return caller;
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
export async function assertScheduleAvailable(
  schedule: ScheduledTask,
  callerAgentId?: string,
): Promise<void> {
  await requireFork("schedule", schedule);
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
    await assertWorkflowAvailable(workflow, schedule.createdByAgentId ?? callerAgentId);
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
  const fork = await requireFork("workflow", workflow);
  const identity = await automationIdentity("workflow", workflow.id);
  const builtin = identity ? await builtinAssetIdentity("workflow", workflow.id) : null;
  if (managedOnly && !identity && !fork) return;
  const rendered = renderAutomationTokens(workflow, workflow.params ?? {});
  for (const node of rendered.definition.nodes.flatMap(workflowExecutionNodes)) {
    if (node.type === "swarm-script" && staticReference(node.config.scriptName)) {
      const name = node.config.scriptName;
      const scope = node.config.scope;
      const agentId = fork ? fork.agentId : (workflow.createdByAgentId ?? callerAgentId);
      const agentScript =
        scope !== "global" && agentId && (!identity || builtin)
          ? await getScript({ name, scope: "agent", scopeId: agentId })
          : null;
      const script =
        agentScript ?? (scope === "agent" ? null : await getScript({ name, scope: "global" }));
      if (!script) throw new AutomationWriteError(`Script not found: ${name}`);
      if (builtin) {
        try {
          await assertBuiltinScript(builtin, workflow, script, agentId ?? undefined);
        } catch (error) {
          if (error instanceof ExtensionIdentityError)
            throw new AutomationWriteError(error.message);
          throw error;
        }
      } else if (identity) await assertExtensionScript(identity, script);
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

async function requireFork(kind: "schedule" | "workflow", asset: ScheduledTask | Workflow) {
  try {
    return await assertForkAvailable(kind, asset.id, asset);
  } catch (error) {
    if (error instanceof ForkDependencyError)
      throw new AutomationWriteError(error.message, error.status);
    throw error;
  }
}

async function requireRefresh(kind: "schedule" | "workflow", asset: ScheduledTask | Workflow) {
  try {
    return await refreshForkDependencies(kind, asset);
  } catch (error) {
    if (error instanceof ForkDependencyError)
      throw new AutomationWriteError(error.message, error.status);
    throw error;
  }
}

async function requireForkCreator(
  kind: "schedule" | "workflow",
  current: ScheduledTask | Workflow,
  changes: UpdateScheduledTaskData | Parameters<typeof updateWorkflow>[1],
  transportAgentId?: string,
) {
  try {
    const disableOnly =
      changes.enabled === false &&
      Object.entries(definedChanges(changes)).every(([field, value]) => {
        // Both transports clear the calculated deadline on a recurring schedule pause.
        if (field === "nextRunAt" && "scheduleType" in current)
          return current.scheduleType !== "one_time" && value === null;
        return field === "enabled" || AUDIT_FIELDS.has(field);
      });
    return await assertForkCreator(
      kind,
      current.id,
      transportAgentId,
      disableOnly ? "disable" : "manage",
    );
  } catch (error) {
    if (error instanceof ForkDependencyError)
      throw new AutomationWriteError(error.message, error.status);
    throw error;
  }
}
