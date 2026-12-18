/**
 * RBAC gates of the resource writes. Each resource module builds its own `Gate[]` and refusal
 * messages. Call `precheck` before validation, and `authorize` in the write transaction. If the
 * operation can fail after the check, call `enforce` first and `auditOnCommit` after the last
 * failure point. Then that failure adds no allow row.
 */
import { can, decide, type RbacCheck } from "../../rbac";
import { getStorage } from "../storage";
import type { ResourceForbiddenError } from "./errors";

/** One RBAC check of a write, with the refusal to throw when it denies. */
export type Gate = { check: RbacCheck; refuse: (reason: string) => ResourceForbiddenError };

/** Throw the first refusal, audited once. Allowed decisions are not audited here. */
export function precheck(gates: Gate[]): void {
  for (const gate of gates) {
    const decision = decide(gate.check);
    if (!decision.allow) {
      can(gate.check);
      throw gate.refuse(decision.reason);
    }
  }
}

/** Throw the first refusal, audited after the rollback. Returns the gates for `auditOnCommit`. */
export function enforce(gates: Gate[]): Gate[] {
  const storage = getStorage();
  for (const gate of gates) {
    const decision = decide(gate.check);
    if (!decision.allow) {
      storage.afterRollback(() => can(gate.check));
      throw gate.refuse(decision.reason);
    }
  }
  return gates;
}

/** Audit the allowed gates after the commit. */
export function auditOnCommit(gates: Gate[]): void {
  if (gates.length === 0) return;
  getStorage().afterCommit(() => {
    for (const gate of gates) can(gate.check);
  });
}

/** The check inside the write transaction: audits after the commit, or the refusal after the rollback. */
export function authorize(gates: Gate[]): void {
  auditOnCommit(enforce(gates));
}
