import { ChevronRight, ShieldCheck } from "lucide-react";
import { lazy, type ReactElement, Suspense, useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { HoverCard, HoverCardContent, HoverCardTrigger } from "@/components/ui/hover-card";
import { cn } from "@/lib/utils";
import { type ComingSoonApp, ComingSoonCard, ComingSoonRow, comingSoonSignup } from "./coming-soon";
import { GiveawaySlide, SANTA_RED } from "./giveaway";
import { InstallButton } from "./install-button";
import {
  accessSummary,
  INSTALL_NEEDS_ADMIN,
  type MarketplacePackage,
  useMayInstall,
} from "./marketplace-data";
import { packageHref, usePackageLinkState } from "./marketplace-nav";
import { OriginBadge, PublisherMark, StatusBadge, VerifiedMark } from "./package-parts";
import { Cover, PackageIcon, useCoverLook } from "./package-visuals";

interface BrowseProps {
  /** Apps that are not here yet, shown after the registry extensions. */
  comingSoon: readonly ComingSoonApp[];
  /** The signup keys that this person has sent. */
  asked: Set<string>;
  onAsk: (app: ComingSoonApp) => void;
  packages: MarketplacePackage[];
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

// ---------------------------------------------------------------------------
// The featured banner: the Giveaway while it runs, then one extension at a time.
// ---------------------------------------------------------------------------

export function FeaturedBanner({
  packages,
  giveaway,
  onInstall,
}: {
  /** None of them is installed. */
  packages: MarketplacePackage[];
  /** Shows the Giveaway first. */
  giveaway: boolean;
  onInstall: (pkg: MarketplacePackage) => void;
}) {
  const linkState = usePackageLinkState();
  const [index, setIndex] = useState(0);
  // The banner holds its extension while the pointer or the keyboard focus is in it: an
  // action must act on the extension that the user sees.
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [signupOpen, setSignupOpen] = useState(false);
  const paused = hovered || focused || signupOpen;
  // `null` is the Giveaway.
  const slides = giveaway ? [null, ...packages] : packages;
  const count = slides.length;

  useEffect(() => {
    if (paused || count < 2) return;
    const timer = setInterval(() => setIndex((value) => (value + 1) % count), 7000);
    return () => clearInterval(timer);
  }, [paused, count]);

  const shown = index % count;
  const pkg = slides[shown] ?? undefined;
  const cover = useCoverLook(pkg);
  const mayInstall = useMayInstall(pkg);
  return (
    <section
      aria-label="Featured extensions"
      className={cn(
        "relative flex flex-col overflow-hidden rounded-xl md:min-h-80",
        pkg && cover.light ? "text-black" : "text-white",
      )}
      style={pkg ? cover.style : { background: SANTA_RED }}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      onFocus={() => setFocused(true)}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setFocused(false);
      }}
    >
      {pkg ? (
        <div className="grid flex-1 items-center gap-5 p-5 md:grid-cols-[minmax(0,1fr)_minmax(0,12rem)] lg:grid-cols-[minmax(0,1fr)_minmax(0,25rem)] md:gap-8 md:px-8 md:pt-7 md:pb-5">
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
              {mayInstall ? (
                <InstallButton
                  className={
                    cover.light
                      ? "bg-black text-white hover:bg-black/85"
                      : "bg-white text-black hover:bg-white/90"
                  }
                  onClick={() => onInstall(pkg)}
                />
              ) : null}
              <Button
                type="button"
                variant="ghost"
                className={cn(
                  cover.light
                    ? "text-black hover:bg-black/10 hover:text-black"
                    : "text-white hover:bg-white/15 hover:text-white",
                  // Alone in the row, its text lines up with the title.
                  !mayInstall && "-ml-3",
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
      ) : (
        <GiveawaySlide signupOpen={signupOpen} onSignupOpenChange={setSignupOpen} />
      )}
      {/* The dots keep their row with one slide: the banner has one height. */}
      <div
        className={cn("relative flex h-5.5 justify-center gap-1.5 pb-4", count < 2 && "invisible")}
      >
        {slides.map((entry, dot) => (
          <button
            key={entry?.name ?? "giveaway"}
            type="button"
            aria-label={`Show ${entry?.title ?? "the Giveaway"}`}
            aria-current={dot === shown ? "true" : undefined}
            onClick={() => setIndex(dot)}
            className={cn(
              "h-1.5 rounded-full transition-[width,background-color] duration-200",
              dot === shown ? "w-6 bg-current" : "w-1.5 bg-current opacity-35 hover:opacity-70",
            )}
          />
        ))}
      </div>
    </section>
  );
}

// ---------------------------------------------------------------------------
// The popup of a list row and of a grid card: the example flow of the extension.
// ---------------------------------------------------------------------------

const PREVIEW_WIDTH = 576;

/** Loaded on the first hover: the graph library is large. The cover shows when it does not load. */
const ExamplePreview = lazy(() =>
  import("./example-flow").then(
    (module) => ({ default: module.ExamplePreview }),
    () => ({ default: ({ pkg }: { pkg: MarketplacePackage }) => <Cover pkg={pkg} /> }),
  ),
);

/**
 * Shows the example flow on hover, or the cover of an extension that has no example. A click ends
 * the hover: without this, the preview can open over the install dialog that the click opened.
 */
function PreviewCard({ pkg, children }: { pkg: MarketplacePackage; children: ReactElement }) {
  const { example } = pkg;
  const [open, setOpen] = useState(false);
  const clicked = useRef(false);
  return (
    <HoverCard
      open={open}
      onOpenChange={(next) => setOpen(next && !clicked.current)}
      openDelay={350}
      closeDelay={60}
    >
      <HoverCardTrigger
        asChild
        onPointerEnter={() => {
          clicked.current = false;
        }}
        onClick={() => {
          clicked.current = true;
          setOpen(false);
        }}
      >
        {children}
      </HoverCardTrigger>
      <HoverCardContent
        side="top"
        align="start"
        collisionPadding={16}
        className="w-80 overflow-hidden p-0"
        style={example ? { width: PREVIEW_WIDTH } : undefined}
      >
        {example ? (
          <Suspense fallback={<div className="h-44 bg-surface" />}>
            <ExamplePreview pkg={pkg} graph={example} width={PREVIEW_WIDTH} />
          </Suspense>
        ) : (
          <Cover pkg={pkg} />
        )}
        <p className="flex items-center gap-1.5 px-3 py-2.5 text-xs text-muted-foreground">
          <ShieldCheck aria-hidden="true" className="size-3.5" />
          {accessSummary(pkg)}
        </p>
      </HoverCardContent>
    </HoverCard>
  );
}

// ---------------------------------------------------------------------------
// List: a calm list, in two columns where the names fit.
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
    <PreviewCard pkg={pkg}>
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
          <p className="line-clamp-2 text-sm leading-5 text-muted-foreground">{pkg.description}</p>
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
    </PreviewCard>
  );
}

export function ListView({ packages, onInstall, comingSoon, asked, onAsk }: BrowseProps) {
  const row = (pkg: MarketplacePackage) => (
    <ListRow key={pkg.name} pkg={pkg} onInstall={onInstall} />
  );
  return (
    <ul className="grid grid-cols-1 gap-x-10 xl:grid-cols-2">
      {packages.filter((pkg) => pkg.origin === "registry").map(row)}
      {comingSoon.map((app) => (
        <ComingSoonRow
          key={app.name}
          app={app}
          done={asked.has(comingSoonSignup(app).key)}
          onAsk={onAsk}
        />
      ))}
      {packages.filter((pkg) => pkg.origin !== "registry").map(row)}
    </ul>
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
  const card = (
    <Card
      interactive
      className="relative gap-0 overflow-hidden p-0"
      onMouseEnter={() => setActive(true)}
      onMouseLeave={() => setActive(false)}
      onFocus={() => setActive(true)}
      onBlur={() => setActive(false)}
    >
      <Cover pkg={pkg} active={active} />
      {pkg.installed ? null : (
        <span className="pointer-events-none absolute top-2 right-2 rounded-md bg-background">
          <OriginBadge pkg={pkg} />
        </span>
      )}
      <div className="flex flex-1 items-start gap-3 p-3">
        <PackageIcon pkg={pkg} size="sm" className="mt-0.5" />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <h2 className="truncate text-sm font-medium leading-5">
              <Link
                to={packageHref(pkg.name)}
                state={linkState}
                className="outline-none after:absolute after:inset-0 after:rounded-[inherit]"
              >
                {pkg.title}
              </Link>
            </h2>
            <VerifiedMark pkg={pkg} />
          </div>
          <p className="line-clamp-2 text-xs leading-5 text-muted-foreground">{pkg.description}</p>
          <MetaLine pkg={pkg} className="mt-0.5 text-xs leading-5 text-muted-foreground/80" />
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
          {pkg.installed ? (
            <StatusBadge pkg={pkg} />
          ) : !mayInstall ? null : (
            <Button type="button" size="xs" variant="outline" onClick={() => onInstall(pkg)}>
              Install
            </Button>
          )}
        </span>
      </div>
    </Card>
  );
  // The card already shows the cover: without an example there is nothing more to preview.
  return pkg.example ? <PreviewCard pkg={pkg}>{card}</PreviewCard> : card;
}

export function GridView({ packages, onInstall, comingSoon, asked, onAsk }: BrowseProps) {
  const card = (pkg: MarketplacePackage) => (
    <GridCard key={pkg.name} pkg={pkg} onInstall={onInstall} />
  );
  return (
    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
      {packages.filter((pkg) => pkg.origin === "registry").map(card)}
      {comingSoon.map((app) => (
        <ComingSoonCard
          key={app.name}
          app={app}
          done={asked.has(comingSoonSignup(app).key)}
          onAsk={onAsk}
        />
      ))}
      {packages.filter((pkg) => pkg.origin !== "registry").map(card)}
    </div>
  );
}
