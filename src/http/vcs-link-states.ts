import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import { mayUseVcsTokens } from "../be/worker-credentials";
import { getRequestAuth } from "../utils/request-auth-context";
import { admitVcsLinkLookups, getVcsLinkStates } from "../vcs/link-state";
import { clientIp } from "./ip-rate-limit";
import { route } from "./route-def";
import { jsonError } from "./utils";

const RefSchema = z.object({
  provider: z.enum(["github", "gitlab", "azure-devops", "bitbucket"]),
  repo: z.string().min(1).max(512),
  kind: z.enum(["pull", "issue", "ref"]),
  number: z.number().int().positive().max(999_999_999),
});

const StateSchema = z.object({
  kind: z.enum(["pull", "issue", "unknown"]),
  state: z.enum(["open", "draft", "merged", "closed", "unknown"]),
  ci: z.enum(["pending", "pass", "fail", "none", "unknown"]),
});

const vcsLinkStatesRoute = route({
  method: "post",
  path: "/api/vcs/link-states",
  pattern: ["api", "vcs", "link-states"],
  summary: "Get the live state of VCS links",
  description:
    "For each PR/MR or issue ref, in order: what it is, open/draft/merged/closed, and the CI of an open PR/MR. " +
    "Answers come from a server cache that provider webhooks invalidate. " +
    "`unknown` when the provider has no token, the host is not the configured one, or the read failed. " +
    "ACP task tokens and script-run tokens are refused: they may not spend the swarm's VCS tokens on arbitrary repos. " +
    "Uncached refs spend a per-caller lookup budget; past it, or when the shared lookup queue is full, the call gets 429.",
  tags: ["Tasks"],
  body: z.object({ refs: z.array(RefSchema).max(100) }),
  responses: {
    200: { description: "One state per ref", schema: z.object({ states: z.array(StateSchema) }) },
    400: { description: "Malformed refs" },
    403: { description: "The caller authenticated with an ACP task token or a script-run token" },
    429: {
      description: "The caller's provider-lookup budget, or the shared lookup queue, is full",
    },
  },
  rbac: {
    ungated:
      "read-only: PR/issue state read with the swarm's own VCS tokens, POST only to batch refs; ACP task and script-run tokens are refused",
  },
});

export async function handleVcsLinkStates(
  req: IncomingMessage,
  res: ServerResponse,
  pathSegments: string[],
  queryParams: URLSearchParams,
): Promise<boolean> {
  if (!vcsLinkStatesRoute.match(req.method, pathSegments)) return false;
  const auth = getRequestAuth(req);
  if (auth?.kind === "agent" && !(await mayUseVcsTokens(auth))) {
    jsonError(res, "ACP task tokens and scripts may not read VCS link states", 403);
    return true;
  }
  const parsed = await vcsLinkStatesRoute.parse(req, res, pathSegments, queryParams);
  if (!parsed) return true;
  const caller =
    auth?.kind === "user"
      ? `user:${auth.userId}`
      : auth?.kind === "agent"
        ? `agent:${auth.agentId}`
        : `ip:${clientIp(req)}`;
  if (!admitVcsLinkLookups(caller, parsed.body.refs)) {
    jsonError(res, "Too many uncached VCS link lookups, retry later", 429);
    return true;
  }
  const states = await getVcsLinkStates(parsed.body.refs);
  // Titles stay server-side: the chips need only the state.
  vcsLinkStatesRoute.respond(res, 200, {
    states: states.map(({ kind, state, ci }) => ({ kind, state, ci })),
  });
  return true;
}
