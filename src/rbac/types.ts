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

/**
 * An installed extension acting as itself: one installation and the version that runs.
 * Only the server builds it (src/extensions/principal.ts), never from a header or a manifest
 * name. `can()` decides it from `operations` alone and never falls back to agent, Lead or
 * operator rules.
 */
export type ExtensionPrincipal = {
  kind: "extension";
  extensionId: string;
  version: number;
  /** The installation name, for display only. Never part of a decision. */
  name: string;
  /** Administrator runtime grants of this version and its content hash, sorted. */
  operations: readonly string[];
  /**
   * The tool that this call runs, set by the MCP bridge for each call. `can()` lets the RBAC
   * checks inside a granted tool pass (`EXTENSION_TOOL_VERBS`), never the checks of another tool.
   */
  tool?: string;
};

/** The principals a legacy rule evaluates. `can()` denies a guest before any rule runs. */
export type RbacRulePrincipal =
  | { kind: "agent"; agentId: string; isLead: boolean }
  | {
      kind: "user";
      userId: string;
      grant?: AdmissionGrant;
      /** The dashboard sent the operator key and named this user. For the audit log only. */
      viaOperatorKey?: true;
    }
  /** Shared swarm key (operator bearer). */
  | { kind: "operator" };

/**
 * Only what the legacy rules need — richer resource shapes arrive with
 * resource ACLs (increment 6).
 */
export type RbacResource =
  /** One runtime operation (an MCP tool name) that an extension principal calls. */
  | { kind: "extension-operation"; operation: string }
  | {
      kind: "task";
      taskId: string;
      requestedByUserId?: string | null;
      creatorAgentId?: string | null;
      /** Assignee. fs "owner" = assignee OR creator (src/http/fs.ts canMutateTask). */
      agentId?: string | null;
      /**
       * The person who started the workflow run whose node created the task as an extension.
       * Only `get-task-details` sets it, and only `task.read.own` reads it.
       */
      runStarterUserId?: string | null;
    }
  /** Target-agent resources (profile, context, skills-for-agent). */
  | { kind: "agent"; agentId: string }
  | { kind: "kv-namespace"; namespace: string }
  | {
      kind: "app";
      appId: string;
      /**
       * Principal-mode extension whose package currently manages this app (`extension_assets`
       * state `managed`). Set only by tools that check app ownership for an extension principal;
       * absent fails closed in `can()`.
       */
      managedByExtensionId?: string | null;
    }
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
