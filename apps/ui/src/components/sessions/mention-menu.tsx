/**
 * The composer's `@` and `/` list. `@` searches the Cmd+K palette's
 * providers (agents first, then tasks, workflows, schedules, pages, apps and
 * files), with people after agents where the composer can share its session;
 * `/` lists skills. The focus stays in the editor: it forwards Up,
 * Down, Enter and Tab here (`onKey`), and Escape closes the list through the
 * editor's suggestion plugin.
 */

import { UserRound } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useAgents } from "@/api/hooks/use-agents";
import { useVersionGate } from "@/api/hooks/use-feature-gate";
import { useUsers } from "@/api/hooks/use-users";
import { useOptionalStatusContext } from "@/app/status-context";
import { SEARCH_PROVIDERS, type SearchProvider } from "@/components/command-palette/providers";
import { UserAvatar } from "@/components/shared/user-avatar";
import { Command, CommandGroup, CommandItem, CommandList } from "@/components/ui/command";
import { Popover, PopoverAnchor, PopoverContent } from "@/components/ui/popover";
import { useCurrentUser } from "@/contexts/current-user-context";
import { navRequirementMet } from "@/lib/agent-fs/state";
import { rankResults } from "@/lib/command-palette/match";
import type { SearchProviderId } from "@/lib/command-palette/route-meta";
import type { MentionChar } from "@/lib/composer-mentions";
import { formatRecentOrStamp } from "@/lib/relative-time";
import { canSeeWithGrants, useGrantsState } from "@/lib/use-can";
import { userTitle } from "@/lib/user-title";

/** Rows per group. */
const LIMIT = 4;

const PROVIDERS: Record<MentionChar, SearchProviderId[]> = {
  "@": ["agents", "tasks", "workflows", "schedules", "pages", "apps", "files-name"],
  "/": ["skills"],
};

type GroupId = SearchProviderId | "people";

/** Everyone active but the viewer. Not a palette provider: a person's link needs People access. */
function usePeopleSearch() {
  const { data: users, isFetching, isError } = useUsers();
  const { userId } = useCurrentUser();
  const results = useMemo(
    () =>
      (users ?? [])
        .filter((user) => user.status === "active" && !user.mergedIntoUserId && user.id !== userId)
        .map((user) => ({
          id: user.id,
          title: user.name,
          detail: userTitle(user),
          keywords: [user.email ?? ""],
          href: `/people/${user.id}`,
        })),
    [users, userId],
  );
  return { results, loading: isFetching, error: isError };
}

const GROUPS: Record<
  GroupId,
  Pick<SearchProvider, "label" | "icon" | "clientMatch" | "useSearch">
> = {
  ...SEARCH_PROVIDERS,
  people: { label: "People", icon: UserRound, clientMatch: true, useSearch: usePeopleSearch },
};

/** Shortest query a group runs here. A bare `@` lists agents and people; a bare `/` lists skills. */
function minQuery(char: MentionChar, id: GroupId): number {
  if (char === "/" || id === "agents" || id === "people") return 0;
  return Math.max(1, SEARCH_PROVIDERS[id].minQuery);
}

export interface MentionMenuState {
  char: MentionChar;
  query: string;
  clientRect: (() => DOMRect | null) | null | undefined;
  pick: (attrs: { href: string; label: string }) => void;
}

/**
 * The providers a trigger searches for this user: the palette's gates, read
 * so that a composer outside the app shell (setup has no status provider)
 * gets agents and tasks instead of a crash.
 */
export function useMentionProviders(char: MentionChar): SearchProviderId[] {
  const grants = useGrantsState();
  const versionOk = useVersionGate();
  const status = useOptionalStatusContext();
  const open = (gate: SearchProvider["gate"]) => {
    if (!gate) return true;
    if (!canSeeWithGrants(grants.grants, gate.section, grants)) return false;
    if (gate.minVersion && !versionOk(gate.minVersion)) return false;
    // Files need Comb, and the app shell's agent-fs provider that comes with the status one.
    if (gate.requires)
      return (
        gate.requires === "comb" &&
        !!status &&
        navRequirementMet("comb", status.data?.agent_fs?.comb)
      );
    return true;
  };
  return PROVIDERS[char].filter((id) => open(SEARCH_PROVIDERS[id].gate));
}

function MentionGroup({
  id,
  query,
  onPick,
  onCount,
}: {
  id: GroupId;
  query: string;
  onPick: (attrs: { href: string; label: string }, id: string) => void;
  onCount: (id: GroupId, count: number) => void;
}) {
  const provider = GROUPS[id];
  // A few extra rows: the client matcher can drop some.
  const state = provider.useSearch(query, LIMIT + 3);
  const rows = rankResults(state.results, query, provider.clientMatch).slice(0, LIMIT);
  const { data: agents } = useAgents();
  const agentName = useMemo(
    () => new Map((agents ?? []).map((agent) => [agent.id, agent.name])),
    [agents],
  );
  useEffect(() => {
    onCount(id, rows.length);
    return () => onCount(id, 0);
  }, [id, rows.length, onCount]);
  if (rows.length === 0) return null;
  const Icon = provider.icon;
  // A file's folder keeps its tail ("…/pitchmarket/oss"): the start of a deep path tells files apart least.
  const isFile = id === "files-name";
  return (
    <CommandGroup heading={provider.label}>
      {rows.map(({ result }) => {
        const detail = [
          result.detail,
          result.agentId && agentName.get(result.agentId),
          result.updatedAt && formatRecentOrStamp(result.updatedAt),
        ]
          .filter(Boolean)
          .join(" · ");
        return (
          <CommandItem
            key={result.id}
            value={`${id}:${result.id}`}
            title={isFile ? result.id : [result.title, detail].filter(Boolean).join(" · ")}
            onSelect={() => onPick({ href: result.href, label: result.title }, result.id)}
          >
            {id === "people" ? (
              <UserAvatar id={result.id} name={result.title} size="xs" />
            ) : (
              <Icon />
            )}
            {isFile ? (
              <>
                <span className="min-w-0 flex-1 truncate font-medium">{result.title}</span>
                {detail ? (
                  <span
                    dir="rtl"
                    className="min-w-0 max-w-[40%] shrink-0 truncate text-xs text-muted-foreground"
                  >
                    <span dir="ltr">{detail}</span>
                  </span>
                ) : null}
              </>
            ) : (
              // Below md the detail gets its own line: at 40% of a phone-wide row a
              // task's time is cut, and touch has no hover tooltip to read it.
              <span className="flex min-w-0 flex-1 flex-col md:flex-row md:items-center md:gap-2">
                <span className="truncate font-medium md:min-w-0 md:flex-1">{result.title}</span>
                {detail ? (
                  <span className="truncate text-xs text-muted-foreground md:min-w-0 md:max-w-[40%] md:shrink-0">
                    {detail}
                  </span>
                ) : null}
              </span>
            )}
          </CommandItem>
        );
      })}
    </CommandGroup>
  );
}

/** Warms the lists a bare `@` and `/` show, from the composer's first focus. */
export function MentionPrefetch({ people }: { people: boolean }) {
  const slash = useMentionProviders("/");
  return (
    <>
      <PrefetchQuery id="agents" />
      {people ? <PrefetchQuery id="people" /> : null}
      {slash.map((id) => (
        <PrefetchQuery key={id} id={id} />
      ))}
    </>
  );
}

function PrefetchQuery({ id }: { id: GroupId }) {
  GROUPS[id].useSearch("", LIMIT + 3);
  return null;
}

export function MentionMenu({
  state,
  onKeyRef,
  onPickPerson,
}: {
  state: MentionMenuState;
  /** Set: people are listed after agents, and this hears about a pick. */
  onPickPerson?: (userId: string) => void;
  /** Set to the key handler the editor calls while this list is open. True: handled. */
  onKeyRef: React.RefObject<((event: KeyboardEvent) => boolean) | null>;
}) {
  const groups: GroupId[] = [...useMentionProviders(state.char)];
  if (state.char === "@" && onPickPerson) {
    groups.splice(groups[0] === "agents" ? 1 : 0, 0, "people");
  }
  const providers = groups.filter((id) => state.query.length >= minQuery(state.char, id));
  const [counts, setCounts] = useState<Partial<Record<GroupId, number>>>({});
  const onCount = useCallback((id: GroupId, count: number) => {
    setCounts((current) => (current[id] === count ? current : { ...current, [id]: count }));
  }, []);
  const hasRows = providers.some((id) => (counts[id] ?? 0) > 0);
  const rootRef = useRef<HTMLDivElement | null>(null);

  const latest = useRef({ hasRows });
  latest.current = { hasRows };
  useEffect(() => {
    onKeyRef.current = (event) => {
      if (!latest.current.hasRows || event.isComposing || event.keyCode === 229) return false;
      if (event.altKey || event.ctrlKey || event.metaKey) return false;
      if (!["ArrowUp", "ArrowDown", "Enter", "Tab"].includes(event.key)) return false;
      // cmdk owns the active row: hand it the key, Tab picks like Enter.
      rootRef.current?.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: event.key === "Tab" ? "Enter" : event.key,
          bubbles: true,
          cancelable: true,
        }),
      );
      return true;
    };
    return () => {
      onKeyRef.current = null;
    };
  }, [onKeyRef]);

  const rectRef = useRef(state.clientRect);
  rectRef.current = state.clientRect;
  const virtualRef = useRef({
    getBoundingClientRect: () => rectRef.current?.() ?? new DOMRect(),
  });

  return (
    <Popover open>
      <PopoverAnchor virtualRef={virtualRef} />
      <PopoverContent
        side="bottom"
        align="start"
        sideOffset={4}
        collisionPadding={16}
        hideWhenDetached
        // Opened by typing: no open or close motion (apps/ui/docs/motion.md).
        // Hidden, not unmounted, while nothing matches: the groups keep searching.
        // Wide enough for long task titles and deep file paths; never past the viewport.
        className={hasRows ? "w-[min(42rem,calc(100vw-2rem))] p-1 animate-none!" : "hidden"}
        onOpenAutoFocus={(event) => event.preventDefault()}
        onCloseAutoFocus={(event) => event.preventDefault()}
        // A click on a row keeps the focus (and the caret) in the editor.
        onMouseDown={(event) => event.preventDefault()}
      >
        {/* A new query starts on the first row. */}
        <Command key={`${state.char}${state.query}`} ref={rootRef} shouldFilter={false} loop>
          <CommandList
            label={state.char === "/" ? "Skill suggestions" : "Mention suggestions"}
            className="max-h-72"
          >
            {providers.map((id) => (
              <MentionGroup
                key={id}
                id={id}
                query={state.query}
                onPick={(attrs, picked) => {
                  state.pick(attrs);
                  if (id === "people") onPickPerson?.(picked);
                }}
                onCount={onCount}
              />
            ))}
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}
