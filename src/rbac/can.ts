/**
 * Central authorization engine (DES-445, slice 1).
 *
 * `can()` is pure and synchronous: no DB imports, no caching (correctness >
 * performance — every call evaluates directly). It centralizes the DECISION;
 * call sites keep their existing denial presentation (MCP soft failures,
 * HTTP 403 bodies).
 *
 * Audit seam: `setAuditSink()` installs a fire-and-forget observer invoked
 * (sync, exceptions swallowed) on every `can()` call — allow AND deny. The
 * real batched writer is wired at server boot in increment 2 (Phase 6);
 * until then the sink stays unset and `can()` still decides correctly.
 */
import {
  EXTENSION_STATE_OPERATIONS,
  extensionStateNamespace,
  SHARED_STATE_GRANT_PREFIX,
} from "@desplega/extensions/runtime-operations";
import { isRbacEnabled } from "./admission";
import { LEGACY_POLICY } from "./legacy-policy";
import type { PermissionVerb } from "./permissions";
import type { ExtensionPrincipal, RbacCheck, RbacDecision, RbacResource } from "./types";

/**
 * An extension principal passes only what its runtime grants allow (extensions stack, step 6a).
 * It never falls back to an agent, Lead or operator rule. Verb families:
 * - `extension.runtime` on an `extension-operation`: the MCP bridge gate for each call. A
 *   granted operation passes. The KV state operations pass without a grant, because the
 *   namespace check below limits each of their calls.
 * - `extension.runtime` on a `kv-namespace`: the extension's own state namespace passes, and a
 *   shared namespace passes with its exact `kv-namespace:` grant. Every other namespace fails.
 * - `integration.slack.post`: passes with the `slack-post` grant (the tool's own check).
 * - Every other verb fails, for example `config.read.secrets`: `get-config` returns masked values.
 */
function extensionAllows(
  principal: ExtensionPrincipal,
  verb: PermissionVerb,
  resource: RbacResource | undefined,
): boolean {
  if (verb === "integration.slack.post") return principal.operations.includes("slack-post");
  if (verb !== "extension.runtime") return false;
  if (resource?.kind === "extension-operation") {
    return (
      (EXTENSION_STATE_OPERATIONS as readonly string[]).includes(resource.operation) ||
      principal.operations.includes(resource.operation)
    );
  }
  if (resource?.kind === "kv-namespace") {
    return (
      resource.namespace === extensionStateNamespace(principal.extensionId) ||
      principal.operations.includes(`${SHARED_STATE_GRANT_PREFIX}${resource.namespace}`)
    );
  }
  return false;
}

function extensionDenyReason(verb: PermissionVerb, resource: RbacResource | undefined): string {
  if (resource?.kind === "extension-operation") {
    return `the extension has no runtime grant for "${resource.operation}"`;
  }
  if (resource?.kind === "kv-namespace") {
    return `the extension may use only its own state namespace and granted shared namespaces, not "${resource.namespace}"`;
  }
  return `an extension cannot get '${verb}' from a runtime grant`;
}

export type AuditSink = (check: RbacCheck, decision: RbacDecision) => void;

let auditSink: AuditSink | null = null;

export function setAuditSink(fn: AuditSink): void {
  auditSink = fn;
}

export function clearAuditSink(): void {
  auditSink = null;
}

/**
 * The decision `can()` returns, without the audit row. For a capability probe
 * whose deny refuses nothing (the caller falls back to a narrower view), so the
 * audit log keeps only decisions that gate access.
 */
export function decide(check: RbacCheck): RbacDecision {
  const rule = LEGACY_POLICY[check.verb];
  let decision: RbacDecision;

  if (check.principal.kind === "extension") {
    decision = extensionAllows(check.principal, check.verb, check.resource)
      ? { allow: true }
      : {
          allow: false,
          reason: extensionDenyReason(check.verb, check.resource),
          missing: check.verb,
        };
  } else if (check.principal.kind === "guest") {
    decision = { allow: false, reason: rule.denyReason, missing: check.verb };
  } else if (check.principal.kind === "user" && isRbacEnabled()) {
    const { grant } = check.principal;
    if (!grant || (!grant.grantsAll && !grant.verbs.has(check.verb))) {
      decision = {
        allow: false,
        reason: `missing permission '${check.verb}'`,
        missing: check.verb,
      };
    } else if (!rule.evaluate(check.principal, check.resource)) {
      decision = { allow: false, reason: rule.denyReason, missing: check.verb };
    } else {
      decision = { allow: true };
    }
  } else {
    decision = rule.evaluate(check.principal, check.resource)
      ? { allow: true }
      : { allow: false, reason: rule.denyReason, missing: check.verb };
  }
  return decision;
}

export function can(check: RbacCheck): RbacDecision {
  const decision = decide(check);

  if (auditSink) {
    try {
      auditSink(check, decision);
    } catch {
      // The audit sink must never break or slow the request path.
    }
  }

  return decision;
}
