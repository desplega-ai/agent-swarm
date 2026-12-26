import { Boxes, Server } from "lucide-react";
import type { ReactNode } from "react";
import { Navigate, useLocation } from "react-router-dom";
import type { RuntimePool } from "@/api/types";
import { PageSkeleton } from "@/components/shared/page-skeleton";
import { SectionTabs } from "@/components/shared/section-tabs";
import { StatusBadge } from "@/components/shared/status-badge";
import { Badge } from "@/components/ui/badge";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import {
  deliveryLabel,
  isCircuitOpen,
  RUNTIME_LIFECYCLE_LABEL,
  useRuntimePoolsGate,
} from "@/lib/runtime-pools";
import { formatSmartTime } from "@/lib/utils";

export const RUNTIME_POOLS_PATH = "/settings/runtime-pools";
export const RUNTIME_CONTROLLERS_PATH = "/settings/runtime-pools/controllers";

/**
 * Renders the runtime pool pages only while the gate is open. A closed gate
 * (old API, or `RUNTIME_POOLS_ENABLED` off) sends the reader to `/settings`.
 */
export function RuntimePoolsGuard({ children }: { children: ReactNode }) {
  const gate = useRuntimePoolsGate();
  if (gate.loading) return <PageSkeleton />;
  if (!gate.open) return <Navigate to="/settings" replace />;
  return children;
}

/** "Keep while idle", plus how work arrives when the pool does not use the swarm default. */
export function poolModeText(pool: Pick<RuntimePool, "lifecycle" | "delivery">): string {
  const lifecycle = RUNTIME_LIFECYCLE_LABEL[pool.lifecycle];
  return pool.delivery
    ? `${lifecycle}, ${deliveryLabel(pool.delivery).toLowerCase()} delivery`
    : lifecycle;
}

/** Pools and Controllers subnav, shown above both list pages. */
export function RuntimePoolsTabs() {
  const location = useLocation();
  return (
    <SectionTabs
      label="Runtime pools"
      tabs={[
        { title: "Pools", path: RUNTIME_POOLS_PATH, icon: Boxes, end: true },
        { title: "Controllers", path: RUNTIME_CONTROLLERS_PATH, icon: Server },
      ]}
      activePath={location.pathname}
      className="shrink-0"
    />
  );
}

/**
 * Pool health as one chip. Healthy and circuit-open use `StatusBadge`
 * (`healthy` / `unhealthy`). Failures under the circuit threshold have no
 * `StatusBadge` state, so they keep a local warning tag with the count.
 */
export function PoolHealthBadge({
  pool,
}: {
  pool: Pick<RuntimePool, "circuitOpenUntil" | "lastError" | "lastErrorAt" | "consecutiveFailures">;
}) {
  if (isCircuitOpen(pool)) {
    return (
      <Tooltip>
        <TooltipTrigger asChild>
          <span className="inline-flex">
            <StatusBadge status="unhealthy" />
          </span>
        </TooltipTrigger>
        <TooltipContent className="max-w-80">
          Starts no runtimes until {formatSmartTime(pool.circuitOpenUntil as string)}.
          {pool.lastError ? ` Last error: ${pool.lastError}` : ""}
        </TooltipContent>
      </Tooltip>
    );
  }
  if (pool.lastError && pool.consecutiveFailures > 0) {
    return (
      <Tooltip>
        <TooltipTrigger asChild>
          <Badge
            variant="outline"
            size="tag"
            className="border-status-warning/30 text-status-warning-strong"
          >
            {pool.consecutiveFailures} failed
          </Badge>
        </TooltipTrigger>
        <TooltipContent className="max-w-80">{pool.lastError}</TooltipContent>
      </Tooltip>
    );
  }
  return <StatusBadge status="healthy" />;
}
