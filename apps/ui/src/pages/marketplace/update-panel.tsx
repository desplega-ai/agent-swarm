import { useQueryClient } from "@tanstack/react-query";
import { ArrowRight } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { api } from "@/api/client";
import { useInstallExtension } from "@/api/hooks/use-extensions";
import { AlertCallout } from "@/components/ui/alert-callout";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { installedVersion } from "@/lib/runtime-operations";
import {
  INSTALL_NEEDS_ADMIN,
  type MarketplacePackage,
  operationLabel,
  useMayInstall,
} from "./marketplace-data";
import { TOAST_PLACE } from "./package-parts";

function permissionText(operations: string[] | null | undefined): string {
  if (!operations) return "Not known to this dashboard";
  if (operations.length === 0) return "Keep its own private state only";
  return operations.map((operation) => operationLabel(operation) ?? operation).join(", ");
}

/** Installs the catalog version over the running one, and makes it the active one. */
function useUpdatePackage(pkg: MarketplacePackage) {
  const queryClient = useQueryClient();
  const install = useInstallExtension();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function update() {
    // An update grants what the new code uses: without the list there is nothing to allow.
    if (pending || (pkg.operations === null && !pkg.permissionsAfterInstall)) return;
    setPending(true);
    setError(null);
    try {
      const result = await install.mutateAsync(pkg.source);
      const version = installedVersion(result);
      // The server activates the update of an extension that is on. When it is off, or when a caller
      // may not grant, the new version waits: this call activates it, or says why it cannot.
      if (version !== result.extension.activeVersion) {
        await api.activateExtensionVersion(result.extension.id, version);
      }
      toast.success(`${pkg.title} runs version ${pkg.version}`, TOAST_PLACE);
    } catch (err) {
      setError(err instanceof Error ? err.message : "The update failed");
    } finally {
      for (const queryKey of [
        ["extensions"],
        ["extension-catalog"],
        ["extension", pkg.installed?.id],
      ]) {
        void queryClient.invalidateQueries({ queryKey });
      }
      setPending(false);
    }
  }
  return { update, pending, error };
}

/** A newer version of an installed extension: what changes, and the action. */
export function UpdatePanel({
  pkg,
  granted,
}: {
  pkg: MarketplacePackage;
  /** What the running version is granted, once it is known. */
  granted: string[] | undefined;
}) {
  const { update, pending, error } = useUpdatePackage(pkg);
  const mayInstall = useMayInstall(pkg);
  if (!pkg.update || !pkg.installed) return null;
  const { legacy } = pkg.installed;
  const unknown = pkg.operations === null && !pkg.permissionsAfterInstall;
  const rows = [
    { label: "Version", before: pkg.update.from, after: pkg.version },
    {
      label: "Runs as",
      before: legacy ? "An agent with Lead rights" : "Itself",
      after: "Itself, with its permissions only",
    },
    {
      label: "It may",
      before: legacy ? "Do all that a Lead can do" : permissionText(granted),
      after: pkg.permissionsAfterInstall
        ? "The server shows this after the update"
        : permissionText(pkg.operations),
    },
  ];
  return (
    <Card className="gap-3 border-primary/40 p-4">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h2 className="flex flex-wrap items-center gap-1 text-sm font-medium">
            Update available: {pkg.update.from}
            <ArrowRight aria-label="to" className="size-3.5" />
            {pkg.version}
          </h2>
          <p className="mt-0.5 text-xs leading-5 text-muted-foreground">
            Your settings stay. The old version stays stored, so you can go back to it in Manage.
          </p>
        </div>
        {mayInstall ? (
          <Button type="button" size="sm" disabled={pending || unknown} onClick={update}>
            {pending ? "Updating" : pkg.operations?.length ? "Allow and update" : "Update"}
          </Button>
        ) : (
          <span className="shrink-0 text-xs text-muted-foreground">{INSTALL_NEEDS_ADMIN}</span>
        )}
      </div>
      {unknown ? (
        <AlertCallout tone="warning">
          An update grants the permissions that the new code uses. This dashboard cannot list them
          for version {pkg.version}, so it does not update it.
        </AlertCallout>
      ) : null}
      {error ? <AlertCallout tone="error">{error}</AlertCallout> : null}
      <div className="overflow-hidden rounded-md border border-border text-sm">
        <div className="hidden grid-cols-[7rem_1fr_1fr] gap-3 border-b border-border bg-muted/40 px-3 py-1.5 font-mono text-[10px] font-bold uppercase tracking-[0.08em] text-muted-foreground sm:grid">
          <span />
          <span>Now</span>
          <span>After the update</span>
        </div>
        {rows.map((row) => (
          <div
            key={row.label}
            className="grid grid-cols-1 gap-1 border-b border-border px-3 py-2.5 last:border-b-0 sm:grid-cols-[7rem_1fr_1fr] sm:gap-3"
          >
            <span className="text-xs text-muted-foreground sm:text-sm">{row.label}</span>
            <span className="text-muted-foreground line-through decoration-muted-foreground/40 sm:no-underline">
              {row.before}
            </span>
            <span>{row.after}</span>
          </div>
        ))}
      </div>
    </Card>
  );
}
