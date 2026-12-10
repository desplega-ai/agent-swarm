// Rules behind Comb: the connection state (`AgentFsProvider`), the `/file`
// redirects (`pages/comb/page.tsx`), and the sidebar item (`app-sidebar.tsx`).

import { type QueryObserverResult, queryOptions } from "@tanstack/react-query";
import type { StatusComb } from "../../api/types";
import { combPath, type DrivePath, parseCombSplat } from "../comb/paths";
import { type AgentFsClient, AgentFsError, isAgentFsAuthError } from "./client";
import { agentFsKey, agentFsRetry } from "./query";
import type { LsResult, MeResponse } from "./types";

/**
 * - `disabled`: Comb is off, agent-fs is not configured, or the API predates Comb.
 * - `loading`: `/status` or the key check is in flight.
 * - `needs-connect`: no credential in this browser (the browser mints one).
 * - `invalid-key`: agent-fs rejected the saved key (401). The browser mints a new one.
 * - `unreachable`: the key check failed for another reason (network, 5xx).
 * - `ready`: the key check passed and `client` works.
 */
export type AgentFsState =
  | "disabled"
  | "loading"
  | "needs-connect"
  | "invalid-key"
  | "unreachable"
  | "ready";

/** The browser-facing agent-fs URL while Comb is on. Null when Comb is off. */
export function combEndpoint(comb: StatusComb | undefined): string | null {
  return comb?.enabled && comb.api_url ? comb.api_url : null;
}

/** Sidebar `NavItem.requires`: a `comb` item shows only while Comb is on. */
export function navRequirementMet(
  requires: "comb" | undefined,
  comb: StatusComb | undefined,
): boolean {
  return requires !== "comb" || combEndpoint(comb) !== null;
}

/**
 * Where `/file` (no drive in the URL) goes: the swarm drive, once Comb is on
 * and `/status` names the drive. Null keeps the page (for example "Comb is off").
 */
export function fileRedirectPath(
  routeOrgId: string | undefined,
  drive: { endpoint: string | null; orgId: string | null; driveId: string | null },
): string | null {
  if (routeOrgId || !drive.endpoint || !drive.orgId || !drive.driveId) return null;
  return `/file/~/${drive.orgId}/${drive.driveId}/`;
}

/** Names agents guess for the swarm org and drive ids (`/file/~/swarm/default/...`). */
const ORG_ALIASES = new Set(["swarm"]);
const DRIVE_ALIASES = new Set(["default"]);

/**
 * Paths on the swarm drive that a `/file/~/:orgId/:driveId/*` link outside it
 * may mean, most likely first. Agents guess the ids: names (`swarm/default`),
 * a typo'd org, or no org and drive at all (`/file/~/shared/a.md`). Null when
 * the link is already on the swarm drive or no swarm drive is known.
 * shortcut: aliases are a fixed list, not a lookup of org or drive names;
 * add one if agents guess other names.
 */
export function misroutedFileCandidates(
  route: { orgId: string; driveId: string; splat: string | undefined },
  drive: { orgId: string | null; driveId: string | null },
): DrivePath[] | null {
  const { orgId, driveId } = drive;
  if (!orgId || !driveId) return null;
  if (route.orgId === orgId && route.driveId === driveId) return null;
  const onDrive = (splat: string) => {
    const location = parseCombSplat({ orgId, driveId, splat });
    return { orgId, driveId, path: location.path };
  };
  // An org or drive segment that is ours or a known alias: the rest is the path.
  const stripped = onDrive(route.splat ?? "");
  const orgKnown = route.orgId === orgId || ORG_ALIASES.has(route.orgId);
  const driveKnown = route.driveId === driveId || DRIVE_ALIASES.has(route.driveId);
  // Neither: the link most likely left both ids out, so they are the first folders.
  // No splat: `/file/~/shared/a.md` names a file, not the folder `/shared/a.md/`.
  const full = onDrive(`${route.orgId}/${route.driveId}${route.splat ? `/${route.splat}` : ""}`);
  // A known alias may still be a real folder (`/shared/default/a.md`), so the full path follows.
  const candidates = orgKnown || driveKnown ? [stripped, full] : [full, stripped];
  // The drive root always exists, so it never stands in for a lost file.
  return candidates.filter((c) => c.path !== "/");
}

/**
 * What a link outside the swarm drive does: `stay` when the viewer's key reads
 * `requested` (a valid link to another drive) or its drive (that drive shows
 * its own "File not found"), `{ to }` the route of the first candidate that
 * exists, `missing` when nothing is there and the requested drive is not readable.
 */
export type MisroutedLink = "stay" | "missing" | { to: string };

export async function resolveMisroutedFile(
  requested: DrivePath,
  candidates: DrivePath[],
  exists: (target: DrivePath) => Promise<boolean>,
): Promise<MisroutedLink> {
  // A guessed drive the key may not read (403): a miss there, so the swarm drive is tried.
  const onRequested = (target: DrivePath) => exists(target).catch(deniedIsMissing);
  if (await onRequested(requested)) return "stay";
  for (const candidate of candidates) {
    if (await exists(candidate)) return { to: combPath(candidate) };
  }
  return (await onRequested({ ...requested, path: "/" })) ? "stay" : "missing";
}

function deniedIsMissing(error: unknown): false {
  if (error instanceof AgentFsError && error.status === 403) return false;
  throw error;
}

/**
 * A file, or a folder with entries, at `target`, read with the viewer's key.
 * The root of a drive the key reads always exists. Only a 404 (no such file,
 * or a drive the key has no role on) is missing. Anything else throws: a 401
 * (revoked key) so the identity is checked again, a 403 so the caller decides,
 * and a 429, 5xx or network error so an inconclusive read never sends the
 * link to another drive.
 */
export async function driveHas(client: AgentFsClient, target: DrivePath): Promise<boolean> {
  const { orgId, driveId, path } = target;
  const missing = (error: unknown): false => {
    if (error instanceof AgentFsError && error.status === 404) return false;
    throw error;
  };
  if (!path.endsWith("/")) {
    const stat = await client.callOp(orgId, "stat", { path }, driveId).then(() => true, missing);
    if (stat) return true;
  }
  const folder = path.endsWith("/") ? path : `${path}/`;
  return client
    .callOp<LsResult>(orgId, "ls", { path: folder }, driveId)
    .then((listing) => folder === "/" || listing.entries.length > 0, missing);
}

/**
 * The redirect probe for a link outside the swarm drive (`resolveMisroutedFile`).
 * Keyed per viewer like every agent-fs query, and stale at once, so a revisit
 * or reconnect checks again instead of keeping an old miss.
 */
export function misroutedLinkQuery(
  access: { client: AgentFsClient | null; endpoint: string; userId: string | null },
  requested: DrivePath | null,
  candidates: DrivePath[] | null,
) {
  const { client } = access;
  const enabled = client !== null && requested !== null && Boolean(candidates?.length);
  return queryOptions({
    queryKey: agentFsKey(
      access.endpoint,
      access.userId,
      requested?.orgId ?? null,
      requested?.driveId ?? null,
      "misrouted-link",
      requested?.path,
      candidates,
    ),
    queryFn: () =>
      resolveMisroutedFile(requested as DrivePath, candidates ?? [], (target) =>
        driveHas(client as AgentFsClient, target),
      ),
    enabled,
    staleTime: 0,
    retry: agentFsRetry,
  });
}

/**
 * What the `/file` route does with the probe (`misroutedLinkQuery`): wait,
 * stay on the link, open `to`, or show "File not found". Only an answer
 * fetched since this mount counts: a cached redirect or miss is checked again
 * first, since the addressed file may exist now. A failed check stays on the
 * link, which shows its own error.
 */
export function misroutedLinkDecision(
  probing: boolean,
  result: Pick<QueryObserverResult<MisroutedLink>, "data" | "isFetchedAfterMount" | "isSuccess">,
): "wait" | MisroutedLink {
  if (!probing) return "stay";
  if (!result.isFetchedAfterMount) return "wait";
  return (result.isSuccess && result.data) || "stay";
}

export interface AgentFsStateInput {
  /** `/status` has not answered yet. */
  statusLoading: boolean;
  /** `combEndpoint()` of the `/status` comb block. */
  endpoint: string | null;
  /** This browser has a saved credential for `endpoint`. */
  hasCredential: boolean;
  /** Last key check result, possibly cached from before an error. */
  me: MeResponse | undefined;
  /** Last key check error. */
  meError: unknown;
}

export function deriveAgentFsState(input: AgentFsStateInput): {
  state: AgentFsState;
  /** Why the state is `invalid-key` or `unreachable`. Null otherwise. */
  error: AgentFsError | null;
} {
  const meError = input.meError
    ? input.meError instanceof AgentFsError
      ? input.meError
      : new AgentFsError(0, "UNKNOWN", "agent-fs key check failed")
    : null;
  let state: AgentFsState;
  if (input.statusLoading) state = "loading";
  else if (!input.endpoint) state = "disabled";
  else if (!input.hasCredential) state = "needs-connect";
  // A 401 wins over cached data: the key was revoked or reset since.
  else if (isAgentFsAuthError(meError)) state = "invalid-key";
  else if (input.me) state = "ready";
  else if (meError) state = "unreachable";
  else state = "loading";
  return { state, error: state === "invalid-key" || state === "unreachable" ? meError : null };
}
