import type { PermissionVerb } from "./permissions";
import type { DashboardSectionId } from "./sections";

type AreaDefinition = {
  label: string;
  pages: readonly DashboardSectionId[];
  viewLabel?: string;
};

const AREA_DEFINITIONS = {
  "sessions-tasks": { label: "Sessions & tasks", pages: ["home", "sessions", "tasks"] },
  files: { label: "Files", pages: ["files"] },
  pages: { label: "Pages", pages: ["pages"] },
  apps: { label: "Apps", pages: ["apps"], viewLabel: "Use" },
  automations: { label: "Automations", pages: ["schedules", "workflows"] },
  approvals: { label: "Approvals", pages: ["approvals"] },
  integrations: {
    label: "Integrations",
    pages: ["channels", "tools", "playground", "fetch-credentials"],
  },
  "agents-runtime": { label: "Agents & runtime", pages: ["agents", "runtime-pools"] },
  skills: { label: "Skills", pages: ["skills"] },
  scripts: { label: "Scripts", pages: ["scripts"] },
  memory: { label: "Memory", pages: ["memory"] },
  configuration: {
    label: "Configuration",
    // Debug is not listed: its SQL explorer needs a grants-all role, so it is admin-only.
    pages: ["configuration", "ai-providers", "extensions", "repos", "templates"],
  },
  "usage-budgets": { label: "Usage & budgets", pages: ["usage"] },
} as const satisfies Record<string, AreaDefinition>;

export type AreaId = keyof typeof AREA_DEFINITIONS;
export type Level = "none" | "view" | "manage";

export type ExclusionReason =
  | "baseline"
  | "operator-granted"
  | "grant-all only"
  | "secret read"
  | "impersonation"
  | "KV/room write"
  | "no effect for a user"
  | "handler denies users";

export const PERMISSION_AREA_MAP = {
  "task.read.own": { area: "sessions-tasks", level: "view" },
  "session.presence": { area: "sessions-tasks", level: "view" },
  "task.create.own": { area: "sessions-tasks", level: "manage" },
  "task.cancel.own": { area: "sessions-tasks", level: "manage" },
  "task.steer.own": { area: "sessions-tasks", level: "manage" },
  "task.action.own": { area: "sessions-tasks", level: "manage" },
  "task.fs.mutate": { area: "sessions-tasks", level: "manage" },
  "session.share": { area: "sessions-tasks", level: "manage" },
  "task.progress.write": { area: "sessions-tasks", level: "manage" },

  "fs.join.own": { area: "files", level: "view" },
  "comb.presence": { area: "files", level: "view" },
  "objects.read": { area: "files", level: "view" },
  "objects.write": { area: "files", level: "manage" },

  "page.launch": { area: "pages", level: "view" },
  "page.delete.any": { area: "pages", level: "manage" },
  "design-system.write": { area: "pages", level: "manage" },

  "app.read": { area: "apps", level: "view" },
  "app.use": { area: "apps", level: "view" },
  "app.manage": { area: "apps", level: "manage" },

  "workflow.trigger": { area: "automations", level: "manage" },
  "workflow.run.event": { area: "automations", level: "manage" },
  "schedule.run.any": { area: "automations", level: "manage" },

  "approval.respond": { area: "approvals", level: "manage" },
  "approval.cancel.any": { area: "approvals", level: "manage" },
  "improvement.submit": { area: "approvals", level: "manage" },
  "improvement.approve": { area: "approvals", level: "manage" },

  "integration.chat.manage": { area: "integrations", level: "manage" },
  "integration.chat.post": { area: "integrations", level: "manage" },
  "task.slack.thread.bind": { area: "integrations", level: "manage" },
  "mcp-server.delete.any": { area: "integrations", level: "manage" },
  "mcp-server.install.any": { area: "integrations", level: "manage" },
  "mcp-server.uninstall.any": { area: "integrations", level: "manage" },
  "mcp-oauth.authorize.any": { area: "integrations", level: "manage" },
  "mcp-oauth.manage": { area: "integrations", level: "manage" },
  "script-connection.manage": { area: "integrations", level: "manage" },
  "oauth-app.manage": { area: "integrations", level: "manage" },
  "oauth-authorization.manage": { area: "integrations", level: "manage" },

  "agent.profile.update.any": { area: "agents-runtime", level: "manage" },
  "agent.lifecycle.manage": { area: "agents-runtime", level: "manage" },
  "runtime_pool.write": { area: "agents-runtime", level: "manage" },
  "runtime_pool.bind": { area: "agents-runtime", level: "manage" },
  "agent_profile.read": { area: "agents-runtime", level: "view" },
  "runtime_controller.write": { area: "agents-runtime", level: "manage" },

  "skill.create.swarm": { area: "skills", level: "manage" },
  "skill.install.any": { area: "skills", level: "manage" },
  "skill.install.global": { area: "skills", level: "manage" },
  "skill.uninstall.any": { area: "skills", level: "manage" },
  "skill.update.any": { area: "skills", level: "manage" },
  "skill.delete.any": { area: "skills", level: "manage" },

  "script.search": { area: "scripts", level: "view" },
  // POST /api/scripts/run needs an agent identity, but /mcp-user script-run admits users by this verb.
  "script.run": { area: "scripts", level: "manage" },
  "script.run.durable": { area: "scripts", level: "manage" },
  "script.run.cancel": { area: "scripts", level: "manage" },
  "script.api.create": { area: "scripts", level: "manage" },
  "script.api.update": { area: "scripts", level: "manage" },
  "script.api.rotate": { area: "scripts", level: "manage" },
  "script.api.delete": { area: "scripts", level: "manage" },

  "memory.delete.any": { area: "memory", level: "manage" },
  "memory.reembed": { area: "memory", level: "manage" },
  // Admission for POST /api/memory/index. Consolidated keys stay lead-only through can().
  "memory.write.consolidated": { area: "memory", level: "manage" },
  // A signed-in page session keeps the user principal, and the handler edits as the page agent.
  "memory.edit.any": { area: "memory", level: "manage" },

  "heartbeat.trigger": { area: "configuration", level: "manage" },
  "prompt-template.write": { area: "configuration", level: "manage" },
  "repo.merge-policy.write": { area: "configuration", level: "manage" },
  "repo.delete": { area: "configuration", level: "manage" },

  "budget.write": { area: "usage-budgets", level: "manage" },

  "favorite.write.own": { excluded: "baseline" },
  "checklist.write.own": { excluded: "baseline" },

  "session.read.all": { excluded: "operator-granted" },

  "user.role.manage": { excluded: "grant-all only" },
  // A worker runs its agent's setup script as bash at boot, with the swarm credentials, so a
  // writer gets operator power. Admin only, like config writes.
  "agent.setup-script.write": { excluded: "grant-all only" },
  // Same reason: workers clone a repo's url and run its hook install, and an extension runs
  // inside the API process.
  "repo.exec-config.write": { excluded: "grant-all only" },
  "extension.write": { excluded: "grant-all only" },
  "extension.activate": { excluded: "grant-all only" },
  // Takes an asset out of its extension's package, like an uninstall of that one asset.
  "extension.asset.detach": { excluded: "grant-all only" },
  // A runtime grant widens what extension code may do inside the API process.
  "extension.grant": { excluded: "grant-all only" },
  // Swarm config holds security switches (RBAC_ENABLED, budget admission, SSRF guards) that the
  // server applies, so a config writer can lift every limit. Admin only.
  "config.write.any": { excluded: "grant-all only" },
  // Settings > Models is an admin page; a group decides which model every task on it runs.
  "models.groups.write": { excluded: "grant-all only" },
  "config.delete.any": { excluded: "grant-all only" },

  "config.read.secrets": { excluded: "secret read" },
  "mcp-server.read.secrets": { excluded: "secret read" },
  "script.api.read.secrets": { excluded: "secret read" },

  "agent.act.any": { excluded: "impersonation" },
  "agent.token.manage": { excluded: "impersonation" },

  "kv.write.any": { excluded: "KV/room write" },

  "user.manage": { excluded: "no effect for a user" },
  "agent.context.read.any": { excluded: "no effect for a user" },
  "task.cancel.any": { excluded: "no effect for a user" },
  "task.reopen.any": { excluded: "no effect for a user" },
  "task.steer.any": { excluded: "no effect for a user" },
  // POST /api/session-logs checks it only for agent tokens.
  "session.logs.write.any": { excluded: "no effect for a user" },
  "memory.learning.inject": { excluded: "no effect for a user" },
  // From #3802: checked only through can(), whose legacy rules admit every user.
  "workflow.write.any": { excluded: "no effect for a user" },
  "schedule.write.any": { excluded: "no effect for a user" },
  "memory.index": { excluded: "no effect for a user" },
  // The inline install check uses can(), whose legacy rule admits every user.
  "extension.install.inline": { excluded: "no effect for a user" },
  // Only an extension principal passes it, from its runtime grants.
  "extension.runtime": { excluded: "no effect for a user" },
  "channel.delete": { excluded: "no effect for a user" },
  "integration.kapso.manage": { excluded: "no effect for a user" },
  "integration.chat.read": { excluded: "no effect for a user" },
  "integration.chat.dm": { excluded: "no effect for a user" },
  "integration.slack.post": { excluded: "no effect for a user" },
  "integration.slack.read": { excluded: "no effect for a user" },
  "integration.slack.thread.start": { excluded: "no effect for a user" },
  "integration.slack.channel.create": { excluded: "no effect for a user" },
  "integration.slack.channel.invite": { excluded: "no effect for a user" },
  "integration.slack.channel.archive": { excluded: "no effect for a user" },
  "integration.slack.upload": { excluded: "no effect for a user" },
  "integration.slack.delete": { excluded: "no effect for a user" },
  "integration.slack.update": { excluded: "no effect for a user" },
  "credential-binding.manage": { excluded: "no effect for a user" },
  "checklist.write.agent": { excluded: "no effect for a user" },
  "skill.promote.swarm": { excluded: "no effect for a user" },
  "link.remove.any": { excluded: "no effect for a user" },
  "schedule.deferral.update.any": { excluded: "no effect for a user" },
  "schedule.target.update.any": { excluded: "no effect for a user" },
  "task.parent.attach": { excluded: "no effect for a user" },
  "task.requester.assign": { excluded: "no effect for a user" },
  "memory.read.any": { excluded: "no effect for a user" },

  // POST /api/models-catalog/refresh requires a lead or operator.
  "models.catalog.write": { excluded: "handler denies users" },
  // PUT /api/models-catalog/harness-support requires an agent or operator.
  "models.harness-support.write": { excluded: "handler denies users" },
  // POST /api/model-profiles requires the operator.
  "models.profiles.write": { excluded: "handler denies users" },
  // POST /api/mcp-servers requires a lead or operator.
  "mcp-server.create.swarm": { excluded: "handler denies users" },
  // PUT /api/mcp-servers/{id} requires the owner agent, a lead or the operator.
  "mcp-server.update.any": { excluded: "handler denies users" },
  // PUT /api/mcp-servers/{id} rejects users before checking stdio writes.
  "mcp-server.stdio.write": { excluded: "handler denies users" },
  // POST /api/script-connections/{id}/sql-query requires an agent identity.
  "script-connection.invoke": { excluded: "handler denies users" },
  // POST /api/scripts/upsert requires a lead agent for global writes.
  "script.global.write": { excluded: "handler denies users" },
  // DELETE /api/scripts/{name} requires a lead agent for global deletes.
  "script.global.delete": { excluded: "handler denies users" },
} as const satisfies Record<
  PermissionVerb,
  { area: AreaId; level: "view" | "manage" } | { excluded: ExclusionReason }
>;

const entries = Object.entries(PERMISSION_AREA_MAP) as [
  PermissionVerb,
  (typeof PERMISSION_AREA_MAP)[PermissionVerb],
][];

export const BASELINE_VERBS = entries.flatMap(([verb, entry]) =>
  "excluded" in entry && entry.excluded === "baseline" ? [verb] : [],
);

export const AREAS = (Object.keys(AREA_DEFINITIONS) as AreaId[]).map((id) => {
  const definition: AreaDefinition = AREA_DEFINITIONS[id];
  const viewVerbs: PermissionVerb[] = [];
  const manageVerbs: PermissionVerb[] = [];
  for (const [verb, entry] of entries) {
    if ("area" in entry && entry.area === id) {
      (entry.level === "view" ? viewVerbs : manageVerbs).push(verb);
    }
  }
  const levels: readonly Level[] =
    manageVerbs.length > 0 ? ["none", "view", "manage"] : ["none", "view"];
  return { id, ...definition, viewVerbs, manageVerbs, levels };
});

const AREA_PAGES: ReadonlySet<DashboardSectionId> = new Set(AREAS.flatMap((area) => area.pages));

/**
 * Whether an area lists `page`, so a role can hold it. A page taken out of
 * every area (Debug) stays in roles stored before; readers drop it with this.
 */
export function isAreaPage(page: DashboardSectionId): boolean {
  return AREA_PAGES.has(page);
}

export function expandLevels(levels: Partial<Record<AreaId, Level>>): {
  verbs: PermissionVerb[];
  sections: DashboardSectionId[];
} {
  const verbs = new Set<PermissionVerb>(BASELINE_VERBS);
  const sections = new Set<DashboardSectionId>();
  for (const area of AREAS) {
    const level = levels[area.id];
    if (!level || level === "none") continue;
    for (const page of area.pages) sections.add(page);
    for (const verb of area.viewVerbs) verbs.add(verb);
    if (level === "manage") {
      for (const verb of area.manageVerbs) verbs.add(verb);
    }
  }
  return { verbs: [...verbs], sections: [...sections] };
}

export function deriveLevels(
  verbs: Iterable<string>,
  sections: Iterable<DashboardSectionId>,
): Record<AreaId, Level> {
  const held = new Set(verbs);
  const visible = new Set(sections);
  return Object.fromEntries(
    AREAS.map(({ id, manageVerbs, pages }) => {
      // One Manage verb is enough: a release that adds a verb must not turn a stored
      // Manage into View. Moving a verb from View to Manage needs a migration.
      const level: Level = manageVerbs.some((verb) => held.has(verb))
        ? "manage"
        : pages.some((page) => visible.has(page))
          ? "view"
          : "none";
      return [id, level];
    }),
  ) as Record<AreaId, Level>;
}
