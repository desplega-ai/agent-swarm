// The setup beat of each story slide: a short funny line and the gag drawn
// for it. Pure: the numbers pick the variant by thresholds, never by chance,
// so the same swarm always sees the same line.

import type { PersonWrapped, SwarmWrapped } from "../types";
import { nightShare } from "./swarm-type";

/** One animated gag per slide, drawn in `intro-gags.tsx`. */
export type GagId =
  | "hive-split"
  | "receipt"
  | "seesaw"
  | "heart-hop"
  | "slot-digits"
  | "conveyor"
  | "gauge"
  | "party-of-one"
  | "speech"
  | "elephant"
  | "moon-zzz"
  | "clock-spin"
  | "calendar-tear"
  | "night-shift"
  | "envelope"
  | "split-flap"
  | "typing"
  | "magnifier"
  | "medals"
  | "typewriter";

/** How the setup leaves and the data arrives. */
export type RevealKind = "zoom" | "flip" | "drop" | "wipe" | "iris" | "shatter" | "rise";

export interface SlideIntro {
  /** The joke. Sentence case, at most about 9 words, no em dash. */
  line: string;
  gag: GagId;
  reveal: RevealKind;
  /** A short text the gag shows (digits, four letters, a name). */
  text?: string;
}

/** The slide keys with a setup beat. Person slides use the base key (`numbers`, not `numbers:<id>`). */
export type IntroKey =
  | "climb"
  | "savings"
  | "cast"
  | "models"
  | "tokens"
  | "ship-log"
  | "records"
  | "together"
  | "words"
  | "memory"
  | "dreaming"
  | "rhythm"
  | "year"
  | "night"
  | "awards"
  | "type"
  | "numbers"
  | "extras"
  | "person-awards"
  | "persona";

/** A short count for a gag: 187B, 25K, 940. */
export function shortCount(n: number): string {
  const units: [number, string][] = [
    [1e12, "T"],
    [1e9, "B"],
    [1e6, "M"],
    [1e3, "K"],
  ];
  for (const [size, unit] of units) {
    if (n >= size) {
      const v = n / size;
      return `${v >= 100 ? Math.round(v) : Math.round(v * 10) / 10}${unit}`;
    }
  }
  return String(Math.round(n));
}

/** The first name, short enough to sit in a line. */
export function firstName(name: string): string {
  const first = name.trim().split(/\s+/)[0] ?? "";
  if (!first) return "Friend";
  return first.length > 14 ? `${first.slice(0, 13)}.` : first;
}

/** The setup of each swarm slide that has data. A missing chapter has no entry. */
export function swarmIntros(
  swarm: SwarmWrapped,
  typeCode: string | null,
): Partial<Record<IntroKey, SlideIntro>> {
  const out: Partial<Record<IntroKey, SlideIntro>> = {};
  const { climb, savings, cast, models, tokens, shipLog, records, together, words, memory } = swarm;

  if (climb) {
    const g = climb.growthMultiple ?? 0;
    out.climb = {
      line:
        g >= 10
          ? "It started with one small task."
          : g >= 2
            ? "Small start. Then it got busy."
            : "Steady all year. Like a metronome.",
      gag: "hive-split",
      reveal: "shatter",
    };
  }

  if (savings) {
    const m = savings.subscriptions?.multiple ?? 0;
    out.savings = {
      line:
        m >= 10
          ? "Your accountant asked us not to show this."
          : m >= 2
            ? "Somebody found the good deal."
            : "Every bit counts. Ask any squirrel.",
      gag: "receipt",
      reveal: "wipe",
    };
  }

  if (cast) {
    const top = cast.members[0]?.sharePct ?? 0;
    out.cast = {
      line:
        top >= 40
          ? "Not everybody pulled the same weight."
          : cast.totalAgents >= 20
            ? "It takes a village. A big one."
            : "Small crew, big energy.",
      gag: "seesaw",
      reveal: "drop",
    };
  }

  if (models) {
    const top = models.top[0]?.sharePct ?? 0;
    out.models = {
      line:
        models.distinctModels >= 12
          ? "Loyalty? Never heard of it."
          : top >= 60
            ? "You found the one. Mostly."
            : "A few favorites. No drama.",
      gag: "heart-hop",
      reveal: "flip",
    };
  }

  if (tokens) {
    out.tokens = {
      line:
        tokens.novels >= 10_000
          ? "We counted every word. It took a while."
          : tokens.novels >= 100
            ? "Enough reading for a lifetime or two."
            : "Every word counted. We checked.",
      gag: "slot-digits",
      reveal: "zoom",
      text: shortCount(tokens.total),
    };
  }

  if (shipLog) {
    const delivered = shipLog.delivered ?? 0;
    out["ship-log"] = {
      line:
        delivered >= 10_000
          ? "Somebody has been busy."
          : delivered >= 500
            ? "Things got shipped. Lots of things."
            : "Small batch, made by hand.",
      gag: "conveyor",
      reveal: "wipe",
    };
  }

  if (records) {
    out.records = {
      line:
        records.records.length >= 5
          ? "A few of these are not healthy."
          : "Some numbers we have to show you.",
      gag: "gauge",
      reveal: "iris",
    };
  }

  if (together) {
    const solo = Math.round(together.soloPct);
    out.together = {
      line:
        solo >= 90
          ? `${solo}% of your threads are a party of one.`
          : solo >= 60
            ? "Mostly solo. Sometimes a duet."
            : "This swarm loves a group chat.",
      gag: "party-of-one",
      reveal: "rise",
    };
  }

  if (words) {
    out.words = {
      line:
        words.ratio >= 100
          ? "You talk. The swarm really talks."
          : words.ratio >= 10
            ? "You say a little. It says a lot."
            : "A fair conversation, for once.",
      gag: "speech",
      reveal: "zoom",
    };
  }

  if (memory) {
    out.memory = {
      line:
        memory.learnedThisYear >= 10_000
          ? "Elephants are getting nervous."
          : memory.learnedThisYear >= 1000
            ? "It remembers. Every little thing."
            : "It remembers the important stuff.",
      gag: "elephant",
      reveal: "iris",
    };
  }

  const dreaming = memory?.dreaming;
  if (dreaming) {
    out.dreaming = {
      line:
        dreaming.memoriesForgotten > dreaming.memoriesCreated
          ? "They dream. Mostly about forgetting things."
          : dreaming.nights >= 30
            ? "Yes, your agents dream."
            : "Yes, your agents dream. Sometimes.",
      gag: "moon-zzz",
      reveal: "rise",
    };
  }

  const rhythm = swarm.rhythm;
  if (rhythm) {
    const h = rhythm.peakHour;
    out.rhythm = {
      line:
        h >= 22 || h < 5
          ? "We know when you work. Go to bed."
          : h < 10
            ? "We know when you work. Coffee first?"
            : "We know when you work.",
      gag: "clock-spin",
      reveal: "flip",
      text: String(h),
    };
  }

  const heat = swarm.heat;
  if (heat) {
    const streak = heat.streak.days;
    out.year = {
      line:
        streak >= 100
          ? "Weekends are a suggestion."
          : streak >= 14
            ? "Days off? Some, apparently."
            : "Work, rest, repeat. Mostly work.",
      gag: "calendar-tear",
      reveal: "drop",
    };
  }

  if (rhythm) {
    const share = nightShare(rhythm.tasksByHour) ?? 0;
    out.night = {
      line: share >= 20 ? "You were asleep. They were not." : "Night shift? Only a small one.",
      gag: "night-shift",
      reveal: "iris",
    };
  }

  const awards = swarm.awards ?? [];
  if (awards.length > 0) {
    out.awards = {
      line: awards.length >= 3 ? "And the award goes to..." : "A small ceremony. Big feelings.",
      gag: "envelope",
      reveal: "zoom",
    };
  }

  if (typeCode) {
    out.type = {
      line: typeCode.startsWith("N")
        ? "We ran the personality test. At 3 am."
        : "We ran the personality test.",
      gag: "split-flap",
      reveal: "flip",
      text: typeCode,
    };
  }

  return out;
}

/** The setup of each person slide. */
export function personIntros(person: PersonWrapped): Partial<Record<IntroKey, SlideIntro>> {
  const name = firstName(person.name);
  const out: Partial<Record<IntroKey, SlideIntro>> = {};
  out.numbers = {
    line:
      person.directAsks >= 1000
        ? `${name}, we need to talk.`
        : person.directAsks >= 100
          ? `${name}, a word about your year.`
          : `${name}, short and sweet.`,
    gag: "typing",
    reveal: "rise",
  };
  const extras = Array.isArray(person.extras) ? person.extras.length : 0;
  if (extras > 0) {
    out.extras = {
      line: extras >= 3 ? "A few more things we noticed." : "One more thing we noticed.",
      gag: "magnifier",
      reveal: "iris",
    };
  }
  const awards = Array.isArray(person.awards) ? person.awards.length : 0;
  if (awards > 0) {
    out["person-awards"] = {
      line: awards >= 2 ? "There is hardware. Plural." : "There is hardware.",
      gag: "medals",
      reveal: "shatter",
    };
  }
  if (person.persona) {
    out.persona = {
      line: person.totalTasks >= 1000 ? `One word for ${name}. We tried.` : `One word for ${name}.`,
      gag: "typewriter",
      reveal: "zoom",
    };
  }
  return out;
}
