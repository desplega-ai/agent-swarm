// Pure rules behind Comb: the connection state (`AgentFsProvider`), the `/file`
// redirect (`pages/comb/page.tsx`), and the sidebar item (`app-sidebar.tsx`).

import type { StatusComb } from "../../api/types";
import { combPath, type DrivePath, parseCombSplat } from "../comb/paths";
import { AgentFsError, isAgentFsAuthError } from "./client";
import type { MeResponse } from "./types";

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

/**
 * Paths on the swarm drive that a `/file/~/:orgId/:driveId/*` link outside it
 * may mean, most likely first. Agents guess the ids: names (`swarm/default`),
 * a typo'd org, or no org and drive at all (`/file/~/shared/a.md`). The
 * dashboard key reaches only the swarm org, so every other drive is retried on
 * the swarm drive. Null when the link is already on the swarm drive or no
 * swarm drive is known.
 * shortcut: no lookup of org or drive names, the key cannot list other orgs;
 * add one if humans connect keys that reach several orgs.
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
  // The org and drive segments were wrong ids: the rest is the path.
  const candidates = [onDrive(route.splat ?? "")];
  // Neither segment is ours: they may be the first folders of the path.
  if (route.orgId !== orgId && route.driveId !== driveId) {
    // No splat: `/file/~/shared/a.md` names a file, not the folder `/shared/a.md/`.
    const splat = route.splat ? `/${route.splat}` : "";
    candidates.push(onDrive(`${route.orgId}/${route.driveId}${splat}`));
  }
  // The drive root always exists, so it never stands in for a lost file.
  return candidates.filter((c) => c.path !== "/");
}

/**
 * The dashboard route of the first candidate that `exists`, or null (the
 * original link then shows its error).
 */
export async function resolveMisroutedFile(
  candidates: DrivePath[],
  exists: (target: DrivePath) => Promise<boolean>,
): Promise<string | null> {
  for (const candidate of candidates) {
    if (await exists(candidate)) return combPath(candidate);
  }
  return null;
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
