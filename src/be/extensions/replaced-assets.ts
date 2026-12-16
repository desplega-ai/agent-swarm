/**
 * Review and restore of built-in assets that a user copy replaces.
 *
 * A review revision binds one decision to the installation, its verified active
 * package, the original asset ID and the live content and settings. A restore
 * rechecks all of them under the write lock, preserves a verified recovery copy,
 * applies the trusted package fields and records the decision in one transaction.
 * Responses name changed fields only. Content and settings never leave this module.
 */

import { BUILTIN_GROUPS } from "@desplega/extensions/builtin-groups";
import { canonicalBundleJson } from "@desplega/extensions/canonical";
import { sha256 } from "@desplega/extensions/hashes";
import {
  builtinPolicy,
  effectiveBuiltinBundle,
  type InstallPolicyOptions,
  type TrustedBuiltinEntry,
} from "@desplega/extensions/install-policy";
import {
  assetContentDigest,
  differingPackageFields,
  isReviewRevision,
  recoveryContentMatches,
  recoveryCopyName,
} from "@desplega/extensions/replacement-policy";
import {
  ConflictingAssetOwnersError,
  type ExtensionAssetRestoreRow,
  type ExtensionRecoveryCopyRow,
  isConstraintViolation,
} from "@desplega/storage";
import {
  type ExtensionManifest,
  type ReplacedAsset,
  type RestoreAssetInput,
  RestoreAssetInputSchema,
  type RestoreAssetResult,
} from "../../types";
import {
  type AssetForkCaller,
  AssetForkError,
  createRecoveryCopy,
  renamedSkillContent,
} from "../assets/fork";
import { ForkDependencyError } from "../assets/fork-dependencies";
import { getScheduledTaskByName, getSkillById } from "../db";
import { getScript } from "../scripts/db";
import { extractArgsJsonSchema } from "../scripts/extract-schema";
import { getStorage } from "../storage";
import {
  type AssetRef,
  type BuiltinReplacement,
  ExtensionAssetConflictError,
  isReplaceableKind,
  listAssetRows,
  type Plan,
  planItems,
  plannedPackage,
  preflightAssets,
  readBuiltinReplacement,
  recordReplacementCopy,
  replacementContent,
  restoreReplacedPackage,
  type SnapshotMemo,
} from "./assets";
import { composeBuiltinCatalog } from "./builtin-catalog";
import { getManagedBy } from "./ownership";
import { ReplacedAssetError } from "./replacement-error";
import { authorizeAssetRestore } from "./restore-authorization";

type ReplacedKind = ReplacedAsset["kind"];
type RestoreAuthorization = Awaited<ReturnType<typeof authorizeAssetRestore>>;

const STALE = "The reviewed asset or its package changed after the review.";

/** Plan the trusted package for exact assets. Kind filters never hide an authoritative version. */
async function trustedPlan(
  entry: TrustedBuiltinEntry,
  refs: readonly AssetRef[],
  validateScripts: boolean,
): Promise<Plan[] | null> {
  const options: InstallPolicyOptions = {
    policy: builtinPolicy,
    builtinEntry: entry,
    dialect: getStorage().capabilities.dbQueryDialect,
    selectedKinds: [...new Set(refs.map((ref) => ref.kind).filter(isReplaceableKind))],
  };
  const bundle = effectiveBuiltinBundle(entry, options);
  const result = await preflightAssets(bundle.manifest, bundle.files, {
    ...options,
    only: refs,
    // A listing skips script checks. A restore checks the one trusted script.
    ...(validateScripts ? {} : { completedBuiltin: true, validateScripts: false }),
  });
  return result.ok ? planItems(result.plan) : null;
}

async function trustedEntry(name: string): Promise<TrustedBuiltinEntry | null> {
  const group = BUILTIN_GROUPS.find((item) => item.name === name);
  if (!group) return null;
  const [entry] = await composeBuiltinCatalog([group]);
  return entry ?? null;
}

function withoutReleaseLabel(bundle: {
  manifest: ExtensionManifest;
  files: Record<string, string>;
}): string {
  const { version: _releaseLabel, ...manifest } = bundle.manifest;
  return canonicalBundleJson({ manifest, files: bundle.files });
}

/** The trusted catalog must equal the verified active snapshot. A release label alone may differ. */
function catalogMatches(replacement: BuiltinReplacement, entry: TrustedBuiltinEntry): boolean {
  const effective = effectiveBuiltinBundle(entry, {
    dialect: getStorage().capabilities.dbQueryDialect,
  });
  return withoutReleaseLabel(effective) === withoutReleaseLabel(replacement.snapshot.bundle);
}

// Embedded sources are fixed per release. A failed extraction is retried on the next call.
const argsSchemas = new Map<string, Promise<string | null>>();

async function packageArgsSchema(source: string): Promise<string | null> {
  const key = sha256(source);
  const cached = argsSchemas.get(key);
  if (cached) return cached;
  const pending = extractArgsJsonSchema(source);
  argsSchemas.set(key, pending);
  const schema = await pending;
  if (schema === null) argsSchemas.delete(key);
  return schema;
}

function parsedJson(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

/** Compare script JSON fields by value. Serialization order is not a user edit. */
function comparableScript(fields: Record<string, unknown>): Record<string, unknown> {
  return {
    ...fields,
    signatureJson: parsedJson(fields.signatureJson),
    argsJsonSchema: parsedJson(fields.argsJsonSchema),
  };
}

type ListSource = {
  extensionId: string;
  entry: TrustedBuiltinEntry;
  /** The package argument schema per replaced script, extracted from the trusted source. */
  argsSchemas: Map<string, string | null>;
};

/** List live built-in replacements with changed field names and an opaque review revision. */
export async function listReplacedAssets(): Promise<ReplacedAsset[]> {
  const store = getStorage();
  // Compose catalogs and extract schemas before the read transaction. Neither reads the database.
  const sources: ListSource[] = [];
  for (const extension of await store.repos.extensions.list()) {
    if (extension.source !== "builtin") continue;
    const rows = (await listAssetRows(extension.id)).filter(
      (row) => row.state === "replaced" && isReplaceableKind(row.kind),
    );
    if (!rows.length) continue;
    const entry = await trustedEntry(extension.name);
    if (!entry) continue;
    const schemas = new Map<string, string | null>();
    for (const row of rows) {
      if (row.kind !== "script") continue;
      const asset = entry.manifest.assets.scripts?.find((script) => script.name === row.name);
      const source = asset && entry.files[asset.file];
      if (source !== undefined) schemas.set(row.name, await packageArgsSchema(source));
    }
    sources.push({ extensionId: extension.id, entry, argsSchemas: schemas });
  }
  if (!sources.length) return [];

  const read = async () => {
    const assets: ReplacedAsset[] = [];
    const snapshots: SnapshotMemo = new Map();
    for (const { extensionId, entry, argsSchemas: schemas } of sources) {
      const rows = (await listAssetRows(extensionId)).filter(
        (row) => row.state === "replaced" && isReplaceableKind(row.kind),
      );
      const replacements: BuiltinReplacement[] = [];
      for (const row of rows) {
        const replacement = await readBuiltinReplacement(row.kind as ReplacedKind, row.assetId, {
          snapshots,
        });
        if (replacement?.extension.id === extensionId) replacements.push(replacement);
      }
      // Every replacement of one installation shares the memoized active snapshot.
      if (!replacements.length || !catalogMatches(replacements[0]!, entry)) continue;
      const refs = replacements.map(({ row }) => ({ kind: row.kind, name: row.name }));
      // One unplannable asset, such as a schedule whose target disappeared, hides only itself.
      let plan = await trustedPlan(entry, refs, false);
      if (!plan) {
        plan = [];
        for (const ref of refs) plan.push(...((await trustedPlan(entry, [ref], false)) ?? []));
      }
      for (const { row, extension, content, revision } of replacements) {
        const kind = row.kind as ReplacedKind;
        const item = plan.find((planned) => planned.kind === kind && planned.name === row.name);
        if (!item) continue;
        let live = content.package;
        let wanted = plannedPackage(item);
        if (kind === "script") {
          // A listing never typechecks. The trusted source defines the package schema.
          if (!schemas.has(row.name)) continue;
          live = comparableScript(live);
          wanted = comparableScript({ ...wanted, argsJsonSchema: schemas.get(row.name) ?? null });
        }
        assets.push({
          extensionId: extension.id,
          extensionName: extension.name,
          version: extension.activeVersion,
          kind,
          assetId: row.assetId,
          name: row.name,
          differingFields: differingPackageFields(kind, live, wanted),
          reviewRevision: revision,
        });
      }
    }
    return assets.sort(
      (a, b) =>
        a.extensionName.localeCompare(b.extensionName) ||
        a.kind.localeCompare(b.kind) ||
        a.name.localeCompare(b.name) ||
        a.assetId.localeCompare(b.assetId),
    );
  };
  // One snapshot for every read. A caller transaction keeps its own snapshot.
  return store.inTransaction() ? read() : store.transaction(read, { readOnly: true });
}

/** A reused copy must be the untouched, independent fork of this exact revision. */
async function verifiedRecoveryCopy(
  proof: ExtensionRecoveryCopyRow,
  replacement: BuiltinReplacement,
): Promise<boolean> {
  const { row, revision } = replacement;
  const kind = row.kind as ReplacedKind;
  if (
    proof.reviewRevision !== revision ||
    proof.kind !== kind ||
    proof.assetId !== row.assetId ||
    proof.copyId === row.assetId
  )
    return false;
  const copy = await replacementContent(kind, proof.copyId);
  if (!copy || assetContentDigest(copy) !== proof.copyHash) return false;
  if (!recoveryContentMatches(kind, replacement.content, copy, renamedSkillContent)) return false;
  const { extensions, assets } = getStorage().repos;
  let links: Awaited<ReturnType<typeof extensions.listAssetRelationships>>;
  try {
    links = await extensions.listAssetRelationships(kind, [proof.copyId]);
  } catch (error) {
    if (error instanceof ConflictingAssetOwnersError) return false;
    throw error;
  }
  if (links.length || (await assets.isImportedEntity(kind, proof.copyId))) return false;
  if (kind === "script") return copy.identity.scope === "global" && copy.identity.scopeId === null;
  if (kind === "skill") {
    const skill = await getSkillById(proof.copyId);
    return !!skill && skill.scope === "swarm" && skill.type === "personal" && !skill.systemDefault;
  }
  // An automation copy runs only with its verified fork caller, or never.
  return (
    !!(await assets.findFork(kind, proof.copyId)) ||
    !!(await extensions.findOrigin(`extension-caller-review:${kind}`, proof.copyId))
  );
}

async function nameTaken(kind: ReplacedKind, name: string): Promise<boolean> {
  const repos = getStorage().repos;
  switch (kind) {
    case "script":
      return !!(await getScript({ name, scope: "global" }));
    case "skill":
      return (await repos.skills.listSharedSkillsByName(name, "swarm")).length > 0;
    case "workflow":
      return !!(await repos.workflows.findWorkflowIdByName(name));
    case "schedule":
      return !!(await getScheduledTaskByName(name));
  }
}

/** Reuse a verified proof, or make a new disabled copy and record its proof. */
async function preserveRecoveryCopy(
  replacement: BuiltinReplacement,
  actor: Parameters<typeof createRecoveryCopy>[1],
  origin: AssetForkCaller["source"],
): Promise<string> {
  const { row, extension, revision } = replacement;
  const kind = row.kind as ReplacedKind;
  for (const proof of await getStorage().repos.extensions.listRecoveryCopies(revision)) {
    if (await verifiedRecoveryCopy(proof, replacement)) return proof.copyId;
  }
  let name: string | null = null;
  for (let attempt = 1; attempt <= 20 && !name; attempt++) {
    const candidate = recoveryCopyName(kind, row.name, revision, attempt);
    if (!(await nameTaken(kind, candidate))) name = candidate;
  }
  if (!name) throw new ReplacedAssetError("No free name exists for the recovery copy.", 409);
  const copy = await createRecoveryCopy(
    { kind, id: row.assetId, name, extensionId: extension.id, version: extension.activeVersion },
    actor,
    origin,
  );
  await recordReplacementCopy(kind, row.assetId, copy.id, replacement);
  return copy.id;
}

async function restoredResult(
  kind: ReplacedKind,
  assetId: string,
  extensionId: string,
  recoveryCopyId: string,
): Promise<RestoreAssetResult> {
  const managedBy = await getManagedBy(kind, assetId);
  const name = (await replacementContent(kind, assetId))?.package.name;
  if (managedBy?.extensionId !== extensionId || typeof name !== "string")
    throw new ReplacedAssetError(STALE, 409);
  return { asset: { kind, id: assetId, name, managedBy }, recoveryCopyId };
}

/** A retry of the same decision returns the recorded result and writes nothing. */
async function replayedRestore(
  prior: ExtensionAssetRestoreRow,
  input: RestoreAssetInput,
  auth: RestoreAuthorization,
): Promise<RestoreAssetResult> {
  if (
    prior.extensionId !== input.extensionId ||
    prior.kind !== input.kind ||
    prior.assetId !== input.assetId ||
    prior.actorKind !== auth.actorKind ||
    prior.actorId !== auth.actorId ||
    prior.approverId !== auth.approverId ||
    prior.approvalRequestId !== (input.approvalRequestId ?? null) ||
    (auth.approvedVersion !== null && auth.approvedVersion !== prior.version)
  )
    throw new ReplacedAssetError("Another decision already completed this review.", 409);
  return restoredResult(input.kind, input.assetId, input.extensionId, prior.recoveryCopyId);
}

/** Authorize a retry before returning its recorded decision. */
async function settledRestore(
  request: RestoreAssetInput,
  caller: AssetForkCaller,
): Promise<{ auth: RestoreAuthorization; replay: RestoreAssetResult | null }> {
  const auth = await authorizeAssetRestore(request, caller);
  const prior = await getStorage().repos.extensions.findAssetRestore(request.reviewRevision);
  return { auth, replay: prior ? await replayedRestore(prior, request, auth) : null };
}

function recoveryActor(auth: RestoreAuthorization): Parameters<typeof createRecoveryCopy>[1] {
  if (auth.actorKind === "user") return { kind: "user", userId: auth.actorId };
  if (auth.actorKind === "agent") return { kind: "agent", agentId: auth.actorId };
  return { kind: "operator" };
}

type PreparedRestore = { extensionName: string; entry: TrustedBuiltinEntry; item: Plan };

/** Check the cheap proofs first, then plan the one trusted asset outside any lock. */
async function prepareRestore(request: RestoreAssetInput): Promise<PreparedRestore> {
  if (!isReviewRevision(request.reviewRevision)) throw new ReplacedAssetError(STALE, 409);
  const store = getStorage();
  const current = await store.transaction(
    async () => {
      const replacement = await readBuiltinReplacement(request.kind, request.assetId);
      return replacement?.extension.id === request.extensionId &&
        replacement.revision === request.reviewRevision
        ? replacement
        : null;
    },
    { readOnly: true },
  );
  if (!current) throw new ReplacedAssetError(STALE, 409);
  const entry = await trustedEntry(current.extension.name);
  if (!entry || !catalogMatches(current, entry)) throw new ReplacedAssetError(STALE, 409);
  const ref = { kind: current.row.kind, name: current.row.name };
  const plan = await trustedPlan(entry, [ref], true);
  if (!plan)
    throw new ReplacedAssetError("The package version of this asset failed validation.", 422);
  const item = plan.find((candidate) => candidate.kind === ref.kind && candidate.name === ref.name);
  if (!item) throw new ReplacedAssetError(STALE, 409);
  return { extensionName: current.extension.name, entry, item };
}

/** Map a known failure to a status, else return null. Messages never include asset content. */
function knownFailure(error: unknown): ReplacedAssetError | null {
  if (error instanceof ReplacedAssetError) return error;
  // A failed preservation aborts the restore.
  if (error instanceof AssetForkError) {
    if (error.status === 403) return new ReplacedAssetError(error.message, 403);
    if (error.status === 404 || error.status === 409) return new ReplacedAssetError(STALE, 409);
    return new ReplacedAssetError("The server could not preserve a recovery copy.", 422);
  }
  if (error instanceof ForkDependencyError)
    return new ReplacedAssetError("The server could not preserve a recovery copy.", 422);
  if (error instanceof ExtensionAssetConflictError || error instanceof ConflictingAssetOwnersError)
    return new ReplacedAssetError(STALE, 409);
  // A concurrent restore of the same revision, or a racing copy name.
  if (
    isConstraintViolation(error, "unique") ||
    (error instanceof Error &&
      /UNIQUE constraint failed|SQLITE_CONSTRAINT_UNIQUE/.test(error.message))
  )
    return new ReplacedAssetError(STALE, 409);
  return null;
}

async function attemptRestore(
  request: RestoreAssetInput,
  caller: AssetForkCaller,
): Promise<RestoreAssetResult> {
  const store = getStorage();
  // A denied call or a completed retry never reaches the script checks.
  const settled = await store.transaction(() => settledRestore(request, caller), {
    readOnly: true,
  });
  if (settled.replay) return settled.replay;
  const prepared = await prepareRestore(request);

  return store.transaction(async () => {
    const { auth, replay } = await settledRestore(request, caller);
    if (replay) return replay;
    const replacement = await readBuiltinReplacement(request.kind, request.assetId, {
      lock: true,
    });
    if (
      !replacement ||
      replacement.extension.id !== request.extensionId ||
      replacement.extension.name !== prepared.extensionName ||
      replacement.row.name !== prepared.item.name ||
      replacement.revision !== request.reviewRevision ||
      !catalogMatches(replacement, prepared.entry)
    )
      throw new ReplacedAssetError(STALE, 409);
    const version = replacement.extension.activeVersion;
    if (auth.approvedVersion !== null && auth.approvedVersion !== version)
      throw new ReplacedAssetError(STALE, 409);

    const recoveryCopyId = await preserveRecoveryCopy(
      replacement,
      recoveryActor(auth),
      caller.source,
    );
    await restoreReplacedPackage({
      replacement,
      item: prepared.item,
      audit: {
        agentId: auth.actorKind === "agent" ? auth.actorId : null,
        userId: auth.actorKind === "user" ? auth.actorId : null,
      },
    });
    await store.repos.extensions.insertAssetRestore({
      reviewRevision: request.reviewRevision,
      extensionId: request.extensionId,
      kind: request.kind,
      assetId: request.assetId,
      version,
      recoveryCopyId,
      actorKind: auth.actorKind,
      actorId: auth.actorId,
      approverId: auth.approverId,
      approvalRequestId: request.approvalRequestId ?? null,
      createdAt: new Date().toISOString(),
    });
    return restoredResult(request.kind, request.assetId, request.extensionId, recoveryCopyId);
  });
}

/**
 * Restore the reviewed package version of one replaced built-in asset. Keep the
 * original ID, operator values and enabled state. Preserve the prior content first.
 */
export async function restoreReplacedAsset(
  input: RestoreAssetInput,
  caller: AssetForkCaller,
): Promise<RestoreAssetResult> {
  const parsed = RestoreAssetInputSchema.safeParse(input);
  if (!parsed.success) throw new ReplacedAssetError("The restore request is invalid.", 400);
  const request = parsed.data;
  try {
    return await attemptRestore(request, caller);
  } catch (error) {
    const failure = knownFailure(error);
    // Another call can complete this decision during the attempt. Return its result.
    if (failure?.status === 409) {
      const late = await getStorage().transaction(() => settledRestore(request, caller), {
        readOnly: true,
      });
      if (late.replay) return late.replay;
    }
    throw failure ?? error;
  }
}
