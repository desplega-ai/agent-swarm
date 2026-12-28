import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import { InboxDetailKindSchema, InboxDetailSchema, inboxDetail } from "../inbox/detail";
import { InboxHistorySchema, inboxHistory, placeOf } from "../inbox/history";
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

const getHistory = route({
  method: "get",
  path: "/api/inbox/history",
  pattern: ["api", "inbox", "history"],
  summary: "List what left the inbox of one person",
  description:
    "What the person marked Done, finished work that got quiet or whose pull request or issue was merged or closed, failures whose work a newer run of the workflow did, and the questions that waited for the person and were answered, discarded, taken back or not answered in time. `ended` tells how. Sessions about the same thing are one item, at the place of the last one that left. What waits again is not here, and questions of a muted workflow only when the person ended them. To bring an item back, send its `marks` to `PATCH /api/inbox-state/bulk` with the status `open`, and with `lastReadAt` 1970-01-01T00:00:00.000Z for the type `to_read`: that is the unread mark, and without it the item leaves again after a quiet day. The request must act for a person, as in `GET /api/inbox`.",
  tags: ["Inbox"],
  query: z.object({
    cursor: z.string().optional().describe("`nextCursor` of the page before. Not for a search."),
    limit: z.coerce.number().int().min(1).max(100).default(50).describe("At most 30 with `q`"),
    q: z
      .string()
      .max(200)
      .optional()
      .describe(
        "Finds what has all of these words, in any order. A word is letters and digits that stand together, and all other signs only separate words. Only the first 10 different words count. Each one must be at the start of a word: in the title or the first message of a session, in the title or the first question of an approval, or in the name of a failed workflow. An item that shows the title of its pull request is also found by that title. A number also finds the sessions on the pull request or issue with that number. Capitals do not count, accents do. The answer is one page, without `nextCursor`. Text without letters and digits is no search.",
      ),
  }),
  responses: {
    200: { description: "One page, the last one that left first", schema: InboxHistorySchema },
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
  query: z.object({
    ended: z
      .enum(["true", "false"])
      .optional()
      .describe("`true` also finds an item of `GET /api/inbox/history`, with `ended`"),
  }),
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
  if (getHistory.match(req.method, pathSegments)) {
    const parsed = await getHistory.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    const { cursor, limit, q } = parsed.query;
    const before = cursor ? placeOf(cursor) : null;
    if (cursor && !before) {
      jsonError(res, "Unknown cursor. Use `nextCursor` of the page before.", 400);
      return true;
    }
    const viewer = await inboxViewer(req, res, myAgentId);
    if (viewer) getHistory.respond(res, 200, await inboxHistory(viewer, { before, limit }, q));
    return true;
  }
  if (getInboxItem.match(req.method, pathSegments)) {
    const parsed = await getInboxItem.parse(req, res, pathSegments, queryParams);
    const viewer = parsed && (await inboxViewer(req, res, myAgentId));
    if (!viewer) return true;
    const detail = await inboxDetail(viewer, parsed.params, parsed.query.ended === "true");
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
