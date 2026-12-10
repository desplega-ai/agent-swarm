import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import { getVcsLinkStates } from "../vcs/link-state";
import { route } from "./route-def";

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
    "`unknown` when the provider has no token, the host is not the configured one, or the read failed.",
  tags: ["Tasks"],
  body: z.object({ refs: z.array(RefSchema).max(100) }),
  responses: {
    200: { description: "One state per ref", schema: z.object({ states: z.array(StateSchema) }) },
    400: { description: "Malformed refs" },
  },
  rbac: {
    ungated:
      "read-only: PR/issue state read with the swarm's own VCS tokens, POST only to batch refs",
  },
});

export async function handleVcsLinkStates(
  req: IncomingMessage,
  res: ServerResponse,
  pathSegments: string[],
  queryParams: URLSearchParams,
): Promise<boolean> {
  if (!vcsLinkStatesRoute.match(req.method, pathSegments)) return false;
  const parsed = await vcsLinkStatesRoute.parse(req, res, pathSegments, queryParams);
  if (!parsed) return true;
  vcsLinkStatesRoute.respond(res, 200, { states: await getVcsLinkStates(parsed.body.refs) });
  return true;
}
