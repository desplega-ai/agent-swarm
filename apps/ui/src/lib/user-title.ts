// Relative imports only: root-run tests import this file and cannot resolve the `@/` alias.
import type { User } from "../api/types";
import { compareSemver } from "./semver";

/** First API release that accepts `title` on user writes. Older APIs take only `role`. */
export const TITLE_MIN_VERSION = "2.16.5";

/**
 * The field that a user write sends the Title in. `title` only when the API
 * reports `TITLE_MIN_VERSION` or later. Dev mode does not count: an older API
 * drops `title`. Every version accepts `role`, also while the version is unknown.
 */
export function titleWriteKey(apiVersion: string | null | undefined): "title" | "role" {
  return apiVersion && compareSemver(apiVersion, TITLE_MIN_VERSION) >= 0 ? "title" : "role";
}

/**
 * A person's Title: free text that agents see in task prompts. It grants
 * nothing. APIs before 2.16.5 send it only as `role`.
 */
export function userTitle(user: Pick<User, "title" | "role">): string | undefined {
  return user.title ?? user.role;
}

/**
 * The Title to send for an edit of the stored text, or `undefined` when the
 * draft has no edit. The raw texts decide: clearing a Title of only spaces is
 * an edit. The value sent is trimmed, and an empty string clears the Title.
 */
export function titleEdit(stored: string | undefined, draft: string): string | undefined {
  return draft === (stored ?? "") ? undefined : draft.trim();
}
