import { ChevronRight, Download, type LucideIcon, ShieldCheck } from "lucide-react";
import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { HoverCard, HoverCardContent, HoverCardTrigger } from "@/components/ui/hover-card";
import { cn } from "@/lib/utils";
import { InstallButton } from "./install-button";
import {
  accessSummary,
  INSTALL_NEEDS_ADMIN,
  type MarketplaceGroups,
  type MarketplacePackage,
  useMayInstall,
} from "./marketplace-data";
import { packageHref, usePackageLinkState } from "./marketplace-nav";
import { OriginBadge, PublisherMark, StatusBadge, VerifiedMark } from "./package-parts";
import { Cover, PackageIcon, useCoverLook } from "./package-visuals";

export interface BrowseSection {
  key: keyof MarketplaceGroups;
  title: string;
  note: string;
  icon: LucideIcon;
  packages: MarketplacePackage[];
}

interface BrowseProps {
  sections: BrowseSection[];
  onInstall: (pkg: MarketplacePackage) => void;
}

/** "Hooks, 1 script · By Agent Swarm", with the logo of the publisher. */
function MetaLine({ pkg, className }: { pkg: MarketplacePackage; className?: string }) {
  return (
    <p className={cn("flex min-w-0 items-center gap-1", className)}>
      <span className="truncate">{pkg.kinds.join(", ") || "No items"} · By</span>
      <PublisherMark pkg={pkg} />
    </p>
  );
}

function SectionHeading({ section }: { section: BrowseSection }) {
  return (
    <div className="min-w-0">
      <h2 className="flex items-center gap-2 text-base font-medium">
        {section.title}
        <span className="font-mono text-xs font-normal text-muted-foreground">
          {section.packages.length}
        </span>
      </h2>
      <p className="mt-0.5 text-xs leading-5 text-muted-foreground">{section.note}</p>
    </div>
  );
}

// ---------------------------------------------------------------------------
// The featured banner: one extension at a time.
// ---------------------------------------------------------------------------

export function FeaturedBanner({
  packages,
  onInstall,
}: {
  packages: MarketplacePackage[];
  onInstall: (pkg: MarketplacePackage) => void;
}) {
  const linkState = usePackageLinkState();
  const [index, setIndex] = useState(0);
  // The banner holds its extension while the pointer or the keyboard focus is in it: an
  // action must act on the extension that the user sees.
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const paused = hovered || focused;
  const count = packages.length;

  useEffect(() => {
    if (paused || count < 2) return;
    const timer = setInterval(() => setIndex((value) => (value + 1) % count), 7000);
    return () => clearInterval(timer);
  }, [paused, count]);

  const pkg = packages[index % count];
  const cover = useCoverLook(pkg);
  if (!pkg) return null;
  return (
    <section
      aria-label="Featured extensions"
      className={cn(
        "relative overflow-hidden rounded-xl",
        cover.light ? "text-black" : "text-white",
      )}
      style={cover.style}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      onFocus={() => setFocused(true)}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setFocused(false);
      }}
    >
      <div className="grid items-center gap-5 p-5 md:grid-cols-[minmax(0,1fr)_minmax(0,20rem)] md:gap-8 md:px-8 md:pt-7 md:pb-5">
        <div className="flex min-w-0 flex-col items-start gap-3">
          <span className="font-mono text-[10px] font-bold uppercase tracking-[0.08em] opacity-65">
            Featured
          </span>
          <div className="flex items-center gap-3">
            <PackageIcon
              pkg={pkg}
              size="lg"
              className={cover.light ? "shadow-md ring-black/10" : "ring-white/40"}
            />
            <h2 className="text-2xl font-semibold leading-8">{pkg.title}</h2>
          </div>
          {/* Two lines always, so that the banner keeps one height from extension to extension. */}
          <p className="line-clamp-2 min-h-12 max-w-xl text-sm leading-6 opacity-85">
            {pkg.description}
          </p>
          <div className="mt-1 flex flex-wrap items-center gap-2">
            {pkg.installed ? null : (
              <InstallButton
                className={
                  cover.light
                    ? "bg-black text-white hover:bg-black/85"
                    : "bg-white text-black hover:bg-white/90"
                }
                onClick={() => onInstall(pkg)}
              />
            )}
            <Button
              type="button"
              variant="ghost"
              className={cn(
                cover.light
                  ? "text-black hover:bg-black/10 hover:text-black"
                  : "text-white hover:bg-white/15 hover:text-white",
                // Alone in the row, its text lines up with the title.
                pkg.installed && "-ml-3",
              )}
              asChild
            >
              <Link to={packageHref(pkg.name)} state={linkState}>
                See the extension
                <ChevronRight />
              </Link>
            </Button>
          </div>
        </div>
        <Cover
          key={pkg.name}
          pkg={pkg}
          className={cn(
            "rounded-lg shadow-lg ring-1",
            cover.light ? "ring-black/10" : "ring-white/20",
          )}
        />
      </div>
      <div className="flex justify-center gap-1.5 pb-4">
        {packages.map((entry, dot) => (
          <button
            key={entry.name}
            type="button"
            aria-label={`Show ${entry.title}`}
            aria-current={dot === index ? "true" : undefined}
            onClick={() => setIndex(dot)}
            className={cn(
              "h-1.5 rounded-full transition-[width,background-color] duration-200",
              dot === index ? "w-6 bg-current" : "w-1.5 bg-current opacity-35 hover:opacity-70",
            )}
          />
        ))}
      </div>
    </section>
  );
}

// ---------------------------------------------------------------------------
// List: a calm two-column list. The cover shows in a hover card.
// ---------------------------------------------------------------------------

function ListRow({
  pkg,
  onInstall,
}: {
  pkg: MarketplacePackage;
  onInstall: (pkg: MarketplacePackage) => void;
}) {
  const linkState = usePackageLinkState();
  const mayInstall = useMayInstall(pkg);
  return (
    <HoverCard openDelay={350} closeDelay={60}>
      <HoverCardTrigger asChild>
        <li className="group relative flex items-start gap-3.5 border-b border-border py-4">
          <PackageIcon pkg={pkg} />
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5">
              <Link
                to={packageHref(pkg.name)}
                state={linkState}
                className="truncate text-sm font-medium leading-5 outline-none after:absolute after:inset-0 group-hover:underline"
              >
                {pkg.title}
              </Link>
              <VerifiedMark pkg={pkg} />
              {pkg.installed ? null : <OriginBadge pkg={pkg} />}
            </div>
            <p className="truncate text-sm leading-5 text-muted-foreground">{pkg.description}</p>
            <MetaLine pkg={pkg} className="mt-0.5 text-xs leading-5 text-muted-foreground/80" />
          </div>
          <div className="relative z-10 shrink-0 self-center">
            {pkg.installed ? (
              <StatusBadge pkg={pkg} />
            ) : !mayInstall ? (
              <span className="block w-20 text-right text-xs leading-4 text-muted-foreground">
                {INSTALL_NEEDS_ADMIN}
              </span>
            ) : (
              <Button type="button" size="sm" variant="outline" onClick={() => onInstall(pkg)}>
                Install
              </Button>
            )}
          </div>
        </li>
      </HoverCardTrigger>
      <HoverCardContent side="top" align="start" className="w-80 overflow-hidden p-0">
        <Cover pkg={pkg} />
        <p className="flex items-center gap-1.5 px-3 py-2.5 text-xs text-muted-foreground">
          <ShieldCheck aria-hidden="true" className="size-3.5" />
          {accessSummary(pkg)}
        </p>
      </HoverCardContent>
    </HoverCard>
  );
}

export function ListView({ sections, onInstall }: BrowseProps) {
  return (
    <div className="flex flex-col gap-9">
      {sections.map((section) => (
        <section key={section.key}>
          <SectionHeading section={section} />
          <ul className="mt-1 grid grid-cols-1 gap-x-10 md:grid-cols-2">
            {section.packages.map((pkg) => (
              <ListRow key={pkg.name} pkg={pkg} onInstall={onInstall} />
            ))}
          </ul>
        </section>
      ))}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Grid: a small cover on each card.
// ---------------------------------------------------------------------------

function GridCard({
  pkg,
  onInstall,
}: {
  pkg: MarketplacePackage;
  onInstall: (pkg: MarketplacePackage) => void;
}) {
  const linkState = usePackageLinkState();
  const mayInstall = useMayInstall(pkg);
  const [active, setActive] = useState(false);
  return (
    <Card
      interactive
      className="relative gap-0 overflow-hidden p-0"
      onMouseEnter={() => setActive(true)}
      onMouseLeave={() => setActive(false)}
      onFocus={() => setActive(true)}
      onBlur={() => setActive(false)}
    >
      <Cover pkg={pkg} active={active} />
      <div className="flex items-start gap-3 p-3">
        <PackageIcon pkg={pkg} size="sm" className="mt-0.5" />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <h3 className="truncate text-sm font-medium leading-5">
              <Link
                to={packageHref(pkg.name)}
                state={linkState}
                className="outline-none after:absolute after:inset-0 after:rounded-[inherit]"
              >
                {pkg.title}
              </Link>
            </h3>
            <VerifiedMark pkg={pkg} />
          </div>
          <MetaLine pkg={pkg} className="text-xs leading-5 text-muted-foreground/80" />
        </div>
      </div>
      <div className="flex min-h-11 items-center justify-between gap-2 border-t border-border px-3 py-2">
        <span className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
          <ShieldCheck
            aria-hidden="true"
            className={cn(
              "size-3.5 shrink-0",
              pkg.operations?.length === 0 &&
                !pkg.installed?.legacy &&
                (!pkg.installed || pkg.installed.confirmed) &&
                "text-status-success-strong",
            )}
          />
          <span className="truncate">
            {pkg.installed || mayInstall ? accessSummary(pkg) : INSTALL_NEEDS_ADMIN}
          </span>
        </span>
        <span className="relative z-10 flex shrink-0 items-center gap-1.5">
          {pkg.installed ? null : <OriginBadge pkg={pkg} />}
          {pkg.installed ? (
            <StatusBadge pkg={pkg} />
          ) : !mayInstall ? null : (
            <Button type="button" size="xs" variant="outline" onClick={() => onInstall(pkg)}>
              <Download />
              Install
            </Button>
          )}
        </span>
      </div>
    </Card>
  );
}

export function GridView({ sections, onInstall }: BrowseProps) {
  return (
    <div className="flex flex-col gap-9">
      {sections.map((section) => (
        <section key={section.key} className="flex flex-col gap-3">
          <SectionHeading section={section} />
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
            {section.packages.map((pkg) => (
              <GridCard key={pkg.name} pkg={pkg} onInstall={onInstall} />
            ))}
          </div>
        </section>
      ))}
    </div>
  );
}
