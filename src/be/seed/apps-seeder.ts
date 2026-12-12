/**
 * Seeds built-in apps from `templates/apps/<name>/bundle.json`, through the app
 * bundle import (`importAppBundle`) the dashboard uses.
 *
 * A template is an exported bundle with its data rows and hardwired ids
 * stripped: `rows` and `scripts` are empty, and each script action names its
 * seeded global script in `scriptId`, swapped here for the local script id.
 * The seeded app has no rows and no sync source, so it creates nothing and
 * runs nothing on its own.
 */

import goalsBundle from "../../../templates/apps/goals/bundle.json" with { type: "text" };
import { AppBundleSchema, importAppBundle } from "../../apps/bundle";
import { getApp, listAppRecords } from "../../apps/store";
import { computeContentHash } from "../db";
import { getScript } from "../scripts/db";
import type { Seeder, SeedItem } from "./types";
import { canonicalJson } from "./workflows-seeder";

/** The seeded Goals app; the goal-driver workflow's `appId` input defaults to it. */
export const GOALS_APP_ID = "b5fc52e0-6ac0-4b05-837f-44a91b43ec49";

const asText = (value: unknown): string => value as string;
const BUILT_IN_APP_BUNDLES: readonly string[] = [asText(goalsBundle)];

type AppSeedItem = SeedItem & { bundle: ReturnType<typeof AppBundleSchema.parse> };

function scriptNames(definition: Record<string, unknown>): string[] {
  const actions = Object.values(
    (definition.actions ?? {}) as Record<string, { kind?: string; scriptId?: string }>,
  );
  return [...new Set(actions.filter((a) => a.kind === "script").map((a) => String(a.scriptId)))];
}

/**
 * True when every named global script exists, and so does every global script they
 * run by literal name (goal-actions runs goal-oracle), so a partial install seeds no app.
 */
async function scriptsResolve(names: string[]): Promise<boolean> {
  const queue = [...names];
  const seen = new Set<string>();
  while (queue.length) {
    const name = queue.pop()!;
    if (seen.has(name)) continue;
    seen.add(name);
    const script = await getScript({ name, scope: "global", scopeId: null });
    if (!script) return false;
    for (const m of script.source.matchAll(/script_run\(\{\s*name:\s*"([^"]+)"/g))
      queue.push(m[1]!);
  }
  return true;
}

export function createAppsSeeder(
  bundles: readonly string[] = BUILT_IN_APP_BUNDLES,
): Seeder<AppSeedItem> {
  const parsed = bundles.map((text) => AppBundleSchema.parse(JSON.parse(text)));
  return {
    kind: "app",

    async items(): Promise<AppSeedItem[]> {
      const items: AppSeedItem[] = [];
      for (const bundle of parsed) {
        // The app wires seeded global scripts; with SEED_SCRIPTS_ENABLED off they may be absent.
        if (!(await scriptsResolve(scriptNames(bundle.app.definition)))) continue;
        items.push({
          key: bundle.app.name,
          contentHash: computeContentHash(canonicalJson(bundle.app)),
          bundle,
        });
      }
      return items;
    },

    // shortcut: create-only. A seeded app counts as installed once it (or a user app with the
    // same name) exists, so a later template change never touches live rows; route such a change
    // through migrateAppSchema when a template first changes.
    async upstreamHash(item): Promise<string | null> {
      if (await getApp(item.bundle.app.id)) return item.contentHash;
      const sameName = (await listAppRecords()).some((app) => app.name === item.bundle.app.name);
      return sameName ? item.contentHash : null;
    },

    async apply(item): Promise<void> {
      const definition = structuredClone(item.bundle.app.definition);
      for (const action of Object.values(
        (definition.actions ?? {}) as Record<string, { kind?: string; scriptId?: string }>,
      )) {
        if (action.kind !== "script") continue;
        const script = await getScript({
          name: String(action.scriptId),
          scope: "global",
          scopeId: null,
        });
        if (!script) throw new Error(`global script "${action.scriptId}" not found`);
        action.scriptId = script.id;
      }
      const result = await importAppBundle(
        { ...item.bundle, app: { ...item.bundle.app, definition }, rows: {}, scripts: [] },
        { keepId: true, writer: { kind: "operator" } },
      );
      if (!result.ok) {
        const issues = (result.issues ?? []).map((issue) => `${issue.path}: ${issue.message}`);
        throw new Error([result.error, ...issues].join("; "));
      }
    },
  };
}

export const appsSeeder = createAppsSeeder();
