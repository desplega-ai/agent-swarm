import { afterAll, beforeAll, expect, test } from "bun:test";
import { closeDb, createAgent, initDb, insertActiveSession, upsertSwarmConfig } from "../be/db";
import { choosePromptCacheTtl, PROMPT_CACHE_TTL_DYNAMIC_KEY } from "../be/prompt-cache-ttl";

beforeAll(async () => {
  await initDb(":memory:");
  await upsertSwarmConfig({ scope: "global", key: PROMPT_CACHE_TTL_DYNAMIC_KEY, value: "true" });
});
afterAll(async () => {
  await closeDb();
});

test("only activity and sibling heartbeats aged 0 through four minutes count as warm", async () => {
  const { id } = await createAgent({ name: "Worker", isLead: false, status: "idle" });
  const lastActivityAt = "2026-01-01T12:00:00Z";
  const cold = { ttl: "1h", reason: "cold" };
  const ages = [-1, 0, 239999, 240000, 240001];
  for (const age of ages) {
    const result = await choosePromptCacheTtl(
      { id, lastActivityAt },
      "current",
      Date.parse(lastActivityAt) + age,
    );
    expect(result).toEqual(
      age < 0 || age > 240000 ? cold : { ttl: "5m", reason: "recent-activity" },
    );
  }
  const sibling = await insertActiveSession({ agentId: id, triggerType: "heartbeat" });
  const heartbeat = Date.parse(sibling.lastHeartbeatAt);
  for (const age of ages) {
    const result = await choosePromptCacheTtl({ id }, "current", heartbeat + age);
    expect(result).toEqual(age < 0 || age > 240000 ? cold : { ttl: "5m", reason: "live-session" });
  }
});
