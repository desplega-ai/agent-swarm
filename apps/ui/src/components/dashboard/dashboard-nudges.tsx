import type { LucideIcon } from "lucide-react";
import { ArrowUpCircle, ExternalLink, Gift, Wrench, X } from "lucide-react";
import { type ReactNode, useState } from "react";
import { Link } from "react-router-dom";
import { useFeatureGate } from "@/api/hooks/use-feature-gate";
import { useStatusContext } from "@/app/status-context";
import { Button } from "@/components/ui/button";
import { useOptionalAgentFs } from "@/contexts/agent-fs-context";
import { useConfig } from "@/hooks/use-config";
import { useDismissibleCard } from "@/hooks/use-dismissible-card";
import { deriveStorageKey } from "@/hooks/use-dismissible-card-key";
import { compareSemver } from "@/lib/semver";
import {
  readTelemetryBannerDismissedAt,
  showTelemetryBanner,
  TELEMETRY_BANNER_CARD_KEY,
} from "@/lib/telemetry-banner";
import { useCan } from "@/lib/use-can";
import { cn } from "@/lib/utils";
import { isWrappedSeason, useWrappedAccess, wrappedYear } from "@/pages/wrapped/data/access";
import { AutomationSetupRows } from "./automation-setup-rows";
import { TelemetryBenchmarkBanner } from "./telemetry-benchmark-banner";

const CURRENT_VERSION = __APP_VERSION__;
/** The agent-fs version this release pins. Guarded: test runs do not define it. */
const PINNED_AGENT_FS_VERSION =
  typeof __AGENT_FS_VERSION__ === "string" ? __AGENT_FS_VERSION__ : null;

/** "v1.150.0 → v1.152.0": the running version, then the one this dashboard expects. */
function versionStep(from: string, to: string): string {
  return `v${from.replace(/^v/, "")} → v${to.replace(/^v/, "")}`;
}

function ReleaseNotesLink({ href }: { href: string }) {
  return (
    <Button asChild size="sm" variant="outline">
      <a href={href} target="_blank" rel="noreferrer">
        <span className="hidden sm:inline">Release notes</span>
        <span className="sm:hidden">Notes</span>
        <ExternalLink aria-hidden="true" />
      </a>
    </Button>
  );
}

export function DashboardNudges() {
  const isAdmin = useCan("config.write.any");
  const { data: status } = useStatusContext();
  const upgradeGate = useFeatureGate(CURRENT_VERSION);
  const upgradeCard = useDismissibleCard(`dashboard-upgrade:${CURRENT_VERSION}`);
  const agentFsVersion = useOptionalAgentFs()?.serverVersion ?? null;
  const agentFsCard = useDismissibleCard(
    `dashboard-agent-fs-upgrade:${PINNED_AGENT_FS_VERSION ?? "unknown"}`,
  );
  const { config } = useConfig();
  const telemetryKey = deriveStorageKey(config.apiUrl, TELEMETRY_BANNER_CARD_KEY);
  const [telemetryDismissedAt, setTelemetryDismissedAt] = useState(() =>
    readTelemetryBannerDismissedAt(telemetryKey),
  );
  // Set by Turn on: keeps the banner up for its profile step once telemetry is on.
  const [telemetryFlowOpen, setTelemetryFlowOpen] = useState(false);
  // Swarm Wrapped: in its season, for a caller who may run the SQL it reads with.
  const now = new Date();
  const wrapped = { year: wrappedYear(now), inSeason: isWrappedSeason(now) };
  const wrappedAccess = useWrappedAccess(wrapped.inSeason);
  const wrappedCard = useDismissibleCard(`dashboard-wrapped:${wrapped.year}`);

  if (!isAdmin) return null;

  const showTelemetry =
    telemetryFlowOpen ||
    showTelemetryBanner({
      telemetryEnabled: status?.telemetry?.enabled,
      isAdmin: true,
      dismissedAt: telemetryDismissedAt,
    });
  function dismissTelemetry() {
    const now = new Date().toISOString();
    try {
      localStorage.setItem(telemetryKey, now);
    } catch {
      // In-memory dismissal still hides it for this session.
    }
    setTelemetryDismissedAt(now);
  }

  const showUpgrade =
    upgradeGate.currentVersion !== null && !upgradeGate.supported && !upgradeCard.dismissed;
  // The connected agent-fs runs an older version than this release pins.
  const showAgentFsUpgrade =
    PINNED_AGENT_FS_VERSION !== null &&
    agentFsVersion !== null &&
    compareSemver(agentFsVersion, PINNED_AGENT_FS_VERSION) < 0 &&
    !agentFsCard.dismissed;
  const waitingAutomations = status?.automations?.filter(
    (automation) => automation.state === "needs_setup",
  );
  const showAutomations = (waitingAutomations?.length ?? 0) > 0;
  const showWrapped = wrapped.inSeason && wrappedAccess === "allowed" && !wrappedCard.dismissed;

  if (!showUpgrade && !showAgentFsUpgrade && !showAutomations && !showTelemetry && !showWrapped) {
    return null;
  }

  return (
    <div className="flex flex-col gap-2">
      {showAutomations && waitingAutomations && waitingAutomations.length > 0 && (
        <NudgeBanner
          priority="primary"
          icon={Wrench}
          title="Automations waiting on setup"
          description={<AutomationSetupRows automations={waitingAutomations} />}
        />
      )}

      {showUpgrade && upgradeGate.currentVersion && (
        <NudgeBanner
          priority="secondary"
          icon={ArrowUpCircle}
          title="Update available"
          description={
            <span className="font-mono text-xs tabular-nums">
              API {versionStep(upgradeGate.currentVersion, CURRENT_VERSION)}
            </span>
          }
          action={
            <ReleaseNotesLink
              href={`https://github.com/desplega-ai/agent-swarm/releases/tag/v${CURRENT_VERSION}`}
            />
          }
          onDismiss={upgradeCard.dismiss}
        />
      )}

      {showAgentFsUpgrade && agentFsVersion && PINNED_AGENT_FS_VERSION && (
        <NudgeBanner
          priority="secondary"
          icon={ArrowUpCircle}
          title="agent-fs update available"
          description={
            <span className="font-mono text-xs tabular-nums">
              {versionStep(agentFsVersion, PINNED_AGENT_FS_VERSION)}
            </span>
          }
          action={
            <ReleaseNotesLink
              href={`https://github.com/desplega-ai/agent-fs/releases/tag/v${PINNED_AGENT_FS_VERSION}`}
            />
          }
          onDismiss={agentFsCard.dismiss}
        />
      )}

      {showWrapped && (
        <NudgeBanner
          priority="secondary"
          icon={Gift}
          title={`Swarm Wrapped ${wrapped.year} is here`}
          description="Your swarm's year, told as a story."
          action={
            <Button asChild size="sm" variant="outline">
              <Link to={`/wrapped/${wrapped.year}`}>Open</Link>
            </Button>
          }
          onDismiss={wrappedCard.dismiss}
        />
      )}

      {showTelemetry && (
        <TelemetryBenchmarkBanner
          onStart={() => setTelemetryFlowOpen(true)}
          onClose={() => setTelemetryFlowOpen(false)}
          onDismiss={dismissTelemetry}
        />
      )}
    </div>
  );
}

export function NudgeBanner({
  priority,
  icon: Icon,
  title,
  description,
  action,
  onDismiss,
}: {
  priority: "primary" | "secondary";
  icon: LucideIcon;
  title: string;
  description?: ReactNode;
  action?: ReactNode;
  onDismiss?: () => void;
}) {
  const isPrimary = priority === "primary";

  return (
    <div
      className={cn(
        "w-full rounded-lg border px-3 py-2.5 shadow-none",
        isPrimary ? "border-primary/30 bg-primary/[0.04]" : "border-border/60 bg-muted/30",
      )}
    >
      <div className="flex items-start gap-2.5 sm:items-center">
        <div
          className={cn(
            "flex size-7 shrink-0 items-center justify-center rounded-md text-xs",
            isPrimary ? "bg-primary/10 text-primary" : "bg-muted text-muted-foreground",
          )}
        >
          <Icon className="size-3.5" aria-hidden="true" />
        </div>

        <div className="min-w-0 flex-1">
          <div className="flex flex-col gap-0.5 sm:flex-row sm:items-baseline sm:gap-2">
            <p className="truncate text-sm font-medium leading-snug text-foreground sm:shrink-0">
              {title}
            </p>
            {description && <div className="text-sm text-muted-foreground">{description}</div>}
          </div>
        </div>

        {(action || onDismiss) && (
          <div className="flex shrink-0 items-start gap-1 sm:items-center">
            {action}
            {onDismiss && (
              <Button
                type="button"
                size="icon-sm"
                variant="ghost"
                onClick={onDismiss}
                aria-label={`Dismiss ${title}`}
                title="Dismiss"
              >
                <X aria-hidden="true" />
              </Button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
