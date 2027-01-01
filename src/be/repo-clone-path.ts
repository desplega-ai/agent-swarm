/** Folder on a worker that holds the clones of the registered repos. */
const REPOS_ROOT = "/workspace/personal/repos";

/** Where a repo registered without a `clonePath` goes. */
export const defaultClonePath = (name: string) => `${REPOS_ROOT}/${name}`;

/**
 * One plain folder directly under the repos root. Dot folders and `node_modules` are out,
 * because git and module lookup read them from the root for every clone next to them.
 */
const REPOS_ROOT_FOLDER = new RegExp(
  `^${REPOS_ROOT}/(?!node_modules$)[A-Za-z0-9_][A-Za-z0-9_.-]*$`,
);

/**
 * The refusal text when a caller without `repo.exec-config.write` may not register a repo at
 * `clonePath`, else null. Such a caller gets one folder directly under the repos root, and not one
 * that already holds another repo's clone. Every other path is the lead's or an operator's choice.
 */
export function clonePathRefusal(
  clonePath: string,
  existing: readonly { clonePath: string }[],
): string | null {
  if (!REPOS_ROOT_FOLDER.test(clonePath)) {
    return `Forbidden: this token can only create a repo with a clonePath of the form ${REPOS_ROOT}/<folder>, where <folder> uses letters, digits, "_", "-" and "." and does not start with "." or "-". Set such a clonePath, or ask the lead to create the repo.`;
  }
  if (existing.some((repo) => repo.clonePath.startsWith(`${clonePath}/`))) {
    return `Forbidden: ${clonePath} already holds the clone of another repo. Set a different clonePath, or ask the lead to create the repo.`;
  }
  return null;
}
