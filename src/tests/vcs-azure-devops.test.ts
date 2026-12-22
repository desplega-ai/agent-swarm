import { describe, expect, test } from "bun:test";
import { azureDevOpsContextKey, parseContextKey } from "../tasks/context-key";
import {
  canonicalAzureDevOpsRepoUrl,
  isAzureDevOpsUrl,
  parseAzureDevOpsRepoUrl,
} from "../vcs/azure-devops";
import { detectVcsProvider } from "../vcs/index";

describe("Azure Repos URL helpers", () => {
  test("detects Azure DevOps remotes before the GitHub/GitLab heuristics", () => {
    for (const url of [
      "https://dev.azure.com/org/project/_git/repo",
      "https://org@dev.azure.com/org/project/_git/repo",
      "git@ssh.dev.azure.com:v3/org/project/repo",
      "ssh://git@ssh.dev.azure.com/v3/org/project/repo",
      "https://fabrikam.visualstudio.com/DefaultCollection/_git/Fabrikam",
      "https://dev.azure.com/github-mirror/project/_git/repo",
      "dev.azure.com/org/project/_git/repo",
    ]) {
      expect(isAzureDevOpsUrl(url)).toBe(true);
      expect(detectVcsProvider(url)).toBe("azure-devops");
    }
    expect(detectVcsProvider("desplega-ai/agent-swarm")).toBe("github");
    expect(detectVcsProvider("https://gitlab.com/group/project")).toBe("gitlab");
    expect(isAzureDevOpsUrl("https://example.com/dev.azure.com.html")).toBe(false);
    // Only the host counts: a `dev.azure.com` path segment on another host is not Azure.
    expect(isAzureDevOpsUrl("https://notdev.azure.com/org/project/_git/repo")).toBe(false);
    expect(isAzureDevOpsUrl("https://dev.azure.com.evil.com/org/project/_git/repo")).toBe(false);
    expect(isAzureDevOpsUrl("https://x.dev.azure.com/org/project/_git/repo")).toBe(false);
    expect(isAzureDevOpsUrl("https://github.com/acme/dev.azure.com/tree/main")).toBe(false);
    expect(isAzureDevOpsUrl("git@github.com:acme/dev.azure.com.git")).toBe(false);
    expect(isAzureDevOpsUrl("https://code.example.com/acme/dev.azure.com/repo")).toBe(false);
    expect(detectVcsProvider("git@github.com:acme/dev.azure.com.git")).toBe("github");
  });

  test("canonicalizes clone URLs with or without a scheme to one https form", () => {
    const canonical = "https://dev.azure.com/org/project/_git/repo";
    expect(canonicalAzureDevOpsRepoUrl("dev.azure.com/org/project/_git/repo")).toBe(canonical);
    const foreign = "gitlab.com/acme/dev.azure.com/_git/widgets";
    expect(canonicalAzureDevOpsRepoUrl(foreign)).toBe(foreign);
    expect(canonicalAzureDevOpsRepoUrl("https://org@dev.azure.com/org/project/_git/repo")).toBe(
      canonical,
    );
    expect(canonicalAzureDevOpsRepoUrl("https://dev.azure.com/org/project/_git/repo.git/")).toBe(
      canonical,
    );
    expect(canonicalAzureDevOpsRepoUrl("git@ssh.dev.azure.com:v3/org/project/repo")).toBe(
      canonical,
    );
    // Short form: the project is named like the repo.
    expect(canonicalAzureDevOpsRepoUrl("https://dev.azure.com/tareehd/_git/swarm-test")).toBe(
      "https://dev.azure.com/tareehd/swarm-test/_git/swarm-test",
    );
  });

  test("splits HTTPS and scheme-less URLs into org, project and repository", () => {
    for (const remote of [
      "https://org@dev.azure.com/org/My%20Project/_git/repo",
      "dev.azure.com/org/My%20Project/_git/repo",
    ]) {
      expect(parseAzureDevOpsRepoUrl(remote)).toEqual({
        orgUrl: "https://dev.azure.com/org",
        project: "My Project",
        repository: "repo",
      });
    }
    expect(parseAzureDevOpsRepoUrl("https://dev.azure.com/tareehd/_git/swarm-test")).toEqual({
      orgUrl: "https://dev.azure.com/tareehd",
      project: "swarm-test",
      repository: "swarm-test",
    });
    expect(
      parseAzureDevOpsRepoUrl("https://fabrikam.visualstudio.com/DefaultCollection/_git/Fabrikam"),
    ).toEqual({
      orgUrl: "https://fabrikam.visualstudio.com/DefaultCollection",
      project: "Fabrikam",
      repository: "Fabrikam",
    });
    expect(parseAzureDevOpsRepoUrl("  Fabrikam.visualstudio.com/_git/Fabrikam.git/  ")).toEqual({
      orgUrl: "https://fabrikam.visualstudio.com",
      project: "Fabrikam",
      repository: "Fabrikam",
    });
    expect(parseAzureDevOpsRepoUrl("https://dev.azure.com/org/project")).toBeNull();
    expect(parseAzureDevOpsRepoUrl("gitlab.com/acme/dev.azure.com/_git/widgets")).toBeNull();
    expect(parseAzureDevOpsRepoUrl("https://dev.azure.com/o/p/_git/r%")).toBeNull();
    expect(parseAzureDevOpsRepoUrl("dev.azure.com/o/p/_git/%E0%A4%A")).toBeNull();
    expect(parseAzureDevOpsRepoUrl("https://dev.azure.com/o/p%/_git/repo")).toBeNull();
    expect(parseAzureDevOpsRepoUrl("https://dev.azure.com/o/p/_git/my%20repo")).toEqual({
      orgUrl: "https://dev.azure.com/o",
      project: "p",
      repository: "my repo",
    });
  });

  test("context key round-trips", () => {
    const key = azureDevOpsContextKey({ repositoryId: "repo-guid", pullRequestId: 7 });
    expect(key).toBe("task:trackers:azure-devops:repo-guid:pr:7");
    expect(parseContextKey(key)).toEqual({
      family: "trackers",
      subFamily: "azure-devops",
      parts: { repositoryId: "repo-guid", kind: "pr", pullRequestId: 7 },
    });
    expect(() => azureDevOpsContextKey({ repositoryId: "a:b", pullRequestId: 7 })).toThrow();
  });
});
