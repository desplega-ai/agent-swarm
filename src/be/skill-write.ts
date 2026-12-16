import { parseSkillContent } from "@desplega/extensions/skill-parser";
import type { Skill } from "../types";
import {
  getSkillById,
  getSkillFiles,
  normalizeSkillFileInput,
  type SkillFileInput,
  updateSkill,
} from "./db";
import { changedAssetFields, checkManagedWrite } from "./extensions/managed-lock";
import { getStorage } from "./storage";

export const SYSTEM_DEFAULT_SKILL_LOCKED_MESSAGE =
  "This skill is system-managed. Use asset-fork to make an editable copy with a new name.";

export class SkillWriteError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 403 | 404 | 409,
  ) {
    super(message);
  }
}

type SkillUpdates = Parameters<typeof updateSkill>[1];

/** Resolve the live skill and authorize its mutation in the same transaction. */
export async function withSkillWrite<T>(
  id: string,
  authorize: (skill: Skill) => Promise<void>,
  write: (skill: Skill) => Promise<T>,
): Promise<T> {
  return getStorage().transaction(async () => {
    const skill = await getSkillById(id);
    if (!skill) throw new SkillWriteError("Skill not found", 404);
    await authorize(skill);
    return write(skill);
  });
}

export function skillContentUpdates(content: string): SkillUpdates {
  try {
    const { body: _body, ...metadata } = parseSkillContent(content);
    return { content, ...metadata };
  } catch (error) {
    throw new SkillWriteError(
      error instanceof Error ? error.message : "Invalid skill content",
      400,
    );
  }
}

/** Refuse a managed sync before contacting the remote source. */
export async function prepareRemoteSkillSync(
  id: string,
  authorize: (skill: Skill) => Promise<void>,
): Promise<Skill> {
  return withSkillWrite(id, authorize, async (skill) => {
    await checkManagedWrite("skill", skill.id, ["content"]);
    return skill;
  });
}

/** Compare only fields that updateSkill stores. Fetch timestamps and audit fields are bookkeeping. */
export async function checkSkillUpdate(skill: Skill, updates: SkillUpdates): Promise<void> {
  const {
    lastFetchedAt: _fetched,
    updatedBy: _user,
    updatedByAgentId: _agent,
    ...stored
  } = updates;
  if (stored.sourceBranch !== undefined) stored.sourceBranch ??= "main";
  await checkManagedWrite("skill", skill.id, changedAssetFields(skill, stored));
}

/** Apply file normalization before comparing the effective file set. */
export async function checkSkillFilesUpdate(skill: Skill, inputs: SkillFileInput[]): Promise<void> {
  const current = (await getSkillFiles(skill.id)).map(
    ({ path, content, mimeType, isBinary, size }) => ({
      path,
      content,
      mimeType,
      isBinary,
      size: size ?? Buffer.byteLength(content, "utf8"),
    }),
  );
  const next = new Map(current.map((file) => [file.path, file]));
  for (const input of inputs) {
    const file = normalizeSkillFileInput(input);
    next.set(file.path, file);
  }
  const sort = (files: typeof current) => files.sort((a, b) => a.path.localeCompare(b.path));
  await checkManagedWrite(
    "skill",
    skill.id,
    changedAssetFields({ files: sort(current) }, { files: sort([...next.values()]) }),
  );
}

/** Fetch outside the transaction, then recheck the source and authorization before the write. */
export async function applyRemoteSkillContent(
  fetchedSkill: Skill,
  content: string,
  force: boolean | undefined,
  actor: { userId: string | null; agentId: string | null },
  authorize: (skill: Skill) => Promise<void>,
): Promise<boolean> {
  const sourceHash = new Bun.CryptoHasher("sha256").update(content).digest("hex");
  return withSkillWrite(fetchedSkill.id, authorize, async (skill) => {
    if (
      skill.type !== "remote" ||
      skill.isComplex ||
      skill.sourceRepo !== fetchedSkill.sourceRepo ||
      skill.sourceBranch !== fetchedSkill.sourceBranch ||
      skill.sourcePath !== fetchedSkill.sourcePath
    ) {
      throw new SkillWriteError("The remote skill source changed. Sync the skill again.", 409);
    }
    const changed = Boolean(force || sourceHash !== skill.sourceHash);
    const updates = changed ? { ...skillContentUpdates(content), sourceHash } : {};
    if (skill.systemDefault && changedAssetFields(skill, updates).length > 0) {
      throw new SkillWriteError(SYSTEM_DEFAULT_SKILL_LOCKED_MESSAGE, 403);
    }
    await checkSkillUpdate(skill, updates);
    await updateSkill(skill.id, {
      ...updates,
      lastFetchedAt: new Date().toISOString(),
      ...(changed ? { updatedBy: actor.userId, updatedByAgentId: actor.agentId } : {}),
    });
    return changed;
  });
}
