/**
 * The one registry of what a link can point at and what a link can say. A PR has the same
 * ref whether its URL, a webhook or a task named it, so everything about it meets in one place.
 * Refs and URLs are scrubbed here, where they are made, so a stored one and a looked-up one match.
 */
import { scrubSecrets } from "../utils/secret-scrubber";
import { repoKey, type VcsLinkRef, vcsRefFromUrl } from "../vcs/refs";

export type ObjectKind =
  | "pull-request"
  | "issue"
  | "file"
  | "page"
  | "app"
  | "script"
  | "workflow"
  | "schedule"
  | "skill";

/**
 * `joins`: the relation puts both ends into one thread of work. The others only label, or
 * one widely shared file would pull every task that attaches it into the same thread.
 */
export const RELATIONS = {
  "works-on": { joins: true },
  made: { joins: true },
  changed: { joins: true },
  attached: { joins: false },
  mentions: { joins: false },
} as const satisfies Record<string, { joins: boolean }>;

export type Relation = keyof typeof RELATIONS;

/** `url` is set for a PR or an issue only: the swarm can build the others from the ref. */
export type ObjectRef = { kind: ObjectKind; ref: string; url?: string };

export function vcsObjectRef(target: VcsLinkRef, url?: string): ObjectRef {
  return {
    kind: target.kind === "issue" ? "issue" : "pull-request",
    ref: scrubSecrets(`${repoKey(target.provider, target.repo)}#${target.number}`),
    url: url && scrubSecrets(url),
  };
}

/** The PR/MR or issue a URL names, or null for any other URL. */
export function objectRefFromUrl(url: string): ObjectRef | null {
  const target = vcsRefFromUrl(url);
  return target ? vcsObjectRef(target, url) : null;
}

export function fileRef(orgId: string, driveId: string, path: string): ObjectRef {
  const file = `agent-fs|${orgId}/${driveId}/${path.replace(/^\/+/, "")}`;
  return { kind: "file", ref: scrubSecrets(file) };
}

// Also ends at Markdown emphasis and at the escapes and braces of JSON output.
const URL_RE = /https?:\/\/[^\s<>()[\]{}|"'`*\\]+/g;

/** Every distinct PR/MR and issue a text names, in order. */
export function objectRefsInText(text: string): ObjectRef[] {
  const found = new Map<string, ObjectRef>();
  for (const [url] of text.matchAll(URL_RE)) {
    const ref = objectRefFromUrl(url.replace(/[.,;:!?_…]+$/, ""));
    if (ref && !found.has(`${ref.kind} ${ref.ref}`)) found.set(`${ref.kind} ${ref.ref}`, ref);
  }
  return [...found.values()];
}
