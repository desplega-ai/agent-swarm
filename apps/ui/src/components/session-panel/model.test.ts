import {
  buildContextFooter,
  contextKeyPrefix,
  newSessionContextKey,
  stripContextFooter,
  withContextFooter,
} from "./model";

describe("context keys", () => {
  test("the prefix keeps a trailing `:` so w1 never matches w12", () => {
    expect(contextKeyPrefix("task:ui:workflow:w1")).toBe("task:ui:workflow:w1:");
    expect(newSessionContextKey("task:ui:workflow:w12").startsWith("task:ui:workflow:w1:")).toBe(
      false,
    );
  });
});

describe("context footer", () => {
  const footer = buildContextFooter(
    [
      ["URL", "https://x/y"],
      ["Entity", undefined],
      ["Title", ""],
    ],
    "swarm UI",
  );

  test("round-trips through with/strip", () => {
    const text = withContextFooter("fix the chart\nsecond line", footer);
    expect(text).toBe(`fix the chart\nsecond line\n\n${footer}`);
    expect(stripContextFooter(text)).toBe("fix the chart\nsecond line");
  });
});
