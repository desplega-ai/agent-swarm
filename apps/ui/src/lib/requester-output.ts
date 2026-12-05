import type { AgentTask } from "@/api/types";
import { renderDeferralCard } from "../../../../src/utils/deferral-time";

export function requesterOutput(task: AgentTask): string | undefined {
  if (task.status !== "completed" || task.outputSchema) return task.output;
  return renderDeferralCard(task)?.text ?? task.output;
}
