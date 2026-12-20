/**
 * App definition writes made for a caller: create, replace, patch, rollback, delete and
 * bundle import. HTTP and MCP resolve the principal, run `assertCanManageApp` where they
 * ran their `app.manage` check before, then call the operation. The operation checks the
 * same gate again, then parses, migrates, snapshots and writes the definition.
 *
 * `assertCanManageApp` audits its decision, allow or deny, once per request, as the routes
 * and tools did. The operations audit only a refusal: the pre-check audited the allow.
 *
 * Unlike the other modules here, an operation does not run in one transaction, and it does
 * not audit on commit. A definition write holds the in-process definition lock
 * (`withAppDefinitionLock`), and `migrateAppSchema` opens the transaction under the model
 * locks. A transaction around the lock would hold the process-global write lock while it
 * waits for a lock that another write holds while it waits for the write lock: a deadlock.
 * `app.manage` reads no row, so there is no race with the pre-check to close. The second
 * check makes each operation safe for a caller that skips the pre-check.
 *
 * The ownership checks of a definition (foreign-owned and lead-run scripts) run in
 * `parseAppDefinition` with the writer: the agent id and the user flag of the request, which
 * can differ from the principal (an operator key with X-Agent-ID).
 *
 * App rows, per-user config, queries, sync and action runs are not the definition: their
 * routes and tools keep their `app.use` checks. scripts/check-resource-writes.ts keeps
 * src/http/ and src/tools/ off the raw definition writes. The operations end in `For`
 * because the raw functions own the plain names (`createApp`), and the guard matches by name.
 */
import type { AppBundle, AppImportResult, AppImportWriter } from "../../apps/bundle";
import { importAppBundle } from "../../apps/bundle";
import {
  type AppDefinition,
  type AppValidationIssue,
  parseAppDefinition,
} from "../../apps/definition";
import { purgeAppPresenceRooms, purgeAppRows } from "../../apps/row-store";
import {
  type AppMigration,
  type AppMigrationReport,
  AppSchemaMigrationError,
  AppSnapshotFailure,
  migrateAppSchema,
  withAppDefinitionLock,
} from "../../apps/schema-migrate";
import {
  type AppRecord,
  appDefinitionNeedsRepair,
  createApp,
  deleteApp,
  getApp,
  updateApp,
} from "../../apps/store";
import { rollbackApp, snapshotApp } from "../../apps/version";
import {
  type AppDefinitionWriteInput,
  type AppDefinitionWriteResult,
  type AppWriteFailure,
  commitAppDefinitionWrite,
} from "../../apps/write";
import { can, type RbacCheck, type RbacPrincipal } from "../../rbac";
import { ResourceForbiddenError, ResourceNotFoundError } from "./errors";
import { type Gate, precheck } from "./gates";

type Source = "http" | "mcp";

/** The agent and the user flag of the request: `parseAppDefinition` checks ownership for them. */
export type AppWriter = { agentId?: string; isUser?: boolean };
type WriteContext = { source: Source; writer: AppWriter };

export type CreateAppResult =
  | { ok: true; app: AppRecord; definition: AppDefinition }
  | { ok: false; issues: AppValidationIssue[] };

export type ReplaceAppResult =
  | {
      ok: true;
      /** Null when the app was deleted during the write. */
      app: AppRecord | null;
      migration: AppMigrationReport;
      /** The parsed definition. Undefined when the request kept the stored one. */
      definition?: AppDefinition;
    }
  | AppWriteFailure;

function manageGate(principal: RbacPrincipal, appId: string | undefined, source: Source): Gate {
  const check: RbacCheck = {
    principal,
    verb: "app.manage",
    resource: appId ? { kind: "app", appId } : { kind: "none" },
    source,
  };
  return { check, refuse: (reason) => new ResourceForbiddenError("app.manage", reason) };
}

/** The re-check of each operation. */
function recheck(principal: RbacPrincipal, appId: string | undefined, source: Source): void {
  precheck([manageGate(principal, appId, source)]);
}

function parseContext(writer: AppWriter) {
  return {
    resolveApp: getApp,
    writerAgentId: writer.agentId ?? null,
    ...(writer.isUser === undefined ? {} : { writerIsUser: writer.isUser }),
  };
}

/**
 * Throws ResourceForbiddenError when `principal` may not manage the app `appId`, or create
 * an app (no `appId`). Audits the decision.
 */
export function assertCanManageApp(
  principal: RbacPrincipal,
  appId: string | undefined,
  source: Source,
): void {
  const gate = manageGate(principal, appId, source);
  const decision = can(gate.check);
  if (!decision.allow) throw gate.refuse(decision.reason);
}

export async function createAppFor(
  principal: RbacPrincipal,
  input: { name: string; description?: string; definition: unknown },
  { source, writer }: WriteContext,
): Promise<CreateAppResult> {
  recheck(principal, undefined, source);
  const parsed = await parseAppDefinition(input.definition, parseContext(writer));
  if (!parsed.success) return { ok: false, issues: parsed.issues };
  const app = await createApp({
    name: input.name,
    description: input.description,
    definition: parsed.definition,
  });
  return { ok: true, app, definition: parsed.definition };
}

/**
 * Replace the definition (PUT, `app-upsert` with an appId). Without `definition` the stored
 * one stays, and a definition that needs repair refuses the write. A given definition
 * replaces a broken one: this is its repair path.
 */
export async function replaceAppFor(
  principal: RbacPrincipal,
  appId: string,
  input: {
    name?: string;
    description?: string;
    definition?: { value: unknown };
    migration?: AppMigration;
    forceElementBreak?: string[];
    /** Runs on the stored app before the lock is released (`app-upsert` reads its warnings here). */
    onWritten?: (app: AppRecord) => Promise<void>;
  },
  { source, writer }: WriteContext,
): Promise<ReplaceAppResult> {
  recheck(principal, appId, source);
  if (!(await getApp(appId))) return { ok: false, reason: "not-found" };
  return withAppDefinitionLock(appId, async (): Promise<ReplaceAppResult> => {
    const existing = await getApp(appId);
    if (!existing) return { ok: false, reason: "not-found" };
    let definition: AppDefinition | undefined;
    if (input.definition) {
      const parsed = await parseAppDefinition(input.definition.value, {
        ...parseContext(writer),
        currentAppId: appId,
        existingDefinition: existing.definition,
      });
      if (!parsed.success) {
        return { ok: false, reason: "invalid-definition", issues: parsed.issues };
      }
      definition = parsed.definition;
    } else if (appDefinitionNeedsRepair(existing)) {
      return { ok: false, reason: "needs-repair", issues: existing.definitionError };
    }
    let migrated: { result: AppRecord | null; migration: AppMigrationReport };
    try {
      migrated = await migrateAppSchema({
        appId,
        previousDefinition: appDefinitionNeedsRepair(existing) ? undefined : existing.definition,
        previousRawDefinition: existing.definition,
        nextDefinition: definition ?? existing.definition,
        migration: input.migration,
        forceElementBreak: input.forceElementBreak,
        snapshot: async () => {
          try {
            await snapshotApp(appId, writer.agentId);
          } catch {
            throw new AppSnapshotFailure();
          }
        },
        writeDefinition: () =>
          updateApp(appId, { name: input.name, description: input.description, definition }),
      });
    } catch (error) {
      if (error instanceof AppSchemaMigrationError) {
        return { ok: false, reason: "invalid-migration", issues: error.issues, error };
      }
      if (error instanceof AppSnapshotFailure) return { ok: false, reason: "snapshot-failed" };
      return { ok: false, reason: "migration-failed", error };
    }
    if (migrated.result) await input.onWritten?.(migrated.result);
    return { ok: true, app: migrated.result, migration: migrated.migration, definition };
  });
}

/** Patch the stored definition (PATCH, `app-patch`, `app-patch-node`). */
export async function patchAppFor(
  principal: RbacPrincipal,
  input: Omit<AppDefinitionWriteInput, "writerAgentId" | "writerIsUser">,
  { source, writer }: WriteContext,
): Promise<AppDefinitionWriteResult> {
  recheck(principal, input.appId, source);
  return commitAppDefinitionWrite({
    ...input,
    writerAgentId: writer.agentId,
    ...(writer.isUser === undefined ? {} : { writerIsUser: writer.isUser }),
  });
}

/** Restore a snapshot. Throws the `AppRollback*` errors of src/apps/version.ts and the migration errors. */
export async function rollbackAppFor(
  principal: RbacPrincipal,
  input: { appId: string; version: number; migration?: AppMigration; forceElementBreak?: string[] },
  { source, writer }: WriteContext,
): ReturnType<typeof rollbackApp> {
  recheck(principal, input.appId, source);
  return rollbackApp({
    ...input,
    changedByAgentId: writer.agentId,
    writerAgentId: writer.agentId ?? null,
    ...(writer.isUser === undefined ? {} : { writerIsUser: writer.isUser }),
  });
}

/** Delete an app, its rows and its presence rooms. Throws ResourceNotFoundError. */
export async function deleteAppFor(
  principal: RbacPrincipal,
  appId: string,
  { source }: { source: Source },
): Promise<void> {
  recheck(principal, appId, source);
  const app = await getApp(appId);
  if (!app) throw new ResourceNotFoundError("app not found");
  let deleted = false;
  // Intentional float-model asymmetry: DELETE bypasses the ElementRef compatibility
  // gate; consumers of the removed app degrade to the Phase 6 error card.
  // A broken definition (definitionError) must not block deletion: DELETE is the
  // recovery path. The model list only picks purge lock names; the purge itself
  // sweeps the whole app namespace, so an empty list is safe.
  const purgeModels = app.definitionError ? [] : Object.keys(app.definition.models);
  await purgeAppRows(app.id, purgeModels, async () => {
    deleted = await deleteApp(app.id);
  });
  if (!deleted) throw new ResourceNotFoundError("app not found");
  await purgeAppPresenceRooms(app.id);
}

/** Create an app from an export bundle, with its scripts and rows. */
export async function importAppFor(
  principal: RbacPrincipal,
  bundle: AppBundle,
  options: { source: Source; keepId: boolean; writer: AppImportWriter },
): Promise<AppImportResult> {
  recheck(principal, undefined, options.source);
  return importAppBundle(bundle, { keepId: options.keepId, writer: options.writer });
}
