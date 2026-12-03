import { expect, test } from "bun:test";
import { type PersonaInput, pickPersona } from "./personas";

const base: PersonaInput = {
  directAsks: 100,
  nightPct: 10,
  weekendPct: 10,
  prLinks: 5,
  topSource: "mcp",
  fanOut: 1.1,
};

test("the first matching rule wins, in the fixed order", () => {
  expect(pickPersona({ ...base, nightPct: 25, weekendPct: 40 })?.id).toBe("night-owl");
  expect(pickPersona({ ...base, weekendPct: 30, prLinks: 50 })?.id).toBe("weekend-warrior");
  expect(pickPersona({ ...base, prLinks: 20, topSource: "slack" })?.id).toBe("pr-machine");
  expect(pickPersona({ ...base, topSource: "slack", fanOut: 3 })?.id).toBe("slack-whisperer");
  expect(pickPersona({ ...base, fanOut: 1.5 })?.id).toBe("delegator");
  expect(pickPersona(base)?.id).toBe("steady-hand");
});

test("pr-machine needs 20 links and 1 link per 5 asks", () => {
  expect(pickPersona({ ...base, prLinks: 19, directAsks: 19 })?.id).toBe("steady-hand");
  expect(pickPersona({ ...base, prLinks: 20, directAsks: 101 })?.id).toBe("steady-hand");
  expect(pickPersona({ ...base, prLinks: 20, directAsks: 100 })?.id).toBe("pr-machine");
});

test("the reason carries the person's own number and no em dash", () => {
  const owl = pickPersona({ ...base, nightPct: 31.6 });
  expect(owl?.reason).toContain("32%");
  const delegator = pickPersona({ ...base, fanOut: 1.62 });
  expect(delegator?.reason).toContain("1.6");
  for (const input of [base, { ...base, topSource: "slack" }, { ...base, prLinks: 40 }]) {
    expect(pickPersona(input)?.reason).not.toContain("\u2014");
  }
});

test("too few asks give no persona, and null shares match no share rule", () => {
  expect(pickPersona({ ...base, directAsks: 9 })).toBeNull();
  const unknown = { ...base, nightPct: null, weekendPct: null, prLinks: null, fanOut: null };
  expect(pickPersona(unknown)?.id).toBe("steady-hand");
});
