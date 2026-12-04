import { MessagesSquare, User } from "lucide-react";
import { UserAvatar } from "@/components/shared/user-avatar";
import { cn } from "@/lib/utils";
import { fmtInt } from "../format";
import { BigNumber, Caption, CountUp, Kicker, Reveal } from "../parts";
import type { BuddyPair, TogetherChapter, WrappedPerson } from "../types";
import {
  type FactChipItem,
  FactChips,
  GrowBar,
  MarkTile,
  RowsHeading,
  SourceMark,
} from "./slide-parts";

/** Avatars in the busiest thread row; the names carry the rest. */
const CROWD_AVATARS = 4;

/** A stored avatar from the picker list; unset lets `UserAvatar` read the users cache. */
function avatarById(people: WrappedPerson[], id: string) {
  return people.find((p) => p.userId === id)?.avatar ?? undefined;
}

/** Two people as overlapping avatars. The picker list has their stored avatars. */
function PairAvatars({ pair, people }: { pair: BuddyPair; people: WrappedPerson[] }) {
  const avatarOf = (id: string) => avatarById(people, id);
  return (
    <span className="relative row-span-2 flex w-[60px] shrink-0 items-center">
      <UserAvatar
        id={pair.a.userId}
        name={pair.a.name}
        avatar={avatarOf(pair.a.userId)}
        size="default"
        className="size-9 ring-2 ring-card"
      />
      <UserAvatar
        id={pair.b.userId}
        name={pair.b.name}
        avatar={avatarOf(pair.b.userId)}
        size="default"
        className="-ml-3 size-9 ring-2 ring-card"
      />
    </span>
  );
}

/** The together chapter: Slack threads where people worked with the swarm side by side. */
export function TogetherSlide({
  together,
  people,
  index,
  onTick,
}: {
  together: TogetherChapter;
  people: WrappedPerson[];
  index: string;
  onTick: () => void;
}) {
  const buddies = together.buddies.slice(0, 3);
  const max = Math.max(1, ...buddies.map((b) => b.threads));
  const crowd = together.crowdedThread;
  const chips: FactChipItem[] = [
    {
      key: "solo",
      icon: <User className="size-4" />,
      value: `${Math.round(together.soloPct)}%`,
      label: "solo threads",
    },
    {
      key: "threads",
      icon: <MessagesSquare className="size-4" />,
      value: fmtInt(together.threads),
      label: "Slack threads in all",
    },
  ];

  return (
    <>
      <div className="wrapped-glow pointer-events-none absolute top-6 -left-40 size-[380px]" />
      <Kicker index={index} title="Together" />
      <Reveal delay={160} className="mt-[22px]">
        <BigNumber size={together.sharedThreads >= 10_000 ? 92 : 112}>
          <CountUp value={together.sharedThreads} onStart={onTick} />
        </BigNumber>
      </Reveal>
      <Reveal delay={320}>
        <Caption className="mt-3">threads with two or more people.</Caption>
      </Reveal>
      <div className="mt-5 flex min-h-0 flex-1 flex-col justify-center gap-5">
        {buddies.length > 0 ? (
          <div>
            <RowsHeading delay={420}>Swarm buddies</RowsHeading>
            <ol className="flex flex-col gap-3">
              {buddies.map((pair, i) => {
                const delay = 480 + i * 110;
                return (
                  <Reveal
                    key={`${pair.a.userId}-${pair.b.userId}`}
                    delay={delay}
                    className="grid grid-cols-[60px_1fr_auto] items-center gap-x-3"
                  >
                    <PairAvatars pair={pair} people={people} />
                    <span className="truncate text-[15px] font-semibold leading-tight tracking-[-0.01em]">
                      {pair.a.name} & {pair.b.name}
                    </span>
                    <span className="text-right font-mono text-sm font-bold leading-tight tabular-nums">
                      {fmtInt(pair.threads)}
                      <span className="font-normal text-muted-foreground"> threads</span>
                    </span>
                    <GrowBar
                      share={pair.threads / max}
                      delay={delay + 100}
                      className={i === 0 ? "bg-primary" : "bg-foreground/30"}
                      trackClassName="col-span-2 mt-1.5 h-[3px]"
                    />
                  </Reveal>
                );
              })}
            </ol>
          </div>
        ) : null}
        {crowd ? (
          <div>
            <RowsHeading delay={860}>The busiest thread</RowsHeading>
            <Reveal delay={920} className="grid grid-cols-[36px_1fr_auto] items-center gap-x-3">
              <MarkTile lit size={36}>
                <SourceMark source={crowd.source} />
              </MarkTile>
              <span className="min-w-0">
                <span
                  className="block truncate text-[15px] font-semibold leading-tight tracking-[-0.01em]"
                  title={crowd.title ?? undefined}
                >
                  {crowd.title ?? "A Slack thread"}
                </span>
                <span className="mt-1.5 flex min-w-0 items-center gap-2 text-xs leading-tight text-muted-foreground">
                  {crowd.members && crowd.members.length > 0 ? (
                    <span className="flex shrink-0 items-center">
                      {crowd.members.slice(0, CROWD_AVATARS).map((member, i) => (
                        <UserAvatar
                          key={member.userId}
                          id={member.userId}
                          name={member.name}
                          avatar={avatarById(people, member.userId)}
                          size="sm"
                          className={cn("size-5 ring-2 ring-card", i > 0 && "-ml-1.5")}
                        />
                      ))}
                    </span>
                  ) : null}
                  <span className="truncate">{crowd.names.join(", ")}</span>
                </span>
              </span>
              <span className="text-right font-mono text-[17px] font-bold leading-none tracking-[-0.03em] tabular-nums">
                {fmtInt(crowd.people)}
                <span className="mt-1 block text-[10px] font-normal tracking-normal text-muted-foreground">
                  people
                </span>
              </span>
            </Reveal>
          </div>
        ) : null}
      </div>
      <FactChips items={chips} delay={1100} />
    </>
  );
}
