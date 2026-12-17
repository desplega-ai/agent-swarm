// The optimistic cache patches of a triage write (`useSessionTriage`): the
// rows on the cached list pages, the open session details, and the rows
// that arrive in the sidebar's Later or Done list with that section's count.
//
// Relative imports only: `bun:test` runs this from the repo root.

import { hashKey, type QueryClient, type QueryKey } from "@tanstack/react-query";
import {
  groupKeyOf,
  isNoGroupKey,
  SESSION_RESOURCE_KINDS,
  sourceOfGroupKey,
} from "../../lib/session-groups";
import {
  getSessionsShow,
  getSessionsShownSources,
  type SessionsShow,
} from "../../lib/sessions-show";
import { sidebarListParams } from "../../lib/sessions-v2";
import { TERMINAL_STATUSES } from "../../lib/task-activity";
import type {
  SessionDetailResponse,
  SessionListItem,
  SessionReadState,
  SessionsListResponse,
  SessionTreeResponse,
} from "../types";
import {
  SESSION_LIST_KEY,
  SESSION_TREE_KEY,
  type SessionListParams,
  sessionDetailKey,
  sessionListKey,
  sessionListParams,
  sessionListParamsOf,
  sessionListView,
  sessionTreeKey,
} from "./session-query-keys";

export type TriageAction =
  | { kind: "read" }
  | { kind: "unread" }
  | { kind: "done" }
  | { kind: "later"; until: string }
  | { kind: "inbox" };

/**
 * The row state to show until the server answers. The server applies the
 * read rule (D5) on the next fetch. Back to the Inbox shows as read: the
 * user just looked at the session.
 */
type RowPatch = { readState: SessionReadState; snoozeUntil: SessionListItem["snoozeUntil"] };

function optimisticRow(action: TriageAction): RowPatch {
  switch (action.kind) {
    case "read":
    case "inbox":
      return { readState: "read", snoozeUntil: null };
    case "unread":
      return { readState: "unread", snoozeUntil: null };
    case "done":
      return { readState: "done", snoozeUntil: null };
    case "later":
      return { readState: "later", snoozeUntil: action.until };
  }
}

/**
 * Whether a list page still holds a row in `state`. Inbox, Working, group,
 * and No group lists hold Inbox sessions only (read or unread), as the
 * server does. A source group (Slack, ...) holds every state. Later, Done,
 * and Unread lists hold their own state. Any other list (the legacy view)
 * holds every state.
 */
function listHolds(params: SessionListParams | undefined, state: SessionReadState): boolean {
  switch (params?.triage) {
    case "unread":
      return state === "unread";
    case "later":
    case "done":
      return state === params.triage;
    case "inbox":
    case "working":
      return state === "read" || state === "unread";
  }
  if (sourceOfGroupKey(params?.groupKey ?? params?.keyPrefix ?? "")) return true;
  if (params?.groupKey || params?.keyPrefix || params?.noGroup) {
    return state === "read" || state === "unread";
  }
  return true;
}

/** What one write changed on one cached page, so a failure can undo just that. */
interface PageChange {
  key: QueryKey;
  /** The rows before the patch, by root id. */
  patched: Map<string, SessionListItem>;
  /** The rows that left the page, at their old place (ascending). */
  removed: Array<{ row: SessionListItem; index: number }>;
}

/** Rows that a write moved into one view's Later or Done list, and the section count it raised. */
interface Arrival {
  section: "later" | "done";
  listKey: QueryKey;
  treeKey: QueryKey;
  ids: string[];
}

/** Unread-count decrements applied optimistically to one cached tree on "read". */
interface UnreadTreeDelta {
  treeKey: QueryKey;
  inbox: number;
  working: number;
  noGroup: number;
  groups: Map<string, number>;
}

/** Matches `inResourceScope` in `src/be/db/session-tree.ts`. */
function inViewerResourceScope(key: string | undefined, userId: string | null): boolean {
  if (!key) return false;
  const bases = userId ? ["shared/", `personal/${userId}/`] : ["shared/"];
  return bases.some((base) =>
    SESSION_RESOURCE_KINDS.some((kind) => key.startsWith(`${base}${kind}:`)),
  );
}

const RESOURCE_PREFIX_RE = new RegExp(
  `^(?:shared/|personal/[^/]+/)(?:${SESSION_RESOURCE_KINDS.join("|")}):`,
);

/** Mirrors `showsScheduleRuns` in `src/be/db/session-tree.ts`. */
function isUserGroupKey(key: string | undefined): boolean {
  if (!key) return false;
  if (sourceOfGroupKey(key) !== null || RESOURCE_PREFIX_RE.test(key)) return false;
  const parts = key.split("/").filter(Boolean);
  if (parts[0] === "shared") return parts.length >= 2;
  if (parts[0] === "personal") return parts.length >= 3;
  return false;
}

/** Mirrors `effectiveSource` in `src/assets/source-key.ts`, falling back to `groupKey`. */
function effectiveSourceOfRow(row: SessionListItem): string | null {
  const fromKey = sourceOfGroupKey(row.root?.key ?? "") ?? sourceOfGroupKey(row.groupKey ?? "");
  if (fromKey) return fromKey;
  const source = row.root?.source;
  if (!source) return null;
  if (source === "mcp" && row.root?.taskType === "lead-session") return "ui";
  return source;
}

/** Parse a comma-joined `showSource` query param (`""` → empty set, `undefined` → unknown). */
function parseShowSource(raw: string | undefined): Set<string> | null {
  if (raw === undefined) return null;
  return new Set(raw ? raw.split(",") : []);
}

function sameStringSet(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false;
  for (const item of a) {
    if (!b.has(item)) return false;
  }
  return true;
}

function rowGroupKey(row: SessionListItem): string | undefined {
  return row.groupKey ?? (row.root?.key ? groupKeyOf(row.root.key) : undefined);
}

function isWorkingRow(row: SessionListItem): boolean {
  return (
    row.latestStatus !== undefined && !TERMINAL_STATUSES.has(row.latestStatus) && !row.needsYou
  );
}

interface RowCandidateRank {
  exactSources: boolean;
  exactView: boolean;
  updatedAt: number;
  lastActivityAt: string;
}

/** Positive if `a` should supersede `b`, negative if `b` wins, 0 on an exact tie. */
function compareCandidateRank(a: RowCandidateRank, b: RowCandidateRank): number {
  if (a.exactSources !== b.exactSources) return a.exactSources ? 1 : -1;
  if (a.exactView !== b.exactView) return a.exactView ? 1 : -1;
  if (a.updatedAt !== b.updatedAt) return a.updatedAt - b.updatedAt;
  if (a.lastActivityAt !== b.lastActivityAt) return a.lastActivityAt > b.lastActivityAt ? 1 : -1;
  return 0;
}

/**
 * Whether `row` (taken from a cached list page with `params`) belongs to a tree
 * filtered to `treeShown` sources. Uses the row's effective source when known,
 * otherwise requires the page's `showSource` filter to be a subset of `treeShown`.
 */
function rowMatchesTreeSources(
  row: SessionListItem,
  params: SessionListParams | undefined,
  treeShown: ReadonlySet<string>,
): boolean {
  const rowSource = effectiveSourceOfRow(row);
  if (rowSource !== null) return treeShown.has(rowSource);
  const pageShown = parseShowSource(params?.showSource);
  if (pageShown === null) return false;
  for (const source of pageShown) {
    if (!treeShown.has(source)) return false;
  }
  return true;
}

/** Extract `(view, shown)` from a cached `["session-tree", userId, view, shownCsv]` key. */
function treeFilterOf(key: QueryKey): { view: SessionsShow; shown: Set<string> } | null {
  const view = key[2];
  const shownRaw = key[3];
  if ((view !== "mine" && view !== "all") || typeof shownRaw !== "string") return null;
  return { view, shown: new Set(shownRaw ? shownRaw.split(",") : []) };
}

export interface TriageContext {
  patch: RowPatch;
  changes: PageChange[];
  /** One per Mine / All view that the moved rows belong to. */
  arrivals: Arrival[];
  /** Optimistic unread decrements applied to cached trees on "read". */
  unreadDeltas: UnreadTreeDelta[];
  /** The open session details this write patched, with their read state before it. */
  details: Array<{ key: QueryKey; before: SessionReadState }>;
  /** The list fetches the write cancelled before it patched (`cancelForTriage`). */
  interrupted?: QueryKey[];
  /** A row this write changed was in Later or Done, so it moves to a list that never held it. */
  leftLaterOrDone: boolean;
}

/**
 * Cancel this user's list, tree and detail fetches before a triage write
 * patches them: a poll that started before the write would bring the old
 * state back. Returns the list fetches it cut short, which the refetch
 * after the write must cover (a first load cancelled here has no rows).
 */
export async function cancelForTriage(
  queryClient: QueryClient,
  userId: string | null,
  ids: Set<string>,
): Promise<QueryKey[]> {
  const listKey = [...SESSION_LIST_KEY, userId];
  const interrupted = queryClient
    .getQueryCache()
    .findAll({ queryKey: listKey, fetchStatus: "fetching" })
    .map((query) => query.queryKey);
  await Promise.all([
    queryClient.cancelQueries({ queryKey: listKey }),
    queryClient.cancelQueries({ queryKey: [...SESSION_TREE_KEY, userId] }),
    ...[...ids].map((id) => queryClient.cancelQueries({ queryKey: sessionDetailKey(id, userId) })),
  ]);
  return interrupted;
}

/**
 * Where a row that arrives in Later or Done goes on the page: Later by wake
 * time (the server's order), Done by newest activity. The rows already
 * there keep their order.
 */
function insertArrived(
  sessions: SessionListItem[],
  row: SessionListItem,
  section: Arrival["section"],
): SessionListItem[] {
  const before = (other: SessionListItem) =>
    section === "later"
      ? (row.snoozeUntil ?? "") < (other.snoozeUntil ?? "\uffff")
      : row.lastActivityAt > other.lastActivityAt;
  const at = sessions.findIndex(before);
  return at < 0 ? [...sessions, row] : [...sessions.slice(0, at), row, ...sessions.slice(at)];
}

/**
 * Whether a list page of `pageView` shows only sessions that `view` shows
 * too. Mine is a subset of All, so All takes rows from either view, and
 * Mine only from Mine: an All row may be a workflow run that Mine hides.
 */
function viewCovers(view: SessionsShow, pageView: SessionsShow | null): boolean {
  return pageView !== null && (view === "all" || pageView === "mine");
}

/**
 * Undo one write on one page: a patched row goes back only while it still
 * shows this write's value, and a removed row comes back only while it is
 * still gone. A newer write to the same row (fast keys, the bulk bar) keeps
 * its own state.
 */
function rollBackPage(
  page: SessionsListResponse,
  change: PageChange,
  patch: RowPatch,
): SessionsListResponse {
  let sessions = page.sessions.map((row) => {
    const before = change.patched.get(row.root.id);
    const ours = row.readState === patch.readState && row.snoozeUntil === patch.snoozeUntil;
    return before && ours ? before : row;
  });
  let restored = 0;
  for (const { row, index } of change.removed) {
    if (sessions.some((r) => r.root.id === row.root.id)) continue;
    sessions = [...sessions.slice(0, index), row, ...sessions.slice(index)];
    restored++;
  }
  return { ...page, sessions, total: page.total + restored };
}

/**
 * Patch this user's cached pages, tree, and details for one write. Rows in
 * the cached list pages change at once (a row that leaves a list drops out
 * of it), and so does the read state of a cached session detail (the pane
 * header). A row that moves into Later or Done also lands in the sidebar's
 * list of that section, and that section's count goes up, so the section
 * never flashes its empty state. Each Mine / All view gets only rows from
 * its own pages (see `viewCovers`). The view on screen gets its section
 * list even when that list is not loaded yet (it was empty); the other view
 * only has what it already cached patched.
 */
export function patchTriageCaches(
  queryClient: QueryClient,
  userId: string | null,
  ids: Set<string>,
  action: TriageAction,
): TriageContext {
  // Capture pre-patch page snapshots and their `dataUpdatedAt` timestamps before
  // `setQueryData` below mutates them.
  const listEntries: Array<{
    key: QueryKey;
    params: SessionListParams | undefined;
    page: SessionsListResponse;
    updatedAt: number;
  }> = [];
  for (const query of queryClient
    .getQueryCache()
    .findAll({ queryKey: [...SESSION_LIST_KEY, userId] })) {
    const page = query.state.data as SessionsListResponse | undefined;
    if (!page) continue;
    listEntries.push({
      key: query.queryKey,
      params: sessionListParamsOf(query.queryKey),
      page,
      updatedAt: query.state.dataUpdatedAt,
    });
  }
  const patch = optimisticRow(action);
  const details: TriageContext["details"] = [];
  const parked = (state: SessionReadState | undefined) => state === "later" || state === "done";
  let leftLaterOrDone = false;
  for (const id of ids) {
    const key = sessionDetailKey(id, userId);
    const detail = queryClient.getQueryData<SessionDetailResponse>(key);
    if (!detail?.readState) continue;
    if (parked(detail.readState) && detail.readState !== patch.readState) leftLaterOrDone = true;
    details.push({ key, before: detail.readState });
    queryClient.setQueryData<SessionDetailResponse>(key, { ...detail, readState: patch.readState });
  }
  const changes: PageChange[] = [];
  // A row that leaves its list (Done or Later out of the Inbox and the
  // groups, back to the Inbox out of Later and Done) drops out at once, so
  // the next row moves up. The other rows show the new state.
  for (const { key, params, page } of listEntries) {
    if (!page.sessions.some((row) => ids.has(row.root.id))) continue;
    const holds = listHolds(params, patch.readState);
    const change: PageChange = { key, patched: new Map(), removed: [] };
    const sessions: SessionListItem[] = [];
    page.sessions.forEach((row, index) => {
      if (!ids.has(row.root.id)) {
        sessions.push(row);
        return;
      }
      if (parked(row.readState) && row.readState !== patch.readState) leftLaterOrDone = true;
      if (holds) {
        change.patched.set(row.root.id, row);
        sessions.push({ ...row, ...patch });
      } else change.removed.push({ row, index });
    });
    changes.push(change);
    queryClient.setQueryData<SessionsListResponse>(key, {
      ...page,
      sessions,
      total: Math.max(0, page.total - change.removed.length),
    });
  }
  const arrivals: Arrival[] = [];
  if (patch.readState === "later" || patch.readState === "done") {
    const section = patch.readState;
    const current = getSessionsShow();
    const currentShown = new Set(getSessionsShownSources());
    for (const view of ["mine", "all"] as const) {
      const best = new Map<
        string,
        {
          row: SessionListItem;
          params: SessionListParams | undefined;
          rank: RowCandidateRank;
        }
      >();
      for (const { params, page, updatedAt } of listEntries) {
        const pageView = sessionListView(params);
        if (!viewCovers(view, pageView)) continue;
        const pageShown = parseShowSource(params?.showSource);
        const exactSources = pageShown !== null && sameStringSet(pageShown, currentShown);
        const exactView = pageView === view;
        for (const row of page.sessions) {
          if (!ids.has(row.root.id)) continue;
          const rank: RowCandidateRank = {
            exactSources,
            exactView,
            updatedAt,
            lastActivityAt: row.lastActivityAt,
          };
          const prev = best.get(row.root.id);
          if (!prev || compareCandidateRank(rank, prev.rank) > 0) {
            best.set(row.root.id, { row, params, rank });
          }
        }
      }
      const moved = new Map<string, SessionListItem>();
      for (const [id, { row, params }] of best) {
        if (row.readState !== section && rowMatchesTreeSources(row, params, currentShown)) {
          moved.set(id, { ...row, ...patch });
        }
      }
      if (moved.size === 0) continue;
      const params = sessionListParams(sidebarListParams(section), view);
      const listKey = sessionListKey(userId, params);
      const treeKey = sessionTreeKey(userId, view);
      queryClient.setQueryData<SessionTreeResponse>(treeKey, (tree) =>
        tree
          ? { ...tree, [section]: { ...tree[section], total: tree[section].total + moved.size } }
          : tree,
      );
      queryClient.setQueryData<SessionsListResponse>(listKey, (page) => {
        if (!page && view !== current) return page;
        const base = page ?? { sessions: [], total: 0, limit: params.limit, offset: 0 };
        let sessions = base.sessions;
        for (const row of moved.values()) {
          if (!sessions.some((other) => other.root.id === row.root.id)) {
            sessions = insertArrived(sessions, row, section);
          }
        }
        return { ...base, sessions, total: base.total + sessions.length - base.sessions.length };
      });
      arrivals.push({ section, listKey, treeKey, ids: [...moved.keys()] });
    }
  }
  const unreadDeltas: UnreadTreeDelta[] = [];
  if (action.kind === "read" && !leftLaterOrDone) {
    const cachedTrees = queryClient.getQueriesData<SessionTreeResponse>({
      queryKey: [...SESSION_TREE_KEY, userId],
    });
    for (const [treeKey, existingTree] of cachedTrees) {
      if (!existingTree) continue;
      const filter = treeFilterOf(treeKey);
      if (!filter) continue;
      const { view, shown: treeShown } = filter;
      // Classify each read id from one consistent row per tree: only pages matching
      // this tree's showSource filter participate, and when multiple cached pages
      // contain the same id, the exact-view / freshest snapshot wins regardless of
      // cache order. Contradictory same-rank ties skip optimistic decrements so the
      // debounced tree refetch reconciles without clearing an unrelated count.
      const readCandidates = new Map<
        string,
        {
          row: SessionListItem;
          sectionVisible: boolean;
          groupedSchedule: boolean;
          rank: RowCandidateRank;
          ambiguous: boolean;
        }
      >();
      for (const { params, page, updatedAt } of listEntries) {
        const pageView = sessionListView(params);
        if (!viewCovers(view, pageView)) continue;
        const pageShown = parseShowSource(params?.showSource);
        if (pageShown === null || !sameStringSet(pageShown, treeShown)) continue;
        const exactView = pageView === view;
        for (const row of page.sessions) {
          if (!ids.has(row.root.id)) continue;
          const gk = rowGroupKey(row);
          const sectionVisible = rowMatchesTreeSources(row, params, treeShown);
          const groupedSchedule = Boolean(row.root?.scheduleId) && isUserGroupKey(gk);
          const rank: RowCandidateRank = {
            exactSources: true,
            exactView,
            updatedAt,
            lastActivityAt: row.lastActivityAt,
          };
          const prev = readCandidates.get(row.root.id);
          if (!prev) {
            readCandidates.set(row.root.id, {
              row,
              sectionVisible,
              groupedSchedule,
              rank,
              ambiguous: false,
            });
            continue;
          }
          const cmp = compareCandidateRank(rank, prev.rank);
          if (cmp > 0) {
            readCandidates.set(row.root.id, {
              row,
              sectionVisible,
              groupedSchedule,
              rank,
              ambiguous: false,
            });
          } else if (cmp === 0) {
            const agrees =
              prev.row.readState === row.readState &&
              isWorkingRow(prev.row) === isWorkingRow(row) &&
              rowGroupKey(prev.row) === gk &&
              prev.sectionVisible === sectionVisible &&
              prev.groupedSchedule === groupedSchedule;
            if (!agrees) prev.ambiguous = true;
          }
        }
      }
      if (readCandidates.size === 0) continue;
      let rawInboxDec = 0;
      let rawWorkingDec = 0;
      let rawNoGroupDec = 0;
      const rawGroupDecs = new Map<string, number>();
      for (const { row, sectionVisible, groupedSchedule, ambiguous } of readCandidates.values()) {
        if (ambiguous || row.readState !== "unread") continue;
        if (!sectionVisible && !groupedSchedule) continue;
        const gk = rowGroupKey(row);
        const inNoGroup = !gk || isNoGroupKey(gk, userId);
        const isSource = !!gk && sourceOfGroupKey(gk) !== null;
        const inResource =
          inViewerResourceScope(row.root?.key, userId) || inViewerResourceScope(gk, userId);
        // Mirror `getSessionTree` (`src/be/db/session-tree.ts`): Inbox/Working hold
        // No group, source groups, and the viewer's resource groups. Running rows
        // without `needsYou` belong to Working, not Inbox.
        const inInbox = inNoGroup || isSource || inResource;
        if (sectionVisible && inInbox) {
          if (isWorkingRow(row)) rawWorkingDec++;
          else rawInboxDec++;
        }
        if (sectionVisible && inNoGroup) {
          rawNoGroupDec++;
        } else if (!inNoGroup && gk && existingTree.groups.some((g) => g.key === gk)) {
          rawGroupDecs.set(gk, (rawGroupDecs.get(gk) ?? 0) + 1);
        }
      }
      // Clamp each delta to the actual decrement so rollback restores exact counts.
      const inboxDec = Math.min(existingTree.inbox.unread, rawInboxDec);
      const workingDec = existingTree.working
        ? Math.min(existingTree.working.unread, rawWorkingDec)
        : 0;
      const noGroupDec = Math.min(existingTree.noGroup.unread, rawNoGroupDec);
      const groupDecs = new Map<string, number>();
      for (const [gk, raw] of rawGroupDecs) {
        const existing = existingTree.groups.find((g) => g.key === gk);
        const clamped = existing ? Math.min(existing.unread, raw) : 0;
        if (clamped > 0) groupDecs.set(gk, clamped);
      }
      if (inboxDec === 0 && workingDec === 0 && noGroupDec === 0 && groupDecs.size === 0) continue;
      queryClient.setQueryData<SessionTreeResponse>(treeKey, (tree) => {
        if (!tree) return tree;
        return {
          ...tree,
          inbox:
            inboxDec > 0
              ? { ...tree.inbox, unread: Math.max(0, tree.inbox.unread - inboxDec) }
              : tree.inbox,
          ...(workingDec > 0 && tree.working
            ? {
                working: { ...tree.working, unread: Math.max(0, tree.working.unread - workingDec) },
              }
            : {}),
          noGroup:
            noGroupDec > 0
              ? { ...tree.noGroup, unread: Math.max(0, tree.noGroup.unread - noGroupDec) }
              : tree.noGroup,
          groups:
            groupDecs.size > 0
              ? tree.groups.map((g) => {
                  const dec = groupDecs.get(g.key);
                  return dec ? { ...g, unread: Math.max(0, g.unread - dec) } : g;
                })
              : tree.groups,
        };
      });
      unreadDeltas.push({
        treeKey,
        inbox: inboxDec,
        working: workingDec,
        noGroup: noGroupDec,
        groups: groupDecs,
      });
    }
  }
  return { patch, changes, details, arrivals, unreadDeltas, leftLaterOrDone };
}

/** Undo `patchTriageCaches` after a failed write. A newer write to the same row keeps its state. */
export function rollBackTriageCaches(queryClient: QueryClient, context: TriageContext) {
  const { patch } = context;
  for (const change of context.changes) {
    queryClient.setQueryData<SessionsListResponse>(change.key, (page) =>
      page ? rollBackPage(page, change, patch) : page,
    );
  }
  // The rows that arrived in Later or Done leave again, while they still
  // show this write's state.
  for (const { section, listKey, treeKey, ids } of context.arrivals) {
    const arrived = new Set(ids);
    queryClient.setQueryData<SessionsListResponse>(listKey, (page) => {
      if (!page) return page;
      const sessions = page.sessions.filter(
        (row) => !(arrived.has(row.root.id) && row.readState === patch.readState),
      );
      return {
        ...page,
        sessions,
        total: Math.max(0, page.total - (page.sessions.length - sessions.length)),
      };
    });
    queryClient.setQueryData<SessionTreeResponse>(treeKey, (tree) =>
      tree
        ? {
            ...tree,
            [section]: { ...tree[section], total: Math.max(0, tree[section].total - ids.length) },
          }
        : tree,
    );
  }
  for (const delta of context.unreadDeltas) {
    queryClient.setQueryData<SessionTreeResponse>(delta.treeKey, (tree) => {
      if (!tree) return tree;
      return {
        ...tree,
        inbox:
          delta.inbox > 0 ? { ...tree.inbox, unread: tree.inbox.unread + delta.inbox } : tree.inbox,
        ...(delta.working > 0 && tree.working
          ? { working: { ...tree.working, unread: tree.working.unread + delta.working } }
          : {}),
        noGroup:
          delta.noGroup > 0
            ? { ...tree.noGroup, unread: tree.noGroup.unread + delta.noGroup }
            : tree.noGroup,
        groups:
          delta.groups.size > 0
            ? tree.groups.map((g) => {
                const inc = delta.groups.get(g.key);
                return inc ? { ...g, unread: g.unread + inc } : g;
              })
            : tree.groups,
      };
    });
  }
  for (const { key, before } of context.details) {
    queryClient.setQueryData<SessionDetailResponse>(key, (detail) =>
      detail && detail.readState === patch.readState ? { ...detail, readState: before } : detail,
    );
  }
}

/** What the triage writes in flight since the last refetch need refetched. */
interface PendingRefresh {
  /** A write other than "read" settled: refetch every list. */
  all: boolean;
  /** True when inbox-state rows (snoozed/later wake times) need refetching. */
  inboxState: boolean;
  /** True when the session tree needs an immediate refetch rather than a coalesced read sync. */
  treeNow: boolean;
  /** The list pages that dropped rows or were interrupted by a "read" write, by key hash. */
  lists: Map<string, QueryKey>;
}

const pendingRefresh = new WeakMap<QueryClient, PendingRefresh>();
const deferredTreeRefresh = new WeakMap<QueryClient, ReturnType<typeof setTimeout>>();

/** Coalesce background tree count sync after rapid mark-read-on-open switches. */
const READ_TREE_SYNC_DEBOUNCE_MS = 1_500;

/**
 * The refetch after a triage write settles, once no other write is in
 * flight (`othersInFlight`). A refetch after an early write would bring
 * back rows that a later write already changed, so the writes in between
 * only add to what the last one refetches.
 *
 * Opening an unread session marks it read, so "read" is the common write.
 * Its optimistic patch already flipped `readState` on the cached detail and
 * every list row (and decremented tree unread counts). Only lists that
 * dropped a row (e.g. an Unread list) or had a fetch cancelled need an
 * immediate refetch; the tree reconciles once switching settles (1.5 s
 * debounce), avoiding a full tree + inbox-list refetch on every session
 * switch. Any write that moves a row out of Later/Done, any other triage
 * action, or a failed write refetches immediately.
 */
export function refreshAfterTriage(
  queryClient: QueryClient,
  action: TriageAction,
  context: TriageContext | undefined,
  othersInFlight: boolean,
  failed = false,
) {
  const pending = pendingRefresh.get(queryClient) ?? {
    all: false,
    inboxState: false,
    treeNow: false,
    lists: new Map(),
  };
  pendingRefresh.set(queryClient, pending);
  if (!failed && action.kind === "read" && context && !context.leftLaterOrDone) {
    for (const change of context.changes) {
      if (change.removed.length > 0) pending.lists.set(hashKey(change.key), change.key);
    }
    for (const key of context.interrupted ?? []) pending.lists.set(hashKey(key), key);
  } else {
    pending.all = true;
    pending.inboxState = true;
    pending.treeNow = true;
  }
  if (othersInFlight) return;
  pendingRefresh.delete(queryClient);

  const prevTimer = deferredTreeRefresh.get(queryClient);
  if (prevTimer) {
    clearTimeout(prevTimer);
    deferredTreeRefresh.delete(queryClient);
  }
  if (pending.treeNow) {
    void queryClient.invalidateQueries({ queryKey: SESSION_TREE_KEY });
  } else {
    const timer = setTimeout(() => {
      deferredTreeRefresh.delete(queryClient);
      void queryClient.invalidateQueries({ queryKey: SESSION_TREE_KEY });
    }, READ_TREE_SYNC_DEBOUNCE_MS);
    deferredTreeRefresh.set(queryClient, timer);
  }
  if (pending.all) void queryClient.invalidateQueries({ queryKey: ["sessions"] });
  else {
    for (const key of pending.lists.values()) {
      void queryClient.invalidateQueries({ queryKey: key, exact: true });
    }
  }
  // The dashboard inbox (and the pane's Later wake time) read the same rows.
  if (pending.inboxState) void queryClient.invalidateQueries({ queryKey: ["inbox-state"] });
}
