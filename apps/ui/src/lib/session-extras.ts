// A session opens in two steps: `view=core` brings the text, status and output
// of every task, then one request brings the extras of all of them (citations,
// UI specs, files, steering messages).
//
// Relative imports only: `bun:test` runs this from the repo root.

import type { AgentTask, SessionDetailResponse, SessionExtrasResponse } from "../api/types";
import { TERMINAL_STATUSES } from "./task-activity";

function mapTasks(
  detail: SessionDetailResponse,
  map: (task: AgentTask) => AgentTask,
): SessionDetailResponse {
  return { ...detail, root: map(detail.root), chain: detail.chain.map(map) };
}

/**
 * A core detail with empty files and steering messages on its finished tasks.
 * A finished task with neither would load its own, one request per task.
 */
export function holdSessionExtras(detail: SessionDetailResponse): SessionDetailResponse {
  if (!detail.extrasOmitted) return detail;
  return mapTasks(detail, (task) =>
    TERMINAL_STATUSES.has(task.status) ? { ...task, attachments: [], steeringMessages: [] } : task,
  );
}

/** The detail with its extras filled in. A detail that has them already stays as it is. */
export function withSessionExtras(
  detail: SessionDetailResponse | undefined,
  extras: SessionExtrasResponse,
): SessionDetailResponse | undefined {
  if (!detail?.extrasOmitted) return detail;
  const { extrasOmitted: _, ...rest } = detail;
  return mapTasks(rest, (task) => ({ ...task, ...extras.tasks[task.id] }));
}
