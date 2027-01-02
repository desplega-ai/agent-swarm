/**
 * Built-in legacy policy (DES-445, slice 1).
 *
 * Data-driven rule table reproducing TODAY'S exact inline authorization rules
 * (research doc §3 / plan Appendix A, verified against HEAD 2026-07-07).
 * This IS `can()`'s disabled-mode policy — not allow-all. The role engine
 * (increment 3) replaces the lookup behind the same `can()` signature.
 *
 * Every rule is a small pure predicate `(principal, resource) => boolean`.
 * Compile-time exhaustiveness: `LEGACY_POLICY` must cover every
 * `PermissionVerb` (enforced via `satisfies`).
 */

import { isEnvFlagEnabled } from "../utils/env-flag";
import { isRbacEnabled } from "./admission";
import { hasLeadEquivalence } from "./elevated-agents";
import type { PermissionVerb } from "./permissions";
import type { RbacResource, RbacRulePrincipal } from "./types";

export type LegacyRule = {
  /** Stable rule identifier — surfaces in audit rows and debug output. */
  name: string;
  /** Human-readable reason attached to deny decisions. */
  denyReason: string;
  /** Pure predicate — true = allow. Never touches the DB. */
  evaluate: (principal: RbacRulePrincipal, resource: RbacResource | undefined) => boolean;
};

// ── Named rules (research §3 Rule column) ────────────────────────────────────

/** Lead agents, plus extension system agents registered as lead-equivalent. */
function actsAsLead(principal: RbacRulePrincipal): boolean {
  return principal.kind === "agent" && (principal.isLead || hasLeadEquivalence(principal.agentId));
}

const leadOnly: LegacyRule = {
  name: "lead-only",
  denyReason: "requires lead agent",
  evaluate: (principal) => actsAsLead(principal),
};

/**
 * Human principals: the shared API key (operator) and dashboard session users.
 * Dashboard users carry no admin flag today, so they are treated like the
 * operator, matching the config routes (`src/http/config.ts`).
 */
const operatorOrUser: LegacyRule = {
  name: "operator-or-user",
  denyReason: "requires operator or user authentication",
  evaluate: (principal) => principal.kind === "operator" || principal.kind === "user",
};

/** The shared API key only: swarm-wide settings that no session user or agent may change. */
const operatorOnly: LegacyRule = {
  name: "operator-only",
  denyReason: "requires operator authentication",
  evaluate: (principal) => principal.kind === "operator",
};

const leadOrOperatorOrUser: LegacyRule = {
  name: "lead-or-operator-or-user",
  denyReason: "requires lead agent, operator, or user authentication",
  evaluate: (principal) =>
    principal.kind === "operator" || principal.kind === "user" || actsAsLead(principal),
};

/**
 * Lead agents and the operator (shared API key with no agent identity). Plain dashboard users are
 * left out: nothing in the UI writes through a verb with this rule yet.
 */
const leadOrOperator: LegacyRule = {
  name: "lead-or-operator",
  denyReason: "requires lead agent or operator authentication",
  evaluate: (principal) => principal.kind === "operator" || actsAsLead(principal),
};

/**
 * Registered agents and the operator. Dashboard users are left out: a support row is a worker's
 * report about its own CLI (or an operator correction), and no UI writes one.
 */
const agentOrOperator: LegacyRule = {
  name: "agent-or-operator",
  denyReason: "requires a registered agent or operator authentication",
  evaluate: (principal) =>
    principal.kind === "operator" || (principal.kind === "agent" && principal.agentId !== ""),
};

const extensionWrite: LegacyRule = {
  name: "extension-owner-or-elevated",
  denyReason: "requires extension owner, lead agent, operator, or user authentication",
  evaluate: (principal, resource) => {
    if (leadOrOperatorOrUser.evaluate(principal, resource)) return true;
    return (
      principal.kind === "agent" &&
      principal.agentId !== "" &&
      resource?.kind === "extension" &&
      (resource.extensionId === undefined || resource.createdByAgentId === principal.agentId)
    );
  },
};

/**
 * A person, never an agent. With RBAC on, the operator key is refused too: the change must name
 * the admin user who made it (the verb is grant-all only, so only admin users reach this rule).
 * With RBAC off, the operator key keeps working for swarms without user accounts.
 */
const adminUser: LegacyRule = {
  name: "admin-user",
  denyReason: "requires an admin user",
  evaluate: (principal) =>
    principal.kind === "user" || (principal.kind === "operator" && !isRbacEnabled()),
};

// Deployment-only: agents cannot reset this through swarm_config.
const extensionActivation: LegacyRule = {
  name: "extension-activation",
  denyReason:
    "requires operator/user authentication, or a lead with EXTENSION_ALLOW_LEAD_ACTIVATION enabled",
  evaluate: (principal) =>
    principal.kind === "operator" ||
    principal.kind === "user" ||
    (actsAsLead(principal) && isEnvFlagEnabled("EXTENSION_ALLOW_LEAD_ACTIVATION", true)),
};

const leadOrTaskCreator: LegacyRule = {
  name: "lead-or-task-creator",
  denyReason: "requires lead agent or task creator",
  evaluate: (principal, resource) => {
    if (principal.kind !== "agent") return false;
    if (actsAsLead(principal)) return true;
    return (
      resource?.kind === "task" &&
      resource.creatorAgentId != null &&
      resource.creatorAgentId === principal.agentId
    );
  },
};

const leadOrResourceOwner: LegacyRule = {
  name: "lead-or-resource-owner",
  denyReason: "requires lead agent or resource owner",
  evaluate: (principal, resource) => {
    if (principal.kind !== "agent") return false;
    if (actsAsLead(principal)) return true;
    return (
      resource?.kind === "owned" &&
      resource.ownerAgentId != null &&
      resource.ownerAgentId === principal.agentId
    );
  },
};

const humanOrLeadOrResourceOwner: LegacyRule = {
  name: "human-or-lead-or-resource-owner",
  denyReason: "requires a human, the operator, a lead agent, or the resource owner",
  evaluate: (principal, resource) => {
    if (principal.kind === "operator" || principal.kind === "user") return true;
    if (actsAsLead(principal)) return true;
    return (
      resource?.kind === "owned" &&
      resource.ownerAgentId != null &&
      resource.ownerAgentId === principal.agentId
    );
  },
};

const leadOrOwnNamespace: LegacyRule = {
  name: "lead-or-own-namespace",
  denyReason: "requires lead agent or your own task:agent: namespace",
  evaluate: (principal, resource) => {
    if (principal.kind !== "agent") return false;
    if (actsAsLead(principal)) return true;
    // A blank agent id can never own a namespace — the pre-migration guards
    // used truthiness (`if (info.agentId && ...)`), so `X-Agent-ID: ""` plus
    // the literal namespace `task:agent:` must stay denied.
    return (
      principal.agentId !== "" &&
      resource?.kind === "kv-namespace" &&
      resource.namespace === `task:agent:${principal.agentId}`
    );
  },
};

const anyAuthenticated: LegacyRule = {
  name: "any-authenticated",
  denyReason: "requires an authenticated principal",
  // Reaching can() at all implies the request passed handleCore auth — every
  // constructed principal counts as authenticated. Unused by any slice-1 verb;
  // kept because Phase-1 additions and increment 3 need the rule kind.
  evaluate: () => true,
};

const requesterOwnsTask: LegacyRule = {
  name: "requester-owns-task",
  denyReason: "not the task requester",
  // Mirrors assertOwnsTask (src/tools/task-tool-ctx.ts): owner contexts
  // (agent-side and operator calls) always pass; user principals must match
  // the task's requestedByUserId.
  evaluate: (principal, resource) => {
    if (principal.kind !== "user") return true;
    return resource?.kind === "task" && resource.requestedByUserId === principal.userId;
  },
};

// ── Composites (verified against HEAD) ───────────────────────────────────────

/**
 * task.read.own: the requester, or the person who started the run of a package workflow whose
 * `agent-task` node created the task as the extension (no requester, src/extensions/
 * extension-task.ts). Read only: the other `.own` verbs keep requester-owns-task.
 */
const requesterOrRunStarter: LegacyRule = {
  name: "requester-or-run-starter",
  denyReason: requesterOwnsTask.denyReason,
  evaluate: (principal, resource) =>
    requesterOwnsTask.evaluate(principal, resource) ||
    (principal.kind === "user" &&
      resource?.kind === "task" &&
      !!resource.runStarterUserId &&
      resource.runStarterUserId === principal.userId),
};

/**
 * memory.delete.any — operator or user; the lead for its own or swarm-scoped
 * memories; any other agent for its own agent-scoped memories only. Swarm-scoped
 * memories are shared, so a worker cannot remove one, even one it wrote.
 */
const memoryDelete: LegacyRule = {
  name: "memory-delete",
  denyReason:
    "requires operator or user, the lead for swarm-scoped memories, or the owner for agent-scoped memories",
  evaluate: (principal, resource) => {
    if (principal.kind === "operator" || principal.kind === "user") return true;
    if (resource?.kind !== "owned") return false;
    const isOwner =
      principal.agentId !== "" &&
      resource.ownerAgentId != null &&
      resource.ownerAgentId === principal.agentId;
    if (actsAsLead(principal)) return isOwner || resource.scope === "swarm";
    return isOwner && resource.scope === "agent";
  },
};

/**
 * task.fs.mutate and task.parent.attach: operator OR user OR lead OR
 * task-assignee OR task-creator (src/http/fs.ts canMutateTask; send-task and
 * POST /api/tasks for a parentTaskId). Order-independent OR: today's early
 * operator/user returns short-circuit before agent identity, but no input
 * satisfies one branch while failing another, so a flat OR is equivalent
 * (plan Appendix A row 36 note).
 */
const taskFsMutate: LegacyRule = {
  name: "operator-or-user-or-lead-or-task-owner",
  denyReason: "requires operator, user, lead agent, task assignee, or task creator",
  evaluate: (principal, resource) => {
    if (principal.kind === "operator" || principal.kind === "user") return true;
    if (actsAsLead(principal)) return true;
    if (resource?.kind !== "task") return false;
    return (
      (resource.agentId != null && resource.agentId === principal.agentId) ||
      (resource.creatorAgentId != null && resource.creatorAgentId === principal.agentId)
    );
  },
};

/**
 * task.progress.write — operator OR user OR lead OR task-assignee OR unassigned
 * task (store-progress, POST /api/tasks/{id}/progress). A worker once completed
 * a workflow sibling's task with its own report; the creator gets no write
 * here, unlike task.fs.mutate. Leads may write, unlike HTTP finish.
 */
const taskProgressWrite: LegacyRule = {
  name: "operator-or-user-or-lead-or-task-assignee",
  denyReason: "requires operator, user, lead agent, or task assignee",
  evaluate: (principal, resource) => {
    if (principal.kind === "operator" || principal.kind === "user") return true;
    if (actsAsLead(principal)) return true;
    if (resource?.kind !== "task") return false;
    return resource.agentId == null || resource.agentId === principal.agentId;
  },
};

/** All named (non-composite) rule kinds, keyed by identifier. */
export const LEGACY_RULES = {
  "operator-or-user": operatorOrUser,
  "lead-or-operator-or-user": leadOrOperatorOrUser,
  "lead-or-operator": leadOrOperator,
  "agent-or-operator": agentOrOperator,
  "lead-only": leadOnly,
  "lead-or-task-creator": leadOrTaskCreator,
  "lead-or-resource-owner": leadOrResourceOwner,
  "human-or-lead-or-resource-owner": humanOrLeadOrResourceOwner,
  "lead-or-own-namespace": leadOrOwnNamespace,
  "any-authenticated": anyAuthenticated,
  "requester-owns-task": requesterOwnsTask,
} as const;

// ── Verb → rule table ────────────────────────────────────────────────────────

export const LEGACY_POLICY = {
  "user.manage": leadOnly,
  "agent.profile.update.any": leadOnly,
  "agent.setup-script.write": leadOnly,
  "agent.act.any": leadOnly,
  "agent.context.read.any": leadOnly,
  "task.cancel.any": leadOrTaskCreator,
  "task.reopen.any": leadOrTaskCreator,
  "approval.cancel.any": humanOrLeadOrResourceOwner,
  "approval.respond": operatorOrUser,
  "improvement.submit": anyAuthenticated,
  "improvement.approve": operatorOrUser,
  "task.steer.any": leadOrTaskCreator,
  "task.create.own": anyAuthenticated,
  "task.slack.thread.bind": operatorOnly,
  "task.requester.assign": leadOrOperatorOrUser,
  "task.read.own": requesterOrRunStarter,
  "task.cancel.own": requesterOwnsTask,
  "task.steer.own": requesterOwnsTask,
  "task.action.own": requesterOwnsTask,
  "task.fs.mutate": taskFsMutate,
  "task.parent.attach": taskFsMutate,
  "session.share": operatorOrUser,
  "session.presence": operatorOrUser,
  "session.read.all": operatorOrUser,
  "session.logs.write.any": leadOnly,
  "task.progress.write": taskProgressWrite,
  "favorite.write.own": anyAuthenticated,
  "checklist.write.own": anyAuthenticated,
  "checklist.write.agent": leadOnly,
  "memory.learning.inject": leadOnly,
  "memory.edit.any": leadOrResourceOwner,
  "memory.write.consolidated": leadOnly,
  "memory.index": humanOrLeadOrResourceOwner,
  "memory.read.any": leadOrOperatorOrUser,
  "memory.delete.any": memoryDelete,
  "memory.reembed": leadOrOperatorOrUser,
  "channel.delete": leadOnly,
  "repo.merge-policy.write": leadOrOperatorOrUser,
  "repo.exec-config.write": leadOrOperatorOrUser,
  "repo.delete": leadOrOperatorOrUser,
  "heartbeat.trigger": leadOrOperatorOrUser,
  "budget.write": leadOrOperatorOrUser,
  "integration.kapso.manage": leadOnly,
  "integration.chat.manage": leadOnly,
  "integration.chat.post": leadOnly,
  "integration.chat.read": leadOnly,
  "integration.chat.dm": leadOnly,
  "integration.slack.post": leadOnly,
  "integration.slack.read": leadOnly,
  "integration.slack.thread.start": leadOnly,
  "integration.slack.channel.create": leadOnly,
  "integration.slack.channel.invite": leadOnly,
  "integration.slack.channel.archive": leadOnly,
  "integration.slack.upload": leadOnly,
  "integration.slack.delete": leadOnly,
  "integration.slack.update": leadOnly,
  "credential-binding.manage": leadOnly,
  "script-connection.manage": leadOnly,
  "script-connection.invoke": anyAuthenticated,
  "oauth-app.manage": leadOnly,
  "oauth-authorization.manage": leadOnly,
  "config.write.any": leadOnly,
  "config.delete.any": leadOnly,
  "config.read.secrets": leadOnly,
  // HTTP runtime and agent tokens can read their own resolved config in src/http/config.ts.
  // Lead tokens retain config.read.secrets. This exception does not grant config administration.
  "models.catalog.write": leadOrOperator,
  "models.harness-support.write": agentOrOperator,
  "models.profiles.write": operatorOnly,
  "models.groups.write": leadOrOperatorOrUser,
  "skill.create.swarm": leadOnly,
  "skill.install.any": leadOnly,
  "skill.install.global": leadOnly,
  "skill.uninstall.any": leadOnly,
  "skill.update.any": leadOrResourceOwner,
  "skill.promote.swarm": leadOnly,
  "skill.delete.any": leadOrResourceOwner,
  "mcp-server.create.swarm": leadOnly,
  "mcp-server.install.any": leadOnly,
  "mcp-server.uninstall.any": leadOnly,
  "mcp-server.delete.any": leadOrResourceOwner,
  "mcp-server.update.any": leadOrResourceOwner,
  "mcp-server.stdio.write": leadOrOperatorOrUser,
  "mcp-server.read.secrets": leadOnly,
  "mcp-oauth.authorize.any": anyAuthenticated,
  "mcp-oauth.manage": leadOrOperatorOrUser,
  "kv.write.any": leadOrOwnNamespace,
  "comb.presence": operatorOrUser,
  "fs.join.own": anyAuthenticated,
  "page.delete.any": leadOrResourceOwner,
  // Any agent records the requester's answer to the first-page ask (src/tools/design-system.ts).
  "design-system.write": anyAuthenticated,
  // Opening a page is a read. Writes from the page session keep their own verbs.
  "page.launch": anyAuthenticated,
  // Global and repo overrides reach every agent's prompts, the lead's included.
  "prompt-template.write": humanOrLeadOrResourceOwner,
  // Humans only: agents edit objects with the board-* and sheet-* tools as themselves.
  "objects.read": operatorOrUser,
  "objects.write": operatorOrUser,
  "app.manage": anyAuthenticated,
  "app.read": anyAuthenticated,
  "app.use": anyAuthenticated,
  "script.global.write": leadOnly,
  "script.global.delete": leadOnly,
  "script.search": anyAuthenticated,
  "script.run": anyAuthenticated,
  // These routes were open to every agent and the operator; user roles gate them at admission.
  "script.run.durable": anyAuthenticated,
  "script.run.cancel": anyAuthenticated,
  "workflow.write.any": leadOrOperatorOrUser,
  "workflow.trigger": anyAuthenticated,
  "workflow.run.event": anyAuthenticated,
  "script.api.read.secrets": leadOnly,
  "script.api.create": leadOnly,
  "script.api.update": leadOnly,
  "script.api.rotate": leadOnly,
  "script.api.delete": leadOnly,
  "link.remove.any": leadOrResourceOwner,
  "schedule.deferral.update.any": leadOrResourceOwner,
  // A schedule fires as its creator, so only the creator or a lead picks what it runs.
  "schedule.target.update.any": leadOrResourceOwner,
  "schedule.write.any": leadOrOperatorOrUser,
  // A manual run fires as the creator too, so only the creator or a lead starts one.
  "schedule.run.any": leadOrResourceOwner,
  // Pool writes pick the image that receives a runtime token, so only humans
  // may make them. The lead may only place agents into operator-made pools.
  "runtime_pool.write": operatorOrUser,
  "runtime_pool.bind": leadOrOperatorOrUser,
  // Profiles are read to create workers, so the same callers as runtime_pool.bind.
  "agent_profile.read": leadOrOperatorOrUser,
  "runtime_controller.write": operatorOrUser,
  // A worker token stands in for the swarm API key on a worker, so only humans mint it.
  "agent.token.manage": operatorOrUser,
  // Deleting or restoring an agent is a human decision; no agent, the lead included.
  "agent.lifecycle.manage": operatorOrUser,
  // Agents never change human roles.
  "user.role.manage": operatorOrUser,
  "extension.write": extensionWrite,
  "extension.activate": extensionActivation,
  // The extension's owner or an elevated writer, like extension.write: a detach takes an asset
  // out of the package.
  "extension.asset.detach": extensionWrite,
  "extension.install.inline": leadOrOperatorOrUser,
  // A runtime grant lets extension code act beyond its own state, so no agent (a Lead or an
  // extension's own agent included) may grant one.
  "extension.grant": adminUser,
  // Decided only for an extension principal, from its grants (src/rbac/can.ts). Nobody else.
  "extension.runtime": {
    name: "extension-principal-only",
    denyReason: "only an extension principal runs extension runtime operations",
    evaluate: () => false,
  },
} as const satisfies Record<PermissionVerb, LegacyRule>;
