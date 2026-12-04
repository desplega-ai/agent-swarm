// A persona for one person. Every rule scores how far the person's own signal
// is above its threshold, and the strongest signal wins.

import { fmtDay, fmtHour, fmtInt, fmtMultiple } from "../format";
import type { Persona, PersonaFact, PersonaId, PersonWrapped } from "../types";
import type { AskMixRow } from "./queries-extra";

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

// Channel and kind personas (ideas #18, #19). Each also needs the person's
// share to be `TEAM_GAP_POINTS` above the rest of the team, so a habit the
// whole team shares (a Slack-first team, a no-code team) names nobody.

/** Points a share must be above the rest of the team. */
export const TEAM_GAP_POINTS = 10;
/** Below this many asks from the rest of the team, there is no team to compare with. */
export const MIN_TEAM_ASKS = 10;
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
  score: number | null;
  reason: () => string;
  facts: () => PersonaFact[];
}

/** A mix share that passes its threshold and stands out from the rest of the team. */
function teamScore(
  mix: PersonaMix,
  field: keyof MixShares,
  min: number,
  full: number,
): number | null {
  const mine = mix.person[field];
  if (mix.team && mine < mix.team[field] + TEAM_GAP_POINTS) return null;
  return score(mine, min, full);
}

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
    score: score(perAsk, COACH_MIN_PER_ASK, COACH_FULL_PER_ASK),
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
    score: teamScore(mix, field, min, full),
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
      score:
        mix.handAsks >= STRATEGIST_MIN_ASKS
          ? teamScore(mix, "noRepo", STRATEGIST_MIN_PCT, STRATEGIST_FULL_PCT)
          : null,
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
      score: teamScore(mix, "research", RESEARCHER_MIN_PCT, RESEARCHER_FULL_PCT),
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
      score: teamScore(mix, "bug", BUG_HUNTER_MIN_PCT, BUG_HUNTER_FULL_PCT),
      reason: () => `${share("bug")} of asks were bugs to fix.`,
      facts: () =>
        facts(["Bug asks", share("bug")], ["PR links", n(p.prLinks)], ["Direct asks", asks]),
    },
  );
  return candidates;
}

/**
 * The persona with the strongest signal. A tie keeps the order of the list.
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

  const candidates: Candidate[] = [
    {
      id: "delegator",
      title: "The Delegator",
      score: score(p.fanOut, DELEGATOR_MIN_FAN_OUT, DELEGATOR_FULL_FAN_OUT),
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
      score: score(p.agentsReached, CONDUCTOR_MIN_AGENTS, CONDUCTOR_FULL_AGENTS),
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
      score: score(p.nightPct, NIGHT_OWL_MIN_PCT, NIGHT_OWL_FULL_PCT),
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
      score: score(p.earlyPct, EARLY_BIRD_MIN_PCT, EARLY_BIRD_FULL_PCT),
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
      score: score(p.weekendPct, WEEKEND_WARRIOR_MIN_PCT, WEEKEND_WARRIOR_FULL_PCT),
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
      score:
        p.activeDays >= MARATHONER_MIN_DAYS
          ? score(activeShare, MARATHONER_MIN_SHARE, MARATHONER_FULL_SHARE)
          : null,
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
      score: score(dayShare, SPRINTER_MIN_SHARE, SPRINTER_FULL_SHARE),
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
      score: score(prPerAsk, PR_MACHINE_MIN_PER_ASK, PR_MACHINE_FULL_PER_ASK),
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
      score: score(p.slackPct, SLACK_WHISPERER_MIN_PCT, SLACK_WHISPERER_FULL_PCT),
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

  let best: Candidate | null = null;
  for (const c of candidates) {
    if (c.score !== null && (best?.score == null || c.score > best.score)) best = c;
  }
  if (best) return { id: best.id, title: best.title, reason: best.reason(), facts: best.facts() };
  return {
    id: "steady-hand",
    title: "The Steady Hand",
    reason: `No single habit stood out across ${asks} asks.`,
    facts: facts(["Direct asks", asks], ["Active days", fmtInt(p.activeDays)], ["Peak hour", peak]),
  };
}
