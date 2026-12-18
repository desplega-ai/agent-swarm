import { accessSync, constants, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { WORKSPACE_DIR } from "../utils/profile-paths";

export type OpencodeNativeSettings = {
  directory?: string;
  skills?: string;
  depth?: string;
};

const CONFIG_DIR = "OPENCODE_NATIVE_CONFIG_DIR";
const SKILLS_DIR = "OPENCODE_NATIVE_SKILLS_DIR";
const SUBAGENT_DEPTH = "OPENCODE_NATIVE_SUBAGENT_DEPTH";
const DEFAULT_DEPTH = 2;
// Bound worker-configured nesting even though the SDK schema accepts larger integers.
const MAX_DEPTH = 8;

function contains(parent: string, child: string): boolean {
  const path = relative(parent, child);
  return path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path);
}

function readOnlyDirectory(value: string, key: string, taskRoots: string[]): string {
  if (!isAbsolute(value) || value.trim() !== value) {
    throw new Error(`${key} must be an absolute directory path`);
  }
  let directory: string;
  try {
    directory = realpathSync(value);
    if (!statSync(directory).isDirectory()) throw new Error();
    accessSync(directory, constants.R_OK | constants.X_OK);
  } catch {
    throw new Error(`${key} must be an existing readable directory`);
  }
  if (
    [resolve(value), directory].some((path) =>
      taskRoots.some((root) => contains(root, path) || contains(path, root)),
    )
  ) {
    throw new Error(`${key} must be outside the worker workspace and task directory`);
  }
  try {
    accessSync(directory, constants.W_OK);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EACCES" || code === "EPERM" || code === "EROFS") return directory;
  }
  throw new Error(`${key} must be read-only to the worker`);
}

/** The mount and its contents must be trusted by the operator. Check the roots
 * before the SDK has a chance to create them or discover configuration. */
export function resolveOpencodeNativeConfig(settings: OpencodeNativeSettings, cwd: string) {
  if (settings.directory === undefined) {
    if (settings.skills !== undefined || settings.depth !== undefined) {
      throw new Error(`${SKILLS_DIR} and ${SUBAGENT_DEPTH} require ${CONFIG_DIR}`);
    }
    return undefined;
  }
  const depth = settings.depth === undefined ? DEFAULT_DEPTH : Number(settings.depth);
  if (
    (settings.depth !== undefined && !/^[1-9]\d*$/.test(settings.depth)) ||
    depth < 1 ||
    depth > MAX_DEPTH
  ) {
    throw new Error(`${SUBAGENT_DEPTH} must be an integer from 1 to ${MAX_DEPTH}`);
  }
  const taskRoots = [WORKSPACE_DIR, resolve(cwd)].flatMap((path) => {
    try {
      return [path, realpathSync(path)];
    } catch {
      return [path];
    }
  });
  const directory = readOnlyDirectory(settings.directory, CONFIG_DIR, taskRoots);
  const bundledSkills = join(directory, "skills");
  const skills =
    settings.skills === undefined
      ? undefined
      : readOnlyDirectory(settings.skills, SKILLS_DIR, taskRoots);
  return {
    directory,
    depth,
    additionalSkills: skills && !contains(bundledSkills, skills) ? skills : undefined,
    inlineSkills: skills ?? bundledSkills,
  };
}
