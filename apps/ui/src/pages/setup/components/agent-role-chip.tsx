import { Crown } from "lucide-react";
import { SetupChip } from "@/components/shared/setup-chip";

/** The role of an agent row in `/setup`. Only the lead gets a tag. */
export function AgentRoleChip({ isLead }: { isLead: boolean }) {
  return isLead ? (
    <SetupChip tone="lead">
      <Crown aria-hidden />
      Lead
    </SetupChip>
  ) : (
    <span className="shrink-0 text-xs text-muted-foreground">Worker</span>
  );
}
