/**
 * The daily `org.snapshot` event and the hourly telemetry ticker.
 *
 * A user count is org state, not a fact about an event, so it travels in one
 * row per install per day instead of in `context` on every event. The snapshot
 * carries counts only: no names, no emails, no user IDs.
 *
 * API server only. Workers never import this file.
 */

import { getStorage } from "./be/storage";
import {
  isTelemetryReady,
  setTelemetryFunctionResolver,
  setTelemetryRoleResolver,
  telemetry,
} from "./telemetry";
import { flushOrgActivity } from "./telemetry-activity";
import type { PropsFor } from "./telemetry-contract";
import {
  cachedUserFunction,
  cachedUserRole,
  configureOrgDomainPersistence,
  recomputeOrgDomain,
} from "./telemetry-identity";
import { scrubSecrets } from "./utils/secret-scrubber";

export type OrgSnapshot = PropsFor<"org.snapshot">;

export const LAST_SNAPSHOT_KEY = "telemetry_last_snapshot_at";
const ORG_DOMAIN_KEY = "telemetry_org_domain";
const FIRST_SNAPSHOT_DELAY_MS = 60_000;
const TICK_INTERVAL_MS = 60 * 60_000;
const SNAPSHOT_INTERVAL_MS = 24 * 60 * 60_000;
const ACTIVE_WINDOW_MS = 7 * 24 * 60 * 60_000;

/** Identity kinds that get their own `users_linked_*` counter. Every other kind sums into `users_linked_other`. */
const NAMED_LINK_KINDS = ["slack", "github", "gitlab", "linear", "jira"] as const;

/** Snapshot fields newer than the receiver's catalog may be. */
const OBJECT_COUNT_KEYS = [
  "sheets_total",
  "sheets_created_7d",
  "sheets_edited_7d",
  "boards_total",
  "boards_created_7d",
  "boards_edited_7d",
] as const satisfies readonly (keyof OrgSnapshot)[];

/** Read-only aggregates over the user, token, identity, task, agent and primitive-object tables. */
async function collectOrgSnapshot(now = Date.now()): Promise<OrgSnapshot> {
  const users = getStorage().repos.users;
  const linked = (kind: string) => users.countActiveUsersLinked(kind);
  const since = new Date(now - ACTIVE_WINDOW_MS).toISOString();
  const [
    usersTotal,
    usersSuspended,
    usersAdmin,
    usersWithLogin,
    slack,
    github,
    gitlab,
    linear,
    jira,
    other,
    usersActive7d,
    agentsTotal,
    sheets,
    boards,
  ] = await Promise.all([
    users.countUsersByStatus("active"),
    users.countUsersByStatus("suspended"),
    users.countActiveGrantAllUsers(),
    users.countActiveUsersWithLogin(),
    linked("slack"),
    linked("github"),
    linked("gitlab"),
    linked("linear"),
    linked("jira"),
    users.countActiveUsersLinkedOutside(NAMED_LINK_KINDS),
    getStorage().repos.tasks.countDistinctRequestersSince(since),
    getStorage().repos.agents.countAllAgents(),
    getStorage().repos.pages.countObjectsActivity("sheet", since),
    getStorage().repos.pages.countObjectsActivity("board", since),
  ]);
  return {
    users_total: usersTotal,
    users_suspended: usersSuspended,
    users_admin: usersAdmin,
    users_with_login: usersWithLogin,
    users_linked_slack: slack,
    users_linked_github: github,
    users_linked_gitlab: gitlab,
    users_linked_linear: linear,
    users_linked_jira: jira,
    users_linked_other: other,
    users_active_7d: usersActive7d,
    agents_total: agentsTotal,
    sheets_total: sheets.total,
    sheets_created_7d: sheets.created,
    sheets_edited_7d: sheets.edited,
    boards_total: boards.total,
    boards_created_7d: boards.created,
    boards_edited_7d: boards.edited,
  };
}

export interface SnapshotDeps {
  getConfig: (key: string) => Promise<string | undefined> | string | undefined;
  setConfig: (key: string, value: string) => Promise<void> | void;
  now?: () => number;
}

let inFlight: Promise<boolean> | null = null;

/**
 * Send one `org.snapshot` when 24 h have passed since the last one.
 * `swarm_config.telemetry_last_snapshot_at` records the send time, so a restart
 * does not send twice in a day. Returns true when an event was sent. Never
 * throws. Sends nothing (and records nothing) when telemetry is off or not yet
 * identified, so the next tick retries.
 */
export function emitOrgSnapshotIfDue(deps: SnapshotDeps): Promise<boolean> {
  if (inFlight) return inFlight;
  inFlight = (async () => {
    try {
      if (!isTelemetryReady()) return false;
      const now = (deps.now ?? Date.now)();
      const lastRaw = await deps.getConfig(LAST_SNAPSHOT_KEY);
      const last = lastRaw ? Date.parse(lastRaw) : Number.NaN;
      if (Number.isFinite(last) && now - last < SNAPSHOT_INTERVAL_MS) return false;
      const snapshot = await collectOrgSnapshot(now);
      // Record first: a crash between the two steps loses one snapshot, where the
      // other order would send a second one on every restart loop.
      await deps.setConfig(LAST_SNAPSHOT_KEY, new Date(now).toISOString());
      // shortcut: a proxy still on the old catalog rejects the whole event, so
      // it gets resent without the object counts. Drop `retryWithout` once
      // every receiver accepts them.
      telemetry.org("snapshot", snapshot, { retryWithout: OBJECT_COUNT_KEYS });
      return true;
    } catch (err) {
      console.error(
        "[telemetry] org.snapshot failed:",
        scrubSecrets(err instanceof Error ? err.message : String(err)),
      );
      return false;
    } finally {
      inFlight = null;
    }
  })();
  return inFlight;
}

let tickTimer: ReturnType<typeof setInterval> | null = null;
let firstTimer: ReturnType<typeof setTimeout> | null = null;

/**
 * Start the API server's telemetry upkeep: the role resolver for
 * `context.user_role`, the org-domain recompute (at boot, on user changes, then
 * hourly) and the daily `org.snapshot` (60 s after boot, then whenever the
 * hourly tick finds 24 h have passed) and the hourly `org.activity` rollup.
 * One timer, no new cadence per feature.
 * A no-op when telemetry is off.
 */
export function startTelemetryTicker(deps: SnapshotDeps): void {
  if (!isTelemetryReady()) return;
  stopTelemetryTicker();
  setTelemetryRoleResolver(cachedUserRole);
  setTelemetryFunctionResolver(cachedUserFunction);

  const tick = async () => {
    try {
      await recomputeOrgDomain();
    } catch (err) {
      console.error(
        "[telemetry] org domain recompute failed:",
        scrubSecrets(err instanceof Error ? err.message : String(err)),
      );
    }
    await emitOrgSnapshotIfDue(deps);
    flushOrgActivity();
  };

  Promise.resolve(deps.getConfig(ORG_DOMAIN_KEY))
    .then((stored) => {
      configureOrgDomainPersistence(async (domain) => {
        // An empty value clears a stale domain, so workers stop sending it.
        await deps.setConfig(ORG_DOMAIN_KEY, domain ?? "");
      }, stored || undefined);
      return recomputeOrgDomain();
    })
    .catch(() => {});

  firstTimer = setTimeout(() => {
    firstTimer = null;
    void emitOrgSnapshotIfDue(deps);
  }, FIRST_SNAPSHOT_DELAY_MS);
  firstTimer.unref?.();
  tickTimer = setInterval(() => void tick(), TICK_INTERVAL_MS);
  tickTimer.unref?.();
}

export function stopTelemetryTicker(): void {
  if (tickTimer) clearInterval(tickTimer);
  if (firstTimer) clearTimeout(firstTimer);
  tickTimer = null;
  firstTimer = null;
  setTelemetryRoleResolver(null);
  setTelemetryFunctionResolver(null);
  configureOrgDomainPersistence(null);
}
