import { beforeEach, describe, expect, test } from "bun:test";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { combPath, type DrivePath, parentFolder, parseCombSplat } from "../comb/paths";
import { type AgentFsClient, AgentFsError } from "./client";
import { agentFsKey, recheckMeOnAuthError } from "./query";
import {
  type AgentFsStateInput,
  deriveAgentFsState,
  driveHas,
  type MisroutedLink,
  misroutedFileCandidates,
  misroutedLinkDecision,
  misroutedLinkQuery,
  resolveMisroutedFile,
} from "./state";
import type { MeResponse } from "./types";

const me: MeResponse = {
  userId: "user-1",
  email: "human@example.com",
  displayName: "Human",
  defaultOrgId: null,
  defaultDriveId: null,
};

const base: AgentFsStateInput = {
  statusLoading: false,
  endpoint: "http://fs.test",
  hasCredential: true,
  me: undefined,
  meError: null,
};

describe("deriveAgentFsState", () => {
  test("a 401 gives invalid-key and beats a cached me", () => {
    const unauthorized = new AgentFsError(401, "UNAUTHORIZED", "bad key");
    expect(deriveAgentFsState({ ...base, meError: unauthorized })).toEqual({
      state: "invalid-key",
      error: unauthorized,
    });
    expect(deriveAgentFsState({ ...base, me, meError: unauthorized }).state).toBe("invalid-key");
  });
});

describe("misrouted file links", () => {
  const drive = { orgId: "org-1", driveId: "drive-1" };
  // Paths per drive the viewer's key reads.
  let readable: Map<string, Set<string>>;
  beforeEach(() => {
    readable = new Map([
      ["org-1/drive-1", new Set(["/shared/claude-burn/2026-12-10-ideas.md", "/ops/notes"])],
    ]);
  });
  const exists = async (target: DrivePath) =>
    readable.get(`${target.orgId}/${target.driveId}`)?.has(target.path) ?? false;
  const resolve = (orgId: string, driveId: string, splat: string) => {
    const candidates = misroutedFileCandidates({ orgId, driveId, splat }, drive);
    const requested = parseCombSplat({ orgId, driveId, splat });
    return candidates
      ? resolveMisroutedFile(requested, candidates, exists)
      : Promise.resolve("stay");
  };
  const IDEAS = "/file/~/org-1/drive-1/shared/claude-burn/2026-12-10-ideas.md";

  test("swarm/default names resolve to the file on the swarm drive", async () => {
    expect(await resolve("swarm", "default", "shared/claude-burn/2026-12-10-ideas.md")).toEqual({
      to: IDEAS,
    });
  });

  test("a typo'd org or a drive name keeps the path", async () => {
    expect(await resolve("org-X", "drive-1", "shared/claude-burn/2026-12-10-ideas.md")).toEqual({
      to: IDEAS,
    });
    expect(await resolve("org-1", "default", "shared/claude-burn/2026-12-10-ideas.md")).toEqual({
      to: IDEAS,
    });
  });

  test("a link with no org and drive reads the segments as the path", async () => {
    expect(await resolve("shared", "claude-burn", "2026-12-10-ideas.md")).toEqual({ to: IDEAS });
    expect(await resolve("ops", "notes", "")).toEqual({ to: "/file/~/org-1/drive-1/ops/notes" });
  });

  test("a valid link to a second readable drive stays on it", async () => {
    readable.set("org-1/drive-2", new Set(["/a.md"]));
    readable.get("org-1/drive-1")?.add("/a.md");
    expect(await resolve("org-1", "drive-2", "a.md")).toBe("stay");
    // The same link without access to drive-2 falls back to the swarm drive.
    readable.delete("org-1/drive-2");
    expect(await resolve("org-1", "drive-2", "a.md")).toEqual({ to: "/file/~/org-1/drive-1/a.md" });
  });

  test("omitted ids prefer the full path, known aliases strip the segments", async () => {
    readable.get("org-1/drive-1")?.add("/a.md").add("/shared/team/a.md");
    expect(await resolve("shared", "team", "a.md")).toEqual({
      to: "/file/~/org-1/drive-1/shared/team/a.md",
    });
    readable.get("org-1/drive-1")?.add("/swarm/default/a.md");
    expect(await resolve("swarm", "default", "a.md")).toEqual({ to: "/file/~/org-1/drive-1/a.md" });
  });

  test("a known alias that is a real folder still finds the full path", async () => {
    // `/file/~/shared/default/report.md`: `default` is a folder, not the drive alias.
    readable.get("org-1/drive-1")?.add("/shared/default/report.md");
    expect(await resolve("shared", "default", "report.md")).toEqual({
      to: "/file/~/org-1/drive-1/shared/default/report.md",
    });
  });

  test("a path missing on every drive resolves to not found", async () => {
    expect(await resolve("swarm", "default", "shared/missing.md")).toBe("missing");
    expect(await resolve("shared", "team", "missing.md")).toBe("missing");
    // `/file/~/shared/x.md`: the root is never a stand-in for the lost file.
    expect(misroutedFileCandidates({ orgId: "shared", driveId: "x.md", splat: "" }, drive)).toEqual(
      [{ ...drive, path: "/shared/x.md" }],
    );
  });

  test("links on the swarm drive, or with no swarm drive known, are left alone", () => {
    expect(
      misroutedFileCandidates({ orgId: "org-1", driveId: "drive-1", splat: "a.md" }, drive),
    ).toBeNull();
    expect(
      misroutedFileCandidates(
        { orgId: "swarm", driveId: "default", splat: "a.md" },
        {
          orgId: null,
          driveId: null,
        },
      ),
    ).toBeNull();
  });
});

/** A client whose key reads `files` per `org/drive`; other drives answer 403. */
function fakeClient(files: Map<string, Set<string>>, calls: string[], fail?: AgentFsError) {
  return {
    callOp: async (orgId: string, op: string, params: { path: string }, driveId?: string) => {
      calls.push(`${op} ${orgId}/${driveId}${params.path}`);
      if (fail) throw fail;
      const drivePaths = files.get(`${orgId}/${driveId}`);
      if (!drivePaths)
        throw new AgentFsError(403, "forbidden", "This API key is limited to one org");
      if (op === "stat") {
        if (drivePaths.has(params.path)) return {};
        throw new AgentFsError(404, "not_found", "not found");
      }
      const entries = [...drivePaths].filter((p) => p.startsWith(params.path));
      return { entries };
    },
  } as unknown as AgentFsClient;
}

describe("driveHas", () => {
  const files = new Map([["org-1/drive-1", new Set(["/a.md", "/docs/b.md"])]]);

  test("reads with the viewer's key on the requested drive; a 403 is the caller's call", async () => {
    const calls: string[] = [];
    const client = fakeClient(files, calls);
    expect(await driveHas(client, { orgId: "org-1", driveId: "drive-1", path: "/a.md" })).toBe(
      true,
    );
    expect(await driveHas(client, { orgId: "org-1", driveId: "drive-1", path: "/docs" })).toBe(
      true,
    );
    expect(await driveHas(client, { orgId: "org-1", driveId: "drive-1", path: "/c.md" })).toBe(
      false,
    );
    await expect(
      driveHas(client, { orgId: "org-2", driveId: "drive-9", path: "/a.md" }),
    ).rejects.toThrow("limited to one org");
    expect(calls).toEqual([
      "stat org-1/drive-1/a.md",
      "stat org-1/drive-1/docs",
      "ls org-1/drive-1/docs/",
      "stat org-1/drive-1/c.md",
      "ls org-1/drive-1/c.md/",
      "stat org-2/drive-9/a.md",
    ]);
  });

  test("a throttled stat is inconclusive, so a readable second-drive file never redirects", async () => {
    // Both drives hold /a.md. The stat is throttled, then ls answers empty.
    const both = new Map([
      ["org-1/drive-1", new Set(["/a.md"])],
      ["org-2/drive-2", new Set(["/a.md"])],
    ]);
    const inner = fakeClient(both, []);
    const client = {
      callOp: async (orgId: string, op: string, params: { path: string }, driveId?: string) => {
        if (op === "stat" && orgId === "org-2")
          throw new AgentFsError(429, "rate_limited", "slow down");
        if (op === "ls" && orgId === "org-2") return { entries: [] };
        return inner.callOp(orgId, op, params, driveId);
      },
    } as unknown as AgentFsClient;
    const route = { orgId: "org-2", driveId: "drive-2", splat: "a.md" };
    const candidates = misroutedFileCandidates(route, { orgId: "org-1", driveId: "drive-1" }) ?? [];
    await expect(
      resolveMisroutedFile(parseCombSplat(route), candidates, (target) => driveHas(client, target)),
    ).rejects.toThrow("slow down");
  });

  test("a server error throws instead of reading as missing", async () => {
    const client = fakeClient(files, [], new AgentFsError(503, "unavailable", "unavailable"));
    await expect(
      driveHas(client, { orgId: "org-1", driveId: "drive-1", path: "/a.md" }),
    ).rejects.toThrow("unavailable");
  });
});

describe("misroutedLinkQuery", () => {
  const route = { orgId: "swarm", driveId: "default", splat: "a.md" };
  const requested = parseCombSplat(route);
  const candidates = misroutedFileCandidates(route, { orgId: "org-1", driveId: "drive-1" });

  test("a miss is checked again on the next visit", async () => {
    const files = new Map([["org-1/drive-1", new Set<string>()]]);
    const access = { client: fakeClient(files, []), endpoint: "https://fs", userId: "u-1" };
    const queryClient = new QueryClient();
    const options = misroutedLinkQuery(access, requested, candidates);
    expect(await queryClient.fetchQuery(options)).toBe("missing");
    files.get("org-1/drive-1")?.add("/a.md");
    expect(await queryClient.fetchQuery(options)).toEqual({ to: "/file/~/org-1/drive-1/a.md" });
  });

  test("a cached redirect waits for the recheck, which keeps a file that appeared since", async () => {
    const route = { orgId: "org-2", driveId: "drive-2", splat: "a.md" };
    const files = new Map([
      ["org-1/drive-1", new Set(["/a.md"])],
      ["org-2/drive-2", new Set<string>()],
    ]);
    const inner = fakeClient(files, []);
    let gate = Promise.resolve();
    const client = {
      callOp: async (...args: Parameters<AgentFsClient["callOp"]>) => {
        await gate;
        return inner.callOp(...args);
      },
    } as unknown as AgentFsClient;
    const options = misroutedLinkQuery(
      { client, endpoint: "https://fs", userId: "u-1" },
      parseCombSplat(route),
      misroutedFileCandidates(route, { orgId: "org-1", driveId: "drive-1" }),
    );
    const queryClient = new QueryClient();
    // First visit: the file is only on the swarm drive, so the link redirects.
    expect(await queryClient.fetchQuery(options)).toEqual({ to: "/file/~/org-1/drive-1/a.md" });

    // The addressed file appears; the next visit's recheck is slow.
    files.get("org-2/drive-2")?.add("/a.md");
    let release = () => {};
    gate = new Promise((resolve) => {
      release = resolve;
    });
    const observer = new QueryObserver(queryClient, options);
    const settled = new Promise<void>((resolve) => {
      observer.subscribe((result) => {
        if (result.isFetchedAfterMount && !result.isFetching) resolve();
      });
    });
    const atMount = observer.getCurrentResult();
    expect(atMount.data).toEqual({ to: "/file/~/org-1/drive-1/a.md" });
    expect(misroutedLinkDecision(true, atMount)).toBe("wait");

    release();
    await settled;
    expect(misroutedLinkDecision(true, observer.getCurrentResult())).toBe("stay");
    observer.destroy();
  });

  test("the route opens a fresh redirect or not found, and stays on a failed or disabled check", () => {
    const fresh = {
      isFetchedAfterMount: true,
      isSuccess: true,
      data: { to: "/file/~/o/d/a.md" } as MisroutedLink,
    };
    expect(misroutedLinkDecision(true, fresh)).toEqual({ to: "/file/~/o/d/a.md" });
    expect(misroutedLinkDecision(true, { ...fresh, data: "missing" })).toBe("missing");
    // A 429 or 5xx probe fails the query: the link keeps its own error, never not found.
    expect(misroutedLinkDecision(true, { ...fresh, isSuccess: false, data: undefined })).toBe(
      "stay",
    );
    expect(misroutedLinkDecision(true, { ...fresh, isSuccess: false })).toBe("stay");
    expect(misroutedLinkDecision(false, fresh)).toBe("stay");
  });

  test("keys are per viewer and dropped with the other agent-fs queries", () => {
    const client = fakeClient(new Map(), []);
    const keyFor = (userId: string) =>
      misroutedLinkQuery({ client, endpoint: "https://fs", userId }, requested, candidates)
        .queryKey;
    expect(keyFor("u-1")).not.toEqual(keyFor("u-2"));
    expect(keyFor("u-1").slice(0, 3)).toEqual(["agent-fs", "https://fs", "u-1"]);
  });

  test("a revoked key fails the probe and rechecks the identity, never not found", async () => {
    const client = fakeClient(new Map(), [], new AgentFsError(401, "UNAUTHORIZED", "bad key"));
    const queryClient = new QueryClient();
    const meKey = agentFsKey("https://fs", "u-1", null, null, "me");
    queryClient.setQueryData(meKey, me);
    const stop = recheckMeOnAuthError(queryClient, meKey);
    const options = misroutedLinkQuery(
      { client, endpoint: "https://fs", userId: "u-1" },
      requested,
      candidates,
    );
    await expect(queryClient.fetchQuery(options)).rejects.toThrow("bad key");
    expect(queryClient.getQueryState(meKey)?.isInvalidated).toBe(true);
    stop();
  });

  test("a 403 on the guessed drive falls back; a 403 on the swarm drive fails the probe", async () => {
    const access = (files: Map<string, Set<string>>) => ({
      client: fakeClient(files, []),
      endpoint: "https://fs",
      userId: "u-1",
    });
    // swarm/default answers 403 (an org-scoped key): the swarm drive holds the file.
    const swarmDrive = new Map([["org-1/drive-1", new Set(["/a.md"])]]);
    expect(
      await new QueryClient().fetchQuery(
        misroutedLinkQuery(access(swarmDrive), requested, candidates),
      ),
    ).toEqual({ to: "/file/~/org-1/drive-1/a.md" });
    // The swarm drive itself answers 403: no access is not "File not found".
    await expect(
      new QueryClient().fetchQuery(misroutedLinkQuery(access(new Map()), requested, candidates)),
    ).rejects.toThrow("limited to one org");
  });

  test("a miss on a readable second drive keeps that drive's own not-found view", async () => {
    const route = { orgId: "org-2", driveId: "drive-2", splat: "docs/missing.md" };
    const target = parseCombSplat(route);
    const files = new Map([
      ["org-1/drive-1", new Set<string>()],
      ["org-2/drive-2", new Set(["/docs/other.md"])],
    ]);
    const probe = (client: AgentFsClient) =>
      new QueryClient().fetchQuery(
        misroutedLinkQuery(
          { client, endpoint: "https://fs", userId: "u-1" },
          target,
          misroutedFileCandidates(route, { orgId: "org-1", driveId: "drive-1" }),
        ),
      );
    const data = await probe(fakeClient(files, []));
    expect(misroutedLinkDecision(true, { isFetchedAfterMount: true, isSuccess: true, data })).toBe(
      "stay",
    );
    // So the route opens the link itself: its file view names this path and
    // links to its folder on drive-2, not the swarm drive.
    expect(target.path).toBe("/docs/missing.md");
    expect(combPath({ ...target, path: parentFolder(target.path) })).toBe(
      "/file/~/org-2/drive-2/docs/",
    );
    // A drive the key has no role on answers 404 like a missing file: not found.
    files.delete("org-2/drive-2");
    const noRole = {
      callOp: async (...args: Parameters<AgentFsClient["callOp"]>) => {
        if (args[0] === "org-2") throw new AgentFsError(404, "NOT_FOUND", "Drive not found");
        return fakeClient(files, []).callOp(...args);
      },
    } as unknown as AgentFsClient;
    expect(await probe(noRole)).toBe("missing");
  });

  test("no probe without a key or candidates", () => {
    const access = { client: null, endpoint: "https://fs", userId: null };
    expect(misroutedLinkQuery(access, requested, candidates).enabled).toBe(false);
    const ready = { ...access, client: fakeClient(new Map(), []) };
    expect(misroutedLinkQuery(ready, requested, null).enabled).toBe(false);
  });
});
