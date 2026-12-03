import { ArrowRight } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";
import { fmtInt, initial } from "../format";
import { Kicker, Reveal } from "../parts";
import type { WrappedPerson } from "../types";

/**
 * The intermission: pick a person to open their year. The current user is
 * first. The list scrolls when it is long. Tap right skips to the receipt.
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
  const sorted = [...people].sort((a, b) => Number(b.userId === meId) - Number(a.userId === meId));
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
        <h2 className="mt-4 text-[54px] font-bold leading-[0.98] tracking-[-0.045em]">
          Now pick
          <br />
          <span className="text-primary">a person.</span>
        </h2>
      </Reveal>
      <Reveal delay={240}>
        <p className="mt-3 text-[15px] text-muted-foreground">
          That was the swarm. Open anyone's year.
        </p>
      </Reveal>
      <Reveal delay={340} className="mt-6 flex min-h-0 flex-1 flex-col">
        {/* Scrolling the list is not a tap to move. */}
        <ul
          data-no-tap
          className="-mx-1 flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto px-1 py-1 [scrollbar-gutter:auto] [scrollbar-width:thin]"
        >
          {loading
            ? [0, 1, 2].map((i) => (
                <li key={i}>
                  <Skeleton className="h-[54px] w-full rounded-[14px]" />
                </li>
              ))
            : sorted.map((person) => {
                const selected = person.userId === selectedId;
                return (
                  <li key={person.userId}>
                    <button
                      type="button"
                      onClick={() => onPick(person)}
                      aria-label={`Open ${person.name}'s year`}
                      aria-current={selected ? "true" : undefined}
                      className={cn(
                        "grid w-full grid-cols-[36px_1fr_auto] items-center gap-3 rounded-[14px] border bg-surface py-2 pr-3.5 pl-2.5 text-left outline-none",
                        "transition-colors hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring/60",
                        selected && "border-primary bg-primary/5",
                      )}
                    >
                      <span
                        className={cn(
                          "grid size-9 place-items-center rounded-[10px] text-base font-bold",
                          selected
                            ? "bg-primary text-primary-foreground"
                            : "bg-muted text-foreground",
                        )}
                        aria-hidden="true"
                      >
                        {initial(person.name)}
                      </span>
                      <span className="flex min-w-0 items-center gap-2">
                        <span className="truncate text-base font-semibold">{person.name}</span>
                        {person.userId === meId ? (
                          <Badge variant="outline" size="tag">
                            You
                          </Badge>
                        ) : null}
                      </span>
                      <span className="flex items-center gap-2 text-right font-mono text-xs text-muted-foreground">
                        <span>
                          <b className="block text-sm text-foreground tabular-nums">
                            {fmtInt(person.directAsks)}
                          </b>
                          asks
                        </span>
                        <ArrowRight className="size-4" aria-hidden="true" />
                      </span>
                    </button>
                  </li>
                );
              })}
          {!loading && people.length === 0 ? (
            <li className="text-sm text-muted-foreground">
              {failed
                ? "Could not read the people of this year. The receipt is next."
                : "Nobody asked the swarm directly this year. The receipt is next."}
            </li>
          ) : null}
        </ul>
      </Reveal>
      <p className="mt-3 shrink-0 text-center font-mono text-meta text-muted-foreground">
        Tap right to skip to the receipt.
      </p>
    </>
  );
}
