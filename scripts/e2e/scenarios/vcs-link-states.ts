import { asRecord, expect, expectStatus } from "../http";
import type { Scenario } from "../run";

const PATH = "/api/vcs/link-states";

// Bitbucket with no token configured: every lookup answers `unknown` without network.
const refs = (from: number, count: number) =>
  Array.from({ length: count }, (_, i) => ({
    provider: "bitbucket",
    repo: "acme/app",
    kind: i % 2 ? "issue" : "pull",
    number: from + i,
  }));

/** POST /api/vcs/link-states: auth, validation, unknown without a token, the per-caller lookup budget. */
export const vcsLinkStates: Scenario = {
  name: "vcs-link-states",
  order: 696.5,
  async run(ctx) {
    expectStatus(
      await ctx.api("POST", PATH, { apiKey: null, body: { refs: refs(1, 1) } }),
      [401],
      "link states without authorization",
    );
    expectStatus(
      await ctx.api("POST", PATH, {
        body: { refs: [{ provider: "svn", repo: "a/b", kind: "pull", number: 1 }] },
      }),
      [400],
      "link states with an unknown provider",
    );
    expectStatus(
      await ctx.api("POST", PATH, { body: { refs: refs(1, 101) } }),
      [400],
      "more than 100 refs",
    );

    const first = await ctx.api("POST", PATH, { body: { refs: refs(1, 100) } });
    expectStatus(first, [200], "a full batch");
    const states = asRecord(first.json).states as Array<{ state: string }>;
    expect(states.length === 100, "one state per ref");
    expect(
      states.every((s) => s.state === "unknown"),
      "no token reads unknown",
    );

    // Cached refs are free; a second batch of new refs spends the rest of the budget, a third is refused.
    expectStatus(
      await ctx.api("POST", PATH, { body: { refs: refs(1, 100) } }),
      [200],
      "a cached batch",
    );
    expectStatus(
      await ctx.api("POST", PATH, { body: { refs: refs(101, 100) } }),
      [200],
      "a second new batch",
    );
    expectStatus(
      await ctx.api("POST", PATH, { body: { refs: refs(201, 100) } }),
      [429],
      "a third new batch",
    );
  },
};
