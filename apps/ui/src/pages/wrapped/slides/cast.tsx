import { Network, Timer } from "lucide-react";
import { AgentAvatar } from "@/components/shared/agent-avatar";
import { harnessLabel } from "@/components/shared/harness-cell";
import { HarnessIcon } from "@/components/shared/harness-icon";
import { formatUsdFixed } from "@/lib/cost-format";
import { cn } from "@/lib/utils";
import { fmtInt } from "../format";
import { Award, BigNumber, Caption, CountUp, Kicker, Reveal } from "../parts";
import type { CastAward, CastChapter, CastMember } from "../types";
import { fmtLength, GrowBar } from "./slide-parts";

const AWARD_LABEL: Record<CastAward, string> = {
  workhorse: "Workhorse",
  frugal: "Most frugal",
  "deep-thinker": "Deep thinker",
};

/** `claude` logo, or the word when there is no logo, plus `$1.56 / task`. */
function MemberLine({ member }: { member: CastMember }) {
  return (
    <div className="mt-1 flex items-center gap-1.5 font-mono text-[11px] leading-none text-muted-foreground">
      {member.harness ? (
        <span className="flex items-center gap-1" title={harnessLabel(member.harness)}>
          <HarnessIcon harness={member.harness} className="size-3 opacity-90" />
          <span className="sr-only">{harnessLabel(member.harness)}</span>
        </span>
      ) : null}
      {member.costPerTaskUsd != null ? (
        <span className="tabular-nums">{formatUsdFixed(member.costPerTaskUsd)} / task</span>
      ) : null}
    </div>
  );
}

/** Chapter 3: the agents that did the work, with awards. */
export function CastSlide({
  cast,
  index,
  onTick,
}: {
  cast: CastChapter;
  index: string;
  onTick: () => void;
}) {
  const max = Math.max(1, ...cast.members.map((m) => m.tasks));
  const chips = [
    cast.longestTaskHours != null
      ? { key: "long", Icon: Timer, value: fmtLength(cast.longestTaskHours), label: "longest task" }
      : null,
    cast.biggestCrew != null
      ? { key: "crew", Icon: Network, value: fmtInt(cast.biggestCrew), label: "biggest crew" }
      : null,
  ].filter((chip) => chip !== null);

  return (
    <>
      <div className="wrapped-glow pointer-events-none absolute top-10 -left-44 size-[360px]" />
      <Kicker index={index} title="The cast" />
      <div className="mt-3.5 flex items-end gap-4">
        <Reveal delay={160}>
          <BigNumber size={cast.totalAgents >= 100 ? 104 : 124}>
            <CountUp value={cast.totalAgents} onStart={onTick} />
          </BigNumber>
        </Reveal>
        <Reveal delay={320} className="pb-2.5">
          <Caption className="text-xl">agents on the crew.</Caption>
        </Reveal>
      </div>
      {/* Each row grows into the room the slide leaves, up to a cap, so a short
          crew sits centered instead of leaving a hole above the chips. */}
      <ol className="mt-4 flex min-h-0 flex-1 flex-col justify-center gap-1">
        {cast.members.map((m, i) => (
          <Reveal
            key={m.agentId}
            delay={420 + i * 80}
            className="grid max-h-[66px] flex-1 grid-cols-[36px_1fr_auto] content-center items-center gap-x-3"
          >
            <AgentAvatar
              agentId={m.agentId}
              agentName={m.name}
              size="lg"
              className={cn(
                "row-span-2",
                i === 0 && "ring-2 ring-primary ring-offset-2 ring-offset-card",
              )}
            />
            <div className="min-w-0">
              <div className="flex items-center gap-2 text-[15px] font-semibold leading-tight tracking-[-0.01em]">
                <span className="truncate">{m.name}</span>
                {m.award ? <Award>{AWARD_LABEL[m.award]}</Award> : null}
              </div>
              <MemberLine member={m} />
            </div>
            <div className="text-right font-mono text-sm font-bold leading-tight tabular-nums">
              {fmtInt(m.tasks)}
              <span className="block text-[10px] font-normal text-muted-foreground">tasks</span>
            </div>
            <GrowBar
              share={m.tasks / max}
              delay={520 + i * 80}
              className={i === 0 ? "bg-primary" : "bg-foreground/30"}
              trackClassName="col-span-2 mt-1.5 h-[3px]"
            />
          </Reveal>
        ))}
      </ol>
      {chips.length > 0 ? (
        <div className="mt-4 grid grid-cols-2 gap-2.5">
          {chips.map(({ key, Icon, value, label }, i) => (
            <Reveal
              key={key}
              delay={980 + i * 80}
              className="flex items-center gap-2.5 rounded-xl border bg-surface px-3 py-2.5"
            >
              <span
                className="grid size-8 shrink-0 place-items-center rounded-[9px] bg-primary/15 text-primary"
                aria-hidden="true"
              >
                <Icon className="size-4" />
              </span>
              <span className="min-w-0">
                <span className="block font-mono text-[17px] font-bold leading-none tracking-[-0.03em] tabular-nums">
                  {value}
                </span>
                <span className="mt-1 block truncate text-[11px] leading-none text-muted-foreground">
                  {label}
                </span>
              </span>
            </Reveal>
          ))}
        </div>
      ) : null}
    </>
  );
}
