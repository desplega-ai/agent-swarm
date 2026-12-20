/**
 * Installed agent profiles: reads, and the profile step of creating a worker from one.
 *
 * A profile is inert: defaults and file text that an extension installs
 * (src/be/extensions/assets.ts, the only writer). It has no runtime identity. A person, the
 * operator key or a Lead (`agent_profile.read`) may list and preview profiles, and select one
 * when it creates a worker in a runtime pool (`runtime_pool.bind`, src/be/runtime-pools/db.ts).
 * The worker gets a copy of the selected revision once. A later package update or removal never
 * changes that worker.
 *
 * A profile is available while the extension that manages it is enabled. A profile that no
 * extension manages (the extension uninstalled and kept an edited copy) stays available.
 *
 * Worker creation calls `assertCanSelectAgentProfile` before it reads the profile, so a refused
 * caller gets the 403 before any 404, 409 or 422. `selectAgentProfile` runs in the create
 * transaction: it authorizes again, then reads the selected revision.
 */
import { type AgentProfilePayload, AgentProfilePayloadSchema } from "@desplega/extensions/schemas";
import type { AgentProfileOwnedRow } from "@desplega/storage";
import { decide, isRbacEnabled, type RbacPrincipal } from "../../rbac";
import type { AgentProfile, AgentProfileSummary } from "../../types";
import { getStorage } from "../storage";
import { ResourceForbiddenError } from "./errors";
import { authorize, type Gate, precheck } from "./gates";

type Source = "http" | "mcp";

/** A profile selection that cannot create a worker. `status` is the HTTP status. */
export class AgentProfileSelectionError extends Error {
  constructor(
    message: string,
    readonly status: 404 | 409 | 422,
  ) {
    super(message);
    this.name = "AgentProfileSelectionError";
  }
}

function readGate(principal: RbacPrincipal, source: Source): Gate {
  return {
    check: { principal, verb: "agent_profile.read", resource: { kind: "none" }, source },
    refuse: (reason) =>
      new ResourceForbiddenError("agent_profile.read", `Forbidden: ${reason}`, {
        toolMessage: "Reading agent profiles requires a lead agent, operator, or user.",
      }),
  };
}

/** Throws ResourceForbiddenError when `principal` may not list or preview profiles. */
export function assertCanReadAgentProfiles(principal: RbacPrincipal, source: Source): void {
  precheck([readGate(principal, source)]);
}

/**
 * The setup script runs as bash when the worker boots, so copying it is a setup-script write.
 * Only these callers pass: the operator key, a Lead agent (the lead-only rule of
 * `agent.setup-script.write`), and a person under the rule of PUT /api/agents/{id}/profile
 * (with RBAC on, `agent.setup-script.write` or an admin role). Every other principal (a worker
 * agent, an extension, a guest) is refused.
 */
export function assertCanCopySetupScript(principal: RbacPrincipal, source: Source): void {
  if (principal.kind === "operator") return;
  if (principal.kind === "user") {
    const grant = principal.grant;
    if (!isRbacEnabled() || grant?.grantsAll || grant?.verbs.has("agent.setup-script.write"))
      return;
  } else if (
    principal.kind === "agent" &&
    decide({
      principal,
      verb: "agent.setup-script.write",
      resource: { kind: "agent", agentId: principal.agentId },
      source,
    }).allow
  ) {
    return;
  }
  throw new ResourceForbiddenError(
    "agent.setup-script.write",
    "Forbidden: copying a profile's setup script needs 'agent.setup-script.write'",
  );
}

/** The pre-check of worker creation from a profile. Call it before validating the request. */
export function assertCanSelectAgentProfile(
  principal: RbacPrincipal,
  selection: { includeSetupScript?: boolean },
  source: Source,
): void {
  precheck([readGate(principal, source)]);
  if (selection.includeSetupScript) assertCanCopySetupScript(principal, source);
}

/** Null when the stored payload is not a valid profile (a corrupt or hand-edited row). */
function parsePayload(row: AgentProfileOwnedRow): AgentProfilePayload | null {
  try {
    const parsed = AgentProfilePayloadSchema.safeParse(JSON.parse(row.payload));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function isAvailable(row: AgentProfileOwnedRow): boolean {
  return row.ownerExtensionId === null || row.ownerEnabled === 1;
}

function summaryOf(
  row: AgentProfileOwnedRow,
  payload: AgentProfilePayload | null,
): AgentProfileSummary {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    revision: row.revision,
    available: payload !== null && isAvailable(row),
    hasSetupScript: (payload?.files.setupScript ?? "") !== "",
    ...(row.ownerExtensionId && row.ownerExtensionName
      ? {
          managedBy: {
            extensionId: row.ownerExtensionId,
            extensionName: row.ownerExtensionName,
            state: "managed" as const,
          },
        }
      : {}),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/** Every installed profile, by name, without file text. */
export async function listAgentProfiles(): Promise<AgentProfileSummary[]> {
  return (await getStorage().repos.agentProfiles.listOwned()).map((row) =>
    summaryOf(row, parsePayload(row)),
  );
}

/**
 * The exact defaults and file text of the current revision. Null for an unknown ID.
 * `invalid` when the stored payload is not a valid profile.
 */
export async function getAgentProfile(id: string): Promise<AgentProfile | null | "invalid"> {
  const row = await getStorage().repos.agentProfiles.findOwnedById(id);
  if (!row) return null;
  const payload = parsePayload(row);
  if (!payload) return "invalid";
  return {
    ...summaryOf(row, payload),
    sourceTemplateName: payload.sourceTemplateName,
    agentDefaults: payload.agentDefaults,
    files: payload.files,
  };
}

/**
 * Inside the worker-create transaction: authorize again, then return the payload of the
 * selected revision. 404 for an unknown profile, 409 when the revision is no longer the
 * current one or the profile is unavailable, 422 when the stored payload is invalid (as
 * GET /api/agent-profiles/{id} answers).
 */
export async function selectAgentProfile(
  principal: RbacPrincipal,
  selection: { id: string; revision: number; includeSetupScript?: boolean },
  source: Source,
): Promise<AgentProfilePayload> {
  authorize([readGate(principal, source)]);
  if (selection.includeSetupScript) assertCanCopySetupScript(principal, source);
  const row = await getStorage().repos.agentProfiles.findOwnedById(selection.id);
  if (!row) throw new AgentProfileSelectionError("Agent profile not found", 404);
  if (row.revision !== selection.revision) {
    throw new AgentProfileSelectionError(
      `Agent profile "${row.name}" is now at revision ${row.revision}, not ${selection.revision}. Preview it again.`,
      409,
    );
  }
  if (!isAvailable(row)) {
    throw new AgentProfileSelectionError(
      `Agent profile "${row.name}" is unavailable: its extension is disabled.`,
      409,
    );
  }
  const payload = parsePayload(row);
  if (!payload) {
    throw new AgentProfileSelectionError(`Agent profile "${row.name}" content is invalid`, 422);
  }
  return payload;
}
