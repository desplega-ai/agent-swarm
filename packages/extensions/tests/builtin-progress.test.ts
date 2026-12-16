import { expect, test } from "bun:test";
import { BUILTIN_GROUPS } from "@desplega/extensions/builtin-groups";
import {
  type BuiltinProgressStorage,
  createBuiltinProgress,
} from "@desplega/extensions/builtin-progress";
import type { ExtensionRow } from "@desplega/storage";

// Earlier releases persisted these keys and values. A seed script also reads "complete" in SQL.
const ADOPTED = "builtin-extensions-adopted-v1";

test("adoption completes only after every built-in group reconciles every seeded kind", async () => {
  const state = new Map<string, string>();
  const rows = new Map<string, ExtensionRow>();
  for (const group of BUILTIN_GROUPS) {
    rows.set(group.name, { id: `id-${group.name}`, source: "builtin" } as ExtensionRow);
    state.set(`${ADOPTED}:id-${group.name}`, "script,workflow,schedule,skill");
  }
  // An earlier boot reconciled only the scripts and skills of this group.
  state.set(`${ADOPTED}:id-swarm-reports`, "script,skill");
  const storage: BuiltinProgressStorage = {
    transaction: (fn) => fn(),
    repos: {
      extensions: { findByName: async (name) => rows.get(name) ?? null },
      maintenance: {
        getState: async (key) => state.get(key) ?? null,
        setState: async (key, value) => {
          state.set(key, value);
        },
      },
    },
  };
  const progress = createBuiltinProgress(() => storage);
  const reports = BUILTIN_GROUPS.find((group) => group.name === "swarm-reports")!;
  const reportsWorkflow = reports.workflows[0]!;

  expect(await progress.pendingSeedKinds("id-swarm-reports")).toEqual(["workflow", "schedule"]);
  // A reinstalled parent has a new ID, so the old proof does not apply to it.
  expect(await progress.pendingSeedKinds("id-reinstalled")).toEqual([
    "script",
    "workflow",
    "schedule",
    "skill",
  ]);
  expect(await progress.legacySeedPending("workflow", reportsWorkflow)).toBe(true);
  expect(await progress.legacySeedPending("script", reports.scripts[0]!)).toBe(false);

  await progress.recordSeedProgress("id-swarm-reports", ["workflow", "schedule"], ["workflow"]);
  await progress.finishSeedAdoption();
  expect(state.get(`${ADOPTED}:id-swarm-reports`)).toBe("script,workflow,skill");
  expect(state.has(ADOPTED)).toBe(false);
  expect(await progress.legacySeedPending("workflow", reportsWorkflow)).toBe(false);

  await progress.recordSeedProgress("id-swarm-reports", ["schedule"], ["schedule"]);
  await progress.finishSeedAdoption();
  expect(state.get(ADOPTED)).toBe("complete");
  expect(await progress.pendingSeedKinds("id-reinstalled")).toEqual([]);
});
