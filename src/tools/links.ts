import type { LinkRow } from "@desplega/storage";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod";
import { resolveTaskAuditUserId } from "../be/audit-user";
import { getAgentById } from "../be/db";
import { getStorage } from "../be/storage";
import { isExtensionAgentId } from "../extensions/dispatcher";
import {
  type LinkAgent,
  LinkEndError,
  LinkEndSchema,
  label,
  mayReadMemory,
  mayUseApp,
  refOf,
  resolveEnd,
} from "../links/ends";
import { HAND_RELATIONS, type ObjectKind, type ObjectRef, RELATION_NAMES } from "../links/refs";
import { can } from "../rbac";
import {
  createToolRegistrar,
  type RequestInfo,
  type SwarmToolResult,
  swarmToolOutputSchema,
  toolErr,
  toolOk,
} from "./utils";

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
        from: LinkEndSchema,
        relation: z
          .enum(HAND_RELATIONS)
          .describe("Reads from -> to, for example `customer about PR` or `page uses query`."),
        to: LinkEndSchema,
      }),
      outputSchema: swarmToolOutputSchema({
        link: LinkSchema.optional(),
        created: z.boolean().optional(),
      }),
    },
    async ({ from: fromEnd, relation, to: toEnd }, info) =>
      asAgent(info, async (agent) => {
        const from = await resolveEnd(fromEnd, agent);
        const to = await resolveEnd(toEnd, agent);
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
        of: LinkEndSchema,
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
async function mayList(row: LinkRow, agent: LinkAgent): Promise<boolean> {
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
  run: (agent: LinkAgent) => Promise<SwarmToolResult>,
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
