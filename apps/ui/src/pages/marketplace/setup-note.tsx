import { useQueryClient } from "@tanstack/react-query";
import { useId, useState } from "react";
import {
  useExtension,
  useExtensionCatalog,
  useRegistryExtension,
} from "@/api/hooks/use-extensions";
import type { ExtensionSetup } from "@/api/types";
import { AlertCallout } from "@/components/ui/alert-callout";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import type { MarketplacePackage } from "./marketplace-data";

/** `null`: enabling runs no setup. `unknown`: the server did not say. `undefined`: it loads. */
type SetupState = ExtensionSetup | "unknown" | null | undefined;

/** The one-time setup that enabling the extension runs, for the version that an enable would run. */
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

/** Says, before the enable, that it runs a script, sends instructions to the Lead, or both. */
export function SetupNote({ setup, onRetry }: { setup: SetupState; onRetry: () => void }) {
  if (!setup) return null;
  if (setup === "unknown") {
    return (
      <AlertCallout
        tone="warning"
        role="note"
        title="Enabling it may run a script or send instructions to the Lead"
        action={<RetryButton onClick={onRetry} />}
      >
        The setup of this version did not load, so it cannot be shown here.
      </AlertCallout>
    );
  }
  const { script, task } = setup;
  const sendsTask = task !== undefined;
  const prompt = task?.trim();
  return (
    <AlertCallout
      tone="warning"
      role="note"
      title={`Enabling it ${[script && "runs a setup script", sendsTask && "sends instructions to the Lead"].filter(Boolean).join(" and ")}`}
      action={sendsTask && !prompt ? <RetryButton onClick={onRetry} /> : undefined}
    >
      {script ? (
        <p>
          The script <code className="font-mono break-all">{script.name}</code> runs once, the first
          time the extension is enabled. It has only the permissions of the extension.
        </p>
      ) : null}
      {sendsTask ? (
        <p>
          {script
            ? "When the script succeeds, the Lead gets "
            : "The first time the extension is enabled, the Lead gets "}
          {prompt ? "this text as a task:" : "a task. Its prompt could not be shown."}
        </p>
      ) : null}
      {prompt ? <SetupPrompt prompt={prompt} /> : null}
    </AlertCallout>
  );
}

/** A longer prompt starts folded, so that it does not push the rest of the page away. */
const LONG_PROMPT = 500;

/** Third-party text: all of it, as plain text. Markdown would hide its comments and load its images. */
function SetupPrompt({ prompt }: { prompt: string }) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const long = prompt.length > LONG_PROMPT || prompt.split("\n").length > 8;
  const folded = long && !open;
  return (
    <div className="mt-2 rounded-md border border-border bg-background">
      <section
        id={id}
        aria-label="Setup prompt"
        className={cn(
          "p-3 font-mono text-xs leading-5 whitespace-pre-wrap break-words text-foreground",
          folded && "max-h-32 overflow-hidden [mask-image:linear-gradient(black_60%,transparent)]",
        )}
      >
        {prompt}
      </section>
      {long ? (
        <Button
          type="button"
          size="sm"
          variant="ghost"
          aria-expanded={open}
          aria-controls={id}
          className="w-full rounded-t-none border-t border-border text-foreground"
          onClick={() => setOpen(!open)}
        >
          {open ? "Show less" : "Show the full text"}
        </Button>
      ) : null}
    </div>
  );
}

function RetryButton({ onClick }: { onClick: () => void }) {
  return (
    <Button type="button" size="sm" variant="outline" onClick={onClick}>
      Try again
    </Button>
  );
}
