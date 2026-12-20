import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod";
import { getAllTasks } from "@/be/db";
import { ownerCtx, type ToolCtx } from "@/tools/task-tool-ctx";
import {
  createToolRegistrar,
  type SwarmToolResult,
  swarmToolOutputSchema,
  toolOk,
} from "@/tools/utils";
import type { AgentTask, AgentTaskSummary } from "@/types";
import { AgentTaskStatusSchema, AssetKeySchema, TaskStatusKindSchema } from "@/types";

const TaskSummarySchema = z.looseObject({
  id: z.string().optional(),
  key: z.string().optional(),
  agentId: z.string().nullable().optional(),
  // Slim rows (default) carry `taskPreview` (~300 chars); `includeFull` rows
  // carry the full `task` text. Exactly one is present.
  task: z.string().optional(),
  taskPreview: z.string().optional(),
  status: AgentTaskStatusSchema.optional(),
  // Plain string, not the enum: a kind added later must not fail validation.
  statusKind: z.string().optional(),
  taskType: z.string().optional(),
  tags: z.array(z.string()).optional(),
  priority: z.number().optional(),
  dependsOn: z.array(z.string()).optional(),
  offeredTo: z.string().optional(),
  createdAt: z.string().optional(),
  lastUpdatedAt: z.string().optional(),
  finishedAt: z.string().optional(),
  progress: z.string().optional(),
});

export const getTasksInputSchema = z.object({
  status: AgentTaskStatusSchema.optional().describe(
    "Filter by task status (unassigned, offered, pending, in_progress, completed, failed).",
  ),
  statusKind: TaskStatusKindSchema.optional().describe(
    // Static text: scripts/generate-mcp-docs.ts resolves only literal interpolations.
    "Filter by why the task ended. Pair with status, e.g. status 'failed' + statusKind 'error' (crash, rate limit, exit code) vs 'agent' (the agent chose to fail).",
  ),
  mineOnly: z.boolean().optional().describe("Only return tasks assigned to you."),
  unassigned: z.boolean().optional().describe("Only return unassigned tasks in the pool."),
  offeredToMe: z
    .boolean()
    .optional()
    .describe("Only return tasks offered to you (awaiting accept/reject)."),
  readyOnly: z.boolean().optional().describe("Only return tasks whose dependencies are met."),
  taskType: z.string().optional().describe("Filter by task type (e.g., 'bug', 'feature')."),
  tags: z.array(z.string()).optional().describe("Filter by any matching tag."),
  search: z
    .string()
    .optional()
    .describe(
      "Search task text and title by word or phrase, with a prefix match on the last word, or a task id by prefix. Not a substring match: '2443' does not find '12443', and '%' and '_' are not wildcards.",
    ),
  scheduleId: z
    .string()
    .uuid()
    .optional()
    .describe("Filter by schedule ID to find tasks created by a specific schedule."),
  workflowRunId: z
    .string()
    .uuid()
    .optional()
    .describe("Filter by workflow run ID to find the tasks of a single run."),
  key: AssetKeySchema.optional().describe("Filter by exact logical namespace."),
  keyPrefix: AssetKeySchema.optional().describe("Filter by namespace subtree."),
  includeHeartbeat: z
    .boolean()
    .optional()
    .describe("Include heartbeat/system tasks in results (excluded by default)."),
  limit: z
    .number()
    .int()
    .min(1)
    .max(100)
    .optional()
    .describe("Max tasks to return (default: 25, max: 100)."),
  includeFull: z
    .boolean()
    .optional()
    .describe("Return the full `task` text instead of a ~300-char `taskPreview`. Default false."),
});

/**
 * The get-tasks input for an extension principal only (src/extensions/principal.ts). The MCP
 * bridge applies it to the calls of an extension principal (src/http/mcp-bridge.ts). Its
 * `ctx.swarm.task_list` reaches this tool instead of GET /api/tasks
 * (src/scripts-runtime/swarm-sdk.ts), so it also takes the `createdAfter` filter of that
 * route, and a limit up to 500: the packaged task digest counts up to 500 tasks per status
 * with one call. Every other caller keeps `getTasksInputSchema`.
 */
export const getTasksExtensionInputSchema = getTasksInputSchema.extend({
  createdAfter: z
    .string()
    .datetime()
    .optional()
    .describe("Only return tasks created at or after this ISO 8601 timestamp."),
  limit: z
    .number()
    .int()
    .min(1)
    .max(500)
    .optional()
    .describe("Max tasks to return (default: 25, max: 500)."),
});

export const getTasksOutputSchema = swarmToolOutputSchema({
  // Plain string, NOT .uuid(): agents may join with custom IDs (AGENT_ID env /
  // join-swarm agentId), and a UUID constraint here makes the response fail MCP
  // output validation after the handler already ran.
  yourAgentId: z.string().optional(),
  tasks: z.array(TaskSummarySchema).optional(),
});

/** The extension input is a superset: every other caller sends no `createdAfter`. */
type GetTasksArgs = z.infer<typeof getTasksExtensionInputSchema>;

const TASK_DETAILS_CELL_CAP = 180;

function escapeMarkdownCell(value: unknown): string {
  const text = String(value ?? "—");
  const compact =
    text.length > TASK_DETAILS_CELL_CAP ? `${text.slice(0, TASK_DETAILS_CELL_CAP - 1)}…` : text;
  return compact
    .replaceAll("\\", "\\\\")
    .replaceAll("|", "\\|")
    .replace(/\r\n|\r|\n/g, "<br>");
}

function renderTaskSummaries(
  tasks: Array<{
    id?: string;
    agentId?: string | null;
    task?: string;
    taskPreview?: string;
    status?: string;
    statusKind?: string;
    priority?: number;
  }>,
): string {
  if (tasks.length === 0) return "No tasks matched the current filters.";

  const header = "| ID | Status | Priority | Agent | Task |";
  const separator = "| --- | --- | ---: | --- | --- |";
  const rows = tasks.map((task) => {
    const cells = [
      task.id,
      task.statusKind ? `${task.status} (${task.statusKind})` : task.status,
      task.priority,
      task.agentId,
      task.taskPreview ?? task.task,
    ].map(escapeMarkdownCell);
    return `| ${cells.join(" | ")} |`;
  });
  return [header, separator, ...rows].join("\n");
}

export async function getTasksHandler(
  ctx: ToolCtx,
  {
    status,
    statusKind,
    createdAfter,
    mineOnly,
    unassigned,
    offeredToMe,
    readyOnly,
    taskType,
    tags,
    search,
    scheduleId,
    workflowRunId,
    key,
    keyPrefix,
    includeHeartbeat,
    limit,
    includeFull,
  }: GetTasksArgs,
): Promise<SwarmToolResult> {
  const agentId = ctx.kind === "owner" ? ctx.agentId : undefined;

  // Build filters. User context is hard-scoped by requestedByUserId and ignores
  // agent-specific shortcuts like mineOnly/offeredToMe.
  const taskFilters = {
    status,
    statusKind,
    createdAfter,
    agentId: ctx.kind === "owner" && mineOnly ? (agentId ?? undefined) : undefined,
    unassigned: ctx.kind === "owner" ? unassigned : undefined,
    offeredTo: ctx.kind === "owner" && offeredToMe ? (agentId ?? undefined) : undefined,
    readyOnly,
    taskType,
    tags,
    search,
    scheduleId,
    workflowRunId,
    key,
    keyPrefix,
    includeHeartbeat,
    limit,
    requestedByUserId: ctx.kind === "user" ? ctx.userId : undefined,
  };
  // Default to slim rows (full `task` text → ~300-char `taskPreview`).
  const tasks: Array<AgentTask | AgentTaskSummary> = includeFull
    ? await getAllTasks(taskFilters)
    : await getAllTasks(taskFilters, { slim: true });

  // Slim rows carry a truncated `task`; surface it as `taskPreview` so the
  // agent knows it is truncated. `includeFull` returns the full `task`.
  const taskSummaries = tasks.map((t) => ({
    id: t.id,
    key: t.key,
    agentId: t.agentId,
    ...(includeFull ? { task: t.task } : { taskPreview: t.task }),
    status: t.status,
    statusKind: t.statusKind,
    taskType: t.taskType,
    tags: t.tags,
    priority: t.priority,
    dependsOn: t.dependsOn,
    offeredTo: t.offeredTo,
    createdAt: t.createdAt,
    lastUpdatedAt: t.lastUpdatedAt,
    finishedAt: t.finishedAt,
    progress: t.progress,
  }));

  // Build filter description for message
  const filters: string[] = [];
  if (status) filters.push(`status='${status}'`);
  if (statusKind) filters.push(`statusKind='${statusKind}'`);
  if (ctx.kind === "owner" && mineOnly) filters.push("mine only");
  if (ctx.kind === "owner" && unassigned) filters.push("unassigned");
  if (ctx.kind === "owner" && offeredToMe) filters.push("offered to me");
  if (readyOnly) filters.push("ready only");
  if (taskType) filters.push(`type='${taskType}'`);
  if (tags?.length) filters.push(`tags=[${tags.join(", ")}]`);
  if (search) filters.push(`search='${search}'`);
  if (scheduleId) filters.push(`scheduleId='${scheduleId}'`);
  if (workflowRunId) filters.push(`workflowRunId='${workflowRunId}'`);
  if (key) filters.push(`key='${key}'`);
  if (keyPrefix) filters.push(`keyPrefix='${keyPrefix}'`);

  const filterMsg = filters.length > 0 ? ` (${filters.join(", ")})` : "";
  const data = {
    yourAgentId: agentId,
    tasks: taskSummaries,
  };

  return toolOk(`Found ${taskSummaries.length} task(s)${filterMsg}.`, {
    details: renderTaskSummaries(taskSummaries),
    data,
    omitStructuredDetails: true,
  });
}

export const registerGetTasksTool = (server: McpServer) => {
  createToolRegistrar(server)(
    "get-tasks",
    {
      title: "Get tasks",
      description:
        "Returns a list of tasks in the swarm with various filters. Sorted by priority (desc) then lastUpdatedAt (desc). Each row carries a `taskPreview` (~300 chars) — enough to pool-triage; pass includeFull:true (or call `get-task-details` by id) for the full `task` text.",
      annotations: { readOnlyHint: true },
      inputSchema: getTasksInputSchema,
      outputSchema: getTasksOutputSchema,
    },
    async (args, info, _meta) => getTasksHandler(ownerCtx(info), args),
  );
};
