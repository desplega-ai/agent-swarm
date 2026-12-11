import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mismatchReason, vcsLinkMismatchWarnings, vcsRefFromUrl } from "../vcs/link-mismatch";
import { clearVcsLinkStateCache, type VcsLinkRef, type VcsLinkState } from "../vcs/link-state";

const NOW = Date.parse("2026-12-11T12:00:00Z");
const PR = (n: number) => `https://github.com/desplega-ai/agent-swarm/pull/${n}`;
const PR1: VcsLinkState = {
  kind: "pull",
  state: "merged",
  ci: "unknown",
  title: "fix: add pyproject.toml workaround for GitHub Actions deployment",
  closedAt: "2025-12-23T04:17:51Z",
};

function lookupOf(states: Record<number, VcsLinkState | null>) {
  return async (ref: VcsLinkRef) => states[ref.number] ?? null;
}

beforeEach(() => clearVcsLinkStateCache());
afterEach(() => clearVcsLinkStateCache());

describe("vcsLinkMismatchWarnings", () => {
  test("the incident: a plan's PR 1 linked to the repo's real PR #1 flags", async () => {
    const text = [
      "Plan, two PRs:",
      `- [#1](${PR(1)}) guard the outbound reply paths against mismatched links`,
      `- [#2](${PR(2)}) writing rule in the reply tool descriptions`,
    ].join("\n");
    const warnings = await vcsLinkMismatchWarnings(text, "agent:a", {
      lookup: lookupOf({ 1: PR1, 2: { ...PR1, title: "chore: bump deps" } }),
      now: NOW,
    });
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toBe(
      `Link check: ${PR(1)} points at desplega-ai/agent-swarm#1 "fix: add pyproject.toml workaround for GitHub Actions deployment" (merged 2025-12-23), but its sentence shares no topic word with that title. Name planned or hypothetical work by its title, never \`#N\`; link only PRs/issues that exist and that you mean.`,
    );
  });

  test("planned-work wording flags an old target even when a word overlaps", async () => {
    const text = `PR 1 of the plan: [#1](${PR(1)}) adds the deployment workaround.`;
    const warnings = await vcsLinkMismatchWarnings(text, "agent:a", {
      lookup: lookupOf({ 1: PR1 }),
      now: NOW,
    });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("its sentence describes planned work");
  });

  test("a correct link whose sentence matches its title does not flag", async () => {
    const text = `[PR #4145](${PR(4145)}) renders citations in mirrored Sessions replies.`;
    const warnings = await vcsLinkMismatchWarnings(text, "agent:a", {
      lookup: lookupOf({
        4145: {
          kind: "pull",
          state: "merged",
          ci: "unknown",
          title: "fix(slack): render citations in mirrored Sessions replies",
          closedAt: "2026-10-01T00:00:00Z",
        },
      }),
      now: NOW,
    });
    expect(warnings).toEqual([]);
  });

  test("open, recently closed and unknown targets never flag", async () => {
    const text = [
      `Merged [#4141](${PR(4141)}), deployed and verified the health endpoint on prod.`,
      `Reviewer approved [#4146](${PR(4146)}), waiting on the human merge queue.`,
      `[#7](${PR(7)}) guard the outbound reply paths against mismatched links`,
    ].join("\n");
    const warnings = await vcsLinkMismatchWarnings(text, "agent:a", {
      lookup: lookupOf({
        4141: { ...PR1, title: "chore: bump deps", closedAt: "2026-12-10T00:00:00Z" },
        4146: { ...PR1, state: "open" },
        7: null,
      }),
      now: NOW,
    });
    expect(warnings).toEqual([]);
  });

  test("no VCS token: the lookup answers unknown, makes no read and flags nothing", async () => {
    const saved = process.env.GITHUB_TOKEN;
    delete process.env.GITHUB_TOKEN;
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async () => {
      throw new Error("no read expected");
    }) as unknown as typeof fetch);
    try {
      const text = `- [#1](${PR(1)}) guard the outbound reply paths against mismatched links`;
      expect(await vcsLinkMismatchWarnings(text, "agent:a", { now: NOW })).toEqual([]);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
      if (saved !== undefined) process.env.GITHUB_TOKEN = saved;
    }
  });

  test("a slow provider answers no warnings instead of holding the reply", async () => {
    const never = () => new Promise<VcsLinkState | null>(() => {});
    const text = `[#1](${PR(1)}) guard the outbound reply paths against mismatched links`;
    expect(
      await vcsLinkMismatchWarnings(text, "agent:a", { lookup: never, now: NOW, timeoutMs: 10 }),
    ).toEqual([]);
  });
});

describe("mismatchReason", () => {
  test("a line with fewer than two topic words is not enough evidence", () => {
    expect(mismatchReason(`Merged [#1](${PR(1)})`, PR1, NOW)).toBeNull();
  });
});

describe("vcsRefFromUrl", () => {
  test.each([
    [PR(12), { provider: "github", repo: "desplega-ai/agent-swarm", kind: "pull", number: 12 }],
    [
      "https://github.com/acme/app/issues/3#issuecomment-1",
      { provider: "github", repo: "acme/app", kind: "issue", number: 3 },
    ],
    [
      "https://gitlab.com/g/sub/app/-/merge_requests/5",
      { provider: "gitlab", repo: "https://gitlab.com/g/sub/app", kind: "pull", number: 5 },
    ],
    [
      "https://bitbucket.org/ws/app/pull-requests/4",
      { provider: "bitbucket", repo: "ws/app", kind: "pull", number: 4 },
    ],
    [
      "https://dev.azure.com/o/p/_git/r/pullrequest/9",
      {
        provider: "azure-devops",
        repo: "https://dev.azure.com/o/p/_git/r",
        kind: "pull",
        number: 9,
      },
    ],
  ])("%s", (url, ref) => {
    expect(vcsRefFromUrl(url)).toEqual(ref as VcsLinkRef);
  });

  test.each([
    "https://github.com/acme/app",
    "https://github.com/acme/app/commit/abc1234",
    "https://example.com/acme/app/pull/1",
  ])("%s is not a PR or issue", (url) => {
    expect(vcsRefFromUrl(url)).toBeNull();
  });
});
