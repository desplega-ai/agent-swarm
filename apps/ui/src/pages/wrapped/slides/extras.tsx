import {
  CheckCheck,
  Keyboard,
  type LucideIcon,
  MessageSquareText,
  Navigation,
  UserRound,
} from "lucide-react";
import type { ReactNode } from "react";
import { useModelsCatalog } from "@/api/hooks/use-models-catalog";
import { AgentAvatar } from "@/components/shared/agent-avatar";
import { ModelLogo } from "@/components/shared/model-logo";
import { UserAvatar } from "@/components/shared/user-avatar";
import { fmtInt } from "../format";
import { BigNumber, Caption, CountUp, Kicker, Reveal } from "../parts";
import { EXTRA_LABELS } from "../ship-labels";
import type {
  CastMember,
  PersonExtra,
  PersonExtraId,
  PersonWrapped,
  WrappedPerson,
} from "../types";
import { MarkTile, slideModelName } from "./slide-parts";

const EXTRA_ICON: Record<PersonExtraId, LucideIcon> = {
  "top-model": UserRound,
  "favourite-agent": UserRound,
  buddy: UserRound,
  steering: Navigation,
  approvals: CheckCheck,
  "agent-fs-comments": MessageSquareText,
  "words-typed": Keyboard,
};

/** The unit word after a value, and the caption when the fact leads the slide. */
const EXTRA_WORDS: Record<PersonExtraId, { unit: string; lead: (title: string | null) => string }> =
  {
    "top-model": { unit: "of tokens", lead: (t) => `of your tokens went to ${t ?? "one model"}.` },
    "favourite-agent": { unit: "tasks", lead: (t) => `tasks with ${t ?? "one agent"}.` },
    buddy: { unit: "threads", lead: (t) => `Slack threads with ${t ?? "your buddy"}.` },
    steering: { unit: "messages", lead: () => "times you steered an agent mid-task." },
    approvals: { unit: "answered", lead: () => "approvals answered." },
    "agent-fs-comments": { unit: "comments", lead: () => "agent-fs comments sent to the swarm." },
    "words-typed": { unit: "words", lead: () => "words typed to the swarm." },
  };

export interface ExtraLookups {
  /** The picker list: a buddy's id and stored avatar, found by name. */
  people: WrappedPerson[];
  /** The cast: a favourite agent's id, found by name. */
  cast: CastMember[];
}

/** `42%` for the model share, `35,775` for a count. */
function extraValue(extra: PersonExtra): string {
  return extra.id === "top-model" ? `${Math.round(extra.value)}%` : fmtInt(extra.value);
}

/** The fact's mark: the model's maker, the agent, the buddy, or a glyph. */
function ExtraMark({
  extra,
  lookups,
  big,
}: {
  extra: PersonExtra;
  lookups: ExtraLookups;
  big: boolean;
}): ReactNode {
  const avatarSize = big ? "size-11" : "size-9";
  if (extra.id === "top-model" && extra.title) {
    return <ModelLogo model={extra.title} className={big ? "size-5 opacity-100" : "size-4"} />;
  }
  if (extra.id === "favourite-agent" && extra.title) {
    const agent = lookups.cast.find((m) => m.name === extra.title);
    return (
      <AgentAvatar
        agentId={agent?.agentId}
        agentName={extra.title}
        size="lg"
        className={avatarSize}
      />
    );
  }
  if (extra.id === "buddy" && extra.title) {
    const buddy = lookups.people.find((p) => p.name === extra.title);
    return (
      <UserAvatar
        id={buddy?.userId ?? extra.title}
        name={extra.title}
        avatar={buddy?.avatar ?? null}
        size="default"
        className={avatarSize}
      />
    );
  }
  const Icon = EXTRA_ICON[extra.id];
  return <Icon className={big ? "size-5" : "size-4"} />;
}

/** Avatars carry their own disc; logos and glyphs sit on a tile. */
const hasAvatar = (extra: PersonExtra) =>
  (extra.id === "favourite-agent" || extra.id === "buddy") && extra.title != null;

/** The extras that pass their gates, strongest first, at most four. */
export function personExtras(person: PersonWrapped): PersonExtra[] {
  const list = Array.isArray(person.extras) ? person.extras : [];
  return list
    .filter((extra) => extra.id in EXTRA_LABELS && extra.value > 0)
    .sort((a, b) => b.strength - a.strength)
    .slice(0, 4);
}

/** A person's extra facts: the strongest one leads, the next ones are rows. */
export function PersonExtrasSlide({
  person,
  lookups,
  onTick,
}: {
  person: PersonWrapped;
  lookups: ExtraLookups;
  onTick: () => void;
}) {
  const { data: catalog } = useModelsCatalog();
  const extras = personExtras(person);
  const [lead, ...rest] = extras;
  if (!lead) return null;
  const titleOf = (extra: PersonExtra) =>
    extra.title && extra.id === "top-model"
      ? slideModelName(extra.title, catalog?.providers)
      : extra.title;
  const leadIsPct = lead.id === "top-model";

  return (
    <>
      <div className="wrapped-glow pointer-events-none absolute top-24 -left-44 size-[380px]" />
      <Kicker index={person.name} title="Also this year" />
      <div className="mt-[22px] flex items-end justify-between gap-3">
        <Reveal delay={160}>
          <BigNumber size={lead.value >= 100_000 ? 84 : 104}>
            <CountUp
              value={leadIsPct ? Math.round(lead.value) : lead.value}
              suffix={leadIsPct ? "%" : ""}
              onStart={onTick}
            />
          </BigNumber>
        </Reveal>
        <Reveal delay={260} className="pb-2">
          {hasAvatar(lead) ? (
            <ExtraMark extra={lead} lookups={lookups} big />
          ) : (
            <MarkTile lit size={44}>
              <ExtraMark extra={lead} lookups={lookups} big />
            </MarkTile>
          )}
        </Reveal>
      </div>
      <Reveal delay={320}>
        <Caption className="mt-3">{EXTRA_WORDS[lead.id].lead(titleOf(lead))}</Caption>
      </Reveal>
      {rest.length > 0 ? (
        // The rows and their rule sit centered in the room the headline leaves.
        <div className="mt-6 flex min-h-0 flex-1 flex-col justify-center">
          <ol className="flex flex-col gap-4 border-t border-border-subtle pt-5">
            {rest.map((extra, i) => {
              const title = titleOf(extra);
              return (
                <Reveal
                  key={extra.id}
                  delay={480 + i * 110}
                  className="grid grid-cols-[36px_1fr_auto] items-center gap-x-3"
                >
                  {hasAvatar(extra) ? (
                    <ExtraMark extra={extra} lookups={lookups} big={false} />
                  ) : (
                    <MarkTile size={36}>
                      <ExtraMark extra={extra} lookups={lookups} big={false} />
                    </MarkTile>
                  )}
                  {/* A named fact shows its label over the name; a pure count needs only its label. */}
                  <span className="min-w-0">
                    {title ? (
                      <span className="mb-1 block truncate text-[11px] leading-none text-muted-foreground">
                        {EXTRA_LABELS[extra.id].label}
                      </span>
                    ) : null}
                    <span className="block truncate text-[15px] font-semibold leading-tight tracking-[-0.01em]">
                      {title ?? EXTRA_LABELS[extra.id].label}
                    </span>
                  </span>
                  <span className="text-right font-mono text-[17px] font-bold leading-none tracking-[-0.03em] tabular-nums">
                    {extraValue(extra)}
                    {title ? (
                      <span className="mt-1 block text-[10px] font-normal tracking-normal text-muted-foreground">
                        {EXTRA_WORDS[extra.id].unit}
                      </span>
                    ) : null}
                  </span>
                </Reveal>
              );
            })}
          </ol>
        </div>
      ) : (
        <div className="flex-1" />
      )}
    </>
  );
}
