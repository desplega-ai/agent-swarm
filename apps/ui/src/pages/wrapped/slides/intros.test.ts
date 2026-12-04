import { describe, expect, test } from "bun:test";
import type { PersonWrapped, SwarmWrapped } from "../types";
import { firstName, type IntroKey, personIntros, shortCount, swarmIntros } from "./intros";

/** 24 hours: `night` tasks in each of hours 0 to 6, `day` in each of the others. */
function hours(night: number, day: number): number[] {
  return Array.from({ length: 24 }, (_, h) => (h < 7 ? night : day));
}

interface Synthetic {
  growth?: number | null;
  multiple?: number | null;
  topCast?: number;
  agents?: number;
  models?: number;
  topModel?: number;
  novels?: number;
  delivered?: number | null;
  records?: number;
  soloPct?: number;
  ratio?: number;
  learned?: number;
  nights?: number;
  created?: number;
  forgotten?: number;
  peakHour?: number;
  night?: number;
  streak?: number;
  awards?: number;
}

/** A full swarm with every chapter, from a few numbers. */
function swarm(s: Synthetic = {}): SwarmWrapped {
  return {
    climb: { growthMultiple: s.growth === undefined ? 20 : s.growth },
    savings: { subscriptions: { multiple: s.multiple === undefined ? 16 : s.multiple } },
    cast: { members: [{ sharePct: s.topCast ?? 50 }], totalAgents: s.agents ?? 30 },
    models: { distinctModels: s.models ?? 40, top: [{ sharePct: s.topModel ?? 30 }] },
    tokens: { total: 187e9, novels: s.novels ?? 250_000 },
    shipLog: { delivered: s.delivered === undefined ? 25_000 : s.delivered },
    records: { records: Array.from({ length: s.records ?? 6 }, () => ({})) },
    together: { soloPct: s.soloPct ?? 97 },
    words: { ratio: s.ratio ?? 480 },
    memory: {
      learnedThisYear: s.learned ?? 30_000,
      dreaming: {
        nights: s.nights ?? 60,
        memoriesCreated: s.created ?? 100,
        memoriesForgotten: s.forgotten ?? 10,
      },
    },
    rhythm: { peakHour: s.peakHour ?? 15, tasksByHour: hours(s.night ?? 10, 10) },
    heat: { streak: { start: 0, days: s.streak ?? 300 } },
    awards: Array.from({ length: s.awards ?? 4 }, () => ({})),
  } as unknown as SwarmWrapped;
}

function person(p: Partial<PersonWrapped> = {}): PersonWrapped {
  return {
    name: "Ada Lovelace",
    directAsks: 2000,
    totalTasks: 5000,
    extras: [{}, {}, {}],
    awards: [{}, {}],
    persona: { id: "conductor" },
    ...p,
  } as unknown as PersonWrapped;
}

const line = (s: Synthetic, key: IntroKey) => swarmIntros(swarm(s), "NSTM")[key]?.line;

describe("swarmIntros", () => {
  test("every chapter gets a setup, and each gag and line is unique", () => {
    const intros = Object.values(swarmIntros(swarm(), "NSTM"));
    expect(intros).toHaveLength(16);
    expect(new Set(intros.map((i) => i?.gag)).size).toBe(16);
    expect(new Set(intros.map((i) => i?.line)).size).toBe(16);
  });

  test("lines stay short, in sentence case, without an em dash", () => {
    const all = [
      ...Object.values(swarmIntros(swarm(), "NSTM")),
      ...Object.values(swarmIntros(swarm({ growth: 1, multiple: 1, soloPct: 10 }), "DCAO")),
      ...Object.values(personIntros(person())),
    ];
    for (const intro of all) {
      const text = intro?.line ?? "";
      expect(text.split(" ").length).toBeLessThanOrEqual(9);
      expect(text).not.toContain(String.fromCharCode(0x2014));
      expect(text.charAt(0)).toBe(text.charAt(0).toUpperCase());
    }
  });

  test("a missing chapter has no setup", () => {
    const empty = { ...swarm(), climb: null, memory: null, awards: [] } as unknown as SwarmWrapped;
    const intros = swarmIntros(empty, null);
    expect(intros.climb).toBeUndefined();
    expect(intros.memory).toBeUndefined();
    expect(intros.dreaming).toBeUndefined();
    expect(intros.awards).toBeUndefined();
    expect(intros.type).toBeUndefined();
  });

  test("the climb line follows the growth", () => {
    expect(line({ growth: 36 }, "climb")).toBe("It started with one small task.");
    expect(line({ growth: 3 }, "climb")).toBe("Small start. Then it got busy.");
    expect(line({ growth: 1.1 }, "climb")).toBe("Steady all year. Like a metronome.");
    expect(line({ growth: null }, "climb")).toBe("Steady all year. Like a metronome.");
  });

  test("the savings line follows the multiple", () => {
    expect(line({ multiple: 16 }, "savings")).toBe("Your accountant asked us not to show this.");
    expect(line({ multiple: 3 }, "savings")).toBe("Somebody found the good deal.");
    expect(line({ multiple: null }, "savings")).toBe("Every bit counts. Ask any squirrel.");
  });

  test("together quotes the solo share only when it is high", () => {
    expect(line({ soloPct: 96.6 }, "together")).toBe("97% of your threads are a party of one.");
    expect(line({ soloPct: 70 }, "together")).toBe("Mostly solo. Sometimes a duet.");
    expect(line({ soloPct: 20 }, "together")).toBe("This swarm loves a group chat.");
  });

  test("other variants switch at their bars", () => {
    expect(line({ topCast: 20, agents: 5 }, "cast")).toBe("Small crew, big energy.");
    expect(line({ models: 3, topModel: 80 }, "models")).toBe("You found the one. Mostly.");
    expect(line({ novels: 50 }, "tokens")).toBe("Every word counted. We checked.");
    expect(line({ delivered: null }, "ship-log")).toBe("Small batch, made by hand.");
    expect(line({ records: 3 }, "records")).toBe("Some numbers we have to show you.");
    expect(line({ ratio: 4 }, "words")).toBe("A fair conversation, for once.");
    expect(line({ learned: 200 }, "memory")).toBe("It remembers the important stuff.");
    expect(line({ forgotten: 500 }, "dreaming")).toBe(
      "They dream. Mostly about forgetting things.",
    );
    expect(line({ peakHour: 23 }, "rhythm")).toBe("We know when you work. Go to bed.");
    expect(line({ peakHour: 8 }, "rhythm")).toBe("We know when you work. Coffee first?");
    expect(line({ streak: 5 }, "year")).toBe("Work, rest, repeat. Mostly work.");
    expect(line({ night: 0 }, "night")).toBe("Night shift? Only a small one.");
    expect(line({ awards: 1 }, "awards")).toBe("A small ceremony. Big feelings.");
  });

  test("the same numbers always give the same setup", () => {
    expect(swarmIntros(swarm(), "NSTM")).toEqual(swarmIntros(swarm(), "NSTM"));
  });

  test("the gags get the numbers they show", () => {
    const intros = swarmIntros(swarm({ peakHour: 15 }), "NSTM");
    expect(intros.tokens?.text).toBe("187B");
    expect(intros.type?.text).toBe("NSTM");
    expect(intros.rhythm?.text).toBe("15");
  });
});

describe("personIntros", () => {
  test("names the person by first name", () => {
    const intros = personIntros(person());
    expect(intros.numbers?.line).toBe("Ada, we need to talk.");
    expect(intros.persona?.line).toBe("One word for Ada. We tried.");
    expect(intros["person-awards"]?.line).toBe("There is hardware. Plural.");
  });

  test("lighter years get lighter lines", () => {
    const intros = personIntros(
      person({
        directAsks: 20,
        totalTasks: 30,
        extras: [],
        awards: [{}] as PersonWrapped["awards"],
      }),
    );
    expect(intros.numbers?.line).toBe("Ada, short and sweet.");
    expect(intros.extras).toBeUndefined();
    expect(intros["person-awards"]?.line).toBe("There is hardware.");
    expect(intros.persona?.line).toBe("One word for Ada.");
  });

  test("no persona, no persona setup", () => {
    expect(personIntros(person({ persona: null })).persona).toBeUndefined();
  });
});

describe("helpers", () => {
  test("shortCount", () => {
    expect(shortCount(187_000_000_000)).toBe("187B");
    expect(shortCount(25_045)).toBe("25K");
    expect(shortCount(1_500)).toBe("1.5K");
    expect(shortCount(940)).toBe("940");
  });

  test("firstName", () => {
    expect(firstName("  Grace   Hopper ")).toBe("Grace");
    expect(firstName("")).toBe("Friend");
    expect(firstName("Bartholomewsworth")).toBe("Bartholomewsw.");
  });
});
