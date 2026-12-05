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
  /** The picker list: a buddy's stored avatar, found by id (by name for old data). */
  people: WrappedPerson[];
  /** The cast: a favourite agent's id by name, for old data with no `refId`. */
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
  const avatarSize = big ? "size-11" : "size-10";
  if (extra.id === "top-model" && extra.title) {
    return <ModelLogo model={extra.title} className={big ? "size-5 opacity-100" : "size-4"} />;
  }
  if (extra.id === "favourite-agent" && extra.title) {
    // The id resolves the stored avatar (image, icon, color) like everywhere else.
    const agentId = extra.refId ?? lookups.cast.find((m) => m.name === extra.title)?.agentId;
    return (
      <AgentAvatar agentId={agentId} agentName={extra.title} size="lg" className={avatarSize} />
    );
  }
  if (extra.id === "buddy" && extra.title) {
    const buddy = extra.refId
      ? lookups.people.find((p) => p.userId === extra.refId)
      : lookups.people.find((p) => p.name === extra.title);
    const id = extra.refId ?? buddy?.userId ?? extra.title;
    return (
      <UserAvatar
        id={id}
        name={extra.title}
        // Unset (not null) lets UserAvatar read the cached users list by id.
        avatar={buddy?.avatar ?? undefined}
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
        // The rows sit centered in the room the headline leaves.
        <div className="mt-6 flex min-h-0 flex-1 flex-col justify-center">
          <ol className="flex flex-col gap-3">
            {rest.map((extra, i) => {
              const title = titleOf(extra);
              return (
                <Reveal
                  key={extra.id}
                  delay={480 + i * 110}
                  className="grid min-h-[60px] grid-cols-[40px_1fr_auto] items-center gap-x-3 rounded-2xl border bg-surface px-3.5 py-2.5"
                >
                  {hasAvatar(extra) ? (
                    <ExtraMark extra={extra} lookups={lookups} big={false} />
                  ) : (
                    <MarkTile size={40}>
                      <ExtraMark extra={extra} lookups={lookups} big={false} />
                    </MarkTile>
                  )}
                  {/* Every row: the label, then the name when the fact has one. */}
                  <span className="min-w-0">
                    <span className="block truncate text-[15px] font-semibold leading-tight tracking-[-0.01em]">
                      {EXTRA_LABELS[extra.id].label}
                    </span>
                    {title ? (
                      <span className="mt-1 block truncate text-xs leading-tight text-muted-foreground">
                        {title}
                      </span>
                    ) : null}
                  </span>
                  <span className="text-right font-mono text-[19px] font-bold leading-none tracking-[-0.03em] tabular-nums">
                    {extraValue(extra)}
                    <span className="mt-1 block text-[10px] font-normal tracking-normal text-muted-foreground">
                      {EXTRA_WORDS[extra.id].unit}
                    </span>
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
