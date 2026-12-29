import { AlertTriangle, Blocks, Plus } from "lucide-react";
import { useRef } from "react";
import { useLocation, useNavigate, useParams } from "react-router-dom";
import { useExtensions } from "@/api/hooks/use-extensions";
import type { Extension } from "@/api/types";
import { EmptyState } from "@/components/shared/empty-state";
import { MetaItems } from "@/components/shared/meta-items";
import { PageSkeleton } from "@/components/shared/page-skeleton";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { PageHeader } from "@/components/ui/page-header";
import { cn, formatSmartTime } from "@/lib/utils";
import { ExtensionDetailSheet, statusBadgeVariant } from "./extension-detail";

/** An extension needs attention when it is failing or the server disabled it. */
function hasErrorState(extension: Extension): boolean {
  return (
    extension.consecutiveFailures > 0 ||
    !!extension.lastError ||
    extension.status === "error" ||
    extension.status === "auto-disabled"
  );
}

/** Failure count when the runtime is counting, else what the status says. */
function errorHeadline(extension: Extension): string {
  const failures = extension.consecutiveFailures;
  if (failures > 0) return `${failures} failure${failures === 1 ? "" : "s"} in a row`;
  if (extension.status === "auto-disabled") return "Disabled after repeated failures";
  return "Last error";
}

function ExtensionCard({ extension, onDetails }: { extension: Extension; onDetails: () => void }) {
  const failing = hasErrorState(extension);
  return (
    <Card className={cn("gap-4 py-5", failing && "border-destructive/50")}>
      <CardHeader className="px-5">
        <CardTitle className="flex min-w-0 items-center gap-2">
          <span className="truncate font-mono" title={extension.name}>
            {extension.name}
          </span>
          {extension.status === "enabled" ? null : (
            <Badge variant={statusBadgeVariant(extension.status)} size="tag" className="shrink-0">
              {extension.status}
            </Badge>
          )}
        </CardTitle>
        {extension.description ? (
          <CardDescription className="line-clamp-2">{extension.description}</CardDescription>
        ) : null}
      </CardHeader>
      <CardContent className="flex flex-1 flex-col gap-3 px-5">
        <MetaItems
          className="text-xs text-muted-foreground"
          items={[
            <span key="version" className="font-mono">
              v{extension.activeVersion}
            </span>,
            extension.version !== extension.activeVersion &&
              `v${extension.version} is not active yet`,
            `Updated ${formatSmartTime(extension.updatedAt)}`,
          ]}
        />
        {failing && (
          <div className="flex flex-col gap-1 text-xs text-destructive">
            <div className="flex items-center gap-1.5 font-medium">
              <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
              {errorHeadline(extension)}
            </div>
            {extension.lastError && (
              <p
                className="line-clamp-2 break-all font-mono text-[11px]"
                title={extension.lastError}
              >
                {extension.lastError}
              </p>
            )}
          </div>
        )}
      </CardContent>
      <CardFooter className="justify-end px-5">
        <Button
          type="button"
          size="sm"
          variant="outline"
          data-extension-details={extension.id}
          onClick={onDetails}
        >
          Details
        </Button>
      </CardFooter>
    </Card>
  );
}

/**
 * Installed extensions — the operator view of `GET /api/extensions`, as a card
 * grid. Details opens a right-side sheet where the bundle is inspected,
 * enabled, versioned, and its run log read. The sheet follows the URL:
 * `/settings/extensions/:id` renders this page with that extension's sheet
 * open. New bundles install from the catalog at `/settings/extensions/new`.
 */
export default function ExtensionsPage() {
  const navigate = useNavigate();
  const { id } = useParams<{ id?: string }>();
  const fromMarketplace = useLocation().state?.fromMarketplace === true;
  const { data: extensions, isLoading, error } = useExtensions();
  const installButton = useRef<HTMLButtonElement>(null);

  if (isLoading) return <PageSkeleton />;

  /** The card's Details control, else (deleted card) the page's install button. */
  function sheetFocusFallback(extensionId: string, deleted: boolean) {
    if (deleted) return installButton.current;
    return (
      document.querySelector<HTMLElement>(
        `[data-extension-details="${CSS.escape(extensionId)}"]`,
      ) ?? installButton.current
    );
  }

  return (
    <div className="flex flex-col flex-1 min-h-0 gap-6">
      <PageHeader
        title="Extensions"
        description="Extensions change how the swarm creates tasks, follows up, routes Slack messages and calls tools."
        action={
          <Button
            ref={installButton}
            type="button"
            size="sm"
            onClick={() => navigate("/settings/extensions/new")}
          >
            <Plus className="h-4 w-4" />
            Install extension
          </Button>
        }
      />

      {error && (
        <Alert variant="destructive">
          <AlertDescription>
            Failed to load extensions: {error instanceof Error ? error.message : String(error)}
          </AlertDescription>
        </Alert>
      )}

      {!error && (extensions?.length ?? 0) === 0 ? (
        <EmptyState icon={Blocks} title="No extensions installed" />
      ) : (
        <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
          {(extensions ?? []).map((extension) => (
            <ExtensionCard
              key={extension.id}
              extension={extension}
              onDetails={() => void navigate(`/settings/extensions/${extension.id}`)}
            />
          ))}
        </div>
      )}

      <ExtensionDetailSheet
        extensionId={id ?? null}
        // Opened from the page of the extension in the Giveaway: closing returns there. A deleted
        // extension can have no page there.
        onClose={(deleted) =>
          void (fromMarketplace && !deleted ? navigate(-1) : navigate("/settings/extensions"))
        }
        focusFallback={sheetFocusFallback}
      />
    </div>
  );
}
