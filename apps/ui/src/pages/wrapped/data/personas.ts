// A persona for one person, from rules over their own numbers. First match wins.

import { fmtInt } from "../format";
import type { Persona, PersonWrapped } from "../types";

/** Below this many direct asks the shares are noise: no persona. */
export const MIN_PERSONA_ASKS = 10;
export const NIGHT_OWL_MIN_PCT = 25;
export const WEEKEND_WARRIOR_MIN_PCT = 30;
export const PR_MACHINE_MIN_LINKS = 20;
/** At least 1 PR link for each this many direct asks. */
export const PR_MACHINE_MAX_ASKS_PER_LINK = 5;
export const DELEGATOR_MIN_FAN_OUT = 1.5;

export type PersonaInput = Pick<
  PersonWrapped,
  "directAsks" | "nightPct" | "weekendPct" | "prLinks" | "topSource" | "fanOut"
>;

export function pickPersona(p: PersonaInput): Persona | null {
  if (p.directAsks < MIN_PERSONA_ASKS) return null;
  if (p.nightPct !== null && p.nightPct >= NIGHT_OWL_MIN_PCT) {
    return {
      id: "night-owl",
      title: "The Night Owl",
      reason: `${Math.round(p.nightPct)}% of their asks landed between midnight and 6 AM.`,
    };
  }
  if (p.weekendPct !== null && p.weekendPct >= WEEKEND_WARRIOR_MIN_PCT) {
    return {
      id: "weekend-warrior",
      title: "The Weekend Warrior",
      reason: `${Math.round(p.weekendPct)}% of their asks came on a Saturday or a Sunday.`,
    };
  }
  if (
    p.prLinks !== null &&
    p.prLinks >= PR_MACHINE_MIN_LINKS &&
    p.prLinks * PR_MACHINE_MAX_ASKS_PER_LINK >= p.directAsks
  ) {
    const asksPerLink = (p.directAsks / p.prLinks).toFixed(1);
    return {
      id: "pr-machine",
      title: "The PR Machine",
      reason: `${fmtInt(p.prLinks)} PR links: one for every ${asksPerLink} of their asks.`,
    };
  }
  if (p.topSource === "slack") {
    return {
      id: "slack-whisperer",
      title: "The Slack Whisperer",
      reason: `Slack was the top source of their ${fmtInt(p.directAsks)} asks.`,
    };
  }
  if (p.fanOut !== null && p.fanOut >= DELEGATOR_MIN_FAN_OUT) {
    return {
      id: "delegator",
      title: "The Delegator",
      reason: `Each of their asks grew into ${p.fanOut.toFixed(1)} tasks on average.`,
    };
  }
  return {
    id: "steady-hand",
    title: "The Steady Hand",
    reason: `No single habit stood out across their ${fmtInt(p.directAsks)} asks.`,
  };
}
