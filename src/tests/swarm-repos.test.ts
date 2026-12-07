import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { unlink } from "node:fs/promises";
import {
  closeDb,
  createSwarmRepo,
  deleteSwarmRepo,
  getSwarmRepoById,
  getSwarmRepoByName,
  initDb,
  updateSwarmRepo,
} from "../be/db";
import {
  REPO_GUIDELINES_MAX_ENTRIES,
  RepoGuidelinesInputSchema,
  RepoGuidelinesSchema,
} from "../types";

const TEST_DB_PATH = "./test-swarm-repos.sqlite";

describe("Swarm Repos", () => {
  beforeAll(async () => {
    try {
      await unlink(TEST_DB_PATH);
    } catch {
      // File doesn't exist, that's fine
    }

    initDb(TEST_DB_PATH);
  });

  afterAll(async () => {
    closeDb();

    try {
      await unlink(TEST_DB_PATH);
      await unlink(`${TEST_DB_PATH}-wal`);
      await unlink(`${TEST_DB_PATH}-shm`);
    } catch {
      // Files may not exist
    }
  });

  describe("CRUD Operations", () => {
    test("should create a repo with defaults", async () => {
      const repo = await createSwarmRepo({
        url: "https://github.com/desplega-ai/agent-swarm",
        name: "agent-swarm",
      });

      expect(repo.id).toBeDefined();
      expect(repo.url).toBe("https://github.com/desplega-ai/agent-swarm");
      expect(repo.name).toBe("agent-swarm");
      expect(repo.clonePath).toBe("/workspace/personal/repos/agent-swarm");
      expect(repo.defaultBranch).toBe("main");
      expect(repo.autoClone).toBe(true);
      expect(repo.hooks).toEqual({ enabled: true });
      expect(repo.createdAt).toBeDefined();
      expect(repo.lastUpdatedAt).toBeDefined();
    });

    test("should update repo fields", async () => {
      const repo = await getSwarmRepoByName("agent-swarm");
      expect(repo).not.toBeNull();

      // Small delay to ensure different timestamp
      await Bun.sleep(10);

      const updated = await updateSwarmRepo(repo!.id, {
        defaultBranch: "develop",
        autoClone: false,
        hooks: { enabled: true },
      });

      expect(updated).not.toBeNull();
      expect(updated?.defaultBranch).toBe("develop");
      expect(updated?.autoClone).toBe(false);
      expect(updated?.hooks).toEqual({ enabled: true });
      expect(updated?.lastUpdatedAt).not.toBe(repo?.lastUpdatedAt);
    });

    test("should disable hooks by clearing hooks config", async () => {
      const repo = await getSwarmRepoByName("agent-swarm");
      expect(repo?.hooks).toEqual({ enabled: true });

      const updated = await updateSwarmRepo(repo!.id, { hooks: null });
      expect(updated?.hooks).toEqual({ enabled: false });
    });

    test("should update repo name and clonePath", async () => {
      const repo = await createSwarmRepo({
        url: "https://github.com/desplega-ai/temp-repo",
        name: "temp-repo",
      });

      const updated = await updateSwarmRepo(repo.id, {
        name: "renamed-repo",
        clonePath: "/workspace/repos/renamed",
      });

      expect(updated?.name).toBe("renamed-repo");
      expect(updated?.clonePath).toBe("/workspace/repos/renamed");
    });

    test("should delete a repo", async () => {
      const repo = await getSwarmRepoByName("renamed-repo");
      expect(repo).not.toBeNull();

      const deleted = await deleteSwarmRepo(repo!.id);
      expect(deleted).toBe(true);

      expect(await getSwarmRepoById(repo!.id)).toBeNull();
    });
  });

  describe("Guidelines", () => {
    test("should create a repo with guidelines", async () => {
      const repo = await createSwarmRepo({
        url: "https://github.com/desplega-ai/guidelines-repo",
        name: "guidelines-repo",
        guidelines: {
          prChecks: ["bun test", "bun run lint"],
          mergeChecks: ["all CI checks pass"],
          allowMerge: false,
          review: ["check README.md"],
        },
      });

      expect(repo.guidelines).not.toBeNull();
      expect(repo.guidelines?.prChecks).toEqual(["bun test", "bun run lint"]);
      expect(repo.guidelines?.mergeChecks).toEqual(["all CI checks pass"]);
      expect(repo.guidelines?.allowMerge).toBe(false);
      expect(repo.guidelines?.review).toEqual(["check README.md"]);
    });

    test("should create a repo without guidelines (null)", async () => {
      const repo = await createSwarmRepo({
        url: "https://github.com/desplega-ai/no-guidelines-repo",
        name: "no-guidelines-repo",
      });

      expect(repo.guidelines).toBeNull();
    });

    test("should update guidelines on a repo", async () => {
      const repo = await getSwarmRepoByName("no-guidelines-repo");
      expect(repo?.guidelines).toBeNull();

      const updated = await updateSwarmRepo(repo!.id, {
        guidelines: {
          prChecks: ["npm test"],
          mergeChecks: [],
          allowMerge: true,
          review: [],
        },
      });

      expect(updated?.guidelines).not.toBeNull();
      expect(updated?.guidelines?.prChecks).toEqual(["npm test"]);
      expect(updated?.guidelines?.allowMerge).toBe(true);
    });

    test("write schema caps each guideline list; read schema stays unbounded", () => {
      const atCap = Array.from({ length: REPO_GUIDELINES_MAX_ENTRIES }, (_, i) => `check ${i}`);
      const overCap = [...atCap, "one more"];
      const base = { prChecks: [], mergeChecks: [], allowMerge: false, review: [] };

      expect(RepoGuidelinesInputSchema.safeParse({ ...base, prChecks: atCap }).success).toBe(true);
      for (const key of ["prChecks", "mergeChecks", "review"] as const) {
        expect(RepoGuidelinesInputSchema.safeParse({ ...base, [key]: overCap }).success).toBe(
          false,
        );
        // A stored row above the cap must still read back.
        expect(RepoGuidelinesSchema.safeParse({ ...base, [key]: overCap }).success).toBe(true);
      }
    });
  });

  describe("Uniqueness Constraints", () => {
    test("should reject duplicate URL", async () => {
      await expect(
        createSwarmRepo({
          url: "https://github.com/desplega-ai/agent-swarm",
          name: "agent-swarm-dupe",
        }),
      ).rejects.toThrow();
    });

    test("should reject duplicate clonePath", async () => {
      await expect(
        createSwarmRepo({
          url: "https://github.com/desplega-ai/unique-url-2",
          name: "unique-name",
          clonePath: "/workspace/personal/repos/agent-swarm",
        }),
      ).rejects.toThrow();
    });
  });
});
