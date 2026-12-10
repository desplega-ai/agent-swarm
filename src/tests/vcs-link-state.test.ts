import { beforeEach, describe, expect, test } from "bun:test";
import {
  azurePullState,
  bitbucketPullState,
  clearVcsLinkStateCache,
  getVcsLinkStates,
  githubCheckRunVote,
  githubStatusVote,
  gitlabCiVote,
  gitlabMergeRequestState,
  invalidateVcsLinkStateFromWebhook,
  summarizeCi,
  UNKNOWN_LINK_STATE,
  type VcsLinkRef,
  type VcsLinkState,
  webhookLinkTarget,
} from "../vcs/link-state";

describe("state mapping", () => {
  test("GitLab MR", () => {
    expect(gitlabMergeRequestState("opened", false)).toBe("open");
    expect(gitlabMergeRequestState("opened", true)).toBe("draft");
    expect(gitlabMergeRequestState("merged", false)).toBe("merged");
    expect(gitlabMergeRequestState("closed", true)).toBe("closed");
    expect(gitlabMergeRequestState("locked", false)).toBe("open");
  });

  test("Bitbucket PR", () => {
    expect(bitbucketPullState("OPEN", false)).toBe("open");
    expect(bitbucketPullState("OPEN", true)).toBe("draft");
    expect(bitbucketPullState("MERGED", false)).toBe("merged");
    expect(bitbucketPullState("DECLINED", false)).toBe("closed");
    expect(bitbucketPullState("SUPERSEDED", false)).toBe("closed");
  });

  test("Azure DevOps PR", () => {
    expect(azurePullState("active", false)).toBe("open");
    expect(azurePullState("active", true)).toBe("draft");
    expect(azurePullState("completed", false)).toBe("merged");
    expect(azurePullState("abandoned", false)).toBe("closed");
  });
});

describe("CI summary", () => {
  test("a failure wins, then anything running, then a pass; nothing is none", () => {
    expect(summarizeCi(["pass", "pending", "fail"])).toBe("fail");
    expect(summarizeCi(["pass", "pending", "skip"])).toBe("pending");
    expect(summarizeCi(["pass", "skip"])).toBe("pass");
    expect(summarizeCi(["skip"])).toBe("none");
    expect(summarizeCi([])).toBe("none");
  });

  test("GitHub check runs and statuses", () => {
    expect(githubCheckRunVote({ status: "in_progress", conclusion: null })).toBe("pending");
    expect(githubCheckRunVote({ status: "completed", conclusion: "success" })).toBe("pass");
    expect(githubCheckRunVote({ status: "completed", conclusion: "neutral" })).toBe("pass");
    expect(githubCheckRunVote({ status: "completed", conclusion: "skipped" })).toBe("skip");
    expect(githubCheckRunVote({ status: "completed", conclusion: "timed_out" })).toBe("fail");
    expect(githubStatusVote("pending")).toBe("pending");
    expect(githubStatusVote("success")).toBe("pass");
    expect(githubStatusVote("error")).toBe("fail");
  });

  test("GitLab pipelines", () => {
    expect(gitlabCiVote("running")).toBe("pending");
    expect(gitlabCiVote("waiting_for_resource")).toBe("pending");
    expect(gitlabCiVote("success")).toBe("pass");
    expect(gitlabCiVote("failed")).toBe("fail");
    expect(gitlabCiVote("manual")).toBe("skip");
  });
});

describe("webhook targets", () => {
  test("each provider names its repo and number", () => {
    expect(
      webhookLinkTarget("github", {
        repository: { full_name: "acme/app" },
        pull_request: { number: 7 },
      }),
    ).toEqual({ repo: "acme/app", number: 7 });
    expect(
      webhookLinkTarget("gitlab", {
        object_kind: "merge_request",
        project: { web_url: "https://gitlab.com/g/app" },
        object_attributes: { iid: 3, id: 999 },
      }),
    ).toEqual({ repo: "https://gitlab.com/g/app", number: 3 });
    expect(
      webhookLinkTarget("azure-devops", {
        resource: {
          pullRequestId: 12,
          repository: { remoteUrl: "https://dev.azure.com/o/p/_git/r" },
        },
      }),
    ).toEqual({ repo: "https://dev.azure.com/o/p/_git/r", number: 12 });
    expect(
      webhookLinkTarget("bitbucket", {
        repository: { full_name: "ws/app" },
        pullrequest: { id: 4 },
      }),
    ).toEqual({ repo: "ws/app", number: 4 });
  });

  test("a pipeline with no MR covers the whole repo; no repo is no target", () => {
    expect(
      webhookLinkTarget("gitlab", {
        object_kind: "pipeline",
        project: { web_url: "https://gitlab.com/g/app" },
        object_attributes: { iid: 55 },
      }),
    ).toEqual({ repo: "https://gitlab.com/g/app", number: undefined });
    expect(webhookLinkTarget("github", { zen: "hi" })).toBeNull();
  });
});

describe("cache", () => {
  beforeEach(clearVcsLinkStateCache);

  const open: VcsLinkState = { kind: "pull", state: "open", ci: "pass" };
  const merged: VcsLinkState = { kind: "pull", state: "merged", ci: "unknown" };

  test("reads once, refreshes after a webhook on that number only", async () => {
    let answer = open;
    const calls: number[] = [];
    const lookup = async (ref: VcsLinkRef) => {
      calls.push(ref.number);
      return answer;
    };
    const a: VcsLinkRef = { provider: "github", repo: "Acme/App", kind: "pull", number: 1 };
    const b: VcsLinkRef = { ...a, number: 2 };

    expect(await getVcsLinkStates([a, a, b], lookup)).toEqual([open, open, open]);
    expect(calls).toEqual([1, 2]);

    answer = merged;
    invalidateVcsLinkStateFromWebhook("github", {
      repository: { full_name: "acme/app" },
      pull_request: { number: 1 },
    });
    expect(await getVcsLinkStates([a, b], lookup)).toEqual([merged, open]);
    expect(calls).toEqual([1, 2, 1]);
  });

  test("a failed or unsupported lookup answers unknown", async () => {
    const ref: VcsLinkRef = { provider: "gitlab", repo: "https://x/g/a", kind: "pull", number: 1 };
    expect(await getVcsLinkStates([ref], async () => null)).toEqual([UNKNOWN_LINK_STATE]);
    clearVcsLinkStateCache();
    const boom = async (): Promise<VcsLinkState> => {
      throw new Error("503");
    };
    expect(await getVcsLinkStates([ref], boom)).toEqual([UNKNOWN_LINK_STATE]);
  });
});
