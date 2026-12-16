/**
 * Operator-only agent delete and restore (migration 334). A delete appends the
 * full `agents` row to the append-only `agent_history` table, then hard-deletes
 * the row; a restore reinserts the latest `deleted` snapshot under the same id,
 * so data keyed by agent id without a foreign key (tasks, memories, scripts,
 * config) reattaches. Rows behind a cascading foreign key do not come back.
 */

import type { AgentDeleteBlockerCounts, AgentHistoryRow } from "@desplega/storage";
import type { Agent, AgentHistoryEvent } from "../types";
import { TERMINAL_TASK_STATUSES } from "../types";
import { scrubSecrets } from "../utils/secret-scrubber";
import {
  deleteAgent,
  getAgentById,
  getAllAgents,
  getScheduledTaskById,
  getSkillById,
  getWorkflow,
  installSystemDefaultSkillsForAgent,
  isExtensionAgent,
} from "./db";
import { getStorage } from "./storage";
import { revokeAllAgentSessionTokens } from "./users";

/** A refused delete or restore; `code` is the machine-readable reason. */
export class AgentHistoryError extends Error {
  constructor(
    message: string,
    readonly status: 404 | 409,
    readonly code: string,
    readonly blockers: Array<{ code: string; message: string }> = [],
  ) {
    super(message);
    this.name = "AgentHistoryError";
  }
}

// Each count refuses the delete. The last three are NO ACTION foreign keys
// that would otherwise fail the DELETE itself.
const COUNT_BLOCKERS: Array<[code: keyof AgentDeleteBlockerCounts, what: string]> = [
  [
    "open_tasks",
    "non-terminal task(s) are assigned or offered to it; finish, cancel or reassign them",
  ],
  ["schedules", "enabled schedule(s) target it; disable or retarget them"],
  ["owned_skills", "skill(s) are owned by it"],
  ["owned_mcp_servers", "MCP server(s) are owned by it"],
  ["inboxes", "AgentMail inbox(es) map to it"],
];

async function deleteBlockers(agent: Agent): Promise<Array<{ code: string; message: string }>> {
  const blockers: Array<{ code: string; message: string }> = [];
  if (agent.isLead) blockers.push({ code: "lead", message: "The lead agent cannot be deleted." });
  if (isExtensionAgent(agent)) {
    blockers.push({ code: "extension", message: "Uninstall the extension instead." });
  }
  // Offline means no worker is running, so nothing re-registers the id mid-delete.
  if (agent.status !== "offline") {
    blockers.push({ code: "not_offline", message: `Agent is ${agent.status}. Stop its worker.` });
  }
  if (agent.runtimePoolId) {
    blockers.push({ code: "pool_bound", message: `Unbind it from pool ${agent.runtimePoolId}.` });
  }
  const counts = await getStorage().repos.agents.countDeleteBlockers(
    agent.id,
    TERMINAL_TASK_STATUSES,
  );
  for (const [code, what] of COUNT_BLOCKERS) {
    const n = counts[code];
    if (n > 0) blockers.push({ code, message: `${n} ${what}.` });
  }
  return blockers;
}

type HistoryRow = AgentHistoryRow;

function rowToEvent(row: HistoryRow): AgentHistoryEvent {
  return {
    id: row.id,
    agentId: row.agent_id,
    event: row.event,
    actorRef: row.actor_ref,
    reason: row.reason,
    snapshot: JSON.parse(row.snapshot_json) as Record<string, unknown>,
    createdAt: row.created_at,
  };
}

async function appendEvent(
  agentId: string,
  event: HistoryRow["event"],
  actorRef: string,
  reason: string,
): Promise<AgentHistoryEvent> {
  const agents = getStorage().repos.agents;
  const snapshot = await agents.findAgentSnapshot(agentId);
  const row = await agents.insertHistory({
    id: crypto.randomUUID(),
    agent_id: agentId,
    event,
    actor_ref: actorRef,
    reason: scrubSecrets(reason.trim()),
    // Unscrubbed: restore must reinsert the row byte-exact.
    snapshot_json: JSON.stringify(snapshot),
    created_at: new Date().toISOString(),
  });
  if (!row) throw new Error("Failed to append agent history");
  return rowToEvent(row);
}

async function latestEvent(agentId: string): Promise<HistoryRow | null> {
  return await getStorage().repos.agents.latestHistory(agentId);
}

export async function deleteAgentToHistory(
  agentId: string,
  reason: string,
  actorRef: string,
): Promise<AgentHistoryEvent> {
  const storage = getStorage();
  return await storage.transaction(async () => {
    const agent = await getAgentById(agentId);
    if (!agent) throw new AgentHistoryError("Agent not found", 404, "not_found");
    const blockers = await deleteBlockers(agent);
    if (blockers.length > 0) {
      throw new AgentHistoryError(blockers[0]!.message, 409, blockers[0]!.code, blockers);
    }
    const event = await appendEvent(agentId, "deleted", actorRef, reason);
    // Every token that resolves to the agent dies with it.
    await revokeAllAgentSessionTokens(agentId);
    // Install rows hold NO ACTION foreign keys; restore reinstalls the system defaults.
    await storage.repos.agents.deleteAgentSkills(agentId);
    await storage.repos.agents.deleteAgentMcpServers(agentId);
    await deleteAgent(agentId);
    return event;
  });
}

export async function restoreAgentFromHistory(
  agentId: string,
  input: { reason: string; newName?: string },
  actorRef: string,
): Promise<{ agent: Agent; event: AgentHistoryEvent }> {
  const storage = getStorage();
  const agents = storage.repos.agents;
  return await storage.transaction(async () => {
    if (await getAgentById(agentId)) {
      throw new AgentHistoryError("Agent exists; nothing to restore", 409, "not_deleted");
    }
    if (await agents.findLegacyExtensionIdentity(agentId))
      throw new AgentHistoryError(
        "Retired extension identities cannot be restored",
        409,
        "extension_retired",
      );
    const last = await latestEvent(agentId);
    if (last?.event !== "deleted") {
      throw new AgentHistoryError("No deleted agent with this id", 404, "not_found");
    }
    const row: Record<string, string | number | null> = JSON.parse(last.snapshot_json);
    const name = input.newName?.trim() || String(row.name);
    row.name = name;
    row.lastUpdatedAt = new Date().toISOString();
    const taken = await agents.findAgentIdByName(name);
    if (taken) {
      throw new AgentHistoryError(
        `Another agent is named "${name}". Pass newName.`,
        409,
        "name_taken",
      );
    }
    // Only columns that still exist, so a snapshot taken before a later migration still restores.
    const columns = (await agents.listAgentColumns()).filter((c) => c in row);
    await agents.insertAgentSnapshot(
      columns,
      columns.map((c) => row[c] ?? null),
    );
    await installSystemDefaultSkillsForAgent(agentId);
    const event = await appendEvent(agentId, "restored", actorRef, input.reason);
    return { agent: (await getAgentById(agentId))!, event };
  });
}

/** Newest first; one agent's events, or every agent's. */
export async function listAgentHistory(agentId?: string): Promise<AgentHistoryEvent[]> {
  // shortcut: capped at 500 rows with no paging, add a cursor if the table outgrows it.
  const rows = await getStorage().repos.agents.listHistory(agentId || undefined, 500);
  return rows.map(rowToEvent);
}

const EXTENSION_MIGRATION_ACTOR = "system:extension-migration";

export function formatLogToken(value: string): string {
  const scrubbed = scrubSecrets(value);
  if (/^[A-Za-z0-9._:/@-]+$/.test(scrubbed)) return scrubbed;
  return JSON.stringify(scrubbed).replace(
    /[\p{Cc}\u2028\u2029]/gu,
    (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

export function formatSingleLineLogText(value: string): string {
  return scrubSecrets(value)
    .replaceAll("\r", "\\r")
    .replaceAll("\n", "\\n")
    .replaceAll("\t", "\\t")
    .replace(
      /[\p{Cc}\u2028\u2029]/gu,
      (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`,
    );
}
type DefaultCreationLink = {
  id: string;
  agentId: string;
  skillId: string;
  installedAt: string;
  isActive: number;
  verified: boolean;
};

/** Preserve creation evidence before seeders can update trusted default content. */
async function captureDefaultCreationEvidence(agent: Agent): Promise<void> {
  const agents = getStorage().repos.agents;
  const previous = await agents.findLegacyExtensionIdentity(agent.id);
  if (previous?.defaultCreationEvidence && previous.defaultCreationEvidence !== "[]") return;
  const joinedAt = await agents.legacyCreationTime(agent.id);
  const { verifiedLegacyDefaultSubscription } = await import("./seed-skills");
  const links: DefaultCreationLink[] = [];
  for (const link of await agents.listLegacySkillLinks(agent.id)) {
    links.push({
      id: link.id,
      agentId: link.agentId,
      skillId: link.skillId,
      installedAt: link.installedAt,
      isActive: link.isActive,
      verified:
        !!joinedAt &&
        link.isActive === 1 &&
        link.installedAt >= agent.createdAt &&
        link.installedAt <= joinedAt &&
        (await verifiedLegacyDefaultSubscription(link.skillId, agent.createdAt)),
    });
  }
  await agents.captureLegacyDefaultCreationEvidence(
    agent.id,
    JSON.stringify({ format: 1, agentCreatedAt: agent.createdAt, joinedAt, links }),
  );
}

function isLegacyIdentity(agent: Agent, name: string): boolean {
  return (
    agent.role === "extension" &&
    agent.name === `ext:${name}` &&
    agent.description === `System agent for extension ${name}` &&
    !agent.isLead &&
    agent.maxTasks === 0 &&
    agent.capabilities.length === 0 &&
    !agent.runtimePoolId &&
    !agent.runtimeProvisionAttempts &&
    !agent.runtimeProvisionRetryAt &&
    !agent.credStatus &&
    !agent.credentialMissing?.length &&
    !agent.provider &&
    !agent.harnessProvider &&
    !agent.claudeMd &&
    !agent.soulMd &&
    !agent.identityMd &&
    !agent.toolsMd &&
    !agent.setupScript &&
    !agent.heartbeatMd
  );
}

/** Inconsistent ownership needs operator review. Storage failures still abort the transaction. */
export class LegacyExtensionEvidenceError extends Error {}

async function assetCreators(kind: string, id: string): Promise<Array<string | null | undefined>> {
  switch (kind) {
    case "script":
      return [(await getStorage().repos.scripts.findScriptById(id))?.createdByAgentId];
    case "schedule":
      return [(await getScheduledTaskById(id))?.createdByAgentId];
    case "workflow":
      return [(await getWorkflow(id))?.createdByAgentId];
    case "skill": {
      const skill = await getSkillById(id);
      return [skill?.ownerAgentId, skill?.createdByAgentId];
    }
    default:
      return [];
  }
}

async function trackedLegacyCandidates(extension: { id: string; name: string }) {
  const creators = new Set<string>();
  for (const row of await getStorage().repos.extensions.listAssets(extension.id)) {
    for (const id of await assetCreators(row.kind, row.assetId)) if (id) creators.add(id);
  }
  const found: string[] = [];
  for (const id of creators) {
    const agent = await getAgentById(id);
    if (agent && isLegacyIdentity(agent, extension.name)) found.push(id);
  }
  return found;
}

/**
 * A released install creates its identity, but only enable links it. The released
 * installer records that identity on each original tracked asset. Accept exactly one.
 */
async function trackedLegacyIdentity(extension: { id: string; name: string }) {
  const found = await trackedLegacyCandidates(extension);
  if (found.length > 1)
    throw new LegacyExtensionEvidenceError("Tracked assets name conflicting legacy identities");
  return found[0] ?? null;
}

/** Tracked legacy identities without conversion or orphan evidence. */
async function unconvertedTrackedIdentities(extension: { id: string; name: string }) {
  const ids: string[] = [];
  for (const id of await trackedLegacyCandidates(extension)) {
    if (!(await getStorage().repos.agents.findLegacyExtensionIdentity(id))) ids.push(id);
  }
  return ids;
}

/**
 * Unlinked installations whose tracked legacy identities have no evidence yet. A
 * blocked never-enabled installation stays here, so a later boot can retry it.
 * Give the agents that the caller already read, so the agents table is read once.
 */
export async function pendingTrackedLegacyIdentities(
  extensions: Array<{ id: string; name: string; agentId: string | null }>,
  agents?: Array<{ name: string }>,
): Promise<Map<string, string[]>> {
  const names = new Set(
    (agents ?? (await getAllAgents({ includeExtensions: true })))
      .filter((agent) => agent.name.startsWith("ext:"))
      .map((agent) => agent.name.slice(4)),
  );
  const pending = new Map<string, string[]>();
  for (const extension of extensions) {
    if (extension.agentId || !names.has(extension.name)) continue;
    const ids = await unconvertedTrackedIdentities(extension);
    if (ids.length) pending.set(extension.id, ids);
  }
  return pending;
}

/** A linked or unconverted never-enabled legacy installation must not run or change its assets. */
export async function awaitsLegacyConversion(extension: {
  id: string;
  name: string;
  agentId: string | null;
}): Promise<boolean> {
  return !!extension.agentId || (await unconvertedTrackedIdentities(extension)).length > 0;
}

/** Capture the original link before any ownership change in the conversion transaction. */
export async function captureLegacyExtensionIdentity(extensionId: string): Promise<string | null> {
  const storage = getStorage();
  const extension = await storage.repos.extensions.findById(extensionId);
  if (!extension) return null;
  const agentId = extension.agentId ?? (await trackedLegacyIdentity(extension));
  if (!agentId) return null;
  const agent = await getAgentById(agentId);
  if (
    !agent ||
    !isLegacyIdentity(agent, extension.name) ||
    (await storage.repos.assets.isImportedEntity("agent", agent.id))
  )
    throw new LegacyExtensionEvidenceError("Legacy extension identity evidence is inconsistent");
  if (
    (await storage.repos.extensions.list()).some(
      (row) => row.id !== extensionId && row.agentId === agent.id,
    )
  )
    throw new LegacyExtensionEvidenceError("Legacy extension identity has conflicting owners");
  const previous = await storage.repos.agents.findLegacyExtensionIdentity(agent.id);
  if (previous && previous.extensionId !== extension.id)
    throw new LegacyExtensionEvidenceError(
      "Legacy identity provenance conflicts with the installation",
    );
  await storage.repos.agents.recordLegacyExtensionIdentity({
    id: agent.id,
    extensionId: extension.id,
    extensionName: extension.name,
    agentSnapshot: JSON.stringify(await storage.repos.agents.findAgentSnapshot(agent.id)),
    defaultLinks: "[]",
    convertedAt: null,
    createdAt: new Date().toISOString(),
    created_by: EXTENSION_MIGRATION_ACTOR,
    updated_by: EXTENSION_MIGRATION_ACTOR,
  });
  await captureDefaultCreationEvidence(agent);
  return agent.id;
}

/** Call after ownership decisions and link conversion, in the same transaction. */
export async function completeLegacyExtensionIdentityConversion(agentId: string): Promise<void> {
  const storage = getStorage();
  const evidence = await storage.repos.agents.findLegacyExtensionIdentity(agentId);
  if (!evidence || (await storage.repos.extensions.list()).some((row) => row.agentId === agentId))
    throw new Error("Legacy identity conversion is incomplete");
  await storage.repos.agents.completeLegacyExtensionIdentity(agentId, new Date().toISOString());
}

/** Run after conversion commits, before dispatch. Later boots retry each converted candidate. */
export async function cleanupLegacyExtensionIdentities(): Promise<{
  deleted: number;
  blocked: number;
}> {
  const storage = getStorage();
  const agents = storage.repos.agents;
  let deleted = 0;
  let blocked = 0;
  for (const candidate of await agents.listLegacyExtensionIdentities()) {
    if (!candidate.convertedAt) continue;
    try {
      const removed = await storage.transaction(async () => {
        if (!(await agents.lockAgent(candidate.id))) return false;
        const evidence = await agents.findLegacyExtensionIdentity(candidate.id);
        const agent = await getAgentById(candidate.id);
        if (!agent) return false;
        if (
          !evidence?.convertedAt ||
          !isLegacyIdentity(agent, evidence.extensionName) ||
          agent.status !== "offline" ||
          (await storage.repos.assets.isImportedEntity("agent", agent.id))
        )
          throw new Error("identity or worker evidence changed");
        if ((await storage.repos.extensions.list()).some((row) => row.agentId === agent.id))
          throw new Error("rollback relationship requires conversion");
        const counts = await agents.countDeleteBlockers(agent.id, TERMINAL_TASK_STATUSES);
        const countBlockers = Object.entries(counts)
          .filter(([, count]) => count > 0)
          .map(([code]) => code);
        const refBlockers = await agents.legacyExtensionDeleteBlockers(agent.id);
        const liveBlockers = [...new Set([...countBlockers, ...refBlockers])].sort();
        if (liveBlockers.length)
          throw new Error(`live references require review (${liveBlockers.join(", ")})`);
        const joinedAt = await agents.legacyCreationTime(agent.id);
        const links = await agents.listLegacySkillLinks(agent.id);
        const { verifiedLegacyDefaultSubscription } = await import("./seed-skills");
        const captured = JSON.parse(evidence.defaultCreationEvidence ?? "[]") as {
          format?: number;
          agentCreatedAt?: string;
          joinedAt?: string | null;
          links?: DefaultCreationLink[];
        };
        if (
          captured.format !== 1 ||
          captured.agentCreatedAt !== agent.createdAt ||
          captured.joinedAt !== joinedAt ||
          !Array.isArray(captured.links) ||
          captured.links.length !== links.length
        )
          throw new Error("subscription creation evidence requires review");
        for (const link of links) {
          const original = captured.links.find(
            (row) =>
              row.id === link.id &&
              row.skillId === link.skillId &&
              row.agentId === link.agentId &&
              row.installedAt === link.installedAt &&
              row.isActive === link.isActive,
          );
          if (
            !original?.verified ||
            !joinedAt ||
            link.isActive !== 1 ||
            link.installedAt < agent.createdAt ||
            link.installedAt > joinedAt ||
            !(await verifiedLegacyDefaultSubscription(link.skillId, agent.createdAt, true))
          )
            throw new Error("subscription provenance requires review");
        }
        await appendEvent(
          agent.id,
          "deleted",
          EXTENSION_MIGRATION_ACTOR,
          "Retired verified extension runtime identity after ownership conversion",
        );
        await agents.archiveLegacyDefaultLinks(agent.id, JSON.stringify(links));
        await revokeAllAgentSessionTokens(agent.id);
        await agents.deleteAgentSkills(agent.id);
        await deleteAgent(agent.id);
        return true;
      });
      if (removed) deleted++;
    } catch (error) {
      blocked++;
      const reason = formatSingleLineLogText(
        error instanceof Error ? error.message : String(error),
      );
      console.warn(
        "[extensions] Legacy cleanup deferred:",
        scrubSecrets(
          `${reason} agentId=${formatLogToken(candidate.id)} extensionName=${formatLogToken(candidate.extensionName)}`,
        ),
      );
    }
  }
  if (deleted || blocked)
    console.info(`[extensions] Legacy cleanup: ${deleted} archived, ${blocked} blocked`);
  return { deleted, blocked };
}

/** Capture orphan evidence in the same transaction as the conversion marker. */
export async function captureUninstalledLegacyExtensionIdentities(): Promise<void> {
  const storage = getStorage();
  const extensions = await storage.repos.extensions.list();
  const candidates = await getAllAgents({ includeExtensions: true });
  const linked = new Set(extensions.map((row) => row.agentId));
  // An installation that waits for review still owns its tracked identities.
  for (const ids of (await pendingTrackedLegacyIdentities(extensions, candidates)).values())
    for (const id of ids) linked.add(id);
  for (const row of candidates) {
    if (linked.has(row.id) || !row.name.startsWith("ext:")) continue;
    const agent = await getAgentById(row.id);
    const name = row.name.slice(4);
    if (
      !agent ||
      !name ||
      !isLegacyIdentity(agent, name) ||
      agent.status !== "offline" ||
      (await storage.repos.assets.isImportedEntity("agent", agent.id))
    )
      continue;
    await storage.repos.agents.recordLegacyExtensionIdentity({
      id: agent.id,
      extensionId: null,
      extensionName: name,
      agentSnapshot: JSON.stringify(await storage.repos.agents.findAgentSnapshot(agent.id)),
      defaultLinks: "[]",
      convertedAt: new Date().toISOString(),
      createdAt: new Date().toISOString(),
      created_by: EXTENSION_MIGRATION_ACTOR,
      updated_by: EXTENSION_MIGRATION_ACTOR,
    });
    await captureDefaultCreationEvidence(agent);
  }
}
