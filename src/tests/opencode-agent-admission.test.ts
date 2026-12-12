import { expect, test } from "bun:test";
import { authorizeNativeOpencodeAgent } from "../commands/opencode-agent-admission";

const input = {
  apiUrl: "http://127.0.0.1:9",
  apiKey: "synthetic",
  agentId: "worker",
  taskId: "task",
  opencodeAgent: "team/reviewer",
  claimEpoch: 4,
};
test("worker rechecks exact task identity, claim epoch and agent-scoped policy", async () => {
  const calls: string[] = [];
  const probe = (task: Record<string, unknown>, configs: Record<string, unknown>[]) =>
    (async (url: string | URL | Request) => {
      calls.push(String(url));
      if (String(url).includes("/api/agents/")) return Response.json({ provider: "opencode" });
      return Response.json(String(url).includes("/api/tasks/") ? task : { configs });
    }) as typeof fetch;
  const task = {
    agentId: "worker",
    opencodeAgent: "team/reviewer",
    claimEpoch: 4,
    status: "in_progress",
  };
  const config = {
    key: "OPENCODE_ALLOWED_AGENTS",
    scope: "agent",
    scopeId: "worker",
    value: JSON.stringify([{ id: "team/reviewer", fingerprint: `sha256:${"a".repeat(64)}` }]),
  };
  expect(await authorizeNativeOpencodeAgent(input, probe(task, [config]))).toBe(
    `sha256:${"a".repeat(64)}`,
  );
  expect(calls).toHaveLength(3);
  for (const status of ["cancelled", "superseded", "paused", "completed"]) {
    await expect(
      authorizeNativeOpencodeAgent(input, probe({ ...task, status }, [config])),
    ).rejects.toThrow("changed");
  }
  await expect(
    authorizeNativeOpencodeAgent(input, probe({ ...task, claimEpoch: 3 }, [config])),
  ).rejects.toThrow("changed");
  await expect(
    authorizeNativeOpencodeAgent(input, probe(task, [{ ...config, scope: "global" }])),
  ).rejects.toThrow("not permitted");
  await expect(
    authorizeNativeOpencodeAgent(input, probe(task, [{ ...config, value: '["team/reviewer"]' }])),
  ).rejects.toThrow("not permitted");
  await expect(
    authorizeNativeOpencodeAgent(input, probe(task, [{ ...config, value: "[]" }])),
  ).rejects.toThrow("not permitted");
  await expect(
    authorizeNativeOpencodeAgent(
      input,
      probe(task, [{ ...config, value: "synthetic-corrupt-policy" }]),
    ),
  ).rejects.toThrow("not permitted");
});
