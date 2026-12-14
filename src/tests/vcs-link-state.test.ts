import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { IncomingMessage, type ServerResponse } from "node:http";
import { Socket } from "node:net";
import { initAzureDevOps, resetAzureDevOps } from "../azure-devops/auth";
import { initBitbucket, resetBitbucket } from "../bitbucket/auth";
import { initGitLab, resetGitLab } from "../gitlab/auth";
import { handleVcsLinkStates } from "../http/vcs-link-states";
import { setRequestAuth } from "../utils/request-auth-context";
import {
  admitVcsLinkLookups,
  azurePullState,
  bitbucketPullState,
  clearVcsLinkStateCache,
  getVcsLinkStates,
  githubCheckRunVote,
  githubStatusVote,
  gitlabCiVote,
  gitlabMergeRequestState,
  invalidateVcsLinkStateFromWebhook,
  MAX_LOOKUPS_IN_FLIGHT,
  MAX_QUEUED_LOOKUPS,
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

describe("lookup concurrency", () => {
  beforeEach(clearVcsLinkStateCache);

  test("100 distinct refs, across two requests, never run more than the cap at once", async () => {
    let running = 0;
    let peak = 0;
    const lookup = async (): Promise<VcsLinkState> => {
      running++;
      peak = Math.max(peak, running);
      await new Promise((resolve) => setTimeout(resolve, 1));
      running--;
      return { kind: "pull", state: "open", ci: "pass" };
    };
    const refs = (from: number): VcsLinkRef[] =>
      Array.from({ length: 50 }, (_, i) => ({
        provider: "github",
        repo: "acme/app",
        kind: "pull",
        number: from + i,
      }));
    const [first, second] = await Promise.all([
      getVcsLinkStates(refs(1), lookup),
      getVcsLinkStates(refs(51), lookup),
    ]);
    expect(first).toHaveLength(50);
    expect(second).toHaveLength(50);
    expect(peak).toBe(MAX_LOOKUPS_IN_FLIGHT);
    expect(running).toBe(0);
  });

  test("repeated full batches of distinct refs are throttled per caller; cache hits stay free", async () => {
    const batch = (from: number): VcsLinkRef[] =>
      Array.from({ length: 100 }, (_, i) => ({
        provider: "github",
        repo: "acme/app",
        kind: "pull",
        number: from + i,
      }));
    const lookup = async (): Promise<VcsLinkState> => ({ kind: "pull", state: "open", ci: "pass" });
    expect(admitVcsLinkLookups("user:a", batch(1))).toBe(true);
    await getVcsLinkStates(batch(1), lookup);
    expect(admitVcsLinkLookups("user:a", batch(101))).toBe(true);
    expect(admitVcsLinkLookups("user:a", batch(201))).toBe(false);
    // Cached refs spend nothing, and another caller has its own budget.
    expect(admitVcsLinkLookups("user:a", batch(1))).toBe(true);
    expect(admitVcsLinkLookups("user:b", batch(201))).toBe(true);
  });

  test("refs past the shared queue cap are refused for every caller", async () => {
    let open = () => {};
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    const stuck = () => gate.then(() => UNKNOWN_LINK_STATE);
    const refs = Array.from({ length: MAX_QUEUED_LOOKUPS + MAX_LOOKUPS_IN_FLIGHT }, (_, i) => ({
      provider: "github" as const,
      repo: "acme/app",
      kind: "pull" as const,
      number: i + 1,
    }));
    const pending = getVcsLinkStates(refs, stuck);
    expect(admitVcsLinkLookups("user:fresh", [{ ...refs[0]!, number: 999_999 }])).toBe(false);
    open();
    await pending;
    expect(admitVcsLinkLookups("user:fresh", [{ ...refs[0]!, number: 999_999 }])).toBe(true);
  });

  test("a throwing lookup frees its slot", async () => {
    const boom = (): Promise<VcsLinkState> => {
      throw new Error("sync throw");
    };
    const refs: VcsLinkRef[] = Array.from({ length: MAX_LOOKUPS_IN_FLIGHT * 3 }, (_, i) => ({
      provider: "github",
      repo: "acme/app",
      kind: "pull",
      number: i + 1,
    }));
    const states = await getVcsLinkStates(refs, boom);
    expect(states.every((s) => s.state === "unknown")).toBe(true);
  });
});

describe("token routing", () => {
  const ENV_KEYS = [
    "GITHUB_TOKEN",
    "GITHUB_APP_ID",
    "GITHUB_APP_PRIVATE_KEY",
    "GITHUB_APP_INSTALLATION_ID",
    "GITHUB_DISABLE",
    "GITHUB_URL",
    "GITHUB_API_URL",
    "GITLAB_WEBHOOK_SECRET",
    "GITLAB_TOKEN",
    "GITLAB_URL",
    "GITLAB_DISABLE",
    "BITBUCKET_WEBHOOK_SECRET",
    "BITBUCKET_TOKEN",
    "BITBUCKET_DISABLE",
    "AZURE_DEVOPS_WEBHOOK_SECRET",
    "AZURE_DEVOPS_TOKEN",
    "AZURE_DEVOPS_ORG_URL",
    "AZURE_DEVOPS_DISABLE",
  ];
  const saved: Record<string, string | undefined> = {};
  const calls: Array<{ url: string; init: RequestInit }> = [];
  let fetchSpy: ReturnType<typeof spyOn>;
  let logSpy: ReturnType<typeof spyOn>;

  const resetProviders = () => {
    resetGitLab();
    resetBitbucket();
    resetAzureDevOps();
  };

  beforeEach(() => {
    clearVcsLinkStateCache();
    calls.length = 0;
    for (const key of ENV_KEYS) {
      saved[key] = process.env[key];
      delete process.env[key];
    }
    Object.assign(process.env, {
      GITHUB_TOKEN: "gh-test-token",
      GITLAB_WEBHOOK_SECRET: "gl-secret",
      GITLAB_TOKEN: "gl-test-token",
      GITLAB_URL: "https://git.example.com/gitlab",
      BITBUCKET_WEBHOOK_SECRET: "bb-secret",
      BITBUCKET_TOKEN: "bb-test-token",
      AZURE_DEVOPS_WEBHOOK_SECRET: "az-secret",
      AZURE_DEVOPS_TOKEN: "az-test-token",
      AZURE_DEVOPS_ORG_URL: "https://dev.azure.com/acme",
    });
    logSpy = spyOn(console, "log").mockImplementation(() => {});
    resetProviders();
    initGitLab();
    initBitbucket();
    initAzureDevOps();
    // A closed or merged answer for every provider, so a positive control makes one read.
    fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (
      input: string | URL | Request,
      init?: RequestInit,
    ) => {
      calls.push({ url: String(input), init: init ?? {} });
      const state = String(input).includes("bitbucket.org") ? "MERGED" : "merged";
      return Response.json({ state, merged: true, status: "completed" });
    }) as typeof fetch);
  });

  afterEach(() => {
    fetchSpy.mockRestore();
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    resetProviders();
    logSpy.mockRestore();
    clearVcsLinkStateCache();
  });

  const header = (init: RequestInit, name: string) =>
    (init.headers as Record<string, string>)[name];

  async function expectRefused(ref: VcsLinkRef) {
    expect(await getVcsLinkStates([ref])).toEqual([UNKNOWN_LINK_STATE]);
    expect(calls).toEqual([]);
  }

  const BAD_REPOS = ["a/..", "../x", "a/b/c", "a/b?x"];

  test("GitHub: the token reaches api.github.com for owner/repo", async () => {
    const ref: VcsLinkRef = { provider: "github", repo: "acme/app", kind: "pull", number: 7 };
    expect(await getVcsLinkStates([ref])).toEqual([
      { kind: "pull", state: "merged", ci: "unknown" },
    ]);
    expect(calls.map((c) => c.url)).toEqual(["https://api.github.com/repos/acme/app/pulls/7"]);
    expect(header(calls[0]!.init, "Authorization")).toBe("Bearer gh-test-token");
  });

  test("GitHub: the title and close time stay server-side, out of the HTTP route", async () => {
    fetchSpy.mockImplementation((async () =>
      Response.json({
        state: "closed",
        merged: true,
        title: "fix: old thing",
        merged_at: "2025-12-23T04:17:51Z",
      })) as unknown as typeof fetch);
    const ref: VcsLinkRef = { provider: "github", repo: "acme/app", kind: "pull", number: 1 };
    expect(await getVcsLinkStates([ref])).toEqual([
      {
        kind: "pull",
        state: "merged",
        ci: "unknown",
        title: "fix: old thing",
        closedAt: "2025-12-23T04:17:51Z",
      },
    ]);
    const req = new IncomingMessage(new Socket());
    req.method = "POST";
    req.headers["content-type"] = "application/json";
    req.push(JSON.stringify({ refs: [ref] }));
    req.push(null);
    let body = "";
    const res = {
      writeHead() {
        return this;
      },
      setHeader() {
        return this;
      },
      end(chunk?: string) {
        body = chunk ?? "";
        return this;
      },
    } as unknown as ServerResponse;
    await handleVcsLinkStates(req, res, ["api", "vcs", "link-states"], new URLSearchParams());
    expect(JSON.parse(body)).toEqual({
      states: [{ kind: "pull", state: "merged", ci: "unknown" }],
    });
  });

  test.each(BAD_REPOS)("GitHub: repo %p makes no read", async (repo) => {
    await expectRefused({ provider: "github", repo, kind: "ref", number: 7 });
  });

  test("GitLab: the token reaches the configured host under its subpath", async () => {
    const ref: VcsLinkRef = {
      provider: "gitlab",
      repo: "https://git.example.com/gitlab/g/app",
      kind: "pull",
      number: 3,
    };
    expect(await getVcsLinkStates([ref])).toEqual([
      { kind: "pull", state: "merged", ci: "unknown" },
    ]);
    expect(calls.map((c) => c.url)).toEqual([
      "https://git.example.com/gitlab/api/v4/projects/g%2Fapp/merge_requests/3",
    ]);
    expect(header(calls[0]!.init, "PRIVATE-TOKEN")).toBe("gl-test-token");
    expect(calls[0]!.init.redirect).toBe("error");
  });

  test.each([
    "https://evil.example.com/gitlab/g/app",
    "https://git.example.com:8443/gitlab/g/app",
    "https://git.example.com/other/g/app",
    "https://git.example.com/gitlabx/g/app",
  ])("GitLab: project %p makes no read", async (repo) => {
    await expectRefused({ provider: "gitlab", repo, kind: "pull", number: 3 });
  });

  test("Bitbucket: the token reaches api.bitbucket.org for workspace/repo", async () => {
    const ref: VcsLinkRef = { provider: "bitbucket", repo: "ws/app", kind: "pull", number: 4 };
    expect(await getVcsLinkStates([ref])).toEqual([
      { kind: "pull", state: "merged", ci: "unknown" },
    ]);
    expect(calls.map((c) => c.url)).toEqual([
      "https://api.bitbucket.org/2.0/repositories/ws/app/pullrequests/4",
    ]);
    expect(header(calls[0]!.init, "Authorization")).toBe("Bearer bb-test-token");
    expect(calls[0]!.init.redirect).toBe("error");
  });

  test.each(BAD_REPOS)("Bitbucket: repo %p makes no read", async (repo) => {
    await expectRefused({ provider: "bitbucket", repo, kind: "pull", number: 4 });
  });

  test("Azure DevOps: the token reaches the configured org", async () => {
    const ref: VcsLinkRef = {
      provider: "azure-devops",
      repo: "https://dev.azure.com/acme/p/_git/r",
      kind: "pull",
      number: 12,
    };
    expect(await getVcsLinkStates([ref])).toEqual([
      { kind: "pull", state: "merged", ci: "unknown" },
    ]);
    expect(calls.map((c) => c.url)).toEqual([
      "https://dev.azure.com/acme/p/_apis/git/repositories/r/pullrequests/12?api-version=7.1",
    ]);
    const basic = Buffer.from(":az-test-token").toString("base64");
    expect(header(calls[0]!.init, "Authorization")).toBe(`Basic ${basic}`);
    expect(calls[0]!.init.redirect).toBe("error");
  });

  test("Azure DevOps: an org other than AZURE_DEVOPS_ORG_URL makes no read", async () => {
    await expectRefused({
      provider: "azure-devops",
      repo: "https://dev.azure.com/other/p/_git/r",
      kind: "pull",
      number: 12,
    });
  });
});

describe("POST /api/vcs/link-states", () => {
  test("refuses an ACP task token before any lookup", async () => {
    const req = new IncomingMessage(new Socket());
    req.method = "POST";
    setRequestAuth(req, {
      kind: "agent",
      tokenKind: "task",
      agentId: "agent-1",
      taskId: "task-1",
      runtimeId: null,
      tokenId: "token-1",
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    let status = 0;
    const res = {
      writeHead(code: number) {
        status = code;
        return this;
      },
      end() {
        return this;
      },
    } as unknown as ServerResponse;
    const handled = await handleVcsLinkStates(
      req,
      res,
      ["api", "vcs", "link-states"],
      new URLSearchParams(),
    );
    expect(handled).toBe(true);
    expect(status).toBe(403);
  });
});
