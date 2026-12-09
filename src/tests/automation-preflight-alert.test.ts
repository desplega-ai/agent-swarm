import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { notifyAutomationPreflightFailure } from "../automation-preflight-alert";
import type { AutomationPreflightResult } from "../be/automation-preflight";
import * as slack from "../slack/app";
import { registerVolatileSecret } from "../utils/secret-scrubber";

const savedEnv = { ...process.env };
const preflight: AutomationPreflightResult = {
  id: "test-schedule",
  kind: "schedule",
  name: "daily-report",
  state: "needs_setup",
  missing: { params: ["REPORT_NAME", "REPO_URL"], integrations: ["github", "slack"] },
  fixes: [],
  fixUrl: "/schedules/test-schedule?param=REPORT_NAME",
};
const postMessage = mock(async (_message: unknown) => ({ ok: true }));

beforeEach(() => {
  process.env.SLACK_ALERTS_CHANNEL = "C_TEST_ALERTS";
  process.env.APP_URL = "https://dashboard.example.com/";
  postMessage.mockReset();
  postMessage.mockResolvedValue({ ok: true });
  spyOn(slack, "getSlackApp").mockReturnValue({
    client: { chat: { postMessage } },
  } as unknown as NonNullable<ReturnType<typeof slack.getSlackApp>>);
});

afterEach(() => {
  mock.restore();
  process.env = { ...savedEnv };
});

describe("Automation preflight alerts", () => {
  test("scrubs alert text and logs Slack failures without throwing", async () => {
    const secret = "example-preflight-alert-sensitive-fixture";
    registerVolatileSecret(secret, "PREFLIGHT_TEST_SECRET");
    postMessage.mockRejectedValueOnce(new Error(`Slack failed: ${secret}`));
    const error = spyOn(console, "error").mockImplementation(() => {});

    await expect(
      notifyAutomationPreflightFailure({ ...preflight, name: secret }),
    ).resolves.toBeUndefined();

    expect(postMessage).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(postMessage.mock.calls)).not.toContain(secret);
    expect(error).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(error.mock.calls)).toContain("Slack failed:");
    expect(JSON.stringify(error.mock.calls)).not.toContain(secret);
  });
});
