import { explicitModelErrorForAgent } from "../be/model-validation";
import type { RequestInfo } from "../tools/utils";
import { type CreateTaskOptions, CreateTaskOptionsSchema } from "../types";
import { scrubSecrets } from "../utils/secret-scrubber";
import { workflowEventBus } from "../workflows/event-bus";
import type {
  TaskBlockedEvent,
  TaskCreateEvent,
  TaskCreateModify,
  TaskCreateOrigin,
} from "./contract";
import { dispatchPre } from "./dispatcher";

const MODIFIABLE_OPTION_KEYS = [
  "agentId",
  "creatorAgentId",
  "source",
  "taskType",
  "tags",
  "priority",
  "dependsOn",
  "offeredTo",
  "vcsProvider",
  "vcsRepo",
  "vcsEventType",
  "vcsNumber",
  "vcsCommentId",
  "vcsAuthor",
  "vcsUrl",
  "vcsInstallationId",
  "vcsNodeId",
  "agentmailInboxId",
  "agentmailMessageId",
  "agentmailThreadId",
  "mentionMessageId",
  "mentionChannelId",
  "dir",
  "model",
  "modelTier",
  "effort",
  "outputSchema",
  "followUpConfig",
  "metadata",
  "bypassTrackerContextDedup",
] as const satisfies readonly Exclude<keyof TaskCreateModify, "description">[];

type AssertNever<T extends never> = T;
type _AllModifiableOptionKeysCovered = AssertNever<
  Exclude<keyof TaskCreateModify, "description" | (typeof MODIFIABLE_OPTION_KEYS)[number]>
>;

const MODIFIABLE_OPTION_KEY_SET = new Set<string>(MODIFIABLE_OPTION_KEYS);

type ApplyPreTaskCreateArgs = {
  description: string;
  options: CreateTaskOptions;
  origin: TaskCreateOrigin;
  requestInfo?: RequestInfo;
  /**
   * The verified agent behind a request without `requestInfo`, such as a REST call by an agent.
   * The run log records it as the initiating agent. Hooks do not see it.
   */
  initiatorAgentId?: string;
  slack?: TaskCreateEvent["slack"];
  /** The caller's escape hatch for an uncatalogued `model`; the harness check ignores it. */
  allowCustomModel?: boolean;
};

export type ApplyPreTaskCreateResult =
  | {
      kind: "blocked";
      reason: string;
      extension: { id: string; name: string };
    }
  | { kind: "proceed"; description: string; options: CreateTaskOptions };

function warnDroppedKey(extensionName: string, key: string): void {
  console.warn(
    scrubSecrets(
      `[extensions] pre.task.create ignored disallowed key "${key}" from extension "${extensionName}"`,
    ),
  );
}

function scrubFields<T extends object>(fields: T): T {
  return Object.fromEntries(
    Object.entries(fields)
      .filter(([, value]) => value !== undefined)
      .map(([key, value]) => [key, typeof value === "string" ? scrubSecrets(value) : value]),
  ) as T;
}

export async function applyPreTaskCreate(
  args: ApplyPreTaskCreateArgs,
): Promise<ApplyPreTaskCreateResult> {
  const creatingExtensionId = args.requestInfo?.extension?.extensionId;
  // Never the assignee or the stored creator: routing picks the one, and follow-ups inherit the other.
  const initiatorAgentId = args.requestInfo?.agentId || args.initiatorAgentId || undefined;
  const origin = args.requestInfo?.extension
    ? (`extension:${args.requestInfo.extension.name}` as const)
    : args.origin;

  const blocked = (
    reason: string,
    extension: TaskBlockedEvent["extension"],
  ): ApplyPreTaskCreateResult => {
    const { options, requestInfo } = args;
    const event: TaskBlockedEvent = {
      extension,
      reason: scrubSecrets(reason),
      origin,
      source: options.source,
      requester: scrubFields({
        userId: options.requestedByUserId,
        agentId: requestInfo?.agentId ?? options.creatorAgentId,
        slackUserId: options.slackUserId,
      }),
      context: scrubFields({
        contextKey: options.contextKey ?? requestInfo?.contextKey,
        scheduleId: options.scheduleId,
        workflowRunId: options.workflowRunId,
        workflowRunStepId: options.workflowRunStepId,
        parentTaskId: options.parentTaskId,
        vcsRepo: options.vcsRepo,
        vcsNumber: options.vcsNumber,
        slackChannelId: options.slackChannelId,
        slackThreadTs: options.slackThreadTs,
      }),
      description: scrubSecrets(args.description).slice(0, 500),
    };
    try {
      workflowEventBus.emit("task.create_blocked", {
        ...event,
        skipExtensionId: creatingExtensionId,
        initiatorAgentId,
      });
    } catch (error) {
      console.error(
        "[extensions] task.create_blocked event not emitted:",
        scrubSecrets(error instanceof Error ? error.message : String(error)),
      );
    }
    return { kind: "blocked", reason: event.reason, extension };
  };

  // The last extension that rewrote `model` or `agentId`. The final pair is re-checked
  // against the assignee's harness, because the caller validated the pre-hook pair only.
  let modelEditor: { id: string; name: string } | undefined;
  const result = await dispatchPre(
    "pre.task.create",
    {
      description: args.description,
      options: args.options,
      origin,
      requestInfo: args.requestInfo,
      ...(args.slack ? { slack: args.slack } : {}),
    },
    {
      skipExtensionId: creatingExtensionId,
      initiatorAgentId,
      transformModify: ({ data, currentPayload, extension }) => {
        const currentOptions = (currentPayload.options ?? {}) as CreateTaskOptions;
        const filtered: Record<string, unknown> = {};
        for (const [key, value] of Object.entries(data)) {
          if (key === "description") {
            if (typeof value !== "string" || value.trim().length === 0) {
              throw new Error("Extension task description must be a non-empty string");
            }
            filtered.description = value;
            continue;
          }
          if (
            !MODIFIABLE_OPTION_KEY_SET.has(key) ||
            (key === "dir" && currentOptions.parentTaskId)
          ) {
            warnDroppedKey(extension.name, key);
            continue;
          }
          filtered[key] = value;
        }

        const { description: _description, ...optionChanges } = filtered;
        CreateTaskOptionsSchema.parse({ ...currentOptions, ...optionChanges });
        if ("model" in optionChanges || "agentId" in optionChanges) {
          modelEditor = { id: extension.id, name: extension.name };
        }
        return filtered;
      },
    },
  );

  if (result.action === "block") {
    return blocked(result.reason, result.extension);
  }
  if (result.action === "continue") {
    return { kind: "proceed", description: args.description, options: args.options };
  }

  const { description, ...optionChanges } = result.data;
  const options = CreateTaskOptionsSchema.parse({ ...args.options, ...optionChanges });
  if (modelEditor) {
    const modelError = await explicitModelErrorForAgent({
      model: options.model,
      // An unchanged model already passed the caller's catalog check; only the harness
      // check is new for it.
      allowCustomModel: args.allowCustomModel || options.model === args.options.model,
      agentId: options.agentId,
    });
    if (modelError) {
      return blocked(
        `pre.task.create rewrite from extension "${modelEditor.name}" is invalid: ${modelError}`,
        modelEditor,
      );
    }
  }
  return {
    kind: "proceed",
    description: description ?? args.description,
    options,
  };
}
