import type { LucideIcon } from "lucide-react";
import { MessageSquare } from "lucide-react";
import type { ReactNode } from "react";
import { Link } from "react-router-dom";
import { useFeatureGate } from "@/api/hooks/use-feature-gate";
import { Button } from "@/components/ui/button";
import { SESSIONS_V2_MIN_VERSION } from "@/lib/sessions-v2";
import { useCan } from "@/lib/use-can";
import { cn } from "@/lib/utils";

interface EmptyStateProps {
  icon: LucideIcon;
  title: string;
  /** A short line under the title. It may hold a `Kbd`. */
  description?: ReactNode;
  action?: ReactNode;
  /** Entity noun ("app", "workflow", …). When set, renders an "Ask the swarm"
   * shortcut that opens a new session with the composer pre-seeded to set up
   * the first one. Secondary (outline) when a page-specific `action` is also
   * present, primary otherwise. */
  entity?: string;
  /** First-run empty state that IS the page body: stretch to the available
   * height (flex parents) with a viewport-based floor (static parents) so the
   * indicator sits vertically centered instead of hugging the page header. */
  fullPage?: boolean;
  /** A small empty state inside a list or a sidebar: a 16 px icon, small text, little padding. */
  compact?: boolean;
  className?: string;
}

export function EmptyState({
  icon: Icon,
  title,
  description,
  action,
  entity,
  fullPage,
  compact,
  className,
}: EmptyStateProps) {
  // `?seed=` is the NewSessionView composer-prefill contract. `/sessions`
  // itself is version-gated (it renders UpgradeRequired below 2.5.1), so the
  // CTA only appears once the connected API confirms support — otherwise it
  // would be a dead action on compatibility deployments.
  const sessionsGate = useFeatureGate(SESSIONS_V2_MIN_VERSION);
  // Asking starts a session: a Viewer's role cannot create one.
  const mayCreate = useCan("task.create.own");
  const askHref =
    entity && mayCreate && sessionsGate.supported
      ? `/sessions?seed=${encodeURIComponent(`Hey, help me set up my first ${entity}`)}`
      : null;

  if (compact) {
    return (
      <div
        className={cn(
          "flex flex-col items-center justify-center gap-1 px-3 py-3 text-center text-xs text-muted-foreground",
          className,
        )}
      >
        <Icon aria-hidden className="mb-0.5 size-4" />
        <p className="font-medium text-foreground">{title}</p>
        {description && <p>{description}</p>}
        {action && <div className="mt-1">{action}</div>}
      </div>
    );
  }

  return (
    <div
      className={cn(
        "flex flex-col items-center justify-center py-16 text-center",
        fullPage && "flex-1 min-h-[50vh]",
        className,
      )}
    >
      <div className="flex h-14 w-14 items-center justify-center rounded-full bg-muted/50 mb-4">
        <Icon className="h-7 w-7 text-muted-foreground" />
      </div>
      <h3 className="text-sm font-medium">{title}</h3>
      {description && <p className="mt-1 text-sm text-muted-foreground max-w-sm">{description}</p>}
      {(action || askHref) && (
        <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
          {action}
          {askHref && (
            <Button asChild variant={action ? "outline" : "default"} size="sm">
              <Link to={askHref}>
                <MessageSquare className="size-3.5" />
                Ask the swarm
              </Link>
            </Button>
          )}
        </div>
      )}
    </div>
  );
}
