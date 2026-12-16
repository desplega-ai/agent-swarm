import type { ExtensionAssetRow, ExtensionRow } from "@desplega/storage";
import { extensionOperations } from "../../extensions/identity";
import { ExtensionManifestSchema, type ExtensionVersion } from "../../types";
import { scrubSecrets } from "../../utils/secret-scrubber";
import {
  captureLegacyExtensionIdentity,
  captureUninstalledLegacyExtensionIdentities,
  cleanupLegacyExtensionIdentities,
  completeLegacyExtensionIdentityConversion,
  LegacyExtensionEvidenceError,
  pendingTrackedLegacyIdentities,
} from "../agent-history";
import { getStorage } from "../storage";
import {
  assetExists,
  checkedAssetPolicy,
  hashOf,
  legacyPlanHash,
  listAssetRows,
  markAssetReplaced,
  namedAssetLive,
  planItems,
  preflightAssets,
  trackedAssetLive,
} from "./assets";
import { verifiedExtensionSnapshot } from "./db";

export const EXTENSION_ASSET_HASH_MARKER = "extension-asset-hash-v2";
const ACTOR = "system:extension-migration";
class ChangedUpgradeInputs extends Error {}

function logToken(value: string): string {
  const scrubbed = scrubSecrets(value);
  if (/^[A-Za-z0-9._:/@-]+$/.test(scrubbed)) return scrubbed;
  return JSON.stringify(scrubbed).replace(
    /[\p{Cc}\u2028\u2029]/gu,
    (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

function fingerprint(rows: ExtensionRow[]): string {
  return hashOf(
    rows.map(({ id, name, source, contentHash, activeVersion, agentId, updatedAt }) => ({
      id,
      name,
      source,
      contentHash,
      activeVersion,
      agentId,
      updatedAt,
    })),
  );
}

/** Prepare immutable content without executing hooks or contacting a provider. */
async function inspectSnapshot(snapshot: ExtensionVersion | null) {
  if (!snapshot || !verifiedExtensionSnapshot(snapshot)) return null;
  const manifest = ExtensionManifestSchema.parse(JSON.parse(snapshot.manifestJson));
  const files = JSON.parse(snapshot.filesJson) as Record<string, string>;
  const result = await preflightAssets(manifest, files, { validateScripts: false });
  return {
    items: result.ok ? planItems(result.plan) : result.historicalItems,
    invalidAssets: !result.ok,
    operations: extensionOperations(manifest, files),
  };
}

function matchesAsset(row: ExtensionAssetRow, item: { kind: string; name: string }) {
  return row.kind === item.kind && row.name === item.name;
}

async function prepare(extension: ExtensionRow) {
  const repo = getStorage().repos.extensions;
  const snapshot = await repo.getVersion(extension.id, extension.activeVersion);
  // An old image can attach an agent to a new built-in. Built-ins have always
  // stored current asset hashes. Never parse them as legacy hook bundles.
  const builtin = extension.source === "builtin";
  const verifiedBuiltin =
    builtin &&
    !!snapshot &&
    snapshot.contentHash === extension.contentHash &&
    verifiedExtensionSnapshot(snapshot, extension);
  const active = builtin ? null : await inspectSnapshot(snapshot);
  const rows = await listAssetRows(extension.id);
  const baselines = new Map<string, string>();
  if (verifiedBuiltin) {
    for (const row of rows) {
      if (row.state === "managed") baselines.set(row.id, row.seededHash);
    }
  }
  const history: ExtensionVersion[] = [];
  // A cron or input edit could have blocked an earlier upgrade. Only the active
  // manifest can declare a name. Any other verified version can prove its last
  // written hash, including a newer version before a rollback.
  const unresolved = rows.filter((row) => {
    if (row.state !== "managed" || (row.kind !== "schedule" && row.kind !== "workflow"))
      return false;
    const item = active?.items.find((item) => matchesAsset(row, item));
    return item && row.seededHash !== legacyPlanHash(item) && row.seededHash !== item.hash;
  });
  if (unresolved.length) {
    for (const prior of await repo.listVersions(extension.id)) {
      if (prior.version === extension.activeVersion) continue;
      const previous = await inspectSnapshot(prior);
      if (!previous?.items) continue;
      const before = baselines.size;
      for (const row of unresolved) {
        if (baselines.has(row.id)) continue;
        const item = previous.items.find((item) => matchesAsset(row, item));
        if (item && legacyPlanHash(item) === row.seededHash) baselines.set(row.id, item.hash);
      }
      if (baselines.size !== before) history.push(prior);
      if (baselines.size === unresolved.length) break;
    }
  }
  return { snapshot, active, verifiedBuiltin, baselines, history, trackingHash: hashOf(rows) };
}

/** Ownership, provenance, execution links and the completion marker commit together. */
export async function upgradeExtensionAssetHashes(): Promise<void> {
  const storage = getStorage();
  for (let attempt = 0; ; attempt++) {
    const extensions = await storage.repos.extensions.list();
    const marker = await storage.repos.maintenance.getState(EXTENSION_ASSET_HASH_MARKER);
    const completed = marker === "complete";
    // A never-enabled installation has no link. Its tracked identity keeps a blocked one selected.
    const pending = completed ? await pendingTrackedLegacyIdentities(extensions) : new Map();
    const selected = extensions.filter(
      (extension) => !completed || extension.agentId || pending.has(extension.id),
    );
    if (completed && selected.length === 0) {
      await storage.transaction(async () => {
        await captureUninstalledLegacyExtensionIdentities();
      });
      break;
    }
    const prepared = new Map<string, Awaited<ReturnType<typeof prepare>>>();
    for (const extension of selected) prepared.set(extension.id, await prepare(extension));
    try {
      await storage.transaction(async () => {
        if (
          fingerprint(await storage.repos.extensions.list()) !== fingerprint(extensions) ||
          (await storage.repos.maintenance.getState(EXTENSION_ASSET_HASH_MARKER)) !== marker
        )
          throw new ChangedUpgradeInputs();
        const counts = {
          managed: 0,
          replaced: 0,
          removed: 0,
          identities: 0,
          blocked: 0,
          stateConflicts: 0,
        };
        const diagnostics: string[] = [];
        for (const extension of selected) {
          const expected = prepared.get(extension.id)!;
          const snapshot = await storage.repos.extensions.getVersion(
            extension.id,
            extension.activeVersion,
          );
          if (hashOf(snapshot) !== hashOf(expected.snapshot)) throw new ChangedUpgradeInputs();
          const rows = await listAssetRows(extension.id);
          if (hashOf(rows) !== expected.trackingHash) throw new ChangedUpgradeInputs();
          for (const prior of expected.history) {
            const current = await storage.repos.extensions.getVersion(extension.id, prior.version);
            if (hashOf(current) !== hashOf(prior)) throw new ChangedUpgradeInputs();
          }
          if (expected.active?.invalidAssets)
            diagnostics.push(
              `extensionId=${logToken(extension.id)} reason=legacy_preflight_requires_review extensionName=${logToken(extension.name)}`,
            );
          let legacyId: string | null = null;
          try {
            // Evidence must precede every ownership decision and legacy link change.
            legacyId = await captureLegacyExtensionIdentity(extension.id);
          } catch (error) {
            if (!(error instanceof LegacyExtensionEvidenceError)) throw error;
            counts.blocked++;
            diagnostics.push(
              `extensionId=${logToken(extension.id)} reason=legacy_identity_requires_review extensionName=${logToken(extension.name)}`,
            );
            continue;
          }
          const policy = await checkedAssetPolicy(extension.id);
          for (const row of rows) {
            if (row.state === "replaced") continue;
            const item = expected.active?.items.find((item) => matchesAsset(row, item));
            const baseline =
              item &&
              (row.kind === "agent-profile" ||
                row.seededHash === legacyPlanHash(item) ||
                (completed && row.seededHash === item.hash))
                ? item.hash
                : expected.baselines.get(row.id);
            const live = await trackedAssetLive(row, policy);
            const imported =
              live && baseline
                ? await storage.repos.assets.isImportedEntity(row.kind, row.assetId)
                : false;
            if (
              !live &&
              !(await assetExists(row.kind, row.assetId)) &&
              !(await namedAssetLive(row.kind, row.name, policy))
            ) {
              await storage.repos.extensions.deleteAsset(row.id);
              counts.removed++;
            } else if (baseline && live?.hash === baseline && !imported) {
              if (!expected.verifiedBuiltin) {
                await storage.repos.extensions.upsertAsset({
                  ...row,
                  seededHash: baseline,
                  state: "managed",
                  actor: ACTOR,
                  now: new Date().toISOString(),
                });
              }
              counts.managed++;
            } else {
              const reason = !live
                ? "identity_or_scope_changed"
                : !baseline
                  ? "unverified_baseline"
                  : imported
                    ? "imported_entity"
                    : "package_content_changed";
              await markAssetReplaced(row, ACTOR);
              counts.replaced++;
              diagnostics.push(
                `extensionId=${logToken(extension.id)} extensionName=${logToken(extension.name)} kind=${logToken(row.kind)} assetId=${logToken(row.assetId)} name=${logToken(row.name)} state=replaced reason=${reason}`,
              );
            }
          }
          if (
            snapshot &&
            expected.active &&
            !(
              await storage.repos.extensions.listVersionOperations(
                extension.id,
                snapshot.version,
                snapshot.contentHash,
              )
            ).length
          ) {
            // Existing approved operations remain immutable. No name-based grants enter this conversion.
            await storage.repos.extensions.recordVersionOperations(
              extension.id,
              snapshot.version,
              snapshot.contentHash,
              expected.active.operations,
              ACTOR,
            );
          }
          if (legacyId) {
            await storage.repos.extensions.convertLegacyRuntimeReferences(
              extension.id,
              legacyId,
              extension.activeVersion,
              !!expected.active,
            );
            const stateConflicts = await storage.repos.extensions.relocateLegacyState(
              legacyId,
              extension.id,
            );
            counts.stateConflicts += stateConflicts;
            if (stateConflicts > 0) {
              diagnostics.push(
                `extensionId=${logToken(extension.id)} extensionName=${logToken(extension.name)} stateConflicts=${stateConflicts} reason=legacy_state_conflict`,
              );
            }
            await storage.repos.extensions.updateColumns(
              extension.id,
              { agentId: null },
              { actor: ACTOR, now: new Date().toISOString() },
            );
            await completeLegacyExtensionIdentityConversion(legacyId);
            counts.identities++;
          }
        }
        await captureUninstalledLegacyExtensionIdentities();
        await storage.repos.maintenance.setState(EXTENSION_ASSET_HASH_MARKER, "complete");
        storage.afterCommit(() => {
          console.info(
            `[extensions] Asset hash upgrade: ${Object.entries(counts)
              .map(([key, count]) => `${key}=${count}`)
              .join(" ")}`,
          );
          for (const diagnostic of diagnostics)
            console.info(scrubSecrets(`[extensions] Asset hash upgrade: ${diagnostic}`));
        });
      });
      break;
    } catch (error) {
      if (error instanceof ChangedUpgradeInputs && attempt < 2) continue;
      throw error;
    }
  }
  // Completion never suppresses retries for a blocked retirement.
  await cleanupLegacyExtensionIdentities();
}
