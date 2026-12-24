import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import { InboxSchema, InboxShelfSchema, inboxFor } from "../inbox/items";
import { authUserId, getRequestAuth } from "../utils/request-auth-context";
import { agentFirstPrincipal } from "./request-principal";
import { route } from "./route-def";
import { resolveSessionActor } from "./session-access";
import { jsonError } from "./utils";

const getInbox = route({
  method: "get",
  path: "/api/inbox",
  pattern: ["api", "inbox"],
  summary: "List what waits for one person",
  description:
    "Approvals the person can answer, oldest first, then agents that wait for credentials. The request must act for a person: a user token, or the API key with `X-Swarm-User-Id`.",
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
  getInbox.respond(res, 200, await inboxFor({ userId, voteKeys }, parsed.query));
  return true;
}
