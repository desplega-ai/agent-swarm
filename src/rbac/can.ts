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
  extensionMemoryOwner,
  extensionStateNamespace,
  isDeniedRuntimeOperation,
  isExtensionActor,
  isGrantableRuntimeOperation,
  SHARED_STATE_GRANT_PREFIX,
} from "@desplega/extensions/runtime-operations";
import { isRbacEnabled } from "./admission";
import { LEGACY_POLICY } from "./legacy-policy";
import type { PermissionVerb } from "./permissions";
import type { ExtensionPrincipal, RbacCheck, RbacDecision, RbacResource } from "./types";

/**
 * The RBAC verbs that a granted tool checks inside itself. Its grant is consent for them, but
 * only while the extension runs that tool, and only on a resource in the extension's scope
 * (`inExtensionScope`). A verb that is not listed here fails, so a new check in a tool stays
 * closed until it is added.
 */
const EXTENSION_TOOL_VERBS: Readonly<Record<string, readonly PermissionVerb[]>> = {
  "send-task": ["task.parent.attach"],
  "get-task-details": ["task.read.own"],
  "app-get": ["app.use"],
  "app-query": ["app.use"],
  "app-rows-list": ["app.use"],
  "app-row-get": ["app.use"],
  "app-row-create": ["app.use"],
  "app-rows-create": ["app.use"],
  "app-row-patch": ["app.use"],
  "app-row-delete": ["app.use"],
  "app-rows-delete": ["app.use"],
  "memory-edit": ["memory.edit.any"],
  "memory-delete": ["memory.delete.any"],
  "slack-start-thread": ["integration.slack.thread.start"],
  "slack-update": ["integration.slack.update"],
  "chat-post": ["integration.chat.post"],
  "cancel-approval-request": ["approval.cancel.any"],
};

/** A grant row counts only for a grantable operation: never for a denied or unknown tool. */
function granted(principal: ExtensionPrincipal, operation: string): boolean {
  return isGrantableRuntimeOperation(operation) && principal.operations.includes(operation);
}

/**
 * A task is in scope when the extension created it. An app is in scope when the extension's
 * package currently manages it (`managedByExtensionId`). An owned resource (memory) is in scope
 * only when it is in the extension's private scope (`scope: "agent"` and `ownerAgentId:
 * extension:<id>`). Every other resource kind is out of scope.
 */
function inExtensionScope(principal: ExtensionPrincipal, resource: RbacResource | undefined) {
  if (!resource || resource.kind === "none") return true;
  if (resource.kind === "task") {
    return isExtensionActor(resource.creatorAgentId, principal.extensionId);
  }
  if (resource.kind === "app") {
    return resource.managedByExtensionId === principal.extensionId;
  }
  if (resource.kind === "owned") {
    if (principal.tool === "cancel-approval-request") {
      return isExtensionActor(resource.ownerAgentId, principal.extensionId);
    }
    return (
      resource.scope === "agent" &&
      resource.ownerAgentId === extensionMemoryOwner(principal.extensionId)
    );
  }
  return false;
}

/**
 * An extension principal passes only what its runtime grants allow (extensions stack, step 6a).
 * It never falls back to an agent, Lead or operator rule. Verb families:
 * - `extension.runtime` on an `extension-operation`: the MCP bridge gate for each call. A
 *   granted operation passes. The KV state operations pass without a grant, because the
 *   namespace check below limits each of their calls. A denied tool never passes.
 * - `extension.runtime` on a `kv-namespace`: the extension's own state namespace passes, and a
 *   shared namespace passes with its exact `kv-namespace:` grant. Every other namespace fails.
 * - `integration.slack.post`: passes with the `slack-post` grant (the tool's own check).
 * - A verb of `EXTENSION_TOOL_VERBS`: passes inside that granted tool, on an in-scope resource.
 * - Every other verb fails, for example `config.read.secrets`: `get-config` returns masked values.
 */
function extensionAllows(
  principal: ExtensionPrincipal,
  verb: PermissionVerb,
  resource: RbacResource | undefined,
): boolean {
  if (verb === "integration.slack.post") return granted(principal, "slack-post");
  if (verb !== "extension.runtime") {
    const { tool } = principal;
    return (
      !!tool &&
      granted(principal, tool) &&
      (EXTENSION_TOOL_VERBS[tool] ?? []).includes(verb) &&
      inExtensionScope(principal, resource)
    );
  }
  if (resource?.kind === "extension-operation") {
    if (
      (resource.operation === "memory-search" || resource.operation === "memory-get") &&
      granted(principal, "memory-read-swarm")
    ) {
      return true;
    }
    return (
      (EXTENSION_STATE_OPERATIONS as readonly string[]).includes(resource.operation) ||
      granted(principal, resource.operation)
    );
  }
  if (resource?.kind === "kv-namespace") {
    return (
      resource.namespace === extensionStateNamespace(principal.extensionId) ||
      granted(principal, `${SHARED_STATE_GRANT_PREFIX}${resource.namespace}`)
    );
  }
  return false;
}

function extensionDenyReason(verb: PermissionVerb, resource: RbacResource | undefined): string {
  if (resource?.kind === "extension-operation") {
    return isDeniedRuntimeOperation(resource.operation)
      ? `no grant can give an extension "${resource.operation}"`
      : `the extension has no runtime grant for "${resource.operation}"`;
  }
  if (resource?.kind === "kv-namespace") {
    return `the extension may use only its own state namespace and granted shared namespaces, not "${resource.namespace}"`;
  }
  if (resource?.kind === "task") {
    return `an extension gets '${verb}' only on a task that it created, inside a granted tool`;
  }
  if (resource?.kind === "app") {
    return `an extension gets '${verb}' only on an app that its package manages, inside a granted tool`;
  }
  if (resource?.kind === "owned") {
    return `an extension gets '${verb}' only on a resource that it owns, inside a granted tool`;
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
