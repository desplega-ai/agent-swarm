// SPIKE (ask-stop-resume), not production code.
// Turns a harness question tool call into an approval request that stops the task.
import { isAskStopResumeEnabled } from "../utils/ask-mode";

export interface HarnessQuestion {
  id?: string;
  header?: string;
  question: string;
  multiSelect?: boolean;
  options?: Array<{ label: string; description?: string }> | null;
}

export interface AskApi {
  baseUrl: string;
  headers: Record<string, string>;
  taskId: string;
}

const toApprovalQuestion = (q: HarnessQuestion, i: number) => ({
  id: q.id ?? `q${i}`,
  label: q.question,
  description: q.header,
  required: true,
  // shortcut: the free-text "Other" answer both harnesses offer is dropped.
  ...(q.options?.length
    ? {
        type: q.multiSelect ? "multi-select" : "single-select",
        options: q.options.map((o) => ({
          value: o.label,
          label: o.label,
          description: o.description,
        })),
      }
    : { type: "text" }),
});

/** Create the request and stop the task. Returns the dashboard request id. */
export async function askAndStop(api: AskApi, questions: HarnessQuestion[]): Promise<string> {
  const res = await fetch(`${api.baseUrl}/api/approval-requests`, {
    method: "POST",
    headers: { ...api.headers, "Content-Type": "application/json" },
    body: JSON.stringify({
      title: questions[0]?.header || "Question from the agent",
      questions: questions.map(toApprovalQuestion),
      approvers: { policy: "any" },
      sourceTaskId: api.taskId,
      blocking: true,
    }),
  });
  if (!res.ok) throw new Error(`approval request failed: HTTP ${res.status} ${await res.text()}`);
  return ((await res.json()) as { approvalRequest: { id: string } }).approvalRequest.id;
}

/**
 * On a resumed Claude session the deferred call runs through PreToolUse again.
 * Returns the parent task's answered request for these questions, if any.
 */
export async function answeredByParent(
  api: AskApi,
  questions: HarnessQuestion[],
): Promise<{ answers: Record<string, string> } | { noAnswer: string } | null> {
  const get = async <T>(path: string) => {
    const res = await fetch(`${api.baseUrl}${path}`, { headers: api.headers });
    return res.ok ? ((await res.json()) as T) : null;
  };
  const task = await get<{ parentTaskId?: string }>(`/api/tasks/${api.taskId}`);
  if (!task?.parentTaskId) return null;
  const parent = await get<{ tags?: string[] }>(`/api/tasks/${task.parentTaskId}`);
  const requestId = parent?.tags?.find((t) => t.startsWith("ask:"))?.slice(4);
  if (!requestId) return null;
  const data = await get<{
    approvalRequest: {
      status: string;
      questions: Array<{ id: string; label: string }>;
      responses: Record<string, unknown> | null;
    };
  }>(`/api/approval-requests/${requestId}`);
  const request = data?.approvalRequest;
  if (!request || request.questions[0]?.label !== questions[0]?.question) return null;
  if (!request.responses) return { noAnswer: request.status };
  return {
    answers: Object.fromEntries(
      request.questions.map((q) => {
        const value = request.responses?.[q.id];
        return [q.label, Array.isArray(value) ? value.join(", ") : String(value)];
      }),
    ),
  };
}

/** The `PreToolUse` output for `AskUserQuestion`, or null to leave the call alone. */
export async function claudeAskDecision(
  api: AskApi,
  toolInput: Record<string, unknown>,
): Promise<object | null> {
  if (!isAskStopResumeEnabled()) return null;
  const decide = (fields: Record<string, unknown>) => ({
    hookSpecificOutput: { hookEventName: "PreToolUse", ...fields },
  });
  const questions = (toolInput.questions ?? []) as HarnessQuestion[];
  try {
    const known = await answeredByParent(api, questions);
    if (known && "answers" in known) {
      return decide({
        permissionDecision: "allow",
        updatedInput: { ...toolInput, answers: known.answers },
      });
    }
    if (known) {
      return decide({
        permissionDecision: "deny",
        permissionDecisionReason: `No answer is coming: the request ended as ${known.noAnswer}.`,
      });
    }
    await askAndStop(api, questions);
    // Claude exits with `tool_deferred`; `--resume` runs this call again.
    return decide({ permissionDecision: "defer" });
  } catch (error) {
    return decide({
      permissionDecision: "deny",
      permissionDecisionReason: `The question could not be sent (${String(error)}). Use request-human-input.`,
    });
  }
}
