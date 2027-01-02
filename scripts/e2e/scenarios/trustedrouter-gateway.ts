import { asRecord, asRecords, expect, expectStatus } from "../http";
import type { Scenario } from "../run";
import {
  cleanupStack,
  deleteConfig,
  jsonResponse,
  putConfig,
  reloadConfig,
  startMockServer,
} from "./platform-helpers";

const KEY_VAR = "TRUSTEDROUTER_API_KEY";
const MODEL = "anthropic/claude-sonnet-4.6";

// TrustedRouter against a mock gateway: a key is checked at GET /key (its /models is
// public), stored, and then authenticates a `trustedrouter/<id>` model call, which must
// reach the gateway and not OpenRouter.
export const trustedRouterGateway: Scenario = {
  name: "trustedrouter-gateway",
  order: 615.5,
  async run(ctx) {
    const cleanup = cleanupStack(ctx);
    const reply = `trustedrouter reply ${ctx.nonce}`;
    const good = `sk-tr-v1-${ctx.nonce}-good1`;
    const gateway = startMockServer((request) => {
      const auth = request.headers.get("authorization") ?? "";
      if (request.path === "/v1/key") {
        return auth === `Bearer ${good}`
          ? jsonResponse({ data: {} })
          : jsonResponse({ error: { message: "Invalid API key" } }, 401);
      }
      if (request.path === "/v1/responses") {
        return jsonResponse({
          id: "resp-e2e",
          object: "response",
          created_at: 0,
          status: "completed",
          model: MODEL,
          output: [
            {
              type: "message",
              id: "msg-e2e",
              role: "assistant",
              status: "completed",
              content: [{ type: "output_text", text: reply, annotations: [] }],
            },
          ],
          usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
        });
      }
      return jsonResponse({ data: [] });
    });
    cleanup.add("stop gateway mock", async () => gateway.stop());
    const baseUrl = `${gateway.origin}/v1`;
    try {
      const rejected = await ctx.api("POST", "/api/config/pool-keys", {
        body: { key: KEY_VAR, value: `sk-tr-v1-${ctx.nonce}-wrong`, baseUrl },
      });
      expectStatus(rejected, [422], "a key the gateway rejects at /key is not saved");

      const added = await ctx.api("POST", "/api/config/pool-keys", {
        body: { key: KEY_VAR, value: good, baseUrl },
      });
      expectStatus(added, [200], "save a good key");
      cleanup.add("remove the key", async () => {
        await ctx.api(
          "DELETE",
          `/api/config/pool-keys?key=${KEY_VAR}&index=0&suffix=${good.slice(-5)}`,
        );
        await reloadConfig(ctx);
      });
      expect(
        asRecords(added.json, "checks")[0]?.result === "verified",
        "the good key is verified against the gateway",
      );

      const row = await putConfig(ctx, { key: "TRUSTEDROUTER_BASE_URL", value: baseUrl });
      cleanup.add("delete the base URL", () => deleteConfig(ctx, String(row.id)));
      await reloadConfig(ctx);

      const answer = await ctx.api("POST", "/api/internal/raw-llm", {
        body: { prompt: `ping ${ctx.nonce}`, model: `trustedrouter/${MODEL}` },
      });
      expectStatus(answer, [200], "run a trustedrouter/ model");
      expect(asRecord(answer.json).result === reply, `the gateway answered: ${answer.text}`);
      const call = gateway.requests.find((r) => r.path === "/v1/responses");
      expect(
        call?.headers.get("authorization") === `Bearer ${good}` &&
          asRecord(call.json).model === MODEL,
        "the stored key authenticates the call, and the prefix is dropped from the model id",
      );
    } finally {
      await cleanup.run();
    }
  },
};
