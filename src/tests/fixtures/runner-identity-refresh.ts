/** Runs the real runner loop in a child process so module mocks cannot leak. */
import { mock } from "bun:test";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import * as fs from "node:fs/promises";
import { join } from "node:path";
import type { ProviderSessionConfig } from "../../providers/types";

const scenario = process.argv[2];
const directory = process.argv[3]!;
const concurrent = scenario === "concurrent";
const harnessSwap = scenario === "empty-boot-codex";
const emptyAtBoot = scenario === "empty-at-boot" || harnessSwap;
const resumed = scenario.startsWith("resume-");
const resumeFailure = scenario === "resume-start-failure" || scenario === "resume-wait-failure";
const withRepo = scenario.includes("repo-");
const repo = join(directory, "fixture-repo");
const repoTask = withRepo
  ? {
      vcsRepo: "fixtures/prompt-test",
      ...(scenario === "repo-managed" ? {} : { metadata: { nativeAgent: "reviewer" } }),
    }
  : {};
const toolsPath = join(directory, "TOOLS.md");
const claudePath = join(directory, "CLAUDE.md");
const baselinesPath = join(directory, "identity-baselines.json");
const taskIds = [
  "22222222-2222-4222-8222-222222222222",
  "33333333-3333-4333-8333-333333333333",
  "44444444-4444-4444-8444-444444444444",
];
const taskCount = scenario === "timeout" ? 3 : emptyAtBoot ? 1 : 2;
const captures: string[] = [];
const harnesses: string[] = [];
const taskPrompts: string[] = [];
const instructionFiles: { claudeMd: string; toolsMd: string }[] = [];
const readPaths: { claudeMdPath: string; toolsMdPath: string }[] = [];
let profileReads = 0;
let claims = 0;
let firstCompleted = false;
let editDuringRefresh = false;
let baselineAtFirstSpawn = "";
let workspaceClaudeMdAtFirstSpawn = "";
let firstFilesAfterRefresh: (typeof instructionFiles)[number] | undefined;
let finishStatus: string | undefined;
let resumeSessionRemoved = false;
let resumeSessionAborted = false;
let releaseFirst!: () => void;
const finishFirst = new Promise<void>((resolve) => {
  releaseFirst = resolve;
});
const firstStarted = Promise.withResolvers<void>();
const bootProfile = {
  name: "Fixture agent",
  description: "Runner integration fixture",
  soulMd: "Soul before boot refresh",
  identityMd: "Identity before boot refresh",
  toolsMd: "Tools before boot refresh",
  claudeMd: `Notes before boot refresh\n${"a".repeat(22_000)}\nEnd of CLAUDE A`,
  heartbeatMd: "Heartbeat before boot refresh",
};
const changedProfile = {
  ...bootProfile,
  soulMd: "Soul changed after task A",
  identityMd: "Identity changed after task A",
  claudeMd: `Notes changed after task A\n${"b".repeat(22_000)}\nEnd of CLAUDE B`,
  toolsMd: "Tools changed after task A",
  heartbeatMd: "",
};
let profile = emptyAtBoot ? { ...bootProfile, claudeMd: "", toolsMd: "" } : bootProfile;
const profileWrites: unknown[] = [];
if (emptyAtBoot || scenario === "boot-profile-outage") {
  writeFileSync(claudePath, bootProfile.claudeMd);
  writeFileSync(toolsPath, bootProfile.toolsMd);
}
if (withRepo) {
  const origin = join(directory, "origin");
  await Bun.$`git init --quiet --initial-branch=main ${origin}`;
  writeFileSync(join(origin, "CLAUDE.md"), "REPOSITORY_PROMPT_CANARY\n");
  await Bun.$`git -C ${origin} add CLAUDE.md`;
  await Bun.$`git -C ${origin} -c user.name=Fixture -c user.email=fixture@example.invalid commit --quiet -m fixture`;
  await Bun.$`git clone --quiet -- ${origin} ${repo}`;
  if (scenario !== "repo-legacy") {
    process.env.OPENCODE_NATIVE_CONFIG_DIR = join(directory, "native");
  }
}

function readInstructions({ claudeMdPath, toolsMdPath }: (typeof readPaths)[number]) {
  return {
    claudeMd: readFileSync(claudeMdPath, "utf8"),
    toolsMd: readFileSync(toolsMdPath, "utf8"),
  };
}

let firstCleanedUp = false;
function finishFixture() {
  writeFileSync(
    join(directory, "result.json"),
    JSON.stringify({
      captures,
      harnesses,
      taskPrompts,
      instructionFiles,
      readPaths,
      profileReads,
      claims,
      firstCompleted,
      editDuringRefresh,
      tools: readFileSync(toolsPath, "utf8"),
      workspaceClaudeMd: readFileSync(claudePath, "utf8"),
      baselineAtFirstSpawn,
      workspaceClaudeMdAtFirstSpawn,
      baselineAtSecondSpawn: readFileSync(baselinesPath, "utf8"),
      firstFilesAfterRefresh,
      finishStatus,
      resumeSessionRemoved,
      resumeSessionAborted,
      firstCleanedUp,
      profile,
      profileWrites,
      mirrorBackups: Object.fromEntries(
        readdirSync(directory)
          .filter((name) => /^(CLAUDE|TOOLS)\.md\.pre-boot-/.test(name))
          .map((name) => [
            name.split(".pre-boot-")[0],
            readFileSync(join(directory, name), "utf8"),
          ]),
      ),
      snapshotDirs: readdirSync(directory).filter((name) => name.startsWith("swarm-instructions-")),
    }),
  );
  process.exit(0);
}

if (scenario === "write-failure") {
  const writeFile = fs.writeFile;
  mock.module("node:fs/promises", () => ({
    ...fs,
    async writeFile(...args: Parameters<typeof writeFile>) {
      if (claims === 2 && String(args[0]).endsWith("/TOOLS.md") && String(args[0]) !== toolsPath) {
        throw new Error("Fixture cannot write session TOOLS.md");
      }
      await writeFile(...args);
    },
  }));
}

// Preserve the real prompt builder and registered default templates. Only
// disable HTTP template overrides, which are unrelated to identity refresh.
const resolver = await import("../../prompts/resolver");
mock.module("../../prompts/resolver", () => ({
  ...resolver,
  configureHttpResolver() {},
}));
const profileSync = await import("../../commands/profile-sync");
mock.module("../../utils/skills-refresh", () => ({
  async refreshSkillsIfChanged() {
    return { changed: false };
  },
}));
const credentials = await import("../../utils/credentials");
mock.module("../../utils/credentials", () => ({
  ...credentials,
  async resolveCredentialPools() {
    return [];
  },
}));
if (harnessSwap) {
  const dependencies = await import("../../providers/runtime-dependencies");
  mock.module("../../providers/runtime-dependencies", () => ({
    ...dependencies,
    // The fixture uses an in-process adapter, not a Codex executable.
    async validateProviderDependencies() {},
  }));
}

const { createProviderAdapter } = await import("../../providers/index");
mock.module("../../providers/index", () => ({
  async createProviderAdapter(name = "opencode") {
    const adapter = withRepo ? await createProviderAdapter(name) : undefined;
    return Object.assign(adapter ?? {}, {
      name,
      traits: { hasMcp: true, hasLocalEnvironment: true, nativeSkillDiscovery: false },
      formatCommand(name: string, args: string) {
        return `/${name} ${args}`;
      },
      async createSession(config: ProviderSessionConfig) {
        harnesses.push(name);
        captures.push(config.systemPrompt);
        taskPrompts.push(config.prompt);
        const notesReference = config.systemPrompt.match(
          /\[\.\.\.truncated, see (.*?) for full content\]/,
        )?.[1];
        const toolsReference = config.systemPrompt.match(
          /`([^`]*\/TOOLS\.md)` holds your environment notes/,
        )?.[1];
        const paths = {
          claudeMdPath: notesReference ?? config.instructionFiles?.claudeMdPath ?? claudePath,
          // SWARM_WORKSPACE_DIR stands in for the stock container mount.
          toolsMdPath:
            !toolsReference || toolsReference === "/workspace/TOOLS.md"
              ? toolsPath
              : toolsReference,
        };
        readPaths.push(paths);
        instructionFiles.push(readInstructions(paths));
        if (captures.length === 1) {
          firstStarted.resolve();
          baselineAtFirstSpawn = readFileSync(baselinesPath, "utf8");
          workspaceClaudeMdAtFirstSpawn = readFileSync(claudePath, "utf8");
          if (taskCount === 1 && !harnessSwap) finishFixture();
          if (scenario === "resume-start-failure") throw new Error("Fixture startup failed");
        } else if (concurrent) {
          firstFilesAfterRefresh = readInstructions(readPaths[0]!);
          releaseFirst();
        } else if (captures.length === taskCount) {
          firstCleanedUp = !existsSync(readPaths[0]!.claudeMdPath);
          finishFixture();
        }
        const first = captures.length === 1;
        return {
          sessionId: `session-${captures.length}`,
          onEvent() {},
          async abort() {
            if (first && resumed) resumeSessionAborted = true;
          },
          waitForCompletion() {
            if (first && scenario === "resume-wait-failure")
              throw new Error("Fixture wait setup failed");
            return (async () => {
              if (concurrent && !first) return new Promise<never>(() => {});
              if (concurrent) await finishFirst;
              firstCompleted = true;
              return { exitCode: 0, isError: false, output: "Fixture completed" };
            })();
          },
        };
      },
    });
  },
}));

// All requests terminate here, including config/telemetry. No live API or DB
// is used. Change the profile after boot for resume, or between ordinary tasks.
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(input instanceof Request ? input.url : input.toString());
  if (url.pathname === "/me") {
    profileReads++;
    if (scenario === "boot-profile-outage" && captures.length === 0) {
      return new Response("Fixture profile temporarily unavailable", { status: 503 });
    }
    if (captures.length === 0) return Response.json(profile);
    if (scenario === "null") return Response.json(null);
    if (scenario === "timeout" && captures.length === 2) return new Promise(() => {});
    if (concurrent) {
      // Task A's session is still running when task B starts its refresh.
      // Release B's response only after A edits the shared workspace on a
      // separate event-loop turn, so this is an in-flight interleaving.
      await new Promise<void>((resolve) => {
        setTimeout(() => {
          writeFileSync(toolsPath, "Task A local edit");
          writeFileSync(claudePath, "Task A workspace notes edit");
          if (readPaths[0]!.toolsMdPath !== toolsPath) {
            writeFileSync(readPaths[0]!.toolsMdPath, `${bootProfile.toolsMd}\nTask A session edit`);
          }
          editDuringRefresh = captures.length === 1 && claims === 2 && !firstCompleted;
          resolve();
        }, 0);
      });
    }
    profile =
      scenario === "empty" ? { ...changedProfile, claudeMd: "", toolsMd: "" } : changedProfile;
    return Response.json(profile);
  }
  if (url.pathname.endsWith("/profile") && init?.method === "PUT") {
    const { changeSource: _, expectedHashes = {}, ...updates } = JSON.parse(String(init.body));
    profileWrites.push(updates);
    profile = { ...profile };
    for (const field of ["claudeMd", "toolsMd"] as const) {
      const base = expectedHashes[field];
      if (
        typeof updates[field] === "string" &&
        (!base || base === profileSync.contentSha256(profile[field]))
      ) {
        profile[field] = updates[field];
      }
    }
    return Response.json(profile);
  }
  if (url.pathname === "/api/poll") {
    if (resumeFailure || claims === taskCount) {
      firstCleanedUp = !existsSync(readPaths[0]!.claudeMdPath);
      finishFixture();
    }
    // Parallel prep polls while task A is still in prep: task B arrives once A runs.
    if (concurrent && claims === 1) await firstStarted.promise;
    claims++;
    if (harnessSwap) profile = changedProfile;
    return Response.json(
      {
        trigger: {
          type: "task_assigned",
          taskId: taskIds[claims - 1],
          task: { id: taskIds[claims - 1], task: "Exercise identity refresh", ...repoTask },
        },
      },
      harnessSwap ? { headers: { "X-Agent-Harness-Provider": "codex" } } : undefined,
    );
  }
  if (url.pathname === "/api/config/resolved") {
    return Response.json({
      configs: harnessSwap && claims > 0 ? [{ key: "HARNESS_PROVIDER", value: "codex" }] : [],
    });
  }
  if (url.pathname === "/api/events") {
    return Response.json({
      latestPerDataField: true,
      events:
        scenario === "empty" && claims === 2
          ? [
              {
                id: "55555555-5555-4555-8555-555555555555",
                event: "system.profile_sync_rejected",
                createdAt: "2026-01-01T00:00:00Z",
                data: {
                  field: "toolsMd",
                  dbSize: 25_000,
                  diskSize: 26_000,
                  budget: 20_000,
                  delta: 1_000,
                },
              },
            ]
          : [],
    });
  }
  if (url.pathname === "/api/agents") return Response.json({ enabledCapabilities: [] });
  if (url.pathname === "/api/repos" && withRepo) {
    return Response.json({
      repos: [
        {
          id: "fixture-repo",
          name: "prompt-test",
          url: "https://github.com/fixtures/prompt-test",
          clonePath: repo,
          defaultBranch: "main",
          guidelines: { prChecks: ["Fixture check"], mergeChecks: [], review: [] },
        },
      ],
    });
  }
  if (url.pathname === "/api/paused-tasks") {
    if (resumed) profile = changedProfile;
    return Response.json({
      tasks: resumed ? [{ id: taskIds[0], task: "Resume identity fixture", ...repoTask }] : [],
    });
  }
  if (url.pathname === "/cancelled-tasks") return Response.json({ cancelled: [] });
  if (url.pathname === `/api/active-sessions/by-task/${taskIds[0]}` && init?.method === "DELETE") {
    if (resumed && finishStatus === "failed") resumeSessionRemoved = true;
  }
  if (url.pathname === `/api/tasks/${taskIds[resumed ? 0 : 1]}/finish`) {
    finishStatus = JSON.parse(String(init?.body)).status;
  }
  if (url.pathname.startsWith("/api/tasks/")) {
    return Response.json({ task: { status: "completed", output: "Fixture completed" } });
  }
  return Response.json({ enabled: false, recovered: 0, memories: [], configs: [] });
}) as typeof fetch;

process.env.MAX_CONCURRENT_TASKS = concurrent ? "2" : "1";
const { runAgent } = await import("../../commands/runner");
await runAgent(
  { role: "worker", defaultPrompt: "Fixture", metadataType: "worker_metadata" },
  {
    logsDir: join(directory, "logs"),
    systemPrompt: "Additional fixture instructions",
  },
);
