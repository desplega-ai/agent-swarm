/** A schedule's model group or model profile. At most one is set; "" is unset. */
export interface ModelPick {
  profile: string;
  modelGroup: string;
}

/** The select value of a pick: `group:<name>`, `profile:<name>`, or `_none`. */
export function modelPickValue(pick: ModelPick): string {
  if (pick.modelGroup) return `group:${pick.modelGroup}`;
  if (pick.profile) return `profile:${pick.profile}`;
  return "_none";
}

/** The pick a select value names. Names may hold a colon, so only the prefix is cut. */
export function parseModelPick(value: string): ModelPick {
  if (value.startsWith("group:")) return { profile: "", modelGroup: value.slice(6) };
  if (value.startsWith("profile:")) return { profile: value.slice(8), modelGroup: "" };
  return { profile: "", modelGroup: "" };
}

export const NO_MODEL_PICK: ModelPick = { profile: "", modelGroup: "" };

/**
 * The profile/group fields of a schedule edit: only those that differ from the
 * stored pick, "" sent as null (an explicit clear). An unchanged pick is left
 * out, so the server keeps it and re-judges it only on a target-agent move.
 */
export function modelPickPatch(
  stored: ModelPick,
  pick: ModelPick,
): { profile?: string | null; modelGroup?: string | null } {
  return {
    ...(pick.profile !== stored.profile && { profile: pick.profile || null }),
    ...(pick.modelGroup !== stored.modelGroup && { modelGroup: pick.modelGroup || null }),
  };
}
