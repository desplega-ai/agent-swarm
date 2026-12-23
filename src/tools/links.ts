import type { LinkRow } from "@desplega/storage";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod";
import { getAppRow } from "../apps/row-store";
import { getApp } from "../apps/store";
import { resolveTaskAuditUserId } from "../be/audit-user";
import { getAgentById } from "../be/db";
import { driveLookup, fileOnDrive } from "../be/db/links";
import { getMemoryStore } from "../be/memory";
import { canReadMemory } from "../be/memory/access";
import { getStorage } from "../be/storage";
import { isExtensionAgentId } from "../extensions/dispatcher";
import {
  fileRef,
  HAND_RELATIONS,
  OBJECT_KINDS,
  type ObjectKind,
  type ObjectRef,
  objectRefFromUrl,
  RELATION_NAMES,
  vcsObjectRef,
} from "../links/refs";
import { can, decide, type RbacCheck } from "../rbac";
import { getAppUrl } from "../utils/constants";
import { scrubSecrets } from "../utils/secret-scrubber";
import type { VcsProvider } from "../vcs/types";
import {
  createToolRegistrar,
  type RequestInfo,
  type SwarmToolResult,
  swarmToolOutputSchema,
  toolErr,
  toolOk,
} from "./utils";

const REF_HELP =
  "A record's id; `<appId>/<model>/<rowId>` for app-row; `<appId>/<query>` for app-query; a drive path for file; `owner/repo#N` for pull-request or issue on GitHub; a path such as /usage for ui-page.";

const EndSchema = z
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
type End = z.infer<typeof EndSchema>;

const LinkSchema = z.looseObject({
  id: z.string(),
  from: z.looseObject({ kind: z.string(), ref: z.string() }),
  relation: z.string(),
  to: z.looseObject({ kind: z.string(), ref: z.string(), url: z.string().optional() }),
  writer: z.string().describe("`agent:<id>` for a link by hand, else the rule that wrote it."),
  createdAt: z.string(),
});

const toLink = (row: LinkRow): z.infer<typeof LinkSchema> => ({
  id: row.id,
  from: { kind: row.fromKind, ref: row.fromRef },
  relation: row.relation,
  to: { kind: row.toKind, ref: row.toRef, ...(row.toUrl ? { url: row.toUrl } : {}) },
  writer: row.writer,
  createdAt: row.createdAt,
});

/** A bad end of a link: the message tells the caller how to name it. */
class LinkEndError extends Error {}

type Agent = { id: string; isLead: boolean };

/** `owner/repo#7` on GitHub, or a stored ref such as `gitlab|https://gitlab.com/group/app#7`. */
const VCS_NUMBER = /^(?:([a-z-]+)\|)?([^\s#|]+\/[^\s#|]+)#(\d{1,9})$/;
const isVcsProvider = (name: string): name is VcsProvider =>
  ["github", "gitlab", "bitbucket", "azure-devops"].includes(name);

/** The one ref of what the caller names, as the automatic links write it. */
async function refOf(end: End, agentId: string): Promise<ObjectRef> {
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
    if (!repo || !number || !isVcsProvider(provider)) {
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

/** Whether the swarm stores it and the agent may read it. */
async function readable(end: ObjectRef, agentId: string): Promise<boolean> {
  if (end.kind !== "memory" && end.kind !== "app-row" && end.kind !== "app-query") {
    return !OUTSIDE.has(end.kind) && getStorage().repos.links.recordExists(end.kind, end.ref);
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

async function mayReadMemory(id: string, agentId: string): Promise<boolean> {
  const memory = await getMemoryStore().peek(id);
  return memory !== null && canReadMemory(memory, agentId);
}

/** `audit: false` for a list, which can hold many links: `decide` leaves no audit row. */
function mayUseApp(end: ObjectRef, agent: Agent, audit = true): boolean {
  if (end.kind !== "app" && end.kind !== "app-row" && end.kind !== "app-query") return true;
  const check: RbacCheck = {
    principal: { kind: "agent", agentId: agent.id, isLead: agent.isLead },
    verb: "app.use",
    resource: { kind: "app", appId: end.ref.split("/")[0]! },
    source: "mcp",
  };
  return (audit ? can(check) : decide(check)).allow;
}

const label = (end: ObjectRef) => `${end.kind} ${end.url ?? end.ref}`;

export function registerLinkTools(server: McpServer) {
  const register = createToolRegistrar(server);

  register(
    "link-add",
    {
      title: "Link two things",
      description:
        "Say how two things in or outside the swarm belong together, for example a customer row `about` a PR, or a page that `uses` an app query. The swarm itself links a task to what it makes, changes, attaches, cites and works on. Rows of one app link through a `ref` column instead. Adding a link that exists changes nothing.",
      annotations: { destructiveHint: false, idempotentHint: true },
      rbac: { permission: "app.use" },
      inputSchema: z.object({
        from: EndSchema,
        relation: z
          .enum(HAND_RELATIONS)
          .describe("Reads from -> to, for example `customer about PR` or `page uses query`."),
        to: EndSchema,
      }),
      outputSchema: swarmToolOutputSchema({
        link: LinkSchema.optional(),
        created: z.boolean().optional(),
      }),
    },
    async ({ from: fromEnd, relation, to: toEnd }, info) =>
      asAgent(info, async (agent) => {
        const from = await refOf(fromEnd, agent.id);
        const to = await refOf(toEnd, agent.id);
        for (const end of [from, to]) {
          const known = OUTSIDE.has(end.kind) || (await readable(end, agent.id));
          if (!known || !mayUseApp(end, agent)) return toolErr(`Not found: ${label(end)}.`);
        }
        if (from.kind === to.kind && from.ref === to.ref)
          return toolErr("A thing cannot link to itself.");
        if (from.kind === "app-row" && to.kind === "app-row" && appOf(from) === appOf(to)) {
          return toolErr("Both rows are in one app. Link them with a `ref` column of the model.");
        }
        const { links } = getStorage().repos;
        const edge = {
          fromKind: from.kind,
          fromRef: from.ref,
          relation,
          toKind: to.kind,
          toRef: to.ref,
        };
        const created = await links.insertLinks([
          {
            ...edge,
            id: crypto.randomUUID(),
            toUrl: to.url ?? null,
            writer: `agent:${agent.id}`,
            createdAt: new Date().toISOString(),
            created_by: await resolveTaskAuditUserId(info.auditSourceTaskId, agent.id),
          },
        ]);
        const row = await links.findEdge(edge);
        if (!row) return toolErr("The names of the two things are too long to link.");
        const text = `${label(from)} ${relation} ${label(to)}`;
        return toolOk(created ? `Linked: ${text}.` : `Already linked: ${text}.`, {
          data: { link: toLink(row), created: created > 0 },
        });
      }),
  );

  register(
    "link-list",
    {
      title: "List links",
      description:
        "Everything linked to one thing, in both directions, newest first: the tasks that made, changed or work on a PR, page, file or app row, and the links added by hand.",
      annotations: { readOnlyHint: true },
      rbac: { permission: "app.use" },
      inputSchema: z.object({
        of: EndSchema,
        relation: z.enum(RELATION_NAMES).optional(),
        limit: z.number().int().min(1).max(200).default(50),
      }),
      outputSchema: swarmToolOutputSchema({ links: z.array(LinkSchema).optional() }),
    },
    async ({ of, relation, limit }, info) =>
      asAgent(info, async (agent) => {
        const end = await refOf(of, agent.id);
        const rows = await getStorage().repos.links.listLinksOf(
          agent.id,
          end.kind,
          end.ref,
          relation,
          limit,
        );
        const links = [];
        for (const row of rows) if (await mayList(row, agent)) links.push(toLink(row));
        return toolOk(`${links.length} link(s) of ${label(end)}.`, { data: { links } });
      }),
  );

  register(
    "link-remove",
    {
      title: "Remove a link",
      description:
        "Remove a link that you added with link-add; a lead can remove any link added by hand. Links that the swarm writes itself stay.",
      annotations: { destructiveHint: true, idempotentHint: true },
      rbac: { permission: "link.remove.any" },
      inputSchema: z.object({
        id: z.string().min(1).describe("Link id from link-list or link-add."),
      }),
      outputSchema: swarmToolOutputSchema({ removed: z.boolean().optional() }),
    },
    async ({ id }, info) =>
      asAgent(info, async (agent) => {
        const { links } = getStorage().repos;
        const row = await links.findLink(id);
        if (!row || !(await mayList(row, agent))) return toolErr("Link not found.");
        if (!row.writer.startsWith("agent:")) {
          return toolErr("The swarm wrote this link from what a task did, so it stays.");
        }
        const decision = can({
          principal: { kind: "agent", agentId: agent.id, isLead: agent.isLead },
          verb: "link.remove.any",
          resource: { kind: "owned", ownerAgentId: row.writer.slice("agent:".length) },
          source: "mcp",
        });
        if (!decision.allow) {
          return toolErr("Another agent added this link. Only that agent or a lead can remove it.");
        }
        return toolOk("Link removed.", { data: { removed: await links.deleteLink(id) } });
      }),
  );
}

const appOf = (row: ObjectRef) => row.ref.split("/")[0];

/** A link to a private memory of another agent, or to an app it may not use, is not shown. */
async function mayList(row: LinkRow, agent: Agent): Promise<boolean> {
  for (const [kind, ref] of [
    [row.fromKind, row.fromRef],
    [row.toKind, row.toRef],
  ] as [ObjectKind, string][]) {
    if (kind === "memory" && !(await mayReadMemory(ref, agent.id))) return false;
    if (!mayUseApp({ kind, ref }, agent, false)) return false;
  }
  return true;
}

async function asAgent(
  info: RequestInfo,
  run: (agent: Agent) => Promise<SwarmToolResult>,
): Promise<SwarmToolResult> {
  // A script that an extension runs calls as its agent, not as the extension.
  if (info.callOrigin === "extension" || isExtensionAgentId(info.agentId)) {
    return toolErr("Extensions cannot use links.", { data: { code: "forbidden" } });
  }
  const agent = info.agentId ? await getAgentById(info.agentId) : null;
  if (!agent) return toolErr('Agent not found. Set the "X-Agent-ID" header.');
  try {
    return await run(agent);
  } catch (error) {
    if (error instanceof LinkEndError) return toolErr(error.message);
    throw error;
  }
}
