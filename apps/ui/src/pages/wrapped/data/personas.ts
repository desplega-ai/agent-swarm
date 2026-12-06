// A persona for one person. Every rule has a signal (night asks, agents
// reached, ...). With team numbers, the rule where the person differs most from
// the rest of the team wins, so two heavy users do not share a persona. Without
// a team (a swarm of one), the strongest signal above its bar wins. Pure: the
// same numbers always give the same persona.

import { fmtDay, fmtHour, fmtInt, fmtMultiple } from "../format";
import type { Persona, PersonaFact, PersonaId, PersonWrapped } from "../types";
import type { AskMixRow, HabitsRow } from "./queries-extra";

/** Below this many direct asks the shares are noise: no persona. */
export const MIN_PERSONA_ASKS = 10;

// Each rule has a threshold (the rule passes at or above it) and a full value
// (the score is 1 there). Score = (signal - threshold) / (full - threshold).
// The full values put the rules on one scale: a score of 1 is an equally
// strong habit for every rule.

/** Fan-out: tasks per direct ask. */
export const DELEGATOR_MIN_FAN_OUT = 2;
export const DELEGATOR_FULL_FAN_OUT = 4;
/** Distinct agents that worked on the person's tasks. */
export const CONDUCTOR_MIN_AGENTS = 8;
export const CONDUCTOR_FULL_AGENTS = 20;
/** Share of direct asks from 00:00 to 06:00. Office hours give 1% to 5%. */
export const NIGHT_OWL_MIN_PCT = 10;
export const NIGHT_OWL_FULL_PCT = 20;
/** Share of direct asks from 05:00 to 09:00. */
export const EARLY_BIRD_MIN_PCT = 15;
export const EARLY_BIRD_FULL_PCT = 30;
/** Share of direct asks on Saturday or Sunday. An even week gives 29%. */
export const WEEKEND_WARRIOR_MIN_PCT = 20;
export const WEEKEND_WARRIOR_FULL_PCT = 35;
/** Active days as a share of the days in the window. */
export const MARATHONER_MIN_SHARE = 0.6;
export const MARATHONER_FULL_SHARE = 1;
/** A marathon needs this many active days, so a short window does not count. */
export const MARATHONER_MIN_DAYS = 30;
/** Share of all direct asks on the biggest day. */
export const SPRINTER_MIN_SHARE = 0.2;
export const SPRINTER_FULL_SHARE = 0.5;
/** PR links per direct ask, and a floor of links. */
export const PR_MACHINE_MIN_PER_ASK = 0.2;
export const PR_MACHINE_FULL_PER_ASK = 0.6;
export const PR_MACHINE_MIN_LINKS = 20;
/** Share of direct asks that came through Slack. */
export const SLACK_WHISPERER_MIN_PCT = 60;
export const SLACK_WHISPERER_FULL_PCT = 100;

// Lift: how far the person is above the rest of the team, on the rule's own
// scale: (signal - team) / (full - min). A lift of 1 is as far as from the bar
// to the full value. A habit the whole team shares lifts nobody.

/** A rule counts only this far above the team. */
export const MIN_LIFT = 0.25;
/** The second rule names a modifier ("The Night-Shift Conductor") only this far above the team. */
export const MODIFIER_MIN_LIFT = 0.5;
/** Below this many asks from the rest of the team, there is no team to compare with. */
export const MIN_TEAM_ASKS = 10;

// Channel and kind personas (ideas #18, #19).
/** Linear and Jira asks. */
export const TICKET_MASTER_MIN_PCT = 40;
export const TICKET_MASTER_FULL_PCT = 80;
/** Email (agentmail) asks. */
export const INBOX_HERO_MIN_PCT = 25;
export const INBOX_HERO_FULL_PCT = 60;
/** Dashboard and chat asks. */
export const DASHBOARD_PILOT_MIN_PCT = 50;
export const DASHBOARD_PILOT_FULL_PCT = 90;
/** MCP and API asks. */
export const TERMINAL_DWELLER_MIN_PCT = 60;
export const TERMINAL_DWELLER_FULL_PCT = 95;
/** Hand-typed asks with no repository. */
export const STRATEGIST_MIN_PCT = 80;
export const STRATEGIST_FULL_PCT = 100;
export const STRATEGIST_MIN_ASKS = 30;
/** Hand-typed research and report asks. */
export const RESEARCHER_MIN_PCT = 30;
export const RESEARCHER_FULL_PCT = 60;
/** Hand-typed bug asks. */
export const BUG_HUNTER_MIN_PCT = 20;
export const BUG_HUNTER_FULL_PCT = 45;
/** Steering messages per direct ask, and a floor of messages. */
export const COACH_MIN_PER_ASK = 0.05;
export const COACH_FULL_PER_ASK = 0.2;
export const COACH_MIN_MESSAGES = 20;

/** Shares of direct asks, 0 to 100. The channel shares cover all asks, the kind shares the hand-typed ones. */
export interface MixShares {
  slack: number;
  ticket: number;
  inbox: number;
  dashboard: number;
  terminal: number;
  noRepo: number;
  research: number;
  bug: number;
}

export interface PersonaMix {
  person: MixShares;
  /** The rest of the team. Null when it has fewer than `MIN_TEAM_ASKS` asks. */
  team: MixShares | null;
  /** The person's asks that did not come from a schedule or a workflow. */
  handAsks: number;
}

const CHANNELS = {
  slack: ["slack"],
  ticket: ["linear", "jira"],
  inbox: ["agentmail"],
  dashboard: ["ui", "chat"],
  terminal: ["mcp", "api"],
} as const;

function shares(rows: readonly AskMixRow[]): { shares: MixShares; asks: number; handAsks: number } {
  const asks = rows.reduce((total, row) => total + row.asks, 0);
  const hand = rows.filter((row) => row.bucket !== "auto");
  const handAsks = hand.reduce((total, row) => total + row.asks, 0);
  const of = (
    list: readonly AskMixRow[],
    keep: (row: AskMixRow) => boolean,
    pick = (row: AskMixRow) => row.asks,
  ) => list.filter(keep).reduce((total, row) => total + pick(row), 0);
  const pctOf = (n: number, whole: number) => (whole > 0 ? (n / whole) * 100 : 0);
  const channel = (sources: readonly string[]) =>
    pctOf(
      of(rows, (row) => row.source !== null && sources.includes(row.source)),
      asks,
    );
  return {
    asks,
    handAsks,
    shares: {
      slack: channel(CHANNELS.slack),
      ticket: channel(CHANNELS.ticket),
      inbox: channel(CHANNELS.inbox),
      dashboard: channel(CHANNELS.dashboard),
      terminal: channel(CHANNELS.terminal),
      noRepo: pctOf(
        of(
          hand,
          () => true,
          (row) => row.noRepo,
        ),
        handAsks,
      ),
      research: pctOf(
        of(hand, (row) => row.bucket === "research"),
        handAsks,
      ),
      bug: pctOf(
        of(hand, (row) => row.bucket === "bug"),
        handAsks,
      ),
    },
  };
}

/** The person's mix against the rest of the team (the swarm rows minus the person's). Null without the person's rows. */
export function personaMix(
  person: readonly AskMixRow[] | null,
  swarm: readonly AskMixRow[] | null,
): PersonaMix | null {
  if (!person) return null;
  const mine = shares(person);
  let team: MixShares | null = null;
  if (swarm) {
    const key = (row: AskMixRow) => `${row.source ?? ""}\u0000${row.bucket}`;
    const own = new Map(person.map((row) => [key(row), row]));
    const rest = swarm.map((row) => {
      const minus = own.get(key(row));
      return {
        ...row,
        asks: Math.max(0, row.asks - (minus?.asks ?? 0)),
        noRepo: Math.max(0, row.noRepo - (minus?.noRepo ?? 0)),
      };
    });
    const others = shares(rest);
    if (others.asks >= MIN_TEAM_ASKS) team = others.shares;
  }
  return { person: mine.shares, team, handAsks: mine.handAsks };
}

/** The rest of the team: each signal over the others' asks, so a big asker counts more. */
export interface TeamSignals {
  /** Tasks per direct ask. */
  fanOut: number;
  /** Agents reached by a typical ask's person. */
  agents: number;
  /** Shares of direct asks, 0 to 100. */
  nightPct: number;
  earlyPct: number;
  weekendPct: number;
  /** Active days as a share of the window. Null without a window. */
  activeShare: number | null;
  /** Share of a person's asks on their biggest day. */
  dayShare: number;
  /** PR links per direct ask. */
  prPerAsk: number;
  /** Steering messages per direct ask. */
  steeringPerAsk: number;
}

/**
 * The team signals without `userId`'s own row. Null when the rows are
 * missing or the rest of the team has fewer than `MIN_TEAM_ASKS` asks.
 */
export function teamSignals(
  rows: readonly HabitsRow[] | null,
  userId: string,
  windowDays: number,
): TeamSignals | null {
  if (!rows) return null;
  const others = rows.filter((row) => row.userId !== userId && row.asks > 0);
  const asks = others.reduce((total, row) => total + row.asks, 0);
  if (asks < MIN_TEAM_ASKS) return null;
  /** Mean of a per-person value, each person weighted by their asks. */
  const weighted = (value: (row: HabitsRow) => number) =>
    others.reduce((total, row) => total + value(row) * row.asks, 0) / asks;
  const pooled = (value: (row: HabitsRow) => number) => weighted((row) => value(row) / row.asks);
  return {
    fanOut: pooled((row) => row.tasks),
    agents: weighted((row) => row.agents),
    nightPct: pooled((row) => row.night) * 100,
    earlyPct: pooled((row) => row.early) * 100,
    weekendPct: pooled((row) => row.weekend) * 100,
    activeShare: windowDays > 0 ? weighted((row) => row.activeDays / windowDays) : null,
    dayShare: pooled((row) => row.biggestDay),
    prPerAsk: pooled((row) => row.prLinks),
    steeringPerAsk: pooled((row) => row.steering),
  };
}

export type PersonaInput = Pick<
  PersonWrapped,
  | "directAsks"
  | "totalTasks"
  | "fanOut"
  | "activeDays"
  | "biggestDay"
  | "peakHour"
  | "nightPct"
  | "earlyPct"
  | "weekendPct"
  | "prLinks"
  | "agentsReached"
  | "reposReached"
  | "slackThreads"
> & {
  /** Calendar days in the window. */
  windowDays: number;
  /** Share of direct asks that came through Slack, 0 to 100. */
  slackPct: number | null;
  /** Channel and kind shares against the team. Null or missing turns those personas off. */
  mix?: PersonaMix | null;
  /** Steering messages the person sent to running tasks. */
  steering?: number | null;
  /** The rest of the team. Null or missing ranks by the absolute bars. */
  team?: TeamSignals | null;
};

const pct = (n: number) => `${Math.round(n)}%`;
const fixed1 = (n: number) => n.toFixed(1).replace(/\.0$/, "");

/** `(signal - min) / (full - min)`, or null when the signal is unknown or below `min`. */
function score(signal: number | null, min: number, full: number): number | null {
  if (signal === null || !Number.isFinite(signal) || signal < min) return null;
  return (signal - min) / (full - min);
}

/** The first 3 facts with a value. Each list ends with a fact that always has one. */
function facts(...items: [label: string, value: string | null][]): PersonaFact[] {
  return items
    .filter((item): item is [string, string] => item[1] !== null)
    .slice(0, 3)
    .map(([label, value]) => ({ label, value }));
}

const n = (value: number | null) => (value === null ? null : fmtInt(value));

interface Candidate {
  id: PersonaId;
  title: string;
  /** The person's signal. Null when unknown or when a floor (days, links, asks) fails. */
  signal: number | null;
  /** The rest of the team's signal. Null when there is no team to compare with. */
  team: number | null;
  /** The bar: the signal must reach it, so the reason line is true. */
  min: number;
  /** The signal where the score is 1. */
  full: number;
  reason: () => string;
  facts: () => PersonaFact[];
}

/**
 * The modifier word of each persona, used when it is the runner-up:
 * "The Night-Shift Conductor". Kind, short, plain words.
 */
export const PERSONA_MODIFIERS: Record<PersonaId, string | null> = {
  delegator: "Delegating",
  conductor: "Big-Band",
  "night-owl": "Night-Shift",
  "early-bird": "Sunrise",
  "weekend-warrior": "Weekend",
  marathoner: "Every-Day",
  sprinter: "Turbo",
  "pr-machine": "Shipping",
  "slack-whisperer": "Slack-Side",
  "ticket-master": "Ticket-Driven",
  "inbox-hero": "Email-First",
  "dashboard-pilot": "Dashboard",
  "terminal-dweller": "Command-Line",
  strategist: "Big-Picture",
  researcher: "Curious",
  "bug-hunter": "Bug-Squashing",
  coach: "Hands-On",
  // Never a runner-up: it is the persona of no rule.
  "steady-hand": null,
};

/** The channel, kind and coach personas. None without a mix. */
function mixCandidates(p: PersonaInput, asks: string, peak: string | null): Candidate[] {
  const mix = p.mix ?? null;
  const candidates: Candidate[] = [];
  const steering = p.steering ?? null;
  const perAsk =
    steering !== null && steering >= COACH_MIN_MESSAGES && p.directAsks > 0
      ? steering / p.directAsks
      : null;
  candidates.push({
    id: "coach",
    title: "The Coach",
    signal: perAsk,
    team: p.team?.steeringPerAsk ?? null,
    min: COACH_MIN_PER_ASK,
    full: COACH_FULL_PER_ASK,
    reason: () => `${fmtInt(steering ?? 0)} times you steered an agent while it worked.`,
    facts: () =>
      facts(
        ["Steering messages", n(steering)],
        ["Per 100 asks", perAsk === null ? null : fixed1(perAsk * 100)],
        ["Direct asks", asks],
      ),
  });
  if (!mix) return candidates;
  const share = (field: keyof MixShares) => pct(mix.person[field]);
  const channel = (
    id: PersonaId,
    title: string,
    field: keyof MixShares,
    min: number,
    full: number,
    via: string,
    label: string,
  ): Candidate => ({
    id,
    title,
    signal: mix.person[field],
    team: mix.team?.[field] ?? null,
    min,
    full,
    reason: () => `${share(field)} of asks came through ${via}.`,
    facts: () => facts([label, share(field)], ["Peak hour", peak], ["Direct asks", asks]),
  });
  candidates.push(
    channel(
      "ticket-master",
      "The Ticket Master",
      "ticket",
      TICKET_MASTER_MIN_PCT,
      TICKET_MASTER_FULL_PCT,
      "a tracker",
      "Via trackers",
    ),
    channel(
      "inbox-hero",
      "The Inbox Hero",
      "inbox",
      INBOX_HERO_MIN_PCT,
      INBOX_HERO_FULL_PCT,
      "email",
      "Via email",
    ),
    channel(
      "dashboard-pilot",
      "The Dashboard Pilot",
      "dashboard",
      DASHBOARD_PILOT_MIN_PCT,
      DASHBOARD_PILOT_FULL_PCT,
      "the dashboard",
      "Via dashboard",
    ),
    channel(
      "terminal-dweller",
      "The Terminal Dweller",
      "terminal",
      TERMINAL_DWELLER_MIN_PCT,
      TERMINAL_DWELLER_FULL_PCT,
      "MCP and the API",
      "Via MCP/API",
    ),
    {
      id: "strategist",
      title: "The Strategist",
      signal: mix.handAsks >= STRATEGIST_MIN_ASKS ? mix.person.noRepo : null,
      team: mix.team?.noRepo ?? null,
      min: STRATEGIST_MIN_PCT,
      full: STRATEGIST_FULL_PCT,
      reason: () => `${share("noRepo")} of asks touched no code at all.`,
      facts: () =>
        facts(
          ["No-code asks", share("noRepo")],
          ["Agents reached", n(p.agentsReached)],
          ["Direct asks", asks],
        ),
    },
    {
      id: "researcher",
      title: "The Researcher",
      signal: mix.person.research,
      team: mix.team?.research ?? null,
      min: RESEARCHER_MIN_PCT,
      full: RESEARCHER_FULL_PCT,
      reason: () => `${share("research")} of asks were research or reports.`,
      facts: () =>
        facts(
          ["Research asks", share("research")],
          ["Active days", fmtInt(p.activeDays)],
          ["Direct asks", asks],
        ),
    },
    {
      id: "bug-hunter",
      title: "The Bug Hunter",
      signal: mix.person.bug,
      team: mix.team?.bug ?? null,
      min: BUG_HUNTER_MIN_PCT,
      full: BUG_HUNTER_FULL_PCT,
      reason: () => `${share("bug")} of asks were bugs to fix.`,
      facts: () =>
        facts(["Bug asks", share("bug")], ["PR links", n(p.prLinks)], ["Direct asks", asks]),
    },
  );
  return candidates;
}

interface Ranked {
  candidate: Candidate;
  /** The lift with a team, the absolute score without one. */
  rank: number;
}

/**
 * The candidates that pass, best first. Each must reach its bar and, when its
 * team signal is known, be `MIN_LIFT` above the team. With `byLift`, a rule
 * without a team signal drops out and the lift ranks; else the absolute score
 * ranks. A tie keeps the order of the list, so the result never depends on luck.
 */
function rankCandidates(candidates: readonly Candidate[], byLift: boolean): Ranked[] {
  const passed: (Ranked & { order: number })[] = [];
  candidates.forEach((candidate, order) => {
    const absolute = score(candidate.signal, candidate.min, candidate.full);
    if (absolute === null || candidate.signal === null) return;
    const lift =
      candidate.team === null || !Number.isFinite(candidate.team)
        ? null
        : (candidate.signal - candidate.team) / (candidate.full - candidate.min);
    if (lift !== null && lift < MIN_LIFT) return;
    if (byLift && lift === null) return;
    passed.push({ candidate, rank: byLift && lift !== null ? lift : absolute, order });
  });
  return passed.sort((a, b) => b.rank - a.rank || a.order - b.order);
}

/**
 * The persona whose signal stands out most (see `rankCandidates`), with the
 * runner-up as a modifier when it is also `MODIFIER_MIN_LIFT` above the team.
 * `steady-hand` only when no rule passes. Null below `MIN_PERSONA_ASKS`.
 */
export function pickPersona(p: PersonaInput): Persona | null {
  if (p.directAsks < MIN_PERSONA_ASKS) return null;
  const asks = fmtInt(p.directAsks);
  const peak = p.peakHour === null ? null : fmtHour(p.peakHour);
  const fanOut = p.fanOut === null ? null : fmtMultiple(p.fanOut);
  const activeShare = p.windowDays > 0 ? p.activeDays / p.windowDays : null;
  const dayShare = p.biggestDay ? p.biggestDay.tasks / p.directAsks : null;
  const prPerAsk =
    p.prLinks !== null && p.prLinks >= PR_MACHINE_MIN_LINKS ? p.prLinks / p.directAsks : null;
  const perActiveDay = p.activeDays > 0 ? fixed1(p.directAsks / p.activeDays) : null;
  const team = p.team ?? null;

  const candidates: Candidate[] = [
    {
      id: "delegator",
      title: "The Delegator",
      signal: p.fanOut,
      team: team?.fanOut ?? null,
      min: DELEGATOR_MIN_FAN_OUT,
      full: DELEGATOR_FULL_FAN_OUT,
      reason: () => `Each ask grew into ${fixed1(p.fanOut ?? 0)} tasks.`,
      facts: () =>
        facts(
          ["Fan-out", fanOut],
          ["Total tasks", n(p.totalTasks)],
          ["Agents reached", n(p.agentsReached)],
        ),
    },
    {
      id: "conductor",
      title: "The Conductor",
      signal: p.agentsReached,
      team: team?.agents ?? null,
      min: CONDUCTOR_MIN_AGENTS,
      full: CONDUCTOR_FULL_AGENTS,
      reason: () => `Asks reached ${fmtInt(p.agentsReached ?? 0)} different agents.`,
      facts: () =>
        facts(
          ["Agents reached", n(p.agentsReached)],
          ["Repos touched", n(p.reposReached)],
          ["Fan-out", fanOut],
          ["Direct asks", asks],
        ),
    },
    {
      id: "night-owl",
      title: "The Night Owl",
      signal: p.nightPct,
      team: team?.nightPct ?? null,
      min: NIGHT_OWL_MIN_PCT,
      full: NIGHT_OWL_FULL_PCT,
      reason: () => `${pct(p.nightPct ?? 0)} of asks came between midnight and 6 AM.`,
      facts: () =>
        facts(
          ["Night asks", p.nightPct === null ? null : pct(p.nightPct)],
          ["Peak hour", peak],
          ["Direct asks", asks],
        ),
    },
    {
      id: "early-bird",
      title: "The Early Bird",
      signal: p.earlyPct,
      team: team?.earlyPct ?? null,
      min: EARLY_BIRD_MIN_PCT,
      full: EARLY_BIRD_FULL_PCT,
      reason: () => `${pct(p.earlyPct ?? 0)} of asks came between 5 and 9 AM.`,
      facts: () =>
        facts(
          ["Early asks", p.earlyPct === null ? null : pct(p.earlyPct)],
          ["Peak hour", peak],
          ["Active days", fmtInt(p.activeDays)],
        ),
    },
    {
      id: "weekend-warrior",
      title: "The Weekend Warrior",
      signal: p.weekendPct,
      team: team?.weekendPct ?? null,
      min: WEEKEND_WARRIOR_MIN_PCT,
      full: WEEKEND_WARRIOR_FULL_PCT,
      reason: () => `${pct(p.weekendPct ?? 0)} of asks came on a weekend.`,
      facts: () =>
        facts(
          ["Weekend asks", p.weekendPct === null ? null : pct(p.weekendPct)],
          ["Active days", fmtInt(p.activeDays)],
          ["Biggest day", p.biggestDay ? fmtDay(p.biggestDay.date) : null],
        ),
    },
    {
      id: "marathoner",
      title: "The Marathoner",
      signal: p.activeDays >= MARATHONER_MIN_DAYS ? activeShare : null,
      team: team?.activeShare ?? null,
      min: MARATHONER_MIN_SHARE,
      full: MARATHONER_FULL_SHARE,
      reason: () => `${fmtInt(p.activeDays)} active days out of ${fmtInt(p.windowDays)}.`,
      facts: () =>
        facts(
          ["Active days", fmtInt(p.activeDays)],
          ["Asks per day", perActiveDay],
          ["Direct asks", asks],
        ),
    },
    {
      id: "sprinter",
      title: "The Sprinter",
      signal: dayShare,
      team: team?.dayShare ?? null,
      min: SPRINTER_MIN_SHARE,
      full: SPRINTER_FULL_SHARE,
      reason: () => `One day held ${pct((dayShare ?? 0) * 100)} of all asks.`,
      facts: () =>
        facts(
          ["Biggest day", p.biggestDay ? fmtDay(p.biggestDay.date) : null],
          ["Asks that day", p.biggestDay ? fmtInt(p.biggestDay.tasks) : null],
          ["Active days", fmtInt(p.activeDays)],
        ),
    },
    {
      id: "pr-machine",
      title: "The PR Machine",
      signal: prPerAsk,
      team: team?.prPerAsk ?? null,
      min: PR_MACHINE_MIN_PER_ASK,
      full: PR_MACHINE_FULL_PER_ASK,
      reason: () => `One PR link for every ${fixed1(p.directAsks / (p.prLinks ?? 1))} asks.`,
      facts: () =>
        facts(
          ["PR links", n(p.prLinks)],
          ["Repos touched", n(p.reposReached)],
          ["Direct asks", asks],
        ),
    },
    {
      id: "slack-whisperer",
      title: "The Slack Whisperer",
      signal: p.slackPct,
      team: p.mix?.team?.slack ?? null,
      min: SLACK_WHISPERER_MIN_PCT,
      full: SLACK_WHISPERER_FULL_PCT,
      reason: () => `${pct(p.slackPct ?? 0)} of asks came through Slack.`,
      facts: () =>
        facts(
          ["Via Slack", p.slackPct === null ? null : pct(p.slackPct)],
          ["Slack threads", n(p.slackThreads)],
          ["Peak hour", peak],
          ["Direct asks", asks],
        ),
    },
    ...mixCandidates(p, asks, peak),
  ];

  const byLift = team !== null;
  const [best, runnerUp] = rankCandidates(candidates, byLift);
  if (best) {
    // Only a lift says "also clearly above the team": no modifier without one.
    const modifier =
      byLift && runnerUp && runnerUp.rank >= MODIFIER_MIN_LIFT ? runnerUp.candidate.id : null;
    const word = modifier ? PERSONA_MODIFIERS[modifier] : null;
    const { id, title } = best.candidate;
    return {
      id,
      title: word ? `The ${word} ${title.replace(/^The /, "")}` : title,
      modifier,
      reason: best.candidate.reason(),
      facts: best.candidate.facts(),
    };
  }
  return {
    id: "steady-hand",
    title: "The Steady Hand",
    reason: `No single habit stood out across ${asks} asks.`,
    facts: facts(["Direct asks", asks], ["Active days", fmtInt(p.activeDays)], ["Peak hour", peak]),
  };
}
