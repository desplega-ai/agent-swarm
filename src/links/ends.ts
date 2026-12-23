/** How a caller names one end of a link, and the checks before it becomes one. */
import * as z from "zod";
import { getAppRow } from "../apps/row-store";
import { getApp } from "../apps/store";
import { driveLookup, fileOnDrive } from "../be/db/links";
import { getMemoryStore } from "../be/memory";
import { canReadMemory } from "../be/memory/access";
import { getStorage } from "../be/storage";
import { can, decide, type RbacCheck } from "../rbac";
import { getAppUrl } from "../utils/constants";
import { scrubSecrets } from "../utils/secret-scrubber";
import type { VcsProvider } from "../vcs/types";
import {
  fileRef,
  OBJECT_KINDS,
  type ObjectKind,
  type ObjectRef,
  objectRefFromUrl,
  vcsObjectRef,
} from "./refs";

const REF_HELP =
  "A record's id; `<appId>/<model>/<rowId>` for app-row; `<appId>/<query>` for app-query; a drive path for file; `owner/repo#N` for pull-request or issue on GitHub; a path such as /usage for ui-page.";

export const LinkEndSchema = z
  .object({
    url: z
      .string()
      .max(4096)
      .optional()
      .describe("Any web or dashboard address. Give this, or kind and ref."),
    kind: z.enum(OBJECT_KINDS).optional(),
    ref: z.string().min(1).max(2048).optional().describe(REF_HELP),
  })
  .refine((end) => (end.url ? !end.kind && !end.ref : end.kind && end.ref), {
    message: "Give either url, or kind and ref.",
  });
export type LinkEnd = z.infer<typeof LinkEndSchema>;

export const LINK_END_HELP = `Give {url}, or {kind, ref} with a kind of: ${OBJECT_KINDS.join(", ")}.`;

/** A bad end of a link: the message tells the caller how to name it. */
export class LinkEndError extends Error {}

export type LinkAgent = { id: string; isLead: boolean };

/** `owner/repo#7` on GitHub, or a stored ref such as `gitlab|https://gitlab.com/group/app#7`. */
const VCS_NUMBER = /^(?:([a-z-]+)\|)?([^\s#|]+\/[^\s#|]+)#(\d{1,9})$/;
const isVcsProvider = (name: string): name is VcsProvider =>
  ["github", "gitlab", "bitbucket", "azure-devops"].includes(name);

/** The one ref of what the caller names, as the automatic links write it. */
export async function refOf(end: LinkEnd, agentId: string): Promise<ObjectRef> {
  const { kind, ref = "" } = end;
  let url = end.url ?? (/^https?:\/\//.test(ref) ? ref : undefined);
  if (kind === "ui-page" && !url) {
    if (!ref.startsWith("/")) throw new LinkEndError("Name a ui-page by its path, such as /usage.");
    url = `${getAppUrl()}${ref}`;
  }
  if (url) {
    const found = objectRefFromUrl(url);
    if (!found) throw new LinkEndError(`"${url}" is not a web address.`);
    if (kind && kind !== found.kind) {
      throw new LinkEndError(`That address is a ${found.kind}, not a ${kind}.`);
    }
    return found;
  }
  if (kind === "url") throw new LinkEndError(`"${ref}" is not a web address.`);
  if (kind === "pull-request" || kind === "issue") {
    const [, provider = "github", repo, number] = VCS_NUMBER.exec(ref) ?? [];
    // These providers name a repo by its address, so a short name would be a second ref.
    const needsUrl = provider === "gitlab" || provider === "azure-devops";
    const known = isVcsProvider(provider) && (!needsUrl || /^https?:\/\//.test(repo ?? ""));
    if (!repo || !number || !known) {
      throw new LinkEndError(`Name the ${kind} by its url.`);
    }
    const type = kind === "issue" ? "issue" : "pull";
    return vcsObjectRef({ provider, repo, kind: type, number: Number(number) });
  }
  if (kind === "file") {
    const stored = /^agent-fs\|([^/]+)\/([^/]+)\/(.+)$/.exec(ref);
    if (stored) return fileRef(stored[1]!, stored[2]!, stored[3]!);
    const file = fileOnDrive(await driveLookup()(agentId), ref);
    if (!file)
      throw new LinkEndError("No default agent-fs drive is set. Name the file by its url.");
    return file;
  }
  return { kind: kind!, ref: scrubSecrets(ref) };
}

/** Whether the swarm stores it and the agent may read it. Things outside the swarm pass. */
async function exists(end: ObjectRef, agentId: string): Promise<boolean> {
  if (end.kind !== "memory" && end.kind !== "app-row" && end.kind !== "app-query") {
    return OUTSIDE.has(end.kind) || getStorage().repos.links.recordExists(end.kind, end.ref);
  }
  if (end.kind === "memory") return mayReadMemory(end.ref, agentId);
  const parts = end.ref.split("/");
  if (parts.length !== (end.kind === "app-query" ? 2 : 3)) return false;
  const [appId = "", name = "", rowId = ""] = parts;
  const app = await getApp(appId);
  if (!app) return false;
  if (end.kind === "app-query") return Object.hasOwn(app.definition.queries ?? {}, name);
  return (
    Object.hasOwn(app.definition.models, name) && (await getAppRow(appId, name, rowId)) !== null
  );
}

/** Things the swarm does not store, so it cannot check them. */
const OUTSIDE = new Set<ObjectKind>(["file", "issue", "pull-request", "ui-page", "url"]);

export async function mayReadMemory(id: string, agentId: string): Promise<boolean> {
  const memory = await getMemoryStore().peek(id);
  return memory !== null && canReadMemory(memory, agentId);
}

/** `audit: false` for a list, which can hold many links: `decide` leaves no audit row. */
export function mayUseApp(end: ObjectRef, agent: LinkAgent, audit = true): boolean {
  if (end.kind !== "app" && end.kind !== "app-row" && end.kind !== "app-query") return true;
  const check: RbacCheck = {
    principal: { kind: "agent", agentId: agent.id, isLead: agent.isLead },
    verb: "app.use",
    resource: { kind: "app", appId: end.ref.split("/")[0]! },
    source: "mcp",
  };
  return (audit ? can(check) : decide(check)).allow;
}

export const label = (end: ObjectRef) => `${end.kind} ${end.url ?? end.ref}`;

/** The end as it is stored, once it exists and the agent may read it. Throws a `LinkEndError`. */
export async function resolveEnd(end: LinkEnd, agent: LinkAgent): Promise<ObjectRef> {
  const ref = await refOf(end, agent.id);
  if (!(await exists(ref, agent.id)) || !mayUseApp(ref, agent)) {
    throw new LinkEndError(`Not found: ${label(ref)}.`);
  }
  return ref;
}
