import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CHILD_PROCESS_TEST_BUDGET_MS, expectChildOk, runChild } from "./test-proc";

// Must match src/tests/fixtures/runner-legacy-resume-prompt.ts.
const REQUESTER_SENTINEL = "RESUME_REQUESTER_SENTINEL_7f3a";
const MISSING_DIR = "/nonexistent/legacy-resume-dir-7f3a";

describe("runner legacy paused-task resume prompt", () => {
  test.each(["pi", "opencode"] as const)(
    "%s resumed session preserves requester context and advertises its native-selector support",
    async (provider) => {
      const directory = mkdtempSync(join(tmpdir(), "runner-legacy-resume-"));
      try {
        expectChildOk(
          await runChild(
            [
              process.execPath,
              join(import.meta.dir, "fixtures/runner-legacy-resume-prompt.ts"),
              directory,
            ],
            {
              cwd: directory,
              env: {
                PATH: process.env.PATH,
                HOME: directory,
                SWARM_WORKSPACE_DIR: directory,
                AGENT_ID: "11111111-1111-4111-8111-111111111111",
                API_KEY: "example-fixture-key",
                MCP_BASE_URL: "http://runner.invalid",
                HARNESS_PROVIDER: provider,
                CRED_CHECK_DISABLE: "1",
                DATABASE_PATH: ":memory:",
                ANONYMIZED_TELEMETRY: "false",
                STEERING_ENABLED: "false",
              },
            },
          ),
          "Runner legacy resume fixture",
        );
        const result = JSON.parse(readFileSync(join(directory, "result.json"), "utf8")) as {
          taskId: string;
          prompt: string;
          systemPrompt: string;
          opencodeAgent?: string;
          requestHeaders: Record<string, string | null>;
        };

        expect(result.taskId).toBe("44444444-4444-4444-8444-444444444444");
        expect(result.prompt).toContain(REQUESTER_SENTINEL);
        expect(result.prompt).toContain("Fixture Requester");
        // The same text the fresh task path sends (missingTaskDirWarning).
        if (provider === "pi") {
          expect(result.prompt).toContain(
            `Note: The task requested working directory "${MISSING_DIR}" but it does not exist. Falling back to default directory.`,
          );
        }
        expect(result.opencodeAgent).toBe(provider === "opencode" ? "team/reviewer" : undefined);
        expect(result.requestHeaders).toEqual({
          "/api/paused-tasks": provider === "opencode" ? "1" : null,
          "/api/tasks/44444444-4444-4444-8444-444444444444/resume":
            provider === "opencode" ? "1" : null,
        });
        // Per-task context stays out of the cacheable system prompt.
        expect(result.systemPrompt).not.toContain(REQUESTER_SENTINEL);
        expect(result.systemPrompt).not.toContain(MISSING_DIR);
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    },
    CHILD_PROCESS_TEST_BUDGET_MS,
  );

  test.each(["late-session", "unconfirmed-session", "prep-failure"])(
    "native paused restart refuses unknown ownership and retains cleanup retries (%s)",
    async (scenario) => {
      const directory = mkdtempSync(join(tmpdir(), "native-resume-late-session-"));
      try {
        const result = await runChild(
          [
            process.execPath,
            join(import.meta.dir, "fixtures/runner-legacy-resume-prompt.ts"),
            directory,
            scenario,
          ],
          {
            cwd: directory,
            env: {
              PATH: process.env.PATH,
              HOME: directory,
              SWARM_WORKSPACE_DIR: directory,
              AGENT_ID: "11111111-1111-4111-8111-111111111111",
              API_KEY: "example-fixture-key",
              MCP_BASE_URL: "http://runner.invalid",
              HARNESS_PROVIDER: "opencode",
              CRED_CHECK_DISABLE: "1",
              DATABASE_PATH: ":memory:",
              ANONYMIZED_TELEMETRY: "false",
              STEERING_ENABLED: "false",
              AGENT_SWARM_TEST_MODE: "true",
            },
          },
        );
        // Both refused and unconfirmed ownership reach polling without spawning.
        if (scenario !== "prep-failure")
          expect(result.stdout).toContain("active session was not confirmed");
        expectChildOk(result, "paused restart ownership fixture");
        const ownership = JSON.parse(readFileSync(join(directory, "result.json"), "utf8"));
        expect(ownership.sessionsCreated).toBe(0);
        if (scenario === "prep-failure") {
          expect(ownership.lifecycle).toEqual(["registered", "failed", "removed"]);
          expect(ownership.failure.status).toBe("failed");
          expect(ownership.failure.failureReason).toContain("SYNTHETIC_RESUME_PREP_WRITE_FAILURE");
          expect(ownership.cleanupRunner).toBe(ownership.registeredRunner);
          expect(ownership.cleanupRunner).toBeTruthy();
        }
        if (scenario === "unconfirmed-session") {
          expect(ownership.cleanupRetried).toBe(true);
          expect(ownership.lifecycle).toEqual([
            "registration-unavailable",
            "readback-unavailable",
            "registration-unavailable",
            "readback-unavailable",
            "registration-unavailable",
            "readback-unavailable",
            "readback-unavailable",
            "polled",
            "readback-owned",
            "deleted",
            "polled",
          ]);
          // The runner consumed the successful DELETE response before exiting.
          expect(result.stdout).toContain("Released the unconfirmed session row");
        }
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    },
    CHILD_PROCESS_TEST_BUDGET_MS,
  );

  test.each([
    { branch: "in-progress-feature", mode: "queued", worktree: false },
    { branch: "main", mode: "queued", worktree: false },
    { branch: "leftover-feature", mode: "fresh", worktree: false },
    { branch: "linked-feature", mode: "queued", worktree: true },
    { branch: "linked-feature", mode: "paused", worktree: true },
    { branch: "linked-feature", mode: "fresh", worktree: true },
  ])(
    "$mode dispatch on $branch uses the intended Git and prompt preparation",
    async ({ branch, mode, worktree }) => {
      const directory = mkdtempSync(join(tmpdir(), "runner-queued-resume-"));
      // Real local Git, no hosted repository or inference.
      const env = { ...process.env };
      for (const key of Object.keys(env)) {
        if (key.startsWith("GIT_") && key !== "GIT_CONFIG_NOSYSTEM") delete env[key];
      }
      const git = async (...args: string[]) =>
        expectChildOk(
          await runChild(["git", ...args], { cwd: directory, env }),
          "fixture git",
        ).stdout.trim();
      const clone = join(directory, "clone");
      const checkout = worktree ? join(directory, "linked") : clone;
      try {
        await git("init", "--bare", "remote.git");
        await git("init", "-b", "main", "clone");
        await git("-C", clone, "config", "user.email", "fixture@example.com");
        await git("-C", clone, "config", "user.name", "Fixture");
        writeFileSync(join(clone, "base.txt"), "base\n");
        await git("-C", clone, "add", ".");
        await git("-C", clone, "commit", "-m", "base");
        await git("-C", clone, "remote", "add", "origin", join(directory, "remote.git"));
        await git("-C", clone, "push", "-u", "origin", "main");
        const baseHead = await git("-C", clone, "rev-parse", "HEAD");
        if (worktree) {
          await git("-C", clone, "worktree", "add", "-b", branch, checkout);
          expect(readFileSync(join(checkout, ".git"), "utf8")).toStartWith("gitdir:");
        } else if (branch !== "main") {
          await git("-C", clone, "checkout", "-b", branch);
        }
        writeFileSync(join(checkout, "checkpoint.txt"), "unpushed checkpoint\n");
        await git("-C", checkout, "add", ".");
        await git("-C", checkout, "commit", "-m", "unpushed checkpoint");
        const checkpoint = await git("-C", checkout, "rev-parse", "HEAD");
        expectChildOk(
          await runChild(
            [
              process.execPath,
              join(import.meta.dir, "fixtures/runner-legacy-resume-prompt.ts"),
              directory,
              mode,
              worktree ? "linked" : "clone",
            ],
            {
              cwd: directory,
              env: {
                PATH: process.env.PATH,
                HOME: directory,
                SWARM_WORKSPACE_DIR: directory,
                AGENT_ID: "11111111-1111-4111-8111-111111111111",
                API_KEY: "example-fixture-key",
                MCP_BASE_URL: "http://runner.invalid",
                HARNESS_PROVIDER: "opencode",
                CRED_CHECK_DISABLE: "1",
                DATABASE_PATH: ":memory:",
                ANONYMIZED_TELEMETRY: "false",
                STEERING_ENABLED: "false",
              },
            },
          ),
          "Runner queued resume fixture",
        );
        const result = JSON.parse(readFileSync(join(directory, "result.json"), "utf8"));
        expect(result.sessionsCreated).toBe(1);
        expect(result.opencodeAgent).toBe("team/reviewer");
        expect(result.cwd).toBe(checkout);
        expect(result.prompt).toContain(REQUESTER_SENTINEL);
        // Check prompt and Git outcomes independently across the two regressions.
        if (mode === "queued" && branch === "main") {
          expect(result.prompt).toContain("SAVED_PROGRESS_SENTINEL_7f3a");
        }
        const preservesCheckout = mode !== "fresh" || worktree;
        expect(await git("-C", checkout, "branch", "--show-current")).toBe(
          preservesCheckout ? branch : "main",
        );
        expect(await git("-C", checkout, "rev-parse", "HEAD")).toBe(
          preservesCheckout ? checkpoint : baseHead,
        );
        if (preservesCheckout) {
          expect(readFileSync(join(checkout, "checkpoint.txt"), "utf8")).toBe(
            "unpushed checkpoint\n",
          );
        }
        if (mode !== "fresh") {
          expect(result.prompt).toContain("SAVED_PROGRESS_SENTINEL_7f3a");
        } else {
          expect(result.prompt).not.toContain("SAVED_PROGRESS_SENTINEL_7f3a");
        }
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    },
    CHILD_PROCESS_TEST_BUDGET_MS,
  );

  test.each(
    ["dispatch", "paused"].flatMap((path) =>
      ["native", "partial", "parent", "ordinary", "explicit"].map((selection) => ({
        path,
        selection,
      })),
    ),
  )(
    "$path with unavailable repo ($selection) never falls back for native discovery",
    async ({ path, selection }) => {
      const directory = mkdtempSync(join(tmpdir(), "runner-native-missing-repo-"));
      try {
        // A failed clone may leave a directory behind, but no usable checkout.
        if (selection === "partial" || selection === "parent") {
          mkdirSync(join(directory, "clone"));
          if (selection === "parent") {
            expectChildOk(await runChild(["git", "init", directory]), "parent checkout fixture");
          }
        }
        expectChildOk(
          await runChild(
            [
              process.execPath,
              join(import.meta.dir, "fixtures/runner-legacy-resume-prompt.ts"),
              directory,
              "missing-repo",
              path,
              selection,
            ],
            {
              cwd: directory,
              env: {
                PATH: process.env.PATH,
                HOME: directory,
                SWARM_WORKSPACE_DIR: directory,
                AGENT_ID: "11111111-1111-4111-8111-111111111111",
                API_KEY: "example-fixture-key",
                MCP_BASE_URL: "http://runner.invalid",
                HARNESS_PROVIDER: "opencode",
                CRED_CHECK_DISABLE: "1",
                DATABASE_PATH: ":memory:",
                ANONYMIZED_TELEMETRY: "false",
                STEERING_ENABLED: "false",
              },
            },
          ),
          `Runner unavailable repository (${path}/${selection})`,
        );
        const result = JSON.parse(readFileSync(join(directory, "result.json"), "utf8"));
        if (selection === "native" || selection === "partial" || selection === "parent") {
          expect(result.sessionsCreated).toBe(0);
          expect(result.lifecycle).toEqual(["registered", "failed", "removed"]);
          expect(result.failure.status).toBe("failed");
          expect(result.failure.failureReason).toContain("refusing fallback discovery");
        } else {
          expect(result.sessionsCreated).toBe(1);
          expect(result.opencodeAgent).toBe(selection === "explicit" ? "team/reviewer" : undefined);
          expect(realpathSync(result.cwd)).toBe(realpathSync(directory));
        }
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    },
    CHILD_PROCESS_TEST_BUDGET_MS,
  );
});
