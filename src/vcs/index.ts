/**
 * VCS Provider utilities.
 */

import { getGitHubLinkConfig, isGitHubUrl } from "../utils/github-host";
import { isAzureDevOpsUrl } from "./azure-devops";
import { isBitbucketUrl } from "./bitbucket";
import type { VcsProvider } from "./types";

export type { VcsProvider } from "./types";

/**
 * Detect the VCS provider for a repo URL string.
 * Returns null for unrecognised URLs.
 */
export function detectVcsProvider(url: string): VcsProvider | null {
  if (isAzureDevOpsUrl(url)) return "azure-devops";
  if (isBitbucketUrl(url)) return "bitbucket";
  // The configured GHES host wins even when its hostname starts with gitlab.
  if (getGitHubLinkConfig().enterprise && isGitHubUrl(url)) return "github";
  let hostname: string | undefined;
  try {
    hostname = new URL(url).hostname.toLowerCase();
  } catch {
    const trimmed = url.trim();
    // SCP-style SSH remotes: user@host:path.
    hostname = trimmed.match(/^[^@/\s:]+@([^:/\s]+):/)?.[1]?.toLowerCase();
    // Scheme-less host/owner/repo. Only a dotted host in a three-part path
    // is a host; `acme/repo` and `gitlab.team/widgets` stay GitHub shorthand.
    const parts = trimmed.split(/[/?#]/);
    if (parts.length >= 3 && parts[0]?.includes(".")) hostname = parts[0].toLowerCase();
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
