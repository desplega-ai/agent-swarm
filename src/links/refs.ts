/**
 * The one registry of what a link can point at and what a link can say. A PR has the same
 * ref whether its URL, a webhook or a task named it, so everything about it meets in one place.
 * Refs and URLs are scrubbed here, where they are made, so a stored one and a looked-up one match.
 */
import {
  getAgentFsLiveUrl,
  getAppUrl,
  getConfiguredAppUrls,
  getPublicMcpBaseUrl,
} from "../utils/constants";
import { scrubSecrets } from "../utils/secret-scrubber";
import { repoKey, type VcsLinkRef, vcsRefFromUrl } from "../vcs/refs";

export type ObjectKind =
  | "agent"
  | "app"
  | "app-query"
  | "app-row"
  | "approval"
  | "file"
  | "issue"
  | "memory"
  | "metric"
  | "page"
  | "pull-request"
  | "repo"
  | "schedule"
  | "script"
  | "script-run"
  | "skill"
  | "task"
  /** A dashboard page that shows no single thing, by its path. */
  | "ui-page"
  /** Any other address on the web. */
  | "url"
  | "user"
  | "workflow"
  | "workflow-run";

/**
 * `joins`: the relation puts both ends into one thread of work. The others only label, or
 * one widely shared file would pull every task that attaches it into the same thread.
 */
export const RELATIONS = {
  "works-on": { joins: true },
  made: { joins: true },
  changed: { joins: true },
  attached: { joins: false },
  cites: { joins: false },
  mentions: { joins: false },
} as const satisfies Record<string, { joins: boolean }>;

export type Relation = keyof typeof RELATIONS;

/** `url` is set for things outside the swarm: the swarm can build the others from the ref. */
export type ObjectRef = { kind: ObjectKind; ref: string; url?: string };

export function vcsObjectRef(target: VcsLinkRef, url?: string): ObjectRef {
  return {
    kind: target.kind === "issue" ? "issue" : "pull-request",
    ref: scrubSecrets(`${repoKey(target.provider, target.repo)}#${target.number}`),
    url: url && storableUrl(url),
  };
}

/** The PR/MR or issue a URL names, or null for any other URL. */
export function vcsRefOfUrl(url: string): ObjectRef | null {
  const target = vcsRefFromUrl(url);
  return target ? vcsObjectRef(target, url) : null;
}

/** What a URL names, by the most specific kind. Null when it is no web address. */
export function objectRefFromUrl(raw: string): ObjectRef | null {
  const url = URL.parse(raw);
  if (url?.protocol !== "https:" && url?.protocol !== "http:") return null;
  return vcsRefOfUrl(raw) ?? swarmRefFromUrl(url) ?? webRef(url);
}

/** Dashboard routes `/<name>/<id>` that show one thing. A session is its root task. */
const DASHBOARD_RECORDS: Record<string, ObjectKind> = {
  agents: "agent",
  apps: "app",
  "approval-requests": "approval",
  metrics: "metric",
  pages: "page",
  people: "user",
  repos: "repo",
  schedules: "schedule",
  "script-runs": "script-run",
  scripts: "script",
  sessions: "task",
  skills: "skill",
  tasks: "task",
  "workflow-runs": "workflow-run",
  workflows: "workflow",
};

/** The path below `base`, or null when the URL is elsewhere. */
function pathBelow(url: URL, base: string): string[] | null {
  const root = URL.parse(base);
  if (!root || root.origin !== url.origin) return null;
  const prefix = root.pathname.replace(/\/+$/, "");
  if (prefix && url.pathname !== prefix && !url.pathname.startsWith(`${prefix}/`)) return null;
  return url.pathname.slice(prefix.length).split("/").filter(Boolean).map(decode);
}

function decode(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

function swarmRefFromUrl(url: URL): ObjectRef | null {
  const dashboards = [...getConfiguredAppUrls(), getAppUrl()];
  for (const base of [...dashboards, getAgentFsLiveUrl()]) {
    // /file/~/<org>/<drive>/<path>, in the dashboard and in the agent-fs app.
    const [route, tilde, orgId, driveId, ...file] = pathBelow(url, base) ?? [];
    if (route === "file" && tilde === "~" && orgId && driveId && file.length > 0) {
      return fileRef(orgId, driveId, file.join("/"));
    }
  }
  // The public address of a page: /p/<id>.
  const [shared, pageId] = pathBelow(url, getPublicMcpBaseUrl()) ?? [];
  if (shared === "p" && pageId) return { kind: "page", ref: scrubSecrets(pageId) };
  for (const base of dashboards) {
    const path = pathBelow(url, base);
    if (!path) continue;
    const [name = "", id, sub] = path;
    const kind = Object.hasOwn(DASHBOARD_RECORDS, name) ? DASHBOARD_RECORDS[name] : undefined;
    // A page of an app is its own thing: /apps/<id>/p/<page>.
    if (kind && id && !(kind === "app" && sub === "p")) return { kind, ref: scrubSecrets(id) };
    return { kind: "ui-page", ref: scrubSecrets(`/${path.join("/")}${url.search}`) };
  }
  return null;
}

/** One ref per address: no fragment, credentials or campaign parameters. */
function webRef(url: URL): ObjectRef {
  const clean = new URL(url);
  clean.username = "";
  clean.password = "";
  clean.hash = "";
  for (const name of [...clean.searchParams.keys()]) {
    if (name.toLowerCase().startsWith("utm_")) clean.searchParams.delete(name);
  }
  return { kind: "url", ref: scrubSecrets(clean.href), url: storableUrl(url.href) };
}

/** The address as given, without credentials. */
function storableUrl(raw: string): string {
  const url = URL.parse(raw);
  if (!url?.username && !url?.password) return scrubSecrets(raw);
  url.username = "";
  url.password = "";
  return scrubSecrets(url.href);
}

/** A row of an app model. Rows of one app link through `ref` columns instead. */
export function rowRef(appId: string, model: string, rowId: string): ObjectRef {
  return { kind: "app-row", ref: scrubSecrets(`${appId}/${model}/${rowId}`) };
}

export function fileRef(orgId: string, driveId: string, path: string): ObjectRef {
  const file = `agent-fs|${orgId}/${driveId}/${path.replace(/^\/+/, "")}`;
  return { kind: "file", ref: scrubSecrets(file) };
}

// Also ends at Markdown emphasis and at the escapes and braces of JSON output.
const URL_RE = /https?:\/\/[^\s<>()[\]{}|"'`*\\]+/g;

/** Every distinct PR/MR and issue a text names, in order. Other URLs in a text are mostly noise. */
export function objectRefsInText(text: string): ObjectRef[] {
  const found = new Map<string, ObjectRef>();
  for (const [url] of text.matchAll(URL_RE)) {
    const ref = vcsRefOfUrl(url.replace(/[.,;:!?_…]+$/, ""));
    if (ref && !found.has(`${ref.kind} ${ref.ref}`)) found.set(`${ref.kind} ${ref.ref}`, ref);
  }
  return [...found.values()];
}
