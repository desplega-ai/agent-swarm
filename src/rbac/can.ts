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
import { isRbacEnabled } from "./admission";
import { LEGACY_POLICY } from "./legacy-policy";
import type { RbacCheck, RbacDecision } from "./types";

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
    const operation =
      check.resource?.kind === "extension-operation" ? check.resource.operation : undefined;
    decision =
      check.verb === "extension.runtime" &&
      operation &&
      check.principal.operations.includes(operation)
        ? { allow: true }
        : {
            allow: false,
            reason: "The extension has no permission for this operation",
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
