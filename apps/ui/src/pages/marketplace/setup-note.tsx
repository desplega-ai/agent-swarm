import { useQueryClient } from "@tanstack/react-query";
import { ChevronRight, FileCode2, MessageSquareText } from "lucide-react";
import { type ReactNode, useId, useState } from "react";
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

/**
 * Says, before the enable, that it runs a script, sends instructions to the Lead, or both. One
 * quiet row, like the hooks and the items: a click opens the full text of the instructions.
 */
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
  const summary = (
    <>
      <span
        aria-hidden="true"
        className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground"
      >
        {sendsTask ? (
          <MessageSquareText strokeWidth={1.75} className="size-4" />
        ) : (
          <FileCode2 strokeWidth={1.75} className="size-4" />
        )}
      </span>
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="text-sm font-medium leading-5">
          {`Enabling it ${[script && "runs a setup script", sendsTask && "sends instructions to the Lead"].filter(Boolean).join(" and ")}`}
        </span>
        {script ? (
          <span className="text-sm leading-5 text-muted-foreground">
            The script <code className="font-mono text-xs break-all">{script.name}</code> runs once,
            the first time. It has only the permissions of the extension.
          </span>
        ) : null}
        {sendsTask ? (
          <span className="text-sm leading-5 text-muted-foreground">
            {script ? "When it succeeds, the Lead gets " : "The first time, the Lead gets "}
            {prompt
              ? "one task. Open it to read the full text."
              : "a task. Its prompt could not be shown."}
          </span>
        ) : null}
      </span>
    </>
  );
  return (
    <div role="note" className="shrink-0 rounded-lg border border-border">
      {prompt ? (
        <SetupPrompt prompt={prompt} summary={summary} />
      ) : (
        <div className="flex flex-wrap items-center gap-3.5 p-3">
          {summary}
          {sendsTask ? <RetryButton onClick={onRetry} /> : null}
        </div>
      )}
    </div>
  );
}

/** Third-party text: all of it, as plain text. Markdown would hide its comments and load its images. */
function SetupPrompt({ prompt, summary }: { prompt: string; summary: ReactNode }) {
  const id = useId();
  const [open, setOpen] = useState(false);
  return (
    <>
      <button
        type="button"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        onClick={() => setOpen(!open)}
        className="group flex w-full items-center gap-3.5 rounded-lg p-3 text-left outline-none transition-colors hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring"
      >
        {summary}
        <ChevronRight
          aria-hidden="true"
          className={cn(
            "size-4 shrink-0 text-muted-foreground/60 transition-transform group-hover:text-foreground",
            open && "rotate-90",
          )}
        />
      </button>
      {open ? (
        <section
          id={id}
          aria-label="Setup prompt"
          className="border-t border-border p-3 font-mono text-xs leading-5 whitespace-pre-wrap break-words"
        >
          {prompt}
        </section>
      ) : null}
    </>
  );
}

function RetryButton({ onClick }: { onClick: () => void }) {
  return (
    <Button type="button" size="sm" variant="outline" onClick={onClick}>
      Try again
    </Button>
  );
}
