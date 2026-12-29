/**
 * VCS Provider utilities.
 */

import { getGitHubLinkConfig, isGitHubUrl } from "../utils/github-host";
import { isAzureDevOpsUrl } from "./azure-devops";
import { isBitbucketUrl } from "./bitbucket";
import { forgejoRepo } from "./forgejo";
import type { VcsProvider } from "./types";

export type { VcsProvider } from "./types";

/**
 * Detect the VCS provider for a repo URL string.
 * Returns null for unrecognised URLs.
 */
export function detectVcsProvider(url: string): VcsProvider | null {
  if (forgejoRepo(url)) return "forgejo";
  if (isAzureDevOpsUrl(url)) return "azure-devops";
  if (isBitbucketUrl(url)) return "bitbucket";
  // The configured GHES host wins even when its hostname starts with gitlab.
  if (getGitHubLinkConfig().enterprise && isGitHubUrl(url)) return "github";
  let hostname: string | undefined;
  try {
    hostname = new URL(url).hostname.toLowerCase();
  } catch {
    // SCP-style SSH remotes: user@host:path.
    hostname = url
      .trim()
      .match(/^[^@/\s:]+@([^:/\s]+):/)?.[1]
      ?.toLowerCase();
  }
  // Self-managed hosts may use a first label like gitlab-ee or acme-gitlab.
  const hostLabel = hostname?.split(".", 1)[0];
  if (hostLabel?.split("-").includes("gitlab")) return "gitlab";
  const gitlabUrl = process.env.GITLAB_URL;
  if (hostname && gitlabUrl && hostname === URL.parse(gitlabUrl)?.hostname.toLowerCase()) {
    return "gitlab";
  }
  // Host only: a `github.com` path segment on another host is not GitHub.
  if (hostname === "github.com" || hostname === "www.github.com") return "github";
  if (/^[\w.-]+\/[\w.-]+$/.test(url)) return "github";
  return null;
}
