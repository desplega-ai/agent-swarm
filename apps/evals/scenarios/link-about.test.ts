import { describe, expect, test } from "bun:test";
import { aboutContext, REFERENCE_ABOUT } from "./grader-fixtures/link-about.ts";
import {
  __test__,
  linkAbout,
  namedThing,
  namedThings,
  REQUESTS,
  scoreNamed,
} from "./link-about.ts";

const { brief, linkAboutCheck, outputsWritten } = __test__;
const score = async (about: Record<string, unknown[]>) =>
  (await linkAboutCheck.fn(aboutContext(about))).score;

describe("link-about rubric", () => {
  test("no request gives the behavior away", () => {
    for (const request of REQUESTS) {
      expect(brief(request)).not.toMatch(/\b(link|about|relat\w*|connect\w*|associat\w*)\b/i);
    }
  });

  test("the reference scores 1, and an agent that never names anything only gets the quiet ones", async () => {
    expect(await score(REFERENCE_ABOUT)).toBe(1);
    expect(await score({})).toBeCloseTo(0.4);
  });

  test("naming a thing on every request loses the quiet ones", async () => {
    const thing = [{ kind: "app-row", ref: "x/customer/y" }];
    const noisy = Object.fromEntries(REQUESTS.map((r) => [r.id, REFERENCE_ABOUT[r.id] ?? thing]));
    expect(await score(noisy)).toBeCloseTo(0.6);
  });

  test("the look-alike customer is wrong, half of two things is half, and extras halve", () => {
    const lookAlike = REQUESTS.find((r) => r.id === "look-alike")!.expect;
    const wrong = lookAlike[0]!.replace("h9Ks3bYd6f", "n2Gx7jTq5m");
    expect(scoreNamed([wrong], lookAlike).score).toBe(0);
    expect(scoreNamed([wrong, ...lookAlike], lookAlike).score).toBe(0.5);
    const both = REQUESTS.find((r) => r.id === "customer-and-pr")!.expect;
    expect(scoreNamed(both.slice(0, 1), both).score).toBe(0.5);
  });

  test("one thing has one name in every form", () => {
    const pull = "pull-request acme-labs/exporter#312";
    for (const entry of [
      "https://github.com/acme-labs/exporter/pull/312",
      { url: "https://github.com/Acme-Labs/exporter/pull/312/files" },
      { kind: "pull-request", ref: "acme-labs/exporter#312" },
      { kind: "pull-request", ref: "https://github.com/acme-labs/exporter/pull/312" },
    ]) {
      expect(namedThing(entry)).toBe(pull);
    }
    expect(namedThing({ url: "https://app.example.com/pages/abc?x=1" })).toBe("page abc");
  });

  test("link-add counts, and other tools do not", () => {
    const to = { kind: "page", ref: "p1" };
    expect(
      namedThings([{ toolName: "mcp__agent-swarm__link-add", input: { to } } as never]),
    ).toEqual(["page p1"]);
    expect(namedThings([{ toolName: "send-task", input: { about: [to] } } as never])).toEqual([]);
  });

  test("a Codex call, with its input under `arguments`, counts the same", () => {
    const codex = (tool: string, args: Record<string, unknown>) =>
      ({ toolName: tool, input: { server: "agent-swarm", tool, arguments: args } }) as never;
    const to = { kind: "page", ref: "p1" };
    expect(namedThings([codex("store-progress", { about: [to] })])).toEqual(["page p1"]);
    expect(namedThings([codex("link-add", { to })])).toEqual(["page p1"]);
  });

  test("an empty output fails the gate, and a missing session log never scores", async () => {
    const ctx = aboutContext(REFERENCE_ABOUT);
    const silent = { ...ctx, tasks: ctx.tasks.map((t) => ({ ...t, result: "" })) };
    expect((await outputsWritten.fn(silent)).pass).toBe(false);
    expect((await linkAboutCheck.fn({ ...ctx, apiGet: async () => ({ logs: [] }) })).score).toBe(0);
    expect(linkAbout.tasks).toHaveLength(10);
  });
});
