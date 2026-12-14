/**
 * Worker side of per-task secret injection (src/commands/task-secret-env.ts):
 * what the runner does with the server's answer. A refusal is final, a server
 * error is retried, a short or padded answer is never injected, and the values
 * reach the scrubber. Synthetic values only.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  assertSecretEnvComplete,
  fetchTaskSecretEnv,
  registerTaskSecretEnv,
  TaskSecretEnvFetchError,
} from "../commands/task-secret-env";
import { clearVolatileSecretsForTesting, scrubSecrets } from "../utils/secret-scrubber";

const ARGS = {
  apiUrl: "http://api.example.test",
  apiKey: "example-test-key",
  agentId: "agent-1",
  taskId: "task-1",
  retryDelayMs: 0,
};

function respond(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("fetchTaskSecretEnv", () => {
  test("asks for the task's env as the assigned agent, under the claim it started with", async () => {
    let seen: { url: string; headers: Record<string, string> } | undefined;
    const env = await fetchTaskSecretEnv({
      ...ARGS,
      claimEpoch: 3,
      fetchImpl: (async (url: string, init?: RequestInit) => {
        seen = { url, headers: init?.headers as Record<string, string> };
        return respond(200, { env: { GIT_TOKEN: "example-git-secret-0001" } });
      }) as unknown as typeof fetch,
    });
    expect(env).toEqual({ GIT_TOKEN: "example-git-secret-0001" });
    expect(seen?.url).toBe("http://api.example.test/api/tasks/task-1/secret-env?claimEpoch=3");
    expect(seen?.headers).toMatchObject({
      Authorization: "Bearer example-test-key",
      "X-Agent-ID": "agent-1",
      "X-Source-Task-Id": "task-1",
    });
  });

  test("a 4xx is a decision: no retry, and the refusal is not a value", async () => {
    let calls = 0;
    const attempt = fetchTaskSecretEnv({
      ...ARGS,
      fetchImpl: (async () => {
        calls++;
        return respond(403, { error: "requester may not read secrets" });
      }) as unknown as typeof fetch,
    });
    await expect(attempt).rejects.toBeInstanceOf(TaskSecretEnvFetchError);
    await expect(attempt).rejects.toThrow("403");
    expect(calls).toBe(1);
  });

  test("a network error or a 5xx is retried, then the task fails", async () => {
    let calls = 0;
    const attempt = await fetchTaskSecretEnv({
      ...ARGS,
      fetchImpl: (async () => {
        calls++;
        if (calls === 1) throw new Error("socket closed");
        if (calls === 2) return respond(503, { error: "busy" });
        return respond(200, { env: { GIT_TOKEN: "example-git-secret-0001" } });
      }) as unknown as typeof fetch,
    });
    expect(attempt).toEqual({ GIT_TOKEN: "example-git-secret-0001" });
    expect(calls).toBe(3);

    let failures = 0;
    await expect(
      fetchTaskSecretEnv({
        ...ARGS,
        fetchImpl: (async () => {
          failures++;
          return respond(500, { error: "down" });
        }) as unknown as typeof fetch,
      }),
    ).rejects.toThrow("could not fetch the task's secrets");
    expect(failures).toBe(3);
  });

  test.each([
    ["no env object", {}],
    ["an array", { env: ["x"] }],
    ["an empty value", { env: { GIT_TOKEN: "" } }],
    ["a non-string value", { env: { GIT_TOKEN: 7 } }],
  ])("an answer with %s is refused, never injected", async (_label, body) => {
    await expect(
      fetchTaskSecretEnv({
        ...ARGS,
        fetchImpl: (async () => respond(200, body)) as unknown as typeof fetch,
      }),
    ).rejects.toBeInstanceOf(TaskSecretEnvFetchError);
  });
});

describe("assertSecretEnvComplete", () => {
  test("the answer must carry exactly the declared names", () => {
    const declared = { GIT_TOKEN: "release.git.token", DEPLOY_KEY: "release.deploy.key" };
    expect(() =>
      assertSecretEnvComplete(declared, { GIT_TOKEN: "a", DEPLOY_KEY: "b" }),
    ).not.toThrow();
    expect(() => assertSecretEnvComplete(declared, { GIT_TOKEN: "a" })).toThrow(
      "missing: DEPLOY_KEY",
    );
    expect(() =>
      assertSecretEnvComplete(declared, { GIT_TOKEN: "a", DEPLOY_KEY: "b", EXTRA: "c" }),
    ).toThrow("unexpected: EXTRA");
  });
});

describe("registerTaskSecretEnv", () => {
  beforeEach(() => clearVolatileSecretsForTesting());
  afterEach(() => clearVolatileSecretsForTesting());

  test("the values, padded or not, and the NAME=value form never reach a log line", () => {
    const value = "example-git-secret-value-0001";
    registerTaskSecretEnv({ GIT_TOKEN: ` ${value}\n` });
    expect(scrubSecrets(`token ${value} used`)).not.toContain(value);
    expect(scrubSecrets("GIT_TOKEN=short")).not.toContain("short");
  });
});
