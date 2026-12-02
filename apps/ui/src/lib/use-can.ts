/**
 * Role-aware UI: what the caller's grants allow, read from `GET /api/whoami`.
 *
 * Hiding is a convenience. The server stays the source of truth and still
 * rejects a call the role cannot make. So when the grants are unknown (an
 * operator-key tab, a pending or failed whoami, an older API that sends no
 * `grants`), every check answers `true` and the UI shows everything, as it
 * did before roles existed.
 *
 * `CurrentUserProvider` publishes the state through `GrantsContext`. Outside
 * that provider the default state is "operator tab", so a component rendered
 * on its own keeps every control.
 *
 * Only relative imports here: root-run tests import this module directly and
 * cannot resolve the `@/` alias.
 */

import { createContext, useContext } from "react";
import { type DashboardSectionId, LEGACY_OPEN_SECTIONS } from "../../../../src/rbac/sections";
import type { WhoamiGrants } from "../api/types";

/** A page that no role can list, so only a grants-all role sees it (Settings → Models). */
export const ADMIN_ONLY_PAGE = "admin-only";
/** The id that guards a dashboard page: a section a role can list, or `ADMIN_ONLY_PAGE`. */
export type PageId = DashboardSectionId | typeof ADMIN_ONLY_PAGE;

export interface GrantsState {
  /** The tab holds the operator key (or whoami answered `kind: "operator"`). */
  operatorTab: boolean;
  /** A token-bound tab whose whoami has not answered yet. */
  pending: boolean;
  /** Absent on an older API, or when whoami failed. */
  grants: WhoamiGrants | undefined;
  /**
   * whoami answered since this page load. The persisted cache restores old
   * grants at once, so a redirect waits for this.
   */
  fresh: boolean;
}

const UNKNOWN_GRANTS: GrantsState = {
  operatorTab: true,
  pending: false,
  grants: undefined,
  fresh: true,
};

export const GrantsContext = createContext<GrantsState>(UNKNOWN_GRANTS);

/** `true` unless the grants are known and lack `verb`. */
export function canWithGrants(
  grants: WhoamiGrants | undefined,
  verb: string,
  opts: { operatorTab: boolean; pending: boolean },
): boolean {
  if (opts.operatorTab || opts.pending || !grants) return true;
  return grants.grantsAll || grants.verbs.includes(verb);
}

/** `true` unless the grants are known and do not grant everything. */
export function isAdminWithGrants(
  grants: WhoamiGrants | undefined,
  opts: { operatorTab: boolean; pending: boolean },
): boolean {
  if (opts.operatorTab || opts.pending || !grants) return true;
  return grants.grantsAll;
}

/**
 * Whether the caller sees the dashboard page `section`. `true` while the
 * grants are unknown, for a grants-all role, and for an entry with no
 * section. An older API sends grants without `sections`: the pages that
 * every role saw before roles listed pages apply.
 */
export function canSeeWithGrants(
  grants: WhoamiGrants | undefined,
  section: PageId | undefined,
  opts: { operatorTab: boolean; pending: boolean },
): boolean {
  if (!section || opts.operatorTab || opts.pending || !grants || grants.grantsAll) return true;
  if (section === ADMIN_ONLY_PAGE) return false;
  const sections: readonly string[] = grants.sections ?? LEGACY_OPEN_SECTIONS;
  return sections.includes(section);
}

/** `canSeeWithGrants` for a page guarded by several sections: one is enough. Undefined: no guard. */
export function canSeeSomeWithGrants(
  grants: WhoamiGrants | undefined,
  sections: readonly PageId[] | undefined,
  opts: { operatorTab: boolean; pending: boolean },
): boolean {
  return !sections || sections.some((section) => canSeeWithGrants(grants, section, opts));
}

/** The whoami success count that an answer must pass to count as fresh, per connection key. */
export type FreshBaseline = { key: string; successes: number };

/**
 * The baseline after the persisted cache is restored. A new key starts a new
 * baseline. A count below the baseline means the cache was reset (a removed or
 * switched connection): the baseline drops to it, so the next success counts.
 */
export function nextFreshBaseline(
  prev: FreshBaseline | null,
  key: string,
  successes: number,
): FreshBaseline | null {
  if (prev?.key === key && successes >= prev.successes) return prev;
  return { key, successes };
}

export function isFreshAnswer(baseline: FreshBaseline | null, key: string, successes: number) {
  return baseline?.key === key && successes > baseline.successes;
}

export function useGrantsState(): GrantsState {
  return useContext(GrantsContext);
}

/** Whether the caller may use `verb`. `true` while the grants are unknown. */
export function useCan(verb: string): boolean {
  const state = useGrantsState();
  return canWithGrants(state.grants, verb, state);
}

/** Whether the caller sees the page `section`. `true` while the grants are unknown. */
export function useCanSee(section: PageId | undefined): boolean {
  const state = useGrantsState();
  return canSeeWithGrants(state.grants, section, state);
}

/**
 * Whether to start (and show the cached answer of) a request that the server
 * can refuse. Stricter than `useCan`: a user-token tab needs fresh grants from
 * this page load that allow `verb`. Without `verb`, the request needs a role
 * with full access.
 */
export function canRequestWithGrants(state: GrantsState, verb?: string): boolean {
  if (state.operatorTab) return true;
  if (state.pending || !state.fresh) return false;
  return verb === undefined
    ? isAdminWithGrants(state.grants, state)
    : canWithGrants(state.grants, verb, state);
}

export function useCanRequest(verb?: string): boolean {
  return canRequestWithGrants(useGrantsState(), verb);
}

/**
 * Whether a prompt that opens by itself may open for `verb`. Stricter than
 * `canRequestWithGrants`: the fresh answer of a user-token tab must also
 * include grants. An older API sends no grants, so its users get no prompt
 * that their role may not complete.
 */
export function canPromptWithGrants(state: GrantsState, verb: string): boolean {
  if (state.operatorTab) return true;
  return state.grants !== undefined && canRequestWithGrants(state, verb);
}

export function useCanPrompt(verb: string): boolean {
  return canPromptWithGrants(useGrantsState(), verb);
}

/** Whether the caller holds a grants-all role. `true` while the grants are unknown. */
export function useIsAdmin(): boolean {
  const state = useGrantsState();
  return isAdminWithGrants(state.grants, state);
}

/** `true` for operator-key tabs, and once whoami has answered with `grants`. */
export function useGrantsKnown(): boolean {
  const state = useGrantsState();
  return state.operatorTab || (!state.pending && state.grants !== undefined);
}
