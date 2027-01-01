import { createApiClient, expect, expectStatus } from "../http";
import type { Scenario } from "../run";
import { startSut, stopSut } from "../sut";

const WARNING = "API_KEY is an example value from the public docs";

// An API that runs on a key from the docs says so at boot, and keeps serving: an existing
// install on such a key must survive the upgrade.
export const publishedApiKeyWarning: Scenario = {
  name: "published-api-key-warning",
  order: 9_025,
  async run(ctx) {
    const publishedKey = "your-api-key-here";
    const sut = await startSut(
      false,
      { SLACK_DISABLE: "true" },
      { API_KEY: publishedKey, AGENT_SWARM_API_KEY: publishedKey },
      undefined,
      "sqlite",
    );
    try {
      const api = createApiClient(sut.baseUrl, publishedKey);
      expectStatus(await api("GET", "/api/tasks"), [200], "request with the published key");
      sut.flushLog();
      expect(
        (await Bun.file(sut.logPath).text()).split(WARNING).length === 2,
        "the API log does not hold the warning exactly once",
      );
    } finally {
      await stopSut(sut, false);
    }
    expect(!(await ctx.sutLog()).includes(WARNING), "an API on a generated key logs the warning");
  },
};
