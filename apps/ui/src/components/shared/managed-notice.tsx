import { Package, Unlink } from "lucide-react";
import { useState } from "react";
import { Link } from "react-router-dom";
import { toast } from "sonner";
import type { ManagedAssetError } from "../../api/client";
import { useDetachAsset } from "../../api/hooks/use-assets";
import type { ExtensionAssetKind, ManagedBy } from "../../api/types";
import { useCanSeeHref } from "../../lib/command-palette/routes-context";
import {
  assetKindNoun,
  editableSummary,
  extensionHref,
  isManaged,
  refusalFor,
} from "../../lib/managed-assets";
import { useCan } from "../../lib/use-can";
import { AlertCallout } from "../ui/alert-callout";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button } from "../ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "../ui/popover";

/** A field name in words: `scriptArgs` reads "script args". */
function fieldWords(field: string): string {
  return field.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase();
}

function ExtensionLink({ extensionId, name }: { extensionId: string; name: string }) {
  const canSeeHref = useCanSeeHref();
  const href = extensionHref(extensionId);
  return canSeeHref(href) ? <Link to={href}>{name}</Link> : name;
}

/**
 * Says which extension manages an asset, what stays editable, and offers
 * Detach. A detached asset gets a one-line note. `refusal` is a write that the
 * managed lock refused: the notice then says what was not saved. A refusal of
 * another asset does not show. Renders nothing for an asset that no extension owns.
 * `compact` folds the notice into one icon button for a header row: the text and
 * Detach open in a popover.
 */
export function ManagedNotice({
  kind,
  id,
  name,
  managedBy,
  refusal: refusalState,
  onDetached,
  compact = false,
  className,
}: {
  kind: ExtensionAssetKind;
  id: string;
  name: string;
  managedBy: ManagedBy | null | undefined;
  refusal?: ManagedAssetError | null;
  /** After a detach: the page drops its refusal. */
  onDetached?: () => void;
  /** An icon button with a popover, for a header row. */
  compact?: boolean;
  className?: string;
}) {
  const [confirming, setConfirming] = useState(false);
  const [open, setOpen] = useState(false);
  const detach = useDetachAsset();
  const canDetach = useCan("extension.asset.detach");
  const noun = assetKindNoun(kind);
  // Only a refusal of this asset shows, and a detach since then outdates it.
  const refusal = refusalFor(refusalState, kind, id, managedBy);
  // A refusal names the extension even when the loaded asset is out of date.
  const owner = isManaged(managedBy)
    ? { extensionId: managedBy.extensionId, extensionName: managedBy.extensionName }
    : refusal
      ? { extensionId: refusal.extensionId, extensionName: refusal.extensionName }
      : null;

  if (!owner) {
    if (managedBy?.state !== "replaced") return null;
    const detached = (
      <>
        Detached from extension{" "}
        <ExtensionLink extensionId={managedBy.extensionId} name={managedBy.extensionName} />.
        Upgrades skip it.
      </>
    );
    if (compact) {
      return (
        <Popover>
          <PopoverTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              data-testid="detached-note"
              aria-label={`Detached from extension ${managedBy.extensionName}`}
              title={`Detached from extension ${managedBy.extensionName}`}
              className={`h-7 w-7 text-muted-foreground ${className ?? ""}`}
            >
              <Unlink className="size-3.5" aria-hidden="true" />
            </Button>
          </PopoverTrigger>
          <PopoverContent
            align="end"
            className="text-xs text-muted-foreground [&_a]:underline [&_a]:underline-offset-2"
          >
            {detached}
          </PopoverContent>
        </Popover>
      );
    }
    return (
      <p
        data-testid="detached-note"
        className={`flex items-center gap-1.5 text-xs text-muted-foreground [&_a]:underline [&_a]:underline-offset-2 ${className ?? ""}`}
      >
        <Unlink className="size-3.5 shrink-0" aria-hidden="true" />
        <span>{detached}</span>
      </p>
    );
  }

  const notSaved = refusal
    ? refusal.fields.length > 0
      ? `Not saved: the change touches ${new Intl.ListFormat("en").format(refusal.fields.map(fieldWords))}, which the extension owns. `
      : `Not deleted: only the extension removes this ${noun}. `
    : "";

  const title = (
    <>
      Managed by extension{" "}
      <ExtensionLink extensionId={owner.extensionId} name={owner.extensionName} />
    </>
  );
  const body = (
    <>
      {notSaved}
      The extension updates this {noun}. You can change {editableSummary(kind)}.
      {canDetach ? ` Detach it to edit everything else.` : null}
    </>
  );
  const detachButton = canDetach && (
    <Button
      type="button"
      variant="outline"
      size="sm"
      onClick={() => {
        setOpen(false);
        setConfirming(true);
      }}
    >
      <Unlink aria-hidden="true" />
      Detach
    </Button>
  );

  return (
    <div
      data-testid="managed-notice"
      className={compact ? `contents ${className ?? ""}` : className}
    >
      {compact ? (
        <Popover open={open} onOpenChange={setOpen}>
          <PopoverTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              data-testid="managed-notice-trigger"
              aria-label={`Managed by extension ${owner.extensionName}`}
              title={`Managed by extension ${owner.extensionName}`}
              className={`h-7 w-7 ${refusal ? "text-status-warning-strong" : "text-muted-foreground"}`}
            >
              <Package className="size-3.5" aria-hidden="true" />
            </Button>
          </PopoverTrigger>
          <PopoverContent
            align="end"
            role={refusal ? "alert" : "note"}
            className="flex w-80 flex-col gap-2 text-xs [&_a]:underline [&_a]:underline-offset-2"
          >
            <p className="text-sm font-medium">{title}</p>
            <p className="text-muted-foreground">{body}</p>
            {detachButton ? <div>{detachButton}</div> : null}
          </PopoverContent>
        </Popover>
      ) : (
        <AlertCallout
          tone={refusal ? "warning" : "info"}
          icon={Package}
          role={refusal ? "alert" : "note"}
          className="[&_a]:underline [&_a]:underline-offset-2"
          title={title}
          action={detachButton}
        >
          {body}
        </AlertCallout>
      )}
      <AlertDialog
        open={confirming}
        onOpenChange={(open) => !detach.isPending && setConfirming(open)}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              Detach {name} from {owner.extensionName}?
            </AlertDialogTitle>
            <AlertDialogDescription>
              The {noun} becomes yours. You can edit every field and delete it. Extension upgrades
              skip it, and uninstalling the extension keeps it. You cannot attach it again from the
              dashboard.
              {kind === "page"
                ? " The page's code still reaches only its own storage, until an agent takes the page over."
                : null}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={detach.isPending}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              disabled={detach.isPending}
              onClick={(event) => {
                // Keep the dialog open until the server answers.
                event.preventDefault();
                detach.mutate(
                  { kind, id },
                  {
                    onSuccess: () => {
                      setConfirming(false);
                      onDetached?.();
                      toast.success(`Detached ${name}`, {
                        description: `The ${noun} is yours now. Upgrades skip it.`,
                      });
                    },
                    onError: (error) => toast.error(error.message),
                  },
                );
              }}
            >
              Detach
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
