import { ChevronRight } from "lucide-react";
import { useState } from "react";
import { ItemKindTile, ItemPreview } from "./item-preview";
import type { MarketplacePackage } from "./marketplace-data";
import type { PackageItem, PackageItemKind } from "./package-content";
import { Block } from "./page-block";

const KIND_TITLES: Record<PackageItemKind, string> = {
  script: "Scripts",
  schedule: "Schedules",
  workflow: "Workflows",
  skill: "Skills",
  app: "Apps",
  "agent profile": "Agent profiles",
};

/** The items of a registry extension that is not installed: names and texts, no code to open. */
export function ListedItems({ pkg }: { pkg: MarketplacePackage }) {
  const items = pkg.listed?.assets.filter((asset) => asset.kind !== "hooks") ?? [];
  if (items.length === 0) return null;
  return (
    <Block title="Items" count={items.length}>
      <ul className="flex flex-col divide-y divide-border border-t border-border">
        {items.map((item) => (
          <li key={`${item.kind}:${item.name}`} className="px-2 py-3.5">
            <p className="break-all text-sm font-medium leading-5">{item.name}</p>
            <p className="text-sm leading-5 text-muted-foreground">
              {[item.kind.replaceAll("-", " "), item.description].filter(Boolean).join(" · ")}
            </p>
          </li>
        ))}
      </ul>
    </Block>
  );
}

/** What the extension installs, one block per kind: scripts, schedules, workflows and so on. */
export function ItemSections({ pkg, items }: { pkg: MarketplacePackage; items: PackageItem[] }) {
  const [selected, setSelected] = useState<PackageItem | null>(null);
  const groups = (Object.keys(KIND_TITLES) as PackageItemKind[])
    .map((kind) => ({ kind, items: items.filter((item) => item.kind === kind) }))
    .filter((group) => group.items.length > 0);
  return (
    <>
      {groups.map((group) => (
        <Block key={group.kind} title={KIND_TITLES[group.kind]} count={group.items.length}>
          <ul className="flex flex-col divide-y divide-border border-t border-border">
            {group.items.map((item) => (
              <li key={item.name}>
                <button
                  type="button"
                  onClick={() => setSelected(item)}
                  className="group flex w-full items-center gap-3.5 rounded-md px-2 py-3.5 text-left outline-none transition-colors hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <ItemKindTile kind={item.kind} />
                  <div className="min-w-0 flex-1">
                    <p className="break-all text-sm font-medium leading-5">{item.name}</p>
                    <p className="text-sm leading-5 text-muted-foreground">{item.description}</p>
                  </div>
                  <ChevronRight
                    aria-hidden="true"
                    className="size-4 shrink-0 text-muted-foreground/60 transition-transform group-hover:translate-x-0.5 group-hover:text-foreground"
                  />
                </button>
              </li>
            ))}
          </ul>
        </Block>
      ))}
      <ItemPreview item={selected} pkg={pkg} onClose={() => setSelected(null)} />
    </>
  );
}
