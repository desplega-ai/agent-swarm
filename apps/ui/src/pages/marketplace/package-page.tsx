import {
  ArrowLeft,
  CircleAlert,
  LayoutGrid,
  PackageX,
  Settings2,
  TriangleAlert,
} from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { useUiTelemetryOnce } from "@/api/hooks/use-ui-telemetry";
import { FeatureFlagRoute } from "@/components/layout/feature-flag-route";
import { EmptyState } from "@/components/shared/empty-state";
import { ImageWithFallback } from "@/components/shared/image-with-fallback";
import { MarkdownView } from "@/components/shared/markdown-view";
import { PageSkeleton } from "@/components/shared/page-skeleton";
import { AlertCallout } from "@/components/ui/alert-callout";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { useCanSeeHref } from "@/lib/command-palette/routes-context";
import { assetHref } from "@/lib/managed-assets";
import { MARKETPLACE_NAME } from "@/lib/marketplace-name";
import { cn } from "@/lib/utils";
import { ExampleFlow } from "./example-flow";
import { HookList } from "./hook-list";
import { InstallButton } from "./install-button";
import { ItemSections } from "./item-sections";
import {
  hasHooks,
  INSTALL_NEEDS_ADMIN,
  type MarketplacePackage,
  useMarketplacePackage,
  useMayInstall,
} from "./marketplace-data";
import { MANAGE_LINK_STATE, useBrowseHref } from "./marketplace-nav";
import { NextStep } from "./next-step";
import { type PackageDetailData, usePackageContent } from "./package-content";
import {
  AccessList,
  EnableSwitch,
  InstallDialog,
  NeedsList,
  NeverList,
  OriginBadge,
  PublisherMark,
  StatusBadge,
  VerifiedMark,
} from "./package-parts";
import { coverSrcOf, PackageIcon, useCoverLook } from "./package-visuals";
import { Block, LoadFailed } from "./page-block";
import { RelatedPackages } from "./related-packages";
import { SetupNote, usePackageSetup } from "./setup-note";
import { UninstallButton } from "./uninstall-button";
import { UpdatePanel } from "./update-panel";

const SMALL_CAPS =
  "font-mono text-[10px] font-bold uppercase tracking-[0.08em] text-muted-foreground";

/** The origin of an extension, as the telemetry catalog names it. */
const TELEMETRY_SOURCES = {
  "built-in": "catalog",
  registry: "registry",
  custom: "inline",
} as const;

function SettingsList({ pkg }: { pkg: MarketplacePackage }) {
  return (
    <>
      <ul className="flex flex-col divide-y divide-border border-t border-border">
        {pkg.settings.map((setting) => (
          <li
            key={setting.key}
            className="flex flex-col gap-0.5 py-3 sm:flex-row sm:items-baseline sm:gap-4"
          >
            <span className="font-mono text-xs sm:w-40 sm:shrink-0">
              {setting.key}
              {setting.required ? <span className="text-primary"> *</span> : null}
            </span>
            <span className="min-w-0 flex-1 text-sm leading-5 text-muted-foreground">
              {setting.hint}
            </span>
            <span className="font-mono text-xs text-muted-foreground">
              {setting.required ? "required" : setting.defaultValue}
            </span>
          </li>
        ))}
      </ul>
      {pkg.moreSettings ? (
        <p className="text-xs text-muted-foreground">
          And {pkg.moreSettings} more settings with defaults.
        </p>
      ) : null}
    </>
  );
}

/** The installed version, or the version that an install gives. */
function shownVersion(pkg: MarketplacePackage): string {
  return pkg.update?.from ?? pkg.version;
}

function facts(pkg: MarketplacePackage): [string, ReactNode][] {
  const [source, updates] = {
    "built-in": [
      pkg.installed && !pkg.installed.confirmed
        ? "Installed before sources were recorded"
        : "Shipped with this server",
      "With the server version",
    ],
    registry: ["The extension registry", "From the registry"],
    custom: ["Installed on this swarm only", "Manual"],
  }[pkg.origin];
  return [
    ["Version", shownVersion(pkg)],
    ["Publisher", <PublisherMark key="publisher" pkg={pkg} check />],
    ["Source", source],
    ["Category", pkg.category],
    ["Updates", updates],
  ];
}

/** What the extension may do now, or what an install would allow. */
function AccessSection({
  pkg,
  grants,
  onRetry,
}: {
  pkg: MarketplacePackage;
  grants: PackageDetailData["grants"];
  onRetry: () => void;
}) {
  if (pkg.installed?.legacy) {
    return (
      <p className="flex items-start gap-2.5 text-sm leading-5">
        <TriangleAlert
          aria-hidden="true"
          className="mt-0.5 size-4 shrink-0 text-status-warning-strong"
        />
        It runs as an agent with Lead rights. The install is from before extensions had their own
        permissions.
      </p>
    );
  }
  if (!pkg.installed) {
    return <AccessList operations={pkg.operations} afterInstall={pkg.permissionsAfterInstall} />;
  }
  if (grants === undefined) return <Skeleton className="h-16 w-full" />;
  if (grants === null) {
    return (
      <div className="flex flex-col items-start gap-2 text-sm leading-5 text-muted-foreground">
        <p>The server did not give its permissions. Manage shows them too.</p>
        <Button type="button" size="sm" variant="outline" onClick={onRetry}>
          Try again
        </Button>
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-2.5">
      <AccessList operations={grants.granted} />
      {grants.ungranted.length > 0 ? (
        <p className="text-xs leading-5 text-status-warning-strong">
          Its code also calls {grants.ungranted.join(", ")}. An admin can allow that in Manage.
        </p>
      ) : null}
    </div>
  );
}

/**
 * The side panel: what the extension may do, what it needs, and the main action. From `lg` up
 * it fills the height of the page and stays in view while the content scrolls.
 */
function AccessPanel({
  pkg,
  hooks,
  grants,
  onRetry,
  onInstall,
}: {
  pkg: MarketplacePackage;
  hooks: boolean;
  grants: PackageDetailData["grants"];
  onRetry: () => void;
  onInstall: () => void;
}) {
  const mayInstall = useMayInstall(pkg);
  const canSeeHref = useCanSeeHref();
  const manageHref = `/settings/extensions/${pkg.installed?.id}`;
  return (
    <Card className="gap-0 overflow-hidden p-0 lg:sticky lg:top-[5.5rem] lg:h-[calc(100cqh-6.5rem)]">
      <div className="border-b border-border px-4 py-3">
        <h2 className="text-sm font-medium">What it may do</h2>
        <p className="mt-0.5 text-xs leading-5 text-muted-foreground">
          {pkg.installed
            ? "Its swarm API permissions now."
            : pkg.permissionsAfterInstall
              ? "Its swarm API permissions."
              : "The install grants these swarm API operations."}
        </p>
      </div>

      {/* No second scrollbar next to the one of the page: the content fits in most windows. */}
      <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-4 py-4 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
        <AccessSection pkg={pkg} grants={grants} onRetry={onRetry} />
        {/* A legacy install acts as an agent with Lead rights: these limits do not hold for it. */}
        {pkg.installed?.legacy ? null : (
          <div className="border-t border-border pt-3">
            <h3 className={cn(SMALL_CAPS, "mb-2.5")}>Limits</h3>
            <NeverList hooks={hooks} />
          </div>
        )}
        <div className="border-t border-border pt-3">
          <h3 className={cn(SMALL_CAPS, "mb-2.5")}>Needs</h3>
          <NeedsList pkg={pkg} />
        </div>
        <div className="border-t border-border pt-3">
          <h3 className={cn(SMALL_CAPS, "mb-2.5")}>Details</h3>
          <dl className="flex flex-col gap-2 text-sm">
            {facts(pkg).map(([label, value]) => (
              <div key={label} className="flex items-center justify-between gap-4">
                <dt className="text-muted-foreground">{label}</dt>
                <dd className="flex min-w-0 justify-end text-right">{value}</dd>
              </div>
            ))}
          </dl>
        </div>
      </div>

      <div className="flex items-center gap-2 border-t border-border p-3">
        {pkg.installed ? (
          <>
            <EnableSwitch pkg={pkg} installed={pkg.installed} />
            {canSeeHref(manageHref) ? (
              <Button type="button" variant="outline" className="flex-1" asChild>
                <Link to={manageHref} state={MANAGE_LINK_STATE}>
                  <Settings2 />
                  Manage
                </Link>
              </Button>
            ) : (
              <p className="w-full py-1.5 text-center text-sm text-muted-foreground">
                An admin can change it.
              </p>
            )}
            <UninstallButton pkg={pkg} installed={pkg.installed} />
          </>
        ) : mayInstall ? (
          <InstallButton className="w-full" onClick={onInstall} />
        ) : (
          <p className="w-full py-1.5 text-center text-sm text-muted-foreground">
            {INSTALL_NEEDS_ADMIN}. Send them the link of this page.
          </p>
        )}
      </div>
    </Card>
  );
}

/** The route: the page shows only while the `AS_FF_MARKETPLACE` feature flag is on. */
export default function MarketplacePackagePage() {
  return (
    <FeatureFlagRoute flag="MARKETPLACE">
      <PackageDetail />
    </FeatureFlagRoute>
  );
}

function PackageDetail() {
  const browseHref = useBrowseHref();
  const { name } = useParams<{ name: string }>();
  const { pkg, packages, isLoading, ready, error, retry, registryError, retryRegistry } =
    useMarketplacePackage(name);
  const [installOpen, setInstallOpen] = useState(false);
  const [failedCover, setFailedCover] = useState<string>();
  const mayInstall = useMayInstall(pkg);
  const cover = useCoverLook(pkg);
  const detail = usePackageContent(pkg);
  const { content, grants } = detail;
  const { setup, retry: retrySetup } = usePackageSetup(pkg);
  const canSeeHref = useCanSeeHref();

  // A link to another extension keeps this page mounted: start it at the top again.
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs when the extension changes
  useEffect(() => {
    document.getElementById("main-content")?.scrollTo(0, 0);
    document.getElementById("marketplace-package")?.scrollTo(0, 0);
  }, [name]);

  useUiTelemetryOnce(ready ? pkg?.name : undefined, {
    event: "extension.viewed",
    properties: {
      extension_name: pkg?.name ?? "",
      extension_source: TELEMETRY_SOURCES[pkg?.origin ?? "custom"],
    },
  });

  if (isLoading) return <PageSkeleton />;
  // Without both lists the page knows neither the extension nor its state: no action, no
  // "not found".
  if (!ready) return <LoadFailed error={error} onRetry={retry} />;

  if (!pkg) {
    return (
      <div className="flex min-h-0 flex-1 flex-col gap-4">
        <Button type="button" size="sm" variant="ghost" className="-ml-2 self-start" asChild>
          <Link to={browseHref}>
            <ArrowLeft />
            {MARKETPLACE_NAME}
          </Link>
        </Button>
        {registryError ? (
          <EmptyState
            icon={CircleAlert}
            title="The extension did not load"
            description={registryError.message}
            action={
              <Button type="button" size="sm" variant="outline" onClick={retryRegistry}>
                Try again
              </Button>
            }
          />
        ) : (
          <EmptyState
            icon={PackageX}
            title="Extension not found"
            description={`The ${MARKETPLACE_NAME} has no extension named ${name ?? ""}.`}
          />
        )}
      </div>
    );
  }

  const heroImage = coverSrcOf(pkg);
  const apps = detail.apps
    .map((app) => ({ ...app, href: assetHref("app", app.id) }))
    .filter((app) => canSeeHref(app.href));
  const { example } = pkg;
  const Icon = pkg.icon;
  const enableWarning =
    pkg.enableWarning && !pkg.installed?.enabled ? (
      <AlertCallout tone="warning">{pkg.enableWarning}</AlertCallout>
    ) : null;
  const showCover = heroImage !== undefined && heroImage !== failedCover;

  return (
    // From `lg` up the shell does not scroll, so this page does, and the side panel takes its
    // height from this box (`cqh`). Below `lg` the shell scrolls.
    <div
      id="marketplace-package"
      className="flex min-h-0 flex-1 flex-col lg:overflow-y-auto lg:pr-2 lg:[container-type:size] [&>*]:shrink-0"
    >
      {/* Sticky: the name and the main action stay while the page scrolls. Opaque: content scrolls
          under its left part only, so a see-through header shows a band that ends at the panel. */}
      <header className="sticky top-0 z-20 -mx-1 mb-6 flex items-center gap-3 border-b border-border bg-background px-1 py-3">
        <Button type="button" size="icon-sm" variant="ghost" className="shrink-0" asChild>
          <Link to={browseHref} aria-label={`Back to the ${MARKETPLACE_NAME}`}>
            <ArrowLeft />
          </Link>
        </Button>
        <PackageIcon pkg={pkg} />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <h1 className="truncate text-base font-semibold leading-6">{pkg.title}</h1>
            <VerifiedMark pkg={pkg} className="size-4" />
            <StatusBadge pkg={pkg} />
          </div>
          <p className="flex min-w-0 items-center gap-1.5 font-mono text-[11px] leading-4 text-muted-foreground">
            <span className="truncate">
              {pkg.name} · {shownVersion(pkg)} · by
            </span>
            <PublisherMark pkg={pkg} />
          </p>
        </div>
        <div className="hidden shrink-0 items-center gap-1.5 md:flex">
          <OriginBadge pkg={pkg} />
          <Badge variant="secondary" size="tag">
            {pkg.category}
          </Badge>
        </div>
        {/* A phone has no side panel in view, so the header carries the action there. */}
        <div className="flex shrink-0 items-center gap-2 lg:hidden">
          {pkg.installed ? (
            <EnableSwitch pkg={pkg} installed={pkg.installed} />
          ) : mayInstall ? (
            <InstallButton onClick={() => setInstallOpen(true)} />
          ) : null}
        </div>
      </header>

      <div className="grid grid-cols-1 gap-8 pb-8 lg:grid-cols-[minmax(0,1fr)_22rem] lg:gap-x-10">
        <div className="flex min-w-0 flex-col gap-6 lg:col-start-1">
          {/* Once it is installed, the next step comes first, next to what a person must know for it. */}
          {pkg.installed ? <NextStep pkg={pkg} installed={pkg.installed} /> : null}
          {pkg.installed ? enableWarning : null}
          {/* The hero: what the extension does, next to its cover image. */}
          {pkg.highlights.length > 0 ? (
            <div
              className={cn(
                "grid items-center gap-6 rounded-xl p-5 md:p-7",
                showCover && "md:grid-cols-[minmax(0,1fr)_minmax(0,19rem)]",
              )}
              style={cover.style}
            >
              <div
                className={cn(
                  "flex min-w-0 flex-col gap-2.5",
                  showCover ? "items-start" : "items-center py-4",
                )}
              >
                {pkg.highlights.map((highlight) => (
                  <div
                    key={highlight}
                    className="flex max-w-full items-center gap-2.5 rounded-xl bg-white/90 px-4 py-2.5 text-sm text-black shadow-sm"
                  >
                    <Icon aria-hidden="true" className="size-4 shrink-0" />
                    <span className="min-w-0">{highlight}</span>
                  </div>
                ))}
              </div>
              {showCover ? (
                <ImageWithFallback
                  src={heroImage}
                  alt=""
                  fallback={null}
                  onError={() => setFailedCover(heroImage)}
                  className="aspect-video w-full rounded-lg object-cover shadow-lg ring-1 ring-black/10"
                />
              ) : null}
            </div>
          ) : null}
          <p className="text-[15px] leading-7">{pkg.description}</p>
          {apps.length > 0 ? (
            <div className="flex flex-wrap gap-2">
              {apps.map((app) => (
                <Button
                  key={app.id}
                  type="button"
                  // While the extension is off, turning it on is the main action.
                  variant={pkg.installed?.enabled ? "default" : "outline"}
                  asChild
                >
                  <Link to={app.href}>
                    <LayoutGrid />
                    {apps.length === 1 ? "Open app" : `Open ${app.name}`}
                  </Link>
                </Button>
              ))}
            </div>
          ) : null}
          {pkg.installed ? null : enableWarning}
          {pkg.installed?.pendingVersion ? (
            <AlertCallout tone="neutral" role="note">
              A stored version above the active one exists. Manage shows the versions and activates
              one.
            </AlertCallout>
          ) : null}
          <UpdatePanel pkg={pkg} granted={grants?.granted} />
        </div>

        <aside className="min-w-0 lg:col-start-2 lg:row-span-2 lg:row-start-1">
          <AccessPanel
            pkg={pkg}
            hooks={content ? content.hooks.length > 0 : hasHooks(pkg)}
            grants={grants}
            onRetry={detail.retry}
            onInstall={() => setInstallOpen(true)}
          />
        </aside>

        <div className="flex min-w-0 flex-col gap-8 lg:col-start-1">
          {example ? (
            <Block title="Example">
              <ExampleFlow pkg={pkg} graph={example} />
            </Block>
          ) : null}
          {setup ? (
            <Block title="Setup">
              <SetupNote setup={setup} onRetry={retrySetup} />
            </Block>
          ) : null}

          {content === undefined ? <Skeleton className="h-28 w-full" /> : null}
          {detail.error ? (
            <AlertCallout tone="error">
              <span className="flex flex-wrap items-center justify-between gap-2">
                {detail.error}
                <Button type="button" size="sm" variant="outline" onClick={detail.retry}>
                  Try again
                </Button>
              </span>
            </AlertCallout>
          ) : null}
          {content === null && !detail.error ? (
            <AlertCallout tone="neutral" role="note">
              This dashboard has no files of version {pkg.version}, so it cannot show its hooks and
              its items. It shows them when the dashboard and the server are on the same release.
            </AlertCallout>
          ) : null}
          {content ? (
            <>
              <Block title="Hooks" count={content.hooks.length}>
                <HookList pkg={pkg} hooks={content.hooks} error={detail.error} />
              </Block>
              <ItemSections pkg={pkg} items={content.items} error={detail.error} />
            </>
          ) : null}

          {pkg.settings.length > 0 ? (
            <Block title="Settings" count={pkg.settings.length + pkg.moreSettings}>
              <SettingsList pkg={pkg} />
            </Block>
          ) : null}

          {pkg.readme ? (
            <Block title="Readme">
              <div className="min-w-0 border-t border-border pt-4 text-sm">
                <MarkdownView text={pkg.readme} normalizeSoftBreaks={false} />
              </div>
            </Block>
          ) : null}

          <RelatedPackages pkg={pkg} packages={packages} />
        </div>
      </div>

      <InstallDialog pkg={pkg} open={installOpen} onOpenChange={setInstallOpen} />
    </div>
  );
}
