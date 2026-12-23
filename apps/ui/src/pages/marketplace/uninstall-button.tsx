import { useQueryClient } from "@tanstack/react-query";
import { Trash2 } from "lucide-react";
import { useState } from "react";
import { useNavigate } from "react-router-dom";
import { toast } from "sonner";
import { api } from "@/api/client";
import { useDeleteExtension } from "@/api/hooks/use-extensions";
import { AlertCallout } from "@/components/ui/alert-callout";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { useCan } from "@/lib/use-can";
import type { InstalledPackage, MarketplacePackage } from "./marketplace-data";
import { useBrowseHref } from "./marketplace-nav";
import { TOAST_PLACE } from "./package-parts";

/** Removes the extension from this swarm. The server wants it off first, so this turns it off. */
export function UninstallButton({
  pkg,
  installed,
}: {
  pkg: MarketplacePackage;
  installed: InstalledPackage;
}) {
  const mayChange = useCan("extension.write");
  const navigate = useNavigate();
  const browseHref = useBrowseHref();
  const queryClient = useQueryClient();
  const remove = useDeleteExtension(installed.id);
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  if (!mayChange) return null;

  async function uninstall() {
    setError(null);
    setBusy(true);
    let turnedOff = false;
    try {
      // No refresh between the two calls: it would ask for an extension that is going away.
      if (installed.enabled) {
        await api.disableExtension(installed.id);
        turnedOff = true;
      }
      const { assets } = await remove.mutateAsync();
      const kept = assets?.detached.length ?? 0;
      toast.success(`${pkg.title} is uninstalled`, {
        ...TOAST_PLACE,
        description: kept > 0 ? `This swarm kept ${kept} of its items.` : undefined,
      });
      setOpen(false);
      // Only this swarm had it, so its page is gone too.
      if (pkg.origin === "custom") void navigate(browseHref);
    } catch (err) {
      const message = err instanceof Error ? err.message : "The request failed.";
      setError(
        turnedOff ? `${pkg.title} is off now, but it is still installed. ${message}` : message,
      );
      void queryClient.invalidateQueries({ queryKey: ["extensions"] });
      void queryClient.invalidateQueries({ queryKey: ["extension", installed.id] });
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <Button
        type="button"
        size="icon"
        variant="outline"
        aria-label={`Uninstall ${pkg.title}`}
        title="Uninstall"
        onClick={() => setOpen(true)}
      >
        <Trash2 />
      </Button>
      <AlertDialog
        open={open}
        onOpenChange={(next) => {
          if (busy) return;
          setOpen(next);
          setError(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Uninstall {pkg.title}?</AlertDialogTitle>
            <AlertDialogDescription>
              It stops now, and this swarm loses its settings and what it added. An app that holds
              data stays, and so does every item that someone changed.
            </AlertDialogDescription>
          </AlertDialogHeader>
          {error ? <AlertCallout tone="error">{error}</AlertCallout> : null}
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              disabled={busy}
              onClick={(event) => {
                // The dialog stays open until the server answers.
                event.preventDefault();
                void uninstall();
              }}
            >
              {busy ? "Uninstalling" : "Uninstall"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
