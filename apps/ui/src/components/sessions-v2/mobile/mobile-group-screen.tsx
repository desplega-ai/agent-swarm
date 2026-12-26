/**
 * "View all N" on a phone (SPEC R8.5): the group tab's content at full
 * width (its rows as a `MobileList`, then its pager) under one top bar: the
 * back chevron, the list's title, the search icon, and the filter button.
 * The rows are the list screen's touch rows (one line titles, swipe,
 * long-press), with the same selection bars and Later sheet. A session
 * opened here pushes over it, and back returns to it.
 */

import { type ReactNode, useId, useMemo, useRef, useState } from "react";
import { useSessionLabels } from "@/api/hooks/use-session-tree";
import type { SessionListItem } from "@/api/types";
import { MobileList } from "@/components/shared/mobile-list";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useCurrentUser } from "@/contexts/current-user-context";
import { useMinuteClock } from "@/hooks/use-minute-clock";
import { useStableHandler } from "@/hooks/use-stable-handler";
import type { SwipeSide } from "@/hooks/use-swipe-row";
import { useUrlSearchState } from "@/hooks/use-url-search-state";
import { parseGroupPane } from "@/lib/sessions-v2";
import { sessionDisplayTitle } from "@/lib/utils";
import { GroupTab, GroupTitle } from "../group-tab";
import { GroupPanePending, useGroupPane } from "../overview/group-pane";
import { OverviewTab } from "../overview/overview-tab";
import { useLastValue } from "../sidebar/point-menu";
import { SnoozeDateDialog } from "../sidebar/snooze-picker";
import type { TreeRow } from "../sidebar/tree-rows";
import { useSessionSelection } from "../sidebar/use-session-selection";
import { useSessionTriageActions } from "../use-session-triage-actions";
import { MobileBulkBar } from "./mobile-bulk-bar";
import { MobileTopBar } from "./mobile-top-bar";
import { MobileSessionRow } from "./mobile-tree-row";
import { SnoozeSheet } from "./session-sheets";

type Move = (sessions: SessionListItem[], returnFocus: () => void) => void;

export function MobileGroupScreen({
  view,
  covered,
  onBack,
  onOpen,
  onMove,
}: {
  /** The list (`?view=`): a section or a group key. */
  view: string;
  /** A session screen lies over this one. */
  covered: boolean;
  onBack: () => void;
  onOpen: (rootTaskId: string) => void;
  /** The list screen's move sheet. */
  onMove: Move;
}) {
  const backRef = useRef<HTMLButtonElement>(null);
  // The list draws its title, search, and filter in the top bar.
  const [bar, setBar] = useState<HTMLElement | null>(null);
  // A use-case group: underline tabs for its Overview and its list (step-10).
  const { searchParams, setParam } = useUrlSearchState();
  const { qualifies, pane } = useGroupPane(view, parseGroupPane(searchParams.get("tab")));
  const list = (
    <GroupTab
      view={view}
      onOpen={onOpen}
      phoneBar={bar}
      // One page scrolls: the rows, then the pager.
      className="overflow-y-auto overscroll-contain px-4 pt-0 pb-[max(0.75rem,env(safe-area-inset-bottom))]"
      phoneList={(rows, { loading, label }) => (
        <GroupRows
          rows={rows}
          loading={loading}
          label={label}
          view={view}
          onOpen={onOpen}
          // After a move the selection is gone: the focus goes to the back button.
          onMove={(sessions) => onMove(sessions, () => backRef.current?.focus())}
        />
      )}
    />
  );
  let body: ReactNode = list;
  // The Overview and the wait for it have no list: the screen draws the title.
  const listShown = pane !== "pending" && (!qualifies || pane === "list");
  if (pane === "pending") body = <GroupPanePending />;
  else if (qualifies) {
    body = (
      <Tabs
        value={pane}
        onValueChange={(next) => setParam("tab", next)}
        className="flex min-h-0 flex-1 flex-col gap-0"
      >
        <TabsList
          variant="line"
          className="h-11 w-full shrink-0 justify-start gap-4 border-b border-border-subtle px-4"
        >
          <TabsTrigger value="overview" className="h-full flex-none px-0.5">
            Overview
          </TabsTrigger>
          <TabsTrigger value="list" className="h-full flex-none px-0.5">
            Sessions
          </TabsTrigger>
        </TabsList>
        {pane === "overview" ? (
          <OverviewTab
            view={view}
            onOpen={onOpen}
            onOpenList={() => setParam("tab", "list")}
            hideTitle
            className="overscroll-contain px-4 pt-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]"
          />
        ) : (
          list
        )}
      </Tabs>
    );
  }
  return (
    <div
      inert={covered}
      aria-hidden={covered || undefined}
      data-phone-screen="group"
      className="relative flex min-h-0 flex-1 flex-col"
    >
      <MobileTopBar
        onBack={onBack}
        backLabel="Back to sessions"
        backRef={backRef}
        className="border-b-0"
      >
        {listShown ? (
          <div ref={setBar} className="flex min-w-0 flex-1 items-center" />
        ) : (
          <GroupTitle view={view} />
        )}
      </MobileTopBar>
      {body}
    </div>
  );
}

/** The page's sessions as touch rows, with the selection and the Later sheet. */
function GroupRows({
  rows,
  loading,
  label,
  view,
  onOpen,
  onMove,
}: {
  rows: SessionListItem[] | undefined;
  loading: boolean;
  label: string;
  view: string;
  onOpen: (rootTaskId: string) => void;
  onMove: (sessions: SessionListItem[]) => void;
}) {
  const { userId } = useCurrentUser();
  const me = userId ?? null;
  const now = useMinuteClock();
  const labels = useSessionLabels();
  const baseId = useId();
  // The selection keeps only rows on this page (`useSessionSelection` over the same row model).
  const treeRows = useMemo(
    (): TreeRow[] =>
      (rows ?? []).map((session) => ({
        type: "session",
        key: session.root.id,
        level: 0,
        container: view,
        session,
        flat: true,
      })),
    [rows, view],
  );
  const byId = useMemo(
    () => new Map((rows ?? []).map((session) => [session.root.id, session])),
    [rows],
  );
  const selection = useSessionSelection(treeRows);
  const [laterFor, setLaterFor] = useState<SessionListItem[] | null>(null);
  const [dateFor, setDateFor] = useState<SessionListItem[] | null>(null);
  const later = useLastValue(laterFor);
  const triage = useSessionTriageActions({
    clearSelection: selection.clear,
    pickDate: setDateFor,
    pickGroup: onMove,
  });

  const onTap = useStableHandler((id: string) => {
    if (selection.selectionMode) selection.toggle(id);
    else onOpen(id);
  });
  const onSwipe = useStableHandler((id: string, side: SwipeSide) => {
    const session = byId.get(id);
    if (!session) return;
    if (side === "left") triage.doneOrBack([session]);
    else triage.laterOrBack([session], () => setLaterFor([session]));
  });
  const onLongPress = useStableHandler((id: string) => {
    if (!selection.selected.has(id)) selection.toggle(id);
  });
  const selected = selection.selectionMode ? selection.sessions() : [];
  const [laterOnly] = later ?? [];

  return (
    <>
      <MobileList
        label={label}
        loading={loading}
        emptyMessage="No sessions match."
        // The rows run edge to edge like the list screen's, with no box and
        // no scroll of their own: the screen scrolls, and the pager follows them.
        className={
          rows?.length
            ? "-mx-4 flex-none overflow-visible rounded-none border-x-0 border-t border-b border-border-subtle bg-transparent"
            : undefined
        }
      >
        {(rows ?? []).map((session) => (
          <MobileSessionRow
            key={session.root.id}
            as="list"
            rowKey={session.root.id}
            session={session}
            domId={`${baseId}${session.root.id}`}
            level={0}
            flat
            me={me}
            now={now}
            labels={labels}
            listGroup={view}
            selected={selection.selected.has(session.root.id)}
            selecting={selection.selectionMode}
            canTriage={triage.canTriage}
            onRowClick={onTap}
            onSwipe={onSwipe}
            onLongPress={onLongPress}
          />
        ))}
      </MobileList>
      <MobileBulkBar
        open={selected.length > 0}
        count={selected.length}
        canTriage={triage.canTriage}
        anyUnread={selected.some((session) => session.readState === "unread")}
        onDone={() => triage.actions.done(selected)}
        onLater={() => setLaterFor(selected)}
        onToggleRead={() => triage.actions.toggleRead(selected)}
        onMove={() => triage.actions.move(selected)}
        onClear={selection.clear}
      />
      <SnoozeSheet
        open={laterFor !== null}
        onOpenChange={(open) => !open && setLaterFor(null)}
        what={
          later?.length === 1 && laterOnly
            ? sessionDisplayTitle(laterOnly.root)
            : `${later?.length ?? 0} sessions`
        }
        onSnooze={(at) => later && triage.actions.later(later, at)}
        onPickDate={() => later && triage.actions.pickDate(later)}
      />
      <SnoozeDateDialog
        open={dateFor !== null}
        onOpenChange={(open) => !open && setDateFor(null)}
        onSnooze={(at) => {
          if (dateFor) triage.actions.later(dateFor, at);
          setDateFor(null);
        }}
        onRestoreFocus={() => {}}
      />
    </>
  );
}
