import { CircleAlert } from "lucide-react";
import type { ReactNode } from "react";
import { EmptyState } from "@/components/shared/empty-state";
import { Button } from "@/components/ui/button";
import { MARKETPLACE_NAME } from "@/lib/marketplace-name";

/** One titled block of the extension page, with an optional count next to the title. */
export function Block({
  title,
  count,
  children,
}: {
  title: string;
  count?: number;
  children: ReactNode;
}) {
  return (
    <section className="flex flex-col gap-3">
      <h2 className="flex items-baseline gap-2 text-base font-medium">
        {title}
        {count !== undefined ? (
          <span className="text-sm font-normal text-muted-foreground">{count}</span>
        ) : null}
      </h2>
      {children}
    </section>
  );
}

/**
 * The Marketplace could not read the catalog or the installed extensions. The page offers no
 * action then: an install over an installation that it does not see replaces its settings.
 */
export function LoadFailed({ error, onRetry }: { error: unknown; onRetry: () => void }) {
  return (
    <EmptyState
      icon={CircleAlert}
      title={`The ${MARKETPLACE_NAME} did not load`}
      description={error instanceof Error ? error.message : "The request failed."}
      action={
        <Button type="button" size="sm" variant="outline" onClick={onRetry}>
          Try again
        </Button>
      }
    />
  );
}
