import { useQueryClient } from "@tanstack/react-query";
import {
  useExtension,
  useExtensionCatalog,
  useRegistryExtension,
} from "@/api/hooks/use-extensions";
import type { ExtensionSetup } from "@/api/types";
import { AlertCallout } from "@/components/ui/alert-callout";
import { Button } from "@/components/ui/button";
import type { MarketplacePackage } from "./marketplace-data";

/** `null`: enabling sends nothing. `unknown`: the server did not say. `undefined`: it loads. */
type SetupState = ExtensionSetup | "unknown" | null | undefined;

/** What enabling the extension sends to the Lead, for the version that an enable would run. */
export function usePackageSetup(pkg: MarketplacePackage | undefined) {
  const queryClient = useQueryClient();
  const fromRegistry = pkg?.origin === "registry" && !pkg.installed;
  const installed = useExtension(pkg?.installed?.id);
  const registry = useRegistryExtension(pkg?.name, { enabled: fromRegistry });
  const catalog = useExtensionCatalog();

  let setup: SetupState = null;
  if (pkg?.installed) {
    if (!pkg.installed.enabled) setup = settled(installed, installed.data?.setup);
  } else if (fromRegistry) {
    setup = settled(registry, registry.data?.setup);
    // The install takes the version of the list: the text of another version is not its text.
    const offered = pkg.source.registry?.contentHash;
    if (setup !== undefined && registry.data?.listing.contentHash !== offered) setup = "unknown";
  } else if (pkg) {
    setup = settled(catalog, catalog.data?.find((item) => item.name === pkg.name)?.setup);
  }

  function retry() {
    const queryKey = pkg?.installed
      ? ["extension", pkg.installed.id]
      : [fromRegistry ? "extension-registry" : "extension-catalog"];
    void queryClient.invalidateQueries({ queryKey });
  }
  return { setup, retry };
}

/** An answer without the field is from an older API, which has nothing to show. */
function settled(
  query: { data: unknown; isError: boolean },
  setup: ExtensionSetup | null | undefined,
): SetupState {
  if (query.data !== undefined) return setup ?? null;
  return query.isError ? "unknown" : undefined;
}

/** Says, before the enable, that it sends instructions to the Lead, and shows them. */
export function SetupNote({ setup, onRetry }: { setup: SetupState; onRetry: () => void }) {
  if (!setup) return null;
  const unknown = setup === "unknown";
  const prompt = unknown ? null : setup.task?.trim();
  return (
    <AlertCallout
      tone="warning"
      role="note"
      title={
        unknown
          ? "Enabling it may send instructions to the Lead"
          : "Enabling it sends instructions to the Lead"
      }
      action={
        prompt ? undefined : (
          <Button type="button" size="sm" variant="outline" onClick={onRetry}>
            Try again
          </Button>
        )
      }
    >
      {unknown
        ? "The setup of this version did not load, so it cannot be shown here."
        : prompt
          ? "The Lead gets this text as a task the first time the extension is enabled:"
          : "The Lead gets a task the first time the extension is enabled. Its prompt could not be shown."}
      {prompt ? (
        // Third-party text: all of it, as plain text. Markdown would hide its comments and load its images.
        <section
          aria-label="Setup prompt"
          className="mt-2 rounded-md border border-border bg-background p-3 font-mono text-xs leading-5 whitespace-pre-wrap break-words text-foreground"
        >
          {prompt}
        </section>
      ) : null}
    </AlertCallout>
  );
}
