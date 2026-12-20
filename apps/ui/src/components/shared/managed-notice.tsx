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
 */
export function ManagedNotice({
  kind,
  id,
  name,
  managedBy,
  refusal: refusalState,
  onDetached,
  className,
}: {
  kind: ExtensionAssetKind;
  id: string;
  name: string;
  managedBy: ManagedBy | null | undefined;
  refusal?: ManagedAssetError | null;
  /** After a detach: the page drops its refusal. */
  onDetached?: () => void;
  className?: string;
}) {
  const [confirming, setConfirming] = useState(false);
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
    return (
      <p
        data-testid="detached-note"
        className={`flex items-center gap-1.5 text-xs text-muted-foreground [&_a]:underline [&_a]:underline-offset-2 ${className ?? ""}`}
      >
        <Unlink className="size-3.5 shrink-0" aria-hidden="true" />
        <span>
          Detached from extension{" "}
          <ExtensionLink extensionId={managedBy.extensionId} name={managedBy.extensionName} />.
          Upgrades skip it.
        </span>
      </p>
    );
  }

  const notSaved = refusal
    ? refusal.fields.length > 0
      ? `Not saved: the change touches ${new Intl.ListFormat("en").format(refusal.fields.map(fieldWords))}, which the extension owns. `
      : `Not deleted: only the extension removes this ${noun}. `
    : "";

  return (
    <div data-testid="managed-notice" className={className}>
      <AlertCallout
        tone={refusal ? "warning" : "info"}
        icon={Package}
        role={refusal ? "alert" : "note"}
        className="[&_a]:underline [&_a]:underline-offset-2"
        title={
          <>
            Managed by extension{" "}
            <ExtensionLink extensionId={owner.extensionId} name={owner.extensionName} />
          </>
        }
        action={
          canDetach && (
            <Button type="button" variant="outline" size="sm" onClick={() => setConfirming(true)}>
              <Unlink aria-hidden="true" />
              Detach
            </Button>
          )
        }
      >
        {notSaved}
        The extension updates this {noun}. You can change {editableSummary(kind)}.
        {canDetach ? ` Detach it to edit everything else.` : null}
      </AlertCallout>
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
