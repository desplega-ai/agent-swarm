/**
 * Script and script API writes made for a caller. The HTTP handler resolves the
 * principal and runs the pre-check (`assertCanWriteScript` /
 * `assertCanManageScriptApi`) where it ran its check before. It validates the
 * request outside any transaction (the typecheck too), then calls the operation
 * with the final data. The operation authorizes again, loads any target row
 * (404) and writes, in one transaction: the second check closes the race with
 * the pre-check. A script embedding runs after the commit.
 *
 * Each decision is audited once per request. The pre-check decides without an
 * audit and audits only its refusal. The operation audits its decisions after
 * the commit, or its refusal after the rollback, so a Postgres retry or
 * `--tx-replay` does not add rows.
 *
 * After the RBAC check, the managed lock (gates.ts) refuses a change to the
 * package fields of a script that an extension manages, and its delete.
 *
 * The MCP script tools call these HTTP routes, so every check has source
 * "http". Internal writers (the apps bundle, the seed scripts, the import
 * seeders, the extension asset adapters) call the raw db functions.
 * scripts/check-resource-writes.ts keeps src/http/ and src/tools/ off them.
 *
 * The operations end in `For` (`deleteScriptFor`) because the raw db functions
 * already own the plain names (`deleteScript`), and the guard matches by name.
 */
import { PACKAGE_FIELDS } from "@desplega/extensions/operator-fields";
import { type AppValidationIssue, collectScriptReferences } from "../../apps/definition";
import { listAppRecords } from "../../apps/store";
import type { RbacPrincipal } from "../../rbac";
import type { ScriptApiRecord, ScriptApiWithSecret, ScriptRecord, ScriptScope } from "../../types";
import {
  createScriptApi,
  deleteScript,
  deleteScriptApi,
  embedUpsertedScript,
  getScript,
  getScriptApiById,
  getScriptById,
  rotateScriptApiSecret,
  type ScriptIdentity,
  type ScriptWriteArgs,
  type UpsertScriptResult,
  updateScriptApi,
  upsertScriptRow,
} from "../scripts/db";
import { getStorage } from "../storage";
import { ResourceForbiddenError, ResourceNotFoundError } from "./errors";
import {
  authorize,
  type Gate,
  LOCK_ONLY_FIELDS,
  lockManagedAsset,
  lockPackageFields,
  precheck,
} from "./gates";

/** The verb a global-scope script write or delete needs. An agent-scope script needs none. */
export type GlobalScriptVerb = "script.global.write" | "script.global.delete";
export type ScriptApiVerb =
  | "script.api.create"
  | "script.api.update"
  | "script.api.rotate"
  | "script.api.delete";

export type DeleteScriptOutcome = { deleted: boolean } | { blocked: AppValidationIssue[] };

const scriptNotFound = () => new ResourceNotFoundError("Script not found");
const endpointNotFound = () => new ResourceNotFoundError("Endpoint not found");

/** A global script needs a lead (`verb`). An agent script has no gate: it is the caller's own. */
function globalScopeGates(
  principal: RbacPrincipal,
  scope: ScriptScope,
  verb: GlobalScriptVerb,
): Gate[] {
  if (scope !== "global") return [];
  const action = verb === "script.global.write" ? "write" : "delete";
  return [
    {
      check: { principal, verb, resource: { kind: "owned", scope: "global" }, source: "http" },
      refuse: () => new ResourceForbiddenError(verb, `Global ${action} requires lead agent`),
    },
  ];
}

/**
 * Only an agent-bound token is checked. The shared API key stays the operator
 * (the MCP script-apis tool checks its agent before it calls the route), and
 * HTTP admission checks the role grants of a user before the handler runs.
 */
function scriptApiGates(principal: RbacPrincipal, verb: ScriptApiVerb): Gate[] {
  if (principal.kind !== "agent") return [];
  return [
    {
      check: { principal, verb, resource: { kind: "none" }, source: "http" },
      refuse: (reason) => new ResourceForbiddenError(verb, `Forbidden: ${reason}`),
    },
  ];
}

/** Throws ResourceForbiddenError when `principal` may not write or delete (`verb`) a script in `scope`. */
export function assertCanWriteScript(
  principal: RbacPrincipal,
  verb: GlobalScriptVerb,
  scope: ScriptScope,
): void {
  precheck(globalScopeGates(principal, scope, verb));
}

/** Throws ResourceForbiddenError when `principal` may not do `verb` on a script API endpoint. */
export function assertCanManageScriptApi(principal: RbacPrincipal, verb: ScriptApiVerb): void {
  precheck(scriptApiGates(principal, verb));
}

/**
 * Every app definition that references `scriptId`, as path-bearing issues.
 *
 * Two-pass by design: the tolerant collector walks the stored JSON (so an app
 * whose definition no longer parses still reports its references with exact
 * paths), and any app that failed to decode at all (invalid stored JSON, where
 * the "definition" is a raw string) falls back to a substring probe. A broken
 * app is not consent to break it further.
 *
 * Cost: O(apps x definition size) per delete, all in memory. Deletes are rare
 * and single-app installs hold tens of apps, so no index is warranted.
 */
async function appScriptReferenceIssues(scriptId: string): Promise<AppValidationIssue[]> {
  const issues: AppValidationIssue[] = [];
  for (const app of await listAppRecords()) {
    const paths = collectScriptReferences(app.definition).get(scriptId) ?? [];
    if (
      paths.length === 0 &&
      app.definitionError !== undefined &&
      JSON.stringify(app.definition ?? null).includes(scriptId)
    ) {
      paths.push("its (unparseable) definition");
    }
    for (const path of paths) {
      issues.push({
        path: `apps.${app.id}`,
        message: `app "${app.name}" (${app.id}) uses this script at ${path}`,
      });
    }
  }
  return issues;
}

/** The fields that the managed lock checks on a script. */
const SCRIPT_LOCKED_FIELDS = [...PACKAGE_FIELDS.script, ...LOCK_ONLY_FIELDS.script];

/** The stored values of the fields that the managed lock checks on a script. */
function storedPackageFields(script: ScriptRecord) {
  return Object.fromEntries(SCRIPT_LOCKED_FIELDS.map((field) => [field, script[field]])) as Pick<
    ScriptRecord,
    (typeof SCRIPT_LOCKED_FIELDS)[number]
  >;
}

/** Upsert a script and its version in one transaction, then embed it after the commit. */
export async function upsertScriptFor(
  principal: RbacPrincipal,
  data: ScriptWriteArgs,
): Promise<UpsertScriptResult> {
  const written = await getStorage().transaction(async () => {
    authorize(globalScopeGates(principal, data.scope, "script.global.write"));
    const existing = await getScript(data);
    if (!existing) return upsertScriptRow(data);
    // On a managed script the lock drops the locked fields that keep their value ("" for
    // null too). A script write needs them, so they take the stored values. On any other
    // script `kept` holds every field of `data`, and `data` wins.
    const kept = await lockPackageFields("script", existing, data);
    return upsertScriptRow({ ...data, ...storedPackageFields(existing), ...kept });
  });
  return embedUpsertedScript(data, written);
}

/**
 * Delete a script unless an app references it. The reference check and the
 * delete share one transaction: an app upsert that validated against this
 * script and committed between a check outside it and the DELETE would leave
 * the app with a dangling scriptId that only an operator can edit out.
 */
export async function deleteScriptFor(
  principal: RbacPrincipal,
  identity: ScriptIdentity,
): Promise<DeleteScriptOutcome> {
  return getStorage().transaction(async () => {
    authorize(globalScopeGates(principal, identity.scope, "script.global.delete"));
    const existing = await getScript(identity);
    if (existing) {
      await lockManagedAsset("script", existing, "delete");
      // An app that wires this script as a source or a script action would be
      // left with a dangling reference: its definition stops parsing and every
      // write 409s "needs repair". Refuse the delete instead. Updates stay
      // allowed: a contract break there is a pass error with zero row churn.
      const references = await appScriptReferenceIssues(existing.id);
      if (references.length > 0) return { blocked: references };
    }
    return { deleted: await deleteScript(identity) };
  });
}

export async function createScriptApiFor(
  principal: RbacPrincipal,
  data: Parameters<typeof createScriptApi>[0],
): Promise<ScriptApiWithSecret> {
  return getStorage().transaction(async () => {
    authorize(scriptApiGates(principal, "script.api.create"));
    if (!(await getScriptById(data.scriptId))) throw scriptNotFound();
    return createScriptApi(data);
  });
}

/** Throws ResourceNotFoundError unless `endpointId` is an endpoint of `scriptId`. */
async function assertEndpointOf(scriptId: string, endpointId: string): Promise<void> {
  const endpoint = await getScriptApiById(endpointId);
  if (!endpoint || endpoint.scriptId !== scriptId) throw endpointNotFound();
}

/** Returns what `updateScriptApi` returns, as the route always sent it. */
export async function updateScriptApiFor(
  principal: RbacPrincipal,
  scriptId: string,
  endpointId: string,
  changes: Parameters<typeof updateScriptApi>[1],
): Promise<ScriptApiRecord | null> {
  return getStorage().transaction(async () => {
    authorize(scriptApiGates(principal, "script.api.update"));
    await assertEndpointOf(scriptId, endpointId);
    return updateScriptApi(endpointId, changes);
  });
}

/** Null when the endpoint uses `none` auth: there is no token to rotate. */
export async function rotateScriptApiSecretFor(
  principal: RbacPrincipal,
  scriptId: string,
  endpointId: string,
  updatedBy: string | null,
): Promise<ScriptApiWithSecret | null> {
  return getStorage().transaction(async () => {
    authorize(scriptApiGates(principal, "script.api.rotate"));
    await assertEndpointOf(scriptId, endpointId);
    return rotateScriptApiSecret(endpointId, updatedBy);
  });
}

export async function deleteScriptApiFor(
  principal: RbacPrincipal,
  scriptId: string,
  endpointId: string,
): Promise<boolean> {
  return getStorage().transaction(async () => {
    authorize(scriptApiGates(principal, "script.api.delete"));
    await assertEndpointOf(scriptId, endpointId);
    return deleteScriptApi(endpointId);
  });
}
