/**
 * RBAC core types (DES-445, slice 1).
 *
 * Pure type definitions — no runtime imports beyond the permission registry.
 * `can()` is pure: callers pass the rows they already fetched (agent, task,
 * resource metadata); the engine never touches the DB.
 */
import type { AdmissionGrant } from "./admission";
import type { PermissionVerb } from "./permissions";

export type RbacPrincipal =
  | RbacRulePrincipal
  | ExtensionPrincipal
  /** Password-page viewer with no user identity. `can()` denies every verb. */
  | { kind: "guest" };

/** Server-resolved installation identity. Headers and manifest names cannot create it. */
export type ExtensionPrincipal = {
  kind: "extension";
  sourceStepId?: string;
  sourceScriptRunId?: string;
  extensionId: string;
  version: number;
  name: string;
  operations: readonly string[];
};

/** The principals a legacy rule evaluates. `can()` denies a guest before any rule runs. */
export type RbacRulePrincipal =
  | { kind: "agent"; agentId: string; isLead: boolean }
  | { kind: "user"; userId: string; grant?: AdmissionGrant }
  /** Shared swarm key (operator bearer). */
  | { kind: "operator" };

/**
 * Only what the legacy rules need — richer resource shapes arrive with
 * resource ACLs (increment 6).
 */
export type RbacResource =
  | { kind: "extension-operation"; operation: string }
  | {
      kind: "task";
      taskId: string;
      requestedByUserId?: string | null;
      creatorAgentId?: string | null;
      /** Assignee. fs "owner" = assignee OR creator (src/http/fs.ts canMutateTask). */
      agentId?: string | null;
    }
  /** Target-agent resources (profile, context, skills-for-agent). */
  | { kind: "agent"; agentId: string }
  | { kind: "kv-namespace"; namespace: string }
  | { kind: "app"; appId: string }
  /** Skills, mcp-servers, memory entries, scripts. */
  | { kind: "owned"; ownerAgentId?: string | null; scope?: string }
  /** An omitted extensionId denotes a new install; existing rows retain their creator. */
  | { kind: "extension"; extensionId?: string; createdByAgentId?: string | null }
  | { kind: "runtime_pool"; poolId?: string }
  | { kind: "runtime_controller"; controllerId?: string }
  | { kind: "none" };

export type RbacDecision =
  | { allow: true }
  | { allow: false; reason: string; missing: PermissionVerb };

export type RbacCheck = {
  principal: RbacPrincipal;
  verb: PermissionVerb;
  resource?: RbacResource;
  source: "mcp" | "http";
};
