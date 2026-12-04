import { ArrowRight, Search, X } from "lucide-react";
import { useState } from "react";
import { UserAvatar } from "@/components/shared/user-avatar";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";
import { fmtInt } from "../format";
import { Kicker, Reveal } from "../parts";
import type { WrappedPerson } from "../types";

/** Search shows from this many people up. */
const SEARCH_FROM = 6;

/**
 * The intermission: pick a person to open their year. The current user is
 * first and starts selected. A search field filters the list by name. The
 * list scrolls inside the slide.
 */
export function BridgeSlide({
  people,
  loading,
  failed,
  meId,
  selectedId,
  onPick,
}: {
  people: WrappedPerson[];
  loading: boolean;
  /** The people of the year could not be read. */
  failed: boolean;
  meId: string | null;
  selectedId: string | null;
  onPick: (person: WrappedPerson) => void;
}) {
  const [query, setQuery] = useState("");
  const sorted = [...people].sort((a, b) => Number(b.userId === meId) - Number(a.userId === meId));
  const q = query.trim().toLowerCase();
  const shown = q ? sorted.filter((p) => p.name.toLowerCase().includes(q)) : sorted;
  const selected = people.find((p) => p.userId === selectedId) ?? null;
  const max = Math.max(1, ...people.map((p) => p.directAsks));

  return (
    <>
      <div className="wrapped-glow pointer-events-none absolute -top-28 left-0 h-[300px] w-[420px]" />
      <Kicker
        index="Intermission"
        aside={
          loading || failed
            ? undefined
            : `${fmtInt(people.length)} ${people.length === 1 ? "person" : "people"}`
        }
        delay={60}
      />
      <Reveal delay={140}>
        <h2 className="mt-4 text-[50px] font-bold leading-[0.98] tracking-[-0.045em]">
          Now pick
          <br />
          <span className="text-primary">a person.</span>
        </h2>
      </Reveal>
      {!loading && people.length >= SEARCH_FROM ? (
        <Reveal delay={240} className="mt-5">
          {/* Keys typed here stay here: the story frame ignores keys from inputs. */}
          <label className="flex h-11 items-center gap-2.5 rounded-[12px] border bg-surface px-3 focus-within:ring-2 focus-within:ring-ring/60">
            <Search className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
            <input
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Escape" && query) {
                  event.stopPropagation();
                  setQuery("");
                }
              }}
              placeholder="Search people"
              aria-label="Search people"
              autoComplete="off"
              spellCheck={false}
              className="h-full min-w-0 flex-1 bg-transparent text-[15px] outline-none placeholder:text-muted-foreground [&::-webkit-search-cancel-button]:hidden"
            />
            {query ? (
              <button
                type="button"
                onClick={() => setQuery("")}
                aria-label="Clear search"
                className="grid size-6 place-items-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
              >
                <X className="size-3.5" />
              </button>
            ) : null}
          </label>
        </Reveal>
      ) : null}
      <Reveal delay={340} className="mt-3 flex min-h-0 flex-1 flex-col">
        {/* Scrolling the list is not a tap to move. */}
        <ul
          data-no-tap
          className={cn(
            "-mx-1 flex min-h-0 flex-1 flex-col gap-1.5 overflow-y-auto overscroll-contain px-1 py-1",
            "[scrollbar-color:var(--color-border)_transparent] [scrollbar-gutter:auto] [scrollbar-width:thin]",
            "[mask-image:linear-gradient(to_bottom,transparent,black_8px,black_calc(100%-20px),transparent)]",
          )}
        >
          {loading
            ? [0, 1, 2].map((i) => (
                <li key={i}>
                  <Skeleton className="h-[56px] w-full rounded-[14px]" />
                </li>
              ))
            : shown.map((person) => {
                const isSelected = person.userId === selectedId;
                return (
                  <li key={person.userId}>
                    <button
                      type="button"
                      onClick={() => onPick(person)}
                      aria-label={`Open ${person.name}'s year`}
                      aria-current={isSelected ? "true" : undefined}
                      className={cn(
                        "relative grid w-full grid-cols-[36px_1fr_auto] items-center gap-3 overflow-hidden rounded-[14px] border border-transparent py-2.5 pr-3 pl-2.5 text-left outline-none",
                        "transition-colors hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring/60",
                        isSelected ? "border-primary bg-primary/10" : "bg-surface",
                      )}
                    >
                      {/* How much this person asked, against the busiest asker. */}
                      <span
                        aria-hidden="true"
                        className={cn(
                          "absolute bottom-0 left-0 h-[2px] rounded-full",
                          isSelected ? "bg-primary" : "bg-foreground/20",
                        )}
                        style={{ width: `${Math.max(1, (person.directAsks / max) * 100)}%` }}
                      />
                      <UserAvatar
                        id={person.userId}
                        name={person.name}
                        avatar={person.avatar ?? null}
                        className={cn(
                          "relative size-9",
                          isSelected && "ring-2 ring-primary ring-offset-2 ring-offset-card",
                        )}
                      />
                      <span className="relative flex min-w-0 items-center gap-2">
                        <span className="truncate text-base font-semibold">{person.name}</span>
                        {person.userId === meId ? (
                          <Badge variant="outline" size="tag">
                            You
                          </Badge>
                        ) : null}
                      </span>
                      <span className="relative flex items-center gap-2 font-mono text-sm font-bold text-foreground tabular-nums">
                        {fmtInt(person.directAsks)}
                        <ArrowRight
                          className={cn(
                            "size-4",
                            isSelected ? "text-primary" : "text-muted-foreground",
                          )}
                          aria-hidden="true"
                        />
                      </span>
                    </button>
                  </li>
                );
              })}
          {!loading && people.length > 0 && shown.length === 0 ? (
            <li className="px-1 py-3 text-sm text-muted-foreground">Nobody by that name.</li>
          ) : null}
          {!loading && people.length === 0 ? (
            <li className="text-sm text-muted-foreground">
              {failed
                ? "Could not read the people of this year. The receipt is next."
                : "Nobody asked the swarm directly this year. The receipt is next."}
            </li>
          ) : null}
        </ul>
      </Reveal>
      <p className="mt-2 shrink-0 truncate text-center font-mono text-meta text-muted-foreground">
        {selected ? `Tap right for ${selected.name}'s year.` : "Tap right to skip to the receipt."}
      </p>
    </>
  );
}
