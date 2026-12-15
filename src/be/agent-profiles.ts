import type { AgentProfileRow } from "@desplega/storage";
import { AgentProfilePayloadSchema } from "../types";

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
