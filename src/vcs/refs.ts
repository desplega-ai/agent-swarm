/** Names of a PR/MR or an issue at a VCS provider. Pure: no network and no database. */
import { isGitHubUrl } from "../utils/github-host";
import { canonicalAzureDevOpsRepoUrl } from "./azure-devops";
import type { VcsProvider } from "./types";

/**
 * `repo` per provider: GitHub and Bitbucket `owner/repo`, GitLab the project
 * URL (`https://gitlab.com/group/project`), Azure DevOps the repo URL
 * (`https://dev.azure.com/org/project/_git/repo`). `ref` is a GitHub
 * `owner/repo#N`, which may be a PR or an issue.
 */
export interface VcsLinkRef {
  provider: VcsProvider;
  repo: string;
  kind: "pull" | "issue" | "ref";
  number: number;
}

/** The PR/MR or issue a URL names, for the link-state lookup; null for anything else. */
export function vcsRefFromUrl(raw: string): VcsLinkRef | null {
  const url = URL.parse(raw);
  if (!url) return null;
  const host = url.host.toLowerCase();
  const path = url.pathname;
  // The configured host only: on GitHub Enterprise a github.com link is not ours to read.
  if (isGitHubUrl(url.href)) {
    const [owner, repo, section, id] = path.split("/").filter(Boolean);
    if (
      !owner ||
      !repo ||
      (section !== "pull" && section !== "issues") ||
      !/^\d{1,9}$/.test(id ?? "")
    )
      return null;
    const kind = section === "pull" ? "pull" : "issue";
    return { provider: "github", repo: `${owner}/${repo}`, kind, number: Number(id) };
  }
  const gitlab = /^\/(.+?)\/-\/(merge_requests|issues)\/(\d{1,9})(?:\/|$)/.exec(path);
  if (gitlab) {
    const [, project, section, id] = gitlab;
    const kind = section === "issues" ? "issue" : "pull";
    return { provider: "gitlab", repo: `${url.origin}/${project}`, kind, number: Number(id) };
  }
  if (host === "bitbucket.org") {
    const bb = /^\/([^/]+)\/([^/]+)\/(pull-requests|issues)\/(\d{1,9})(?:\/|$)/.exec(path);
    if (!bb) return null;
    const [, workspace, slug, section, id] = bb;
    const kind = section === "issues" ? "issue" : "pull";
    return { provider: "bitbucket", repo: `${workspace}/${slug}`, kind, number: Number(id) };
  }
  if (host === "dev.azure.com" || host.endsWith(".visualstudio.com")) {
    const az = /^(\/.*)?\/_git\/([^/]+)\/pullrequest\/(\d{1,9})(?:\/|$)/i.exec(path);
    if (!az) return null;
    const [, prefix = "", slug, id] = az;
    return {
      provider: "azure-devops",
      repo: `${url.origin}${prefix}/_git/${slug}`,
      kind: "pull",
      number: Number(id),
    };
  }
  return null;
}

/** One spelling per repo, whether it comes from a URL, a webhook or a task column. */
export function repoKey(provider: VcsProvider, repo: string): string {
  const spelled = provider === "azure-devops" ? canonicalAzureDevOpsRepoUrl(repo) : repo;
  return `${provider}|${spelled.trim().replace(/\/+$/, "").toLowerCase()}`;
}
