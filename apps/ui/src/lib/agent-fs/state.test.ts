import { describe, expect, test } from "bun:test";
import type { DrivePath } from "../comb/paths";
import { AgentFsError } from "./client";
import {
  type AgentFsStateInput,
  deriveAgentFsState,
  misroutedFileCandidates,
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
  const files = new Set(["/shared/claude-burn/2026-12-10-ideas.md", "/ops/notes"]);
  const exists = async (target: DrivePath) =>
    target.orgId === drive.orgId && target.driveId === drive.driveId && files.has(target.path);
  const resolve = (orgId: string, driveId: string, splat: string) => {
    const candidates = misroutedFileCandidates({ orgId, driveId, splat }, drive);
    return candidates ? resolveMisroutedFile(candidates, exists) : Promise.resolve(null);
  };
  const IDEAS = "/file/~/org-1/drive-1/shared/claude-burn/2026-12-10-ideas.md";

  test("swarm/default names resolve to the file on the swarm drive", async () => {
    expect(await resolve("swarm", "default", "shared/claude-burn/2026-12-10-ideas.md")).toBe(IDEAS);
  });

  test("a typo'd org or a drive name keeps the path", async () => {
    expect(await resolve("org-X", "drive-1", "shared/claude-burn/2026-12-10-ideas.md")).toBe(IDEAS);
    expect(await resolve("org-1", "default", "shared/claude-burn/2026-12-10-ideas.md")).toBe(IDEAS);
  });

  test("a link with no org and drive reads the segments as the path", async () => {
    expect(await resolve("shared", "claude-burn", "2026-12-10-ideas.md")).toBe(IDEAS);
    expect(await resolve("ops", "notes", "")).toBe("/file/~/org-1/drive-1/ops/notes");
  });

  test("a path that is still missing resolves to nothing", async () => {
    expect(await resolve("swarm", "default", "shared/missing.md")).toBeNull();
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
