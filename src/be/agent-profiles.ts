import type { AgentProfileRow } from "@desplega/storage";
import { can, type RbacPrincipal } from "../rbac";
import { AgentProfilePayloadSchema, type AgentProfileUpdate } from "../types";
import { changedAssetFields, checkManagedWrite } from "./extensions/managed-lock";
import { getStorage } from "./storage";

/** Parse stored content before preview or worker creation. */
export function parseStoredAgentProfile(row: AgentProfileRow) {
  let value: unknown;
  try {
    value = JSON.parse(row.payload);
  } catch {
    return null;
  }
  const parsed = AgentProfilePayloadSchema.safeParse(value);
  return parsed.success ? { ...parsed.data, description: row.description } : null;
}

export function agentProfileSummary(
  row: AgentProfileRow,
  available: boolean,
  payload = parseStoredAgentProfile(row),
) {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    revision: row.revision,
    available: available && payload !== null,
    hasSetupScript: !!payload?.files.setupScript,
  };
}

export function agentProfilePreview(row: AgentProfileRow, available: boolean) {
  const payload = parseStoredAgentProfile(row);
  if (!payload) return null;
  return { ...payload, ...agentProfileSummary(row, available, payload) };
}

export class AgentProfileMutationError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 403 | 404 | 409 | 422,
  ) {
    super(message);
  }
}

type ProfileCaller = {
  source: "http" | "mcp";
  resolve: () => Promise<{ principal: RbacPrincipal | null; actor: string | null }>;
};

/** Resolve the caller and ownership inside the transaction that changes the profile. */
export async function mutateAgentProfile(
  id: string,
  mutation: AgentProfileUpdate | { revision: number; delete: true },
  caller: ProfileCaller,
) {
  const storage = getStorage();
  return storage.transaction(async () => {
    const { principal, actor } = await caller.resolve();
    if (!principal) throw new AgentProfileMutationError("Authentication required", 403);
    const decision = can({ principal, verb: "agent_profile.write", source: caller.source });
    if (!decision.allow) throw new AgentProfileMutationError(decision.reason, 403);
    const repo = storage.repos.agentProfiles;
    const row = await repo.findById(id);
    if (!row) throw new AgentProfileMutationError("Profile not found", 404);

    if ("delete" in mutation) {
      await checkManagedWrite("agent-profile", row.id, "delete");
      if (row.revision !== mutation.revision || !(await repo.delete(row.id, mutation.revision))) {
        throw new AgentProfileMutationError(
          "The profile revision changed. Read the profile again.",
          409,
        );
      }
      return { deleted: true as const };
    }

    const current = parseStoredAgentProfile(row);
    if (!current) throw new AgentProfileMutationError("The stored profile content is invalid", 422);
    const { revision, name = row.name, agentDefaults, files, ...changes } = mutation;
    const parsed = AgentProfilePayloadSchema.safeParse({
      ...current,
      ...changes,
      agentDefaults: { ...current.agentDefaults, ...agentDefaults },
      files: { ...current.files, ...files },
    });
    if (!parsed.success) throw new AgentProfileMutationError(parsed.error.message, 400);
    const value = {
      name,
      description: parsed.data.description,
      payload: JSON.stringify(parsed.data),
    };
    // Compare parsed payloads so key order does not turn an unchanged field into an edit.
    const changedFields = changedAssetFields(
      { name: row.name, description: row.description, payload: current },
      { ...value, payload: parsed.data },
    );
    const managedBy = await checkManagedWrite("agent-profile", row.id, changedFields);
    if (row.revision !== revision) {
      throw new AgentProfileMutationError(
        "The profile revision changed. Read the profile again.",
        409,
      );
    }
    const duplicate = await repo.findByName(name);
    if (duplicate && duplicate.id !== row.id) {
      throw new AgentProfileMutationError("A profile with that name already exists", 409);
    }
    const updated = changedFields.length
      ? await repo.update(row.id, revision, {
          ...value,
          actor,
          now: new Date().toISOString(),
        })
      : row;
    if (!updated) {
      throw new AgentProfileMutationError(
        "The profile revision changed. Read the profile again.",
        409,
      );
    }
    return {
      profile: {
        ...agentProfilePreview(updated, await repo.isAvailable(row.id))!,
        managedBy,
        canEdit: managedBy === null,
      },
    };
  });
}
