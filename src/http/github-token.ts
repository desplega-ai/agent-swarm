import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import { getTaskById } from "../be/db";
import { isScriptRunToken } from "../be/users";
import { mayUseVcsTokens } from "../be/worker-credentials";
import { getWorkerInstallationToken, isConfiguredGitHubRepo } from "../github/app";
import { getRequestAuth } from "../utils/request-auth-context";
import { resolveRequestPrincipal } from "./request-principal";
import { route } from "./route-def";
import { jsonError } from "./utils";

const installationTokenRoute = route({
  method: "post",
  path: "/api/github/installation-token",
  pattern: ["api", "github", "installation-token"],
  summary: "Mint a GitHub App installation token for worker git and gh",
  description:
    "Internal worker endpoint. Returns a short-lived installation token for worker `git` and `gh`. With a `repo` (`owner/name`) whose owner is listed in the deployment env `GITHUB_APP_REPO_OWNERS`, the API resolves that repository's App installation with the App JWT and mints for it; the repository must also be registered in `swarm_repos` on the configured GitHub host (403 otherwise). Any other worker call mints for the installation in `GITHUB_APP_INSTALLATION_ID`, so single-installation deployments are unchanged and a caller never picks an installation the operator did not list. An ACP task token may mint only for its own task's registered repo on that host, with the installation token scoped to that repo and no default-installation fallback. User, guest and script-run tokens are refused. 404 when the App is not configured, so workers fall back to `GITHUB_TOKEN`.",
  tags: ["GitHub"],
  body: z
    .object({
      repo: z
        .string()
        .max(200)
        .regex(
          /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/,
          "repo must be `owner/name` (letters, digits, dot, dash, underscore)",
        )
        .optional(),
    })
    .optional(),
  responses: {
    200: {
      description: "Installation token and its expiry (ISO 8601)",
      schema: z.object({ token: z.string(), expiresAt: z.string() }),
    },
    403: {
      description:
        "Caller is not a registered agent, a task token named a different repo, or the repo is not registered in the swarm",
    },
    404: { description: "GitHub App worker auth is not configured" },
    502: {
      description:
        "GitHub refused or failed to mint the token, or the repo has no App installation",
    },
  },
  auth: { apiKey: true, agentId: true },
  rbac: {
    ungated:
      "the handler admits registered worker principals, or an ACP task token only for its own registered repo; repo-scoped task mints never use the default installation",
  },
});

export async function handleGitHubToken(
  req: IncomingMessage,
  res: ServerResponse,
  pathSegments: string[],
  myAgentId: string | undefined,
): Promise<boolean> {
  if (!installationTokenRoute.match(req.method, pathSegments)) return false;
  const parsed = await installationTokenRoute.parse(req, res, pathSegments, new URLSearchParams());
  if (!parsed) return true;
  const principal = await resolveRequestPrincipal(req, myAgentId, {
    precedence: "agent-first",
    requireRegisteredAgent: true,
  });
  const auth = getRequestAuth(req);
  const taskAuth =
    auth?.kind === "agent" && auth.tokenKind === "task" && !(await isScriptRunToken(auth.tokenId))
      ? auth
      : null;
  const isWorker = taskAuth ? false : await mayUseVcsTokens(auth);
  if (principal?.kind !== "agent" || !principal.agentId || (!taskAuth && !isWorker)) {
    jsonError(res, "Only a registered agent may mint a GitHub installation token", 403);
    return true;
  }
  const repo = parsed.body?.repo;
  if (taskAuth) {
    const task = taskAuth.taskId ? await getTaskById(taskAuth.taskId) : null;
    if (
      !repo ||
      !task ||
      task.agentId !== taskAuth.agentId ||
      !task.vcsRepo ||
      !isConfiguredGitHubRepo(task.vcsRepo, repo)
    ) {
      jsonError(res, "A task token may mint only for its own registered repo", 403);
      return true;
    }
  }
  const result = await getWorkerInstallationToken(repo, {
    allowDefaultInstallation: !taskAuth,
    scopeToRepo: !!taskAuth,
  });
  if (result.status === "unconfigured") {
    jsonError(res, "GitHub App worker auth is not configured", 404);
    return true;
  }
  if (result.status === "forbidden") {
    jsonError(res, "The repo is not registered in the swarm", 403);
    return true;
  }
  if (result.status === "error") {
    jsonError(res, "GitHub did not mint an installation token", 502);
    return true;
  }
  res.setHeader("Cache-Control", "no-store");
  installationTokenRoute.respond(res, 200, { token: result.token, expiresAt: result.expiresAt });
  return true;
}
