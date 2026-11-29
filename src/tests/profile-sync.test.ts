import { describe, expect, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildIdentityPayload,
  buildIndependentIdentityPayloads,
  CLAUDE_MD_LINEAGE_PATH,
  CLAUDE_MD_PATH,
  claudeMdPendingRecord,
  collectProfilePayloads,
  contentSha256,
  extractSetupScriptContent,
  type FileReader,
  finalProfileSync,
  findProfileDivergences,
  HEARTBEAT_MD_PATH,
  IDENTITY_BASELINES_PATH,
  IDENTITY_MD_PATH,
  type IdentityBaselines,
  postProfileUpdate,
  resolveClaudeMdPath,
  SETUP_SCRIPT_PATH,
  SOUL_MD_PATH,
  syncProfileFilesToServer,
  TOOLS_MD_PATH,
  WORKSPACE_CLAUDE_MD_PATH,
} from "../commands/profile-sync";
import { profileSyncAuditExitCode, runProfileSyncAudit } from "../commands/profile-sync-audit";
import { MAX_PROFILE_FILE_LENGTH } from "../utils/constants";
import { IDENTITY_FIELD_BUDGETS } from "../utils/identity-field-budget";
import { holdFileLock } from "./fixtures/hold-file-lock";

const MARKER_START = "# === Agent-managed setup (from DB) ===";
const MARKER_END = "# === End agent-managed setup ===";

// A SOUL/IDENTITY body long enough to clear the 500-char min-length guard.
const LONG = "x".repeat(600);

describe("profile divergence audit", () => {
  test("compares all four budgeted fields plus ungated heartbeatMd", () => {
    const divergences = findProfileDivergences(
      {
        soulMd: "disk soul",
        identityMd: "disk identity",
        claudeMd: "disk claude",
        toolsMd: "disk tools",
        heartbeatMd: "disk heartbeat",
      },
      {
        soulMd: "db soul",
        identityMd: "db identity",
        claudeMd: "db claude",
        toolsMd: "db tools",
        heartbeatMd: "db heartbeat",
      },
    );

    expect(divergences.map((entry) => entry.field)).toEqual([
      "soulMd",
      "identityMd",
      "claudeMd",
      "toolsMd",
      "heartbeatMd",
    ]);
    expect(divergences[0]?.budget).toBe(IDENTITY_FIELD_BUDGETS.soulMd);
    expect(divergences[2]?.budget).toBe(IDENTITY_FIELD_BUDGETS.claudeMd);
    expect(divergences[4]?.budget).toBeNull();
    expect(divergences[4]?.diskSize).toBe("disk heartbeat".length);
    expect(divergences[4]?.dbSize).toBe("db heartbeat".length);
  });

  test("fetches the DB profile and reads the canonical local paths", async () => {
    const local = {
      [SOUL_MD_PATH]: "same soul",
      [IDENTITY_MD_PATH]: "disk identity",
      [WORKSPACE_CLAUDE_MD_PATH]: "same claude",
      [TOOLS_MD_PATH]: "same tools",
      [HEARTBEAT_MD_PATH]: "disk heartbeat",
    };
    const readFile: FileReader = async (path) => local[path as keyof typeof local];
    let request: Request | null = null;
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      request = new Request(input, init);
      return new Response(
        JSON.stringify({
          soulMd: "same soul",
          identityMd: "db identity",
          claudeMd: "same claude",
          toolsMd: "same tools",
          heartbeatMd: "db heartbeat",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as typeof fetch;

    const result = await runProfileSyncAudit(
      {
        agentId: "agent-1",
        apiUrl: "https://api.example.test",
        apiKey: "example-secret-key",
        claudeMdPath: WORKSPACE_CLAUDE_MD_PATH,
      },
      { fetchImpl, readFile },
    );

    expect(request?.url).toBe("https://api.example.test/me");
    expect(request?.headers.get("X-Agent-ID")).toBe("agent-1");
    expect(result.divergences.map((entry) => entry.field)).toEqual(["identityMd", "heartbeatMd"]);
  });

  test("uses the registered effective provider to select the Claude profile path", async () => {
    const readPaths: string[] = [];
    const readFile: FileReader = async (path) => {
      readPaths.push(path);
      return "same";
    };
    const fetchImpl = (async () =>
      new Response(
        JSON.stringify({
          harnessProvider: "codex",
          soulMd: "same",
          identityMd: "same",
          claudeMd: "same",
          toolsMd: "same",
          heartbeatMd: "same",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      )) as typeof fetch;

    const result = await runProfileSyncAudit(
      {
        agentId: "agent-codex",
        apiUrl: "https://api.example.test",
        apiKey: "example-secret-key",
      },
      { fetchImpl, readFile },
    );

    expect(result.divergences).toEqual([]);
    expect(readPaths).toContain(WORKSPACE_CLAUDE_MD_PATH);
    expect(readPaths).not.toContain(CLAUDE_MD_PATH);
  });

  test("refuses to guess the audit path when no effective provider is registered", async () => {
    const fetchImpl = (async () =>
      new Response(JSON.stringify({}), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })) as typeof fetch;

    await expect(
      runProfileSyncAudit(
        {
          agentId: "agent-unregistered",
          apiUrl: "https://api.example.test",
          apiKey: "example-secret-key",
        },
        { fetchImpl, readFile: async () => undefined },
      ),
    ).rejects.toThrow("registered harness provider");
  });

  test("treats profile fields absent on disk and empty in the DB as equal", async () => {
    const readFile: FileReader = async () => undefined;
    const fetchImpl = (async () =>
      new Response(JSON.stringify({ soulMd: "" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })) as typeof fetch;

    const result = await runProfileSyncAudit(
      {
        agentId: "agent-unset",
        apiUrl: "https://api.example.test",
        apiKey: "example-secret-key",
        claudeMdPath: WORKSPACE_CLAUDE_MD_PATH,
      },
      { fetchImpl, readFile },
    );

    expect(result.divergences).toEqual([]);
    expect(profileSyncAuditExitCode(result.divergences)).toBe(0);
  });

  test("reports a missing local file when the DB value is non-empty", () => {
    const divergences = findProfileDivergences(
      {
        soulMd: undefined,
        identityMd: "same identity",
        claudeMd: "same claude",
        toolsMd: "same tools",
        heartbeatMd: "same heartbeat",
      },
      {
        soulMd: "stored soul",
        identityMd: "same identity",
        claudeMd: "same claude",
        toolsMd: "same tools",
        heartbeatMd: "same heartbeat",
      },
    );

    expect(divergences).toHaveLength(1);
    expect(divergences[0]).toMatchObject({
      field: "soulMd",
      diskMissing: true,
      diskSize: null,
      diskHash: null,
      dbSize: "stored soul".length,
      delta: null,
    });
  });
});

describe("extractSetupScriptContent (marker extraction)", () => {
  test("extracts ONLY the content between the agent-managed markers", () => {
    const raw = [
      "#!/bin/bash",
      "echo operator-prelude",
      MARKER_START,
      "export FOO=bar",
      'echo "agent line"',
      MARKER_END,
      "echo operator-postlude",
    ].join("\n");

    expect(extractSetupScriptContent(raw)).toBe('export FOO=bar\necho "agent line"');
  });

  test("strips a leading shebang when no markers are present", () => {
    const raw = '#!/bin/bash\necho "whole file is agent-managed"';
    expect(extractSetupScriptContent(raw)).toBe('echo "whole file is agent-managed"');
  });

  test("returns null for an empty / whitespace-only file", () => {
    expect(extractSetupScriptContent("")).toBeNull();
    expect(extractSetupScriptContent("   \n\t ")).toBeNull();
  });

  test("returns null when the marker section is empty", () => {
    const raw = `prelude\n${MARKER_START}\n   \n${MARKER_END}\npostlude`;
    expect(extractSetupScriptContent(raw)).toBeNull();
  });

  test("returns null when content exceeds the max length", () => {
    const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const raw = `${MARKER_START}\n${"a".repeat(MAX_PROFILE_FILE_LENGTH + 1)}\n${MARKER_END}`;
      expect(extractSetupScriptContent(raw, "agent-setup")).toBeNull();
      expect(warnSpy).toHaveBeenCalledWith(
        `[profile-sync] Skipping profile sync for agent agent-setup, field setupScript: ${MAX_PROFILE_FILE_LENGTH + 1} characters exceeds the ${MAX_PROFILE_FILE_LENGTH}-character cap.`,
      );
    } finally {
      warnSpy.mockRestore();
    }
  });
});

describe("buildIdentityPayload (min-length guard)", () => {
  test("includes SOUL/IDENTITY only when they clear the 500-char minimum", () => {
    const errSpy = spyOn(console, "error").mockImplementation(() => {});
    try {
      const ok = buildIdentityPayload({ soulMd: LONG, identityMd: LONG });
      expect(ok.soulMd).toBe(LONG);
      expect(ok.identityMd).toBe(LONG);

      const short = buildIdentityPayload({ soulMd: "too short", identityMd: "also short" });
      expect(short.soulMd).toBeUndefined();
      expect(short.identityMd).toBeUndefined();
      // The guard must be VISIBLE — it logs why it skipped.
      expect(errSpy).toHaveBeenCalled();
    } finally {
      errSpy.mockRestore();
    }
  });

  test("TOOLS.md has no min-length guard (any non-empty content syncs)", () => {
    const payload = buildIdentityPayload({ toolsMd: "short tools" });
    expect(payload.toolsMd).toBe("short tools");
  });

  test("HEARTBEAT.md syncs even when empty (no trim/min-length guard)", () => {
    const payload = buildIdentityPayload({ heartbeatMd: "" });
    expect(payload.heartbeatMd).toBe("");
  });

  test("forwards oversized gated identity fields so the server ratchet can decide", () => {
    const oversized = "x".repeat(MAX_PROFILE_FILE_LENGTH + 1);
    const payload = buildIdentityPayload({
      soulMd: oversized,
      identityMd: oversized,
      toolsMd: oversized,
    });

    expect(payload.soulMd).toBe(oversized);
    expect(payload.identityMd).toBe(oversized);
    expect(payload.toolsMd).toBe(oversized);
  });

  test("logs the agent, field, actual length, and cap when a file is too large", () => {
    const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const huge = "z".repeat(MAX_PROFILE_FILE_LENGTH + 1);
      const payload = buildIdentityPayload({ heartbeatMd: huge }, null, "agent-oversize");
      expect(payload.heartbeatMd).toBeUndefined();
      expect(warnSpy).toHaveBeenCalledWith(
        `[profile-sync] Skipping profile sync for agent agent-oversize, field heartbeatMd: ${MAX_PROFILE_FILE_LENGTH + 1} characters exceeds the ${MAX_PROFILE_FILE_LENGTH}-character cap.`,
      );
    } finally {
      warnSpy.mockRestore();
    }
  });

  test("absent files (undefined) produce no keys", () => {
    expect(buildIdentityPayload({})).toEqual({});
  });
});

describe("collectProfilePayloads (field gate)", () => {
  const reader = (files: Record<string, string>): FileReader => {
    return async (path: string) => files[path];
  };

  test("only the selected field group is collected", async () => {
    const files = reader({
      [SOUL_MD_PATH]: LONG,
      [IDENTITY_MD_PATH]: LONG,
      [TOOLS_MD_PATH]: "tools",
      [CLAUDE_MD_PATH]: "claude md content",
      [SETUP_SCRIPT_PATH]: `${MARKER_START}\nexport X=1\n${MARKER_END}`,
    });

    const setupOnly = await collectProfilePayloads(["setup"], "session_sync", files);
    expect(setupOnly.map((p) => p.label)).toEqual(["setup"]);
    expect(setupOnly[0]?.body).toEqual({ setupScript: "export X=1", changeSource: "session_sync" });

    const claudeOnly = await collectProfilePayloads(["claude"], "session_sync", files);
    expect(claudeOnly.map((p) => p.label)).toEqual(["claude"]);

    const all = await collectProfilePayloads(
      ["identity", "claude", "setup"],
      "session_sync",
      files,
    );
    expect(all.map((p) => p.label).sort()).toEqual([
      "claude",
      "identity.identityMd",
      "identity.soulMd",
      "identity.toolsMd",
      "setup",
    ]);
  });

  test("a missing file yields no payload for that group (no empty POST)", async () => {
    const files = reader({}); // nothing on disk
    const payloads = await collectProfilePayloads(
      ["identity", "claude", "setup"],
      "session_sync",
      files,
    );
    expect(payloads).toEqual([]);
  });

  test("propagates the changeSource into every body", async () => {
    const files = reader({ [TOOLS_MD_PATH]: "tools" });
    const payloads = await collectProfilePayloads(["identity"], "self_edit", files);
    expect(payloads[0]?.body.changeSource).toBe("self_edit");
  });

  test("non-Claude providers sync /workspace/CLAUDE.md, not the personal file", async () => {
    // A codex/pi/opencode session edits the runner-materialized workspace file;
    // the Claude personal file (~/.claude/CLAUDE.md) is absent for them.
    const files = reader({ [WORKSPACE_CLAUDE_MD_PATH]: "workspace claude md edit" });

    const payloads = await collectProfilePayloads(
      ["claude"],
      "session_sync",
      files,
      WORKSPACE_CLAUDE_MD_PATH,
    );
    expect(payloads.map((p) => p.label)).toEqual(["claude"]);
    expect(payloads[0]?.body).toEqual({
      claudeMd: "workspace claude md edit",
      changeSource: "session_sync",
    });
  });

  test("Claude's default path never reads the workspace materialization", async () => {
    // Guard against reverting a real Claude personal-file edit: with the default
    // (personal-file) path, content sitting only at /workspace/CLAUDE.md — the
    // stale boot materialization — must NOT be picked up as a claude payload.
    const files = reader({ [WORKSPACE_CLAUDE_MD_PATH]: "stale workspace materialization" });

    const payloads = await collectProfilePayloads(["claude"], "session_sync", files);
    expect(payloads).toEqual([]);
  });
});

describe("resolveClaudeMdPath (per-batch provider routing)", () => {
  test("an all-Claude batch uses the personal-file path (Stop-hook backstop)", () => {
    expect(resolveClaudeMdPath(["claude"])).toBe(CLAUDE_MD_PATH);
    expect(resolveClaudeMdPath(["claude", "claude"])).toBe(CLAUDE_MD_PATH);
  });

  test("any non-Claude local session routes to the workspace file", () => {
    expect(resolveClaudeMdPath(["codex"])).toBe(WORKSPACE_CLAUDE_MD_PATH);
    expect(resolveClaudeMdPath(["pi"])).toBe(WORKSPACE_CLAUDE_MD_PATH);
    expect(resolveClaudeMdPath(["opencode"])).toBe(WORKSPACE_CLAUDE_MD_PATH);
    // Mixed batch: a non-Claude edit means the workspace file is authoritative.
    expect(resolveClaudeMdPath(["claude", "codex"])).toBe(WORKSPACE_CLAUDE_MD_PATH);
  });
});

describe("postProfileUpdate (non-2xx is surfaced, not swallowed)", () => {
  const opts = {
    agentId: "agent-1",
    apiUrl: "https://api.example.test",
    apiKey: "example-secret-key",
  };
  const payload = {
    label: "setup",
    body: { setupScript: "export X=1", changeSource: "session_sync" },
  };

  test("a successful 2xx response logs no warning", async () => {
    const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
    const fetchImpl = (async () => new Response("{}", { status: 200 })) as typeof fetch;
    try {
      await postProfileUpdate({ ...opts, fetchImpl }, payload);
      expect(warnSpy).not.toHaveBeenCalled();
    } finally {
      warnSpy.mockRestore();
    }
  });

  test("a non-2xx response surfaces a warning but does NOT throw", async () => {
    const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
    const fetchImpl = (async () =>
      new Response("boom", { status: 500, statusText: "Server Error" })) as typeof fetch;
    try {
      // Must resolve (non-fatal), not reject.
      await expect(postProfileUpdate({ ...opts, fetchImpl }, payload)).resolves.toBe(false);
      expect(warnSpy).toHaveBeenCalledTimes(1);
      const msg = String(warnSpy.mock.calls[0]?.[0]);
      expect(msg).toContain("setup sync failed");
      expect(msg).toContain("500");
    } finally {
      warnSpy.mockRestore();
    }
  });

  test("a thrown fetch error surfaces a warning but does NOT throw", async () => {
    const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
    const fetchImpl = (async () => {
      throw new Error("network down");
    }) as typeof fetch;
    try {
      await expect(postProfileUpdate({ ...opts, fetchImpl }, payload)).resolves.toBe(false);
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(String(warnSpy.mock.calls[0]?.[0])).toContain("setup sync errored");
    } finally {
      warnSpy.mockRestore();
    }
  });

  test("sends a PUT to the profile route with auth + agent headers", async () => {
    let capturedUrl = "";
    let capturedInit: RequestInit | undefined;
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      capturedUrl = String(url);
      capturedInit = init;
      return new Response("{}", { status: 200 });
    }) as typeof fetch;

    await postProfileUpdate({ ...opts, fetchImpl }, payload);

    expect(capturedUrl).toBe("https://api.example.test/api/agents/agent-1/profile");
    expect(capturedInit?.method).toBe("PUT");
    const headers = capturedInit?.headers as Record<string, string>;
    expect(headers.Authorization).toBe("Bearer example-secret-key");
    expect(headers["X-Agent-ID"]).toBe("agent-1");
    expect(JSON.parse(String(capturedInit?.body))).toEqual(payload.body);
  });
});

describe("syncProfileFilesToServer (orchestration is non-fatal)", () => {
  test("skips the personal CLAUDE.md, reading nothing, while its lock is held", async () => {
    const dir = await mkdtemp(join(tmpdir(), "claude-md-lock-"));
    const lockPath = join(dir, "CLAUDE.md.lock");
    const release = await holdFileLock(lockPath);
    const sent: string[] = [];
    const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
    const fetchImpl = (async (_url: string, init?: RequestInit) => {
      sent.push(String(init?.body));
      return new Response("{}", { status: 200 });
    }) as typeof fetch;
    try {
      await syncProfileFilesToServer({
        agentId: "agent-1",
        apiUrl: "https://api.example.test",
        apiKey: "example-secret-key",
        changeSource: "session_sync",
        fields: ["claude"],
        claudeMdLock: { path: lockPath, waitMs: 100 },
        fetchImpl,
      });
      expect(sent).toEqual([]);
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("no CLAUDE.md lock (busy)"));
    } finally {
      await release();
      warnSpy.mockRestore();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("resolves without throwing even when every POST fails", async () => {
    const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
    const errSpy = spyOn(console, "error").mockImplementation(() => {});
    const fetchImpl = (async () => new Response("nope", { status: 503 })) as typeof fetch;
    try {
      const result = await syncProfileFilesToServer({
        agentId: "agent-1",
        apiUrl: "https://api.example.test",
        apiKey: "example-secret-key",
        changeSource: "session_sync",
        io: {
          readFile: async (path) => (path === TOOLS_MD_PATH ? "edited tools" : undefined),
          writeFile: async () => {},
        },
        claudeMdLock: { path: join(tmpdir(), `claude-md-${crypto.randomUUID()}.lock`) },
        fetchImpl,
      });
      expect(result.fieldDigests).toEqual({});
      expect(result.errors).toHaveLength(1);
    } finally {
      warnSpy.mockRestore();
      errSpy.mockRestore();
    }
  });

  test("finalProfileSync records one receipt with the outcome of each update", async () => {
    const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
    const receipts: Array<{ headers: Headers; body: Record<string, unknown> }> = [];
    let profileStatus = 503;
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      if (String(url).endsWith("/profile-sync-receipts")) {
        receipts.push({
          headers: new Headers(init?.headers),
          body: JSON.parse(String(init?.body)),
        });
        return new Response("{}", { status: 201 });
      }
      return new Response("{}", { status: profileStatus });
    }) as typeof fetch;
    const run = () =>
      finalProfileSync({
        agentId: "agent-1",
        apiUrl: "https://api.example.test",
        apiKey: "example-secret-key",
        changeSource: "session_sync",
        fields: ["identity"],
        io: {
          readFile: async (path) => (path === TOOLS_MD_PATH ? "edited tools" : undefined),
          writeFile: async () => {},
        },
        fetchImpl,
        taskIds: ["task-1", "task-2"],
        runtimeInstanceId: "runtime-1",
      });
    try {
      await run();
      profileStatus = 200;
      await run();
      expect(receipts.map((r) => r.body.status)).toEqual(["failed", "synced"]);
      expect(receipts[0]!.body).toMatchObject({ taskIds: ["task-1", "task-2"], fieldDigests: {} });
      expect(String(receipts[0]!.body.error)).toContain("sync failed");
      expect(receipts[1]!.body.fieldDigests).toEqual({ toolsMd: contentSha256("edited tools") });
      expect(receipts[1]!.headers.get("X-Runtime-Instance-ID")).toBe("runtime-1");
    } finally {
      warnSpy.mockRestore();
    }
  });
});

// ── Baseline comparison tests ─────────────────────────────────────────────
// These test the fix for Lead's update-profile edits getting clobbered by
// the worker's session-end sync. When a file's content hash matches the
// baseline recorded at session start, it means the agent didn't modify it,
// so session_sync skips it to preserve any DB-side edits made by Lead.

describe("buildIdentityPayload (baseline comparison)", () => {
  const baselines: IdentityBaselines = {
    soulMd: contentSha256(LONG),
    identityMd: contentSha256(LONG),
    toolsMd: contentSha256("original tools"),
    heartbeatMd: contentSha256("original heartbeat"),
  };

  test("skips files whose hash matches the baseline (unchanged during session)", () => {
    const payload = buildIdentityPayload(
      {
        soulMd: LONG,
        identityMd: LONG,
        toolsMd: "original tools",
        heartbeatMd: "original heartbeat",
      },
      baselines,
    );
    expect(payload).toEqual({});
  });

  test("includes files whose content differs from the baseline (modified during session)", () => {
    const modifiedSoul = `${LONG} — agent added this`;
    const payload = buildIdentityPayload(
      {
        soulMd: modifiedSoul,
        identityMd: LONG, // unchanged
        toolsMd: "modified tools",
        heartbeatMd: "original heartbeat", // unchanged
      },
      baselines,
    );
    expect(payload.soulMd).toBe(modifiedSoul);
    expect(payload.identityMd).toBeUndefined();
    expect(payload.toolsMd).toBe("modified tools");
    expect(payload.heartbeatMd).toBeUndefined();
  });

  test("without baselines (null), all files sync as before (backwards compat)", () => {
    const payload = buildIdentityPayload(
      { soulMd: LONG, identityMd: LONG, toolsMd: "tools" },
      null,
    );
    expect(payload.soulMd).toBe(LONG);
    expect(payload.identityMd).toBe(LONG);
    expect(payload.toolsMd).toBe("tools");
  });

  test("without baselines (undefined), all files sync as before (backwards compat)", () => {
    const payload = buildIdentityPayload({ soulMd: LONG, identityMd: LONG }, undefined);
    expect(payload.soulMd).toBe(LONG);
    expect(payload.identityMd).toBe(LONG);
  });

  test("a field missing from baselines is still synced (partial baseline)", () => {
    const partial: IdentityBaselines = { soulMd: contentSha256(LONG) };
    const payload = buildIdentityPayload({ soulMd: LONG, identityMd: LONG }, partial);
    expect(payload.soulMd).toBeUndefined(); // matches baseline → skipped
    expect(payload.identityMd).toBe(LONG); // no baseline → synced
  });
});

describe("collectProfilePayloads (baseline integration)", () => {
  const reader = (files: Record<string, string>): FileReader => {
    return async (path: string) => files[path];
  };

  test("session_sync skips unchanged identity files when baselines exist", async () => {
    const identityContent = LONG;
    const toolsContent = "original tools";
    const modifiedToolsContent = "modified tools";

    const baselines: IdentityBaselines = {
      soulMd: contentSha256(identityContent),
      identityMd: contentSha256(identityContent),
      toolsMd: contentSha256(toolsContent),
    };

    const files = reader({
      [SOUL_MD_PATH]: identityContent,
      [IDENTITY_MD_PATH]: identityContent,
      [TOOLS_MD_PATH]: modifiedToolsContent,
      [IDENTITY_BASELINES_PATH]: JSON.stringify(baselines),
    });

    const payloads = await collectProfilePayloads(["identity"], "session_sync", files);
    expect(payloads).toHaveLength(1);
    expect(payloads[0]?.body.toolsMd).toBe(modifiedToolsContent);
    expect(payloads[0]?.body.soulMd).toBeUndefined();
    expect(payloads[0]?.body.identityMd).toBeUndefined();
  });

  test("self_edit skips the identity files the agent did not edit", async () => {
    // An edit to one file triggers a sync of all of them; the untouched ones
    // still hold the boot-time copy, which may predate a DB-side edit.
    const files = reader({
      [SOUL_MD_PATH]: LONG,
      [IDENTITY_MD_PATH]: LONG,
      [TOOLS_MD_PATH]: "edited tools",
      [IDENTITY_BASELINES_PATH]: JSON.stringify({
        soulMd: contentSha256(LONG),
        identityMd: contentSha256(LONG),
        toolsMd: contentSha256("tools"),
      }),
    });

    const payloads = await collectProfilePayloads(["identity"], "self_edit", files);
    expect(payloads.map((payload) => payload.body)).toEqual([
      {
        toolsMd: "edited tools",
        changeSource: "self_edit",
        expectedHashes: { toolsMd: contentSha256("tools") },
      },
    ]);
  });

  test("session_sync skips unchanged CLAUDE.md when baseline matches", async () => {
    const claudeContent = "original claude md";
    const baselines: IdentityBaselines = { claudeMd: contentSha256(claudeContent) };

    const files = reader({
      [CLAUDE_MD_PATH]: claudeContent,
      [IDENTITY_BASELINES_PATH]: JSON.stringify(baselines),
    });

    const payloads = await collectProfilePayloads(["claude"], "session_sync", files);
    expect(payloads).toEqual([]);
  });

  test("session_sync syncs modified CLAUDE.md even when baselines exist", async () => {
    const baselines: IdentityBaselines = { claudeMd: contentSha256("original") };

    const files = reader({
      [CLAUDE_MD_PATH]: "modified claude md",
      [IDENTITY_BASELINES_PATH]: JSON.stringify(baselines),
    });

    const payloads = await collectProfilePayloads(["claude"], "session_sync", files);
    expect(payloads).toHaveLength(1);
    expect(payloads[0]?.body.claudeMd).toBe("modified claude md");
    // The personal file is hook-owned and can hold any session's copy: the
    // runner's backstop sends its boot baseline as the compare-and-set token.
    expect(payloads[0]?.body.expectedHashes).toEqual({ claudeMd: contentSha256("original") });
  });

  test("the runner backstop skips content the Claude hook itself wrote", async () => {
    // After a Stop the hook has restored the `.bak`: the file holds a copy a
    // hook wrote (this session's or a sibling's), not an edit.
    const files = reader({
      [CLAUDE_MD_PATH]: "restored by a hook",
      [IDENTITY_BASELINES_PATH]: JSON.stringify({ claudeMd: contentSha256("boot") }),
      [CLAUDE_MD_LINEAGE_PATH]: JSON.stringify({
        written: contentSha256("restored by a hook"),
        base: contentSha256("restored by a hook"),
      }),
    });

    expect(await collectProfilePayloads(["claude"], "session_sync", files)).toEqual([]);
  });

  test("the runner backstop does not push when the lineage record is unreadable", async () => {
    const files = reader({
      [CLAUDE_MD_PATH]: "edited",
      [IDENTITY_BASELINES_PATH]: JSON.stringify({ claudeMd: contentSha256("boot") }),
      [CLAUDE_MD_LINEAGE_PATH]: "{not json",
    });

    expect(await collectProfilePayloads(["claude"], "session_sync", files)).toEqual([]);
  });

  test("the runner backstop does not push when the record holds a non-sha256 value", async () => {
    const files = reader({
      [CLAUDE_MD_PATH]: "hook materialization",
      [IDENTITY_BASELINES_PATH]: JSON.stringify({ claudeMd: contentSha256("boot") }),
      [CLAUDE_MD_LINEAGE_PATH]: JSON.stringify({ written: "not-a-sha256", base: null }),
    });

    expect(await collectProfilePayloads(["claude"], "session_sync", files)).toEqual([]);
  });

  test("the runner backstop does not push while a hook write is pending", async () => {
    // A hook write whose lineage never landed leaves the record marked pending:
    // whatever is on disk then counts as hook-written, for the backstop too.
    const files = reader({
      [CLAUDE_MD_PATH]: "edited",
      [IDENTITY_BASELINES_PATH]: JSON.stringify({ claudeMd: contentSha256("boot") }),
      [CLAUDE_MD_LINEAGE_PATH]: claudeMdPendingRecord(contentSha256("materialized")),
    });

    expect(await collectProfilePayloads(["claude"], "session_sync", files)).toEqual([]);
  });

  test("the runner backstop sends an edit against the base the hook recorded", async () => {
    const files = reader({
      [CLAUDE_MD_PATH]: "edited",
      [IDENTITY_BASELINES_PATH]: JSON.stringify({ claudeMd: contentSha256("boot") }),
      [CLAUDE_MD_LINEAGE_PATH]: JSON.stringify({
        written: contentSha256("materialized"),
        base: contentSha256("materialized"),
      }),
    });

    const payloads = await collectProfilePayloads(["claude"], "session_sync", files);
    expect(payloads.map((p) => p.body)).toEqual([
      {
        claudeMd: "edited",
        changeSource: "session_sync",
        expectedHashes: { claudeMd: contentSha256("materialized") },
      },
    ]);
  });

  test("session_sync of the workspace CLAUDE.md stays unconditional", async () => {
    // Non-Claude harnesses edit /workspace/CLAUDE.md directly and nothing
    // rematerializes it mid-life, so the boot baseline is not a valid base.
    const baselines: IdentityBaselines = { claudeMd: contentSha256("original") };
    const files = reader({
      [WORKSPACE_CLAUDE_MD_PATH]: "modified workspace md",
      [IDENTITY_BASELINES_PATH]: JSON.stringify(baselines),
    });

    const payloads = await collectProfilePayloads(
      ["claude"],
      "session_sync",
      files,
      WORKSPACE_CLAUDE_MD_PATH,
    );
    expect(payloads.map((p) => p.body)).toEqual([
      { claudeMd: "modified workspace md", changeSource: "session_sync" },
    ]);
  });

  test("session_sync proceeds normally when baselines file is missing", async () => {
    const files = reader({
      [TOOLS_MD_PATH]: "tools content",
      // No IDENTITY_BASELINES_PATH → baselines will be null → no skipping
    });

    const payloads = await collectProfilePayloads(["identity"], "session_sync", files);
    expect(payloads).toHaveLength(1);
    expect(payloads[0]?.body.toolsMd).toBe("tools content");
  });

  test("all identity files unchanged → no identity payload at all", async () => {
    const baselines: IdentityBaselines = {
      soulMd: contentSha256(LONG),
      identityMd: contentSha256(LONG),
      toolsMd: contentSha256("tools"),
      heartbeatMd: contentSha256("heartbeat"),
    };

    const files = reader({
      [SOUL_MD_PATH]: LONG,
      [IDENTITY_MD_PATH]: LONG,
      [TOOLS_MD_PATH]: "tools",
      "/workspace/HEARTBEAT.md": "heartbeat",
      [IDENTITY_BASELINES_PATH]: JSON.stringify(baselines),
    });

    const payloads = await collectProfilePayloads(
      ["identity", "claude", "setup"],
      "session_sync",
      files,
    );
    // No identity payload (all skipped), no claude or setup (files missing)
    expect(payloads).toEqual([]);
  });
});

describe("buildIndependentIdentityPayloads", () => {
  test("splits fields so one rejected write cannot discard valid siblings", () => {
    expect(
      buildIndependentIdentityPayloads(
        { soulMd: "rejected growth", toolsMd: "valid edit", heartbeatMd: "ungated edit" },
        "session_sync",
      ),
    ).toEqual([
      {
        label: "identity.soulMd",
        body: { soulMd: "rejected growth", changeSource: "session_sync" },
      },
      {
        label: "identity.toolsMd",
        body: { toolsMd: "valid edit", changeSource: "session_sync" },
      },
      {
        label: "identity.heartbeatMd",
        body: { heartbeatMd: "ungated edit", changeSource: "session_sync" },
      },
    ]);
  });
});
