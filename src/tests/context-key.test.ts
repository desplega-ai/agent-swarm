import { describe, expect, test } from "bun:test";
import {
  azureDevOpsContextKey,
  azureDevOpsWorkItemContextKey,
  bitbucketContextKey,
  chatSdkContextKey,
  githubContextKey,
  parseContextKey,
  slackContextKey,
} from "../tasks/context-key";

describe("context-key builders", () => {
  test("slackContextKey builds expected format", () => {
    expect(slackContextKey({ channelId: "C123", threadTs: "1776800534.257079" })).toBe(
      "task:slack:C123:1776800534.257079",
    );
  });

  test("githubContextKey preserves owner/repo case", () => {
    expect(
      githubContextKey({ owner: "Desplega-AI", repo: "Agent-Swarm", kind: "pr", number: 42 }),
    ).toBe("task:trackers:github:Desplega-AI:Agent-Swarm:pr:42");
  });
});

describe("context-key separator safety", () => {
  test("slackContextKey throws when channelId contains ':'", () => {
    expect(() => slackContextKey({ channelId: "C:123", threadTs: "1" })).toThrow(
      /must not contain/,
    );
  });
});

describe("azure-devops work item keys", () => {
  test("round-trips workitem keys", () => {
    const key = azureDevOpsWorkItemContextKey({ organization: "fabrikam", workItemId: 42 });
    expect(key).toBe("task:trackers:azure-devops:fabrikam:workitem:42");
    expect(parseContextKey(key)).toEqual({
      family: "trackers",
      subFamily: "azure-devops",
      parts: { organization: "fabrikam", kind: "workitem", workItemId: 42 },
    });
  });

  test("the PR key still parses", () => {
    const key = azureDevOpsContextKey({ repositoryId: "repo-1", pullRequestId: 7 });
    expect(parseContextKey(key)).toEqual({
      family: "trackers",
      subFamily: "azure-devops",
      parts: { repositoryId: "repo-1", kind: "pr", pullRequestId: 7 },
    });
  });
});

describe("bitbucket pull request keys", () => {
  const UUID = "1a2b3c4d-5e6f-7a8b-9c0d-1e2f3a4b5c6d";

  test("strips the braces Bitbucket wraps repository UUIDs in", () => {
    expect(bitbucketContextKey({ repoUuid: `{${UUID}}`, pullRequestId: 12 })).toBe(
      `task:trackers:bitbucket:${UUID}:pr:12`,
    );
    expect(bitbucketContextKey({ repoUuid: UUID, pullRequestId: "12" })).toBe(
      `task:trackers:bitbucket:${UUID}:pr:12`,
    );
  });

  test("lowercases the UUID so payload casing cannot fork a thread", () => {
    expect(bitbucketContextKey({ repoUuid: `{${UUID.toUpperCase()}}`, pullRequestId: 3 })).toBe(
      `task:trackers:bitbucket:${UUID}:pr:3`,
    );
  });
});

describe("parseContextKey", () => {
  test("round-trips slack keys", () => {
    const key = slackContextKey({ channelId: "C0A4J7GB0UD", threadTs: "1776800534.257079" });
    const parsed = parseContextKey(key);
    expect(parsed).toEqual({
      family: "slack",
      parts: { channelId: "C0A4J7GB0UD", threadTs: "1776800534.257079" },
    });
  });

  test("round-trips chat-sdk keys whose thread id contains colons", () => {
    const threadId = "telegram:-1001234567890:42";
    const key = chatSdkContextKey(threadId);
    expect(key).toBe("task:chat-sdk:telegram:-1001234567890%3A42");
    expect(key.split(":")).toHaveLength(4);
    expect(parseContextKey(key)).toEqual({
      family: "chat-sdk",
      parts: { adapter: "telegram", threadId },
    });
  });

  test("round-trips github keys and preserves case", () => {
    const key = githubContextKey({
      owner: "Desplega-AI",
      repo: "Agent-Swarm",
      kind: "issue",
      number: 123,
    });
    expect(parseContextKey(key)).toEqual({
      family: "trackers",
      subFamily: "github",
      parts: { owner: "Desplega-AI", repo: "Agent-Swarm", kind: "issue", number: 123 },
    });
  });
});
