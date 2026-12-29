import { ChevronRight } from "lucide-react";
import { useState } from "react";
import { MetaItems } from "@/components/shared/meta-items";
import { HookKindTile, HookPreview, hookEventInfo } from "./hook-preview";
import type { MarketplacePackage } from "./marketplace-data";
import type { PackageHook } from "./package-content";

/** The hooks of the extension: when each one runs and what it can do. */
export function HookList({
  pkg,
  hooks,
  error,
}: {
  pkg: MarketplacePackage;
  hooks: PackageHook[];
  error?: string;
}) {
  const [selected, setSelected] = useState<PackageHook | null>(null);

  if (hooks.length === 0) {
    return (
      <p className="border-t border-border pt-4 text-sm text-muted-foreground">
        It has no hooks. It runs only through the items it adds.
      </p>
    );
  }
  return (
    <>
      <ul className="flex flex-col divide-y divide-border border-t border-border">
        {hooks.map((hook) => {
          const info = hookEventInfo(hook.event);
          return (
            <li key={hook.event}>
              <button
                type="button"
                onClick={() => setSelected(hook)}
                className="group flex w-full items-center gap-3.5 rounded-md px-2 py-3.5 text-left outline-none transition-colors hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring"
              >
                <HookKindTile />
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-medium leading-5">{info.when}</p>
                  <MetaItems
                    className="text-sm leading-5 text-muted-foreground"
                    items={[
                      info.can,
                      hook.event && (
                        <span key="event" className="font-mono text-xs">
                          {hook.event}
                        </span>
                      ),
                    ]}
                  />
                </div>
                <ChevronRight
                  aria-hidden="true"
                  className="size-4 shrink-0 text-muted-foreground transition-transform group-hover:translate-x-0.5 group-hover:text-foreground"
                />
              </button>
            </li>
          );
        })}
      </ul>
      <HookPreview hook={selected} pkg={pkg} error={error} onClose={() => setSelected(null)} />
    </>
  );
}
