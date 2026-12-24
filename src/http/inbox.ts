import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import { InboxDetailKindSchema, InboxDetailSchema, inboxDetail } from "../inbox/detail";
import { InboxSchema, InboxShelfSchema, type InboxViewer, inboxFor } from "../inbox/items";
import { authUserId, getRequestAuth } from "../utils/request-auth-context";
import { agentFirstPrincipal } from "./request-principal";
import { route } from "./route-def";
import { mayChangeOwnerless, resolveSessionActor } from "./session-access";
import { jsonError } from "./utils";

const getInbox = route({
  method: "get",
  path: "/api/inbox",
  pattern: ["api", "inbox"],
  summary: "List what waits for one person",
  description:
    "The queue holds approvals the person can answer (oldest first), agents that wait for credentials, then problems (failed sessions, checks and workflows), finished work, and what people said on it since the person put it away (newest first). `working` holds what still runs, `later` what the person snoozed, and `closed` finished work on a pull request or an issue that was merged or closed in the last 14 days. Sessions about the same thing are one item, with their approvals. Mark an item with `PATCH /api/inbox-state/bulk` and its `marks`. The request must act for a person: a user token, or the API key with `X-Swarm-User-Id`.",
  tags: ["Inbox"],
  query: z.object({
    shelf: InboxShelfSchema.default("queue"),
    limit: z.coerce.number().int().min(1).max(200).default(100),
  }),
  responses: {
    200: {
      description: "One shelf of the inbox, with the count of each shelf",
      schema: InboxSchema,
    },
    400: { description: "Validation error, or the request acts for no person" },
    401: { description: "Unauthorized" },
    403: { description: "Agents have no inbox" },
  },
  auth: { apiKey: true },
});

const getInboxItem = route({
  method: "get",
  path: "/api/inbox/items/{kind}/{id}",
  pattern: ["api", "inbox", "items", null, null],
  summary: "Read one inbox item with its timeline",
  description:
    "The item of `GET /api/inbox` with the need `<kind>:<id>` (one of its `seeds`). It adds what happened in its sessions and to the things they worked on, the other things around it, and what comes next. It has only what the person may read. The request must act for a person, as in `GET /api/inbox`.",
  tags: ["Inbox"],
  params: z.object({ kind: InboxDetailKindSchema, id: z.string().min(1) }),
  responses: {
    200: { description: "The item, its events and its things", schema: InboxDetailSchema },
    400: { description: "Validation error, or the request acts for no person" },
    401: { description: "Unauthorized" },
    403: { description: "Agents have no inbox" },
    404: { description: "Not in the inbox of this person" },
  },
  auth: { apiKey: true },
});

export async function handleInbox(
  req: IncomingMessage,
  res: ServerResponse,
  pathSegments: string[],
  queryParams: URLSearchParams,
  myAgentId: string | undefined,
): Promise<boolean> {
  if (getInbox.match(req.method, pathSegments)) {
    const parsed = await getInbox.parse(req, res, pathSegments, queryParams);
    const viewer = parsed && (await inboxViewer(req, res, myAgentId));
    if (viewer) getInbox.respond(res, 200, await inboxFor(viewer, parsed.query));
    return true;
  }
  if (getInboxItem.match(req.method, pathSegments)) {
    const parsed = await getInboxItem.parse(req, res, pathSegments, queryParams);
    const viewer = parsed && (await inboxViewer(req, res, myAgentId));
    if (!viewer) return true;
    const detail = await inboxDetail(viewer, parsed.params);
    if (detail) getInboxItem.respond(res, 200, detail);
    else jsonError(res, "This item is not in your inbox.", 404);
    return true;
  }
  return false;
}

/** The person of the request. Null after an error response. */
async function inboxViewer(
  req: IncomingMessage,
  res: ServerResponse,
  myAgentId: string | undefined,
): Promise<InboxViewer | null> {
  const principal = await agentFirstPrincipal(req, myAgentId);
  if (principal.kind === "agent") {
    jsonError(res, "Agents have no inbox. Send the request as a person.", 403);
    return null;
  }
  const actor = await resolveSessionActor(req, myAgentId);
  if (actor.kind !== "user" || !actor.userId) {
    jsonError(res, "An inbox belongs to a person. Pick a user first.", 400);
    return null;
  }

  // The shared key answers approvals as "operator", whichever person is picked.
  const { userId } = actor;
  const voteKeys = authUserId(getRequestAuth(req)) ? [userId] : [userId, "operator"];
  return { userId, principal, voteKeys, changesOwnerless: await mayChangeOwnerless(req) };
}
