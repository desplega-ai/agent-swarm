import { Badge } from "@/components/ui/badge";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import type { IntegrationStatus } from "@/lib/integrations-status";
import { cn } from "@/lib/utils";

interface IntegrationStatusBadgeProps {
  status: IntegrationStatus;
  className?: string;
  /** An account is signed in through OAuth. Wins over every status but "disabled". */
  connected?: boolean;
}

const CONNECTED_META = {
  label: "Connected",
  className: "border-status-success/30 text-status-success-strong",
  ariaLabel: "Status: Connected",
  tooltip: "An account is signed in through OAuth.",
};

// Labels and colors are text-first (accessible to screen readers and users
// with color-vision deficits); color is additive, not load-bearing.
const STATUS_META: Record<
  Exclude<IntegrationStatus, "none">,
  { label: string; className: string; ariaLabel: string; tooltip: string }
> = {
  configured: {
    label: "Configured",
    className: "border-status-success/30 text-status-success-strong",
    ariaLabel: "Status: Configured",
    tooltip:
      "Every required value is set, here or in the deployment environment. It works after a reload.",
  },
  partial: {
    label: "Partial",
    className: "border-status-warning/30 text-status-warning-strong",
    ariaLabel: "Status: Partially configured",
    tooltip: "Some required values are missing. The integration does not work until you add them.",
  },
  disabled: {
    label: "Disabled",
    className: "border-status-neutral/30 text-status-neutral-strong",
    ariaLabel: "Status: Disabled",
    tooltip: "This integration is turned off. Enable it on its page.",
  },
};

/** Nothing for an integration without a setup: that is the default. */
export function IntegrationStatusBadge({
  status,
  className,
  connected,
}: IntegrationStatusBadgeProps) {
  if (status === "none" && !connected) return null;
  const meta =
    status === "none" || (connected && status !== "disabled")
      ? CONNECTED_META
      : STATUS_META[status];
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Badge
          variant="outline"
          aria-label={meta.ariaLabel}
          size="tag"
          className={cn("cursor-help", meta.className, className)}
        >
          {meta.label}
        </Badge>
      </TooltipTrigger>
      <TooltipContent className="max-w-xs">{meta.tooltip}</TooltipContent>
    </Tooltip>
  );
}
