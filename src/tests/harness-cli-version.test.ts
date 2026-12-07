import { afterEach, expect, test } from "bun:test";
import {
  reportHarnessModelOutcome,
  resetHarnessCliVersionForTests,
} from "../utils/harness-cli-version";

afterEach(() => resetHarnessCliVersionForTests());

test("pi version probing does not enable unverified model-outcome reporting", async () => {
  resetHarnessCliVersionForTests({ pi: "0.99.2" });
  const bodies: unknown[] = [];
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)));
    return new Response("{}", { status: 200 });
  }) as unknown as typeof fetch;
  for (const exitCode of [0, 1]) {
    await reportHarnessModelOutcome({
      apiUrl: "http://x",
      agentId: "a",
      harness: "pi",
      model: "m1",
      exitCode,
      failureReason: "unknown model 'm1'",
      fetchImpl,
    });
  }
  expect(bodies).toEqual([]);
});
