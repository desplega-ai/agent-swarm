import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import { InboxSchema, InboxShelfSchema, inboxFor } from "../inbox/items";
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
    "The queue holds approvals the person can answer (oldest first), agents that wait for credentials, then problems and finished work (newest first). `working` holds what still runs, `later` what the person snoozed, and `closed` finished work on a pull request or an issue that was merged or closed in the last 14 days. Sessions about the same thing are one item, with their approvals. Mark an item with `PATCH /api/inbox-state/bulk` and its `marks`. The request must act for a person: a user token, or the API key with `X-Swarm-User-Id`.",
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

export async function handleInbox(
  req: IncomingMessage,
  res: ServerResponse,
  pathSegments: string[],
  queryParams: URLSearchParams,
  myAgentId: string | undefined,
): Promise<boolean> {
  if (!getInbox.match(req.method, pathSegments)) return false;
  const parsed = await getInbox.parse(req, res, pathSegments, queryParams);
  if (!parsed) return true;

  const principal = await agentFirstPrincipal(req, myAgentId);
  if (principal.kind === "agent") {
    jsonError(res, "Agents have no inbox. Send the request as a person.", 403);
    return true;
  }
  const actor = await resolveSessionActor(req, myAgentId);
  if (actor.kind !== "user" || !actor.userId) {
    jsonError(res, "An inbox belongs to a person. Pick a user first.", 400);
    return true;
  }

  // The shared key answers approvals as "operator", whichever person is picked.
  const { userId } = actor;
  const voteKeys = authUserId(getRequestAuth(req)) ? [userId] : [userId, "operator"];
  const viewer = { userId, voteKeys, changesOwnerless: await mayChangeOwnerless(req) };
  getInbox.respond(res, 200, await inboxFor(viewer, parsed.query));
  return true;
}
