import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { contentSha256 } from "../commands/profile-sync";
import { CHILD_PROCESS_TEST_BUDGET_MS, expectChildOk, runChild } from "./test-proc";

interface FixtureResult {
  captures: string[];
  harnesses: string[];
  taskPrompts: string[];
  instructionFiles: { claudeMd: string; toolsMd: string }[];
  readPaths: { claudeMdPath: string; toolsMdPath: string }[];
  profileReads: number;
  claims: number;
  firstCompleted: boolean;
  editDuringRefresh: boolean;
  tools: string;
  baselineAtFirstSpawn: string;
  baselineAtSecondSpawn: string;
  workspaceClaudeMdAtFirstSpawn: string;
  workspaceClaudeMd: string;
  firstFilesAfterRefresh?: FixtureResult["instructionFiles"][number];
  firstCleanedUp: boolean;
  finishStatus?: string;
  resumeSessionRemoved: boolean;
  resumeSessionAborted: boolean;
  snapshotDirs: string[];
  profile: FixtureResult["instructionFiles"][number];
  profileWrites: unknown[];
  mirrorBackups: Record<string, string>;
}

const notesA = `Notes before boot refresh\n${"a".repeat(22_000)}\nEnd of CLAUDE A`;
const notesB = `Notes changed after task A\n${"b".repeat(22_000)}\nEnd of CLAUDE B`;

async function runFixture(scenario: string): Promise<FixtureResult> {
  const directory = mkdtempSync(join(tmpdir(), "runner-identity-"));
  try {
    expectChildOk(
      await runChild(
        [
          process.execPath,
          join(import.meta.dir, "fixtures/runner-identity-refresh.ts"),
          scenario,
          directory,
        ],
        {
          cwd: directory,
          env: {
            PATH: process.env.PATH,
            HOME: directory,
            TMPDIR: directory,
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
      `Runner identity fixture (${scenario})`,
    );
    return JSON.parse(readFileSync(join(directory, "result.json"), "utf8"));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

describe("runner per-task identity refresh", () => {
  test.each(["repo-native", "resume-repo-native", "repo-legacy", "repo-managed"])(
    "%s preserves repository context and applies the worker's instruction policy",
    async (scenario) => {
      const result = await runFixture(scenario);
      expect(result.taskPrompts[0]).toContain("## Repository");
      expect(result.taskPrompts[0]).toContain("Fixture check");
      if (scenario === "repo-legacy" || scenario === "repo-managed") {
        expect(result.taskPrompts[0]).toContain("REPOSITORY_PROMPT_CANARY");
      } else {
        expect(result.taskPrompts[0]).not.toContain("REPOSITORY_PROMPT_CANARY");
        expect(result.taskPrompts[0]).not.toContain("Its `CLAUDE.md` applies");
      }
      expect(result.instructionFiles[0]?.claudeMd).toContain("Notes");
    },
    CHILD_PROCESS_TEST_BUDGET_MS,
  );

  test(
    "a paused OpenCode task resumes with the profile read after boot and two private copies",
    async () => {
      const result = await runFixture("resume-success");
      expect(result.taskPrompts[0]).toContain("Resume identity fixture");
      expect(result.captures[0]?.includes("Notes changed after task A")).toBe(true);
      expect(result.instructionFiles[0]).toEqual({
        claudeMd: notesB,
        toolsMd: "Tools changed after task A",
      });
      expect(result.workspaceClaudeMdAtFirstSpawn).toBe(notesA);
      expect(result.firstCleanedUp).toBe(true);
    },
    CHILD_PROCESS_TEST_BUDGET_MS,
  );

  for (const scenario of ["resume-start-failure", "resume-wait-failure"]) {
    test(
      `${scenario}: failed resume removes the snapshot and finishes the task`,
      async () => {
        const result = await runFixture(scenario);
        expect(result.instructionFiles[0]).toEqual({
          claudeMd: notesB,
          toolsMd: "Tools changed after task A",
        });
        expect(result.finishStatus).toBe("failed");
        expect(result.resumeSessionRemoved).toBe(true);
        expect(result.resumeSessionAborted).toBe(scenario === "resume-wait-failure");
        expect(result.snapshotDirs).toEqual([]);
      },
      CHILD_PROCESS_TEST_BUDGET_MS,
    );
  }
  test.each(["sequential", "boot-profile-outage"])(
    "%s: sequential tasks keep persisted instructions until a profile is loaded",
    async (scenario) => {
      const result = await runFixture(scenario);
      expect(result.firstCompleted).toBe(true);
      expect(result.claims).toBe(2);
      expect(result.profileReads).toBe(3);
      if (scenario === "sequential") {
        expect(result.captures[0]).toContain("Soul before boot refresh");
      }
      expect(result.captures[1]).toContain("Soul changed after task A");
      expect(result.captures[1]).toContain("Identity changed after task A");
      expect(result.captures[0]).toContain("Notes before boot refresh");
      expect(result.captures[1]).not.toContain("Notes before boot refresh");
      expect(result.workspaceClaudeMdAtFirstSpawn).toStartWith("Notes before boot refresh");
      expect(result.captures[1]).toContain("Additional fixture instructions");
      expect(result.captures[1]).toContain("Notes changed after task A");
      expect(result.instructionFiles[1]).toEqual({
        claudeMd: notesB,
        toolsMd: "Tools changed after task A",
      });
      expect(result.instructionFiles[0]).toEqual({
        claudeMd: notesA,
        toolsMd: "Tools before boot refresh",
      });
      expect(result.readPaths[0]).not.toEqual(result.readPaths[1]);
      expect(result.firstCleanedUp).toBe(true);
    },
    CHILD_PROCESS_TEST_BUDGET_MS,
  );

  test(
    "concurrent task refresh preserves task A local edit and identity baselines",
    async () => {
      const result = await runFixture("concurrent");
      expect(result.firstCompleted).toBe(true);
      expect(result.editDuringRefresh).toBe(true);
      expect(result.claims).toBe(2);
      expect(result.captures[0]).toContain("Soul before boot refresh");
      expect(result.captures[1]).toContain("Soul changed after task A");
      expect(result.tools).toBe("Task A local edit");
      expect(result.workspaceClaudeMd).toBe("Task A workspace notes edit");
      expect(result.baselineAtSecondSpawn).toBe(result.baselineAtFirstSpawn);
      expect(result.firstFilesAfterRefresh).toEqual({
        claudeMd: notesA,
        toolsMd: "Tools before boot refresh\nTask A session edit",
      });
      expect(result.instructionFiles[1]).toEqual({
        claudeMd: notesB,
        toolsMd: "Tools changed after task A",
      });
      expect(result.profile.claudeMd).toBe(notesB);
      expect(result.profile.toolsMd).toBe("Tools changed after task A");
      expect(result.profileWrites).toEqual([]);
    },
    CHILD_PROCESS_TEST_BUDGET_MS,
  );

  test(
    "null post-claim profile still spawns the next task with cached identity",
    async () => {
      const result = await runFixture("null");
      expect(result.claims).toBe(2);
      expect(result.captures[1]).toContain("Soul before boot refresh");
      expect(result.instructionFiles[1]).toEqual(result.instructionFiles[0]);
    },
    CHILD_PROCESS_TEST_BUDGET_MS,
  );

  test(
    "hanging post-claim profile still spawns the next task with cached identity",
    async () => {
      const result = await runFixture("timeout");
      expect(result.claims).toBe(3);
      expect(result.captures[2]).toContain("Soul changed after task A");
      expect(result.captures[2]).toContain("Notes changed after task A");
      expect(result.instructionFiles[2]).toEqual({
        claudeMd: notesB,
        toolsMd: "Tools changed after task A",
      });
    },
    CHILD_PROCESS_TEST_BUDGET_MS,
  );

  test(
    "explicitly cleared instructions stay empty in the new session",
    async () => {
      const result = await runFixture("empty");
      expect(result.profileReads).toBe(3);
      expect(result.captures[1]).toContain("Soul changed after task A");
      expect(result.captures[1]).not.toContain("Notes before boot refresh");
      expect(result.instructionFiles[1]).toEqual({ claudeMd: "", toolsMd: "" });
      expect(result.taskPrompts[1]).not.toContain("/TOOLS.md");
      expect(result.workspaceClaudeMd).toBe(notesA);
    },
    CHILD_PROCESS_TEST_BUDGET_MS,
  );

  test.each(["empty-at-boot", "empty-boot-codex"])(
    "%s: cleared boot mirrors cannot overwrite a server edit after a harness switch",
    async (scenario) => {
      const result = await runFixture(scenario);
      expect(result.profileWrites).toEqual([]);
      expect(result.workspaceClaudeMd).toBe("");
      expect(result.tools).toBe("");
      expect(JSON.parse(result.baselineAtFirstSpawn)).toMatchObject({
        claudeMd: contentSha256(""),
        toolsMd: contentSha256(""),
      });
      expect(result.mirrorBackups).toEqual({
        "CLAUDE.md": notesA,
        "TOOLS.md": "Tools before boot refresh",
      });
      if (scenario === "empty-boot-codex") {
        expect(result.harnesses).toEqual(["codex"]);
        expect(result.firstCompleted).toBe(true);
        expect(result.profile.claudeMd).toBe(notesB);
        expect(result.profile.toolsMd).toBe("Tools changed after task A");
      } else {
        expect(result.captures[0]).not.toContain("Notes before boot refresh");
        expect(result.instructionFiles[0]).toEqual({ claudeMd: "", toolsMd: "" });
      }
    },
    CHILD_PROCESS_TEST_BUDGET_MS,
  );

  test(
    "a partial instruction write fails the task without spawning a session",
    async () => {
      const result = await runFixture("write-failure");
      expect(result.claims).toBe(2);
      expect(result.captures).toHaveLength(1);
      expect(result.finishStatus).toBe("failed");
      expect(result.snapshotDirs).toEqual([]);
    },
    CHILD_PROCESS_TEST_BUDGET_MS,
  );
});
