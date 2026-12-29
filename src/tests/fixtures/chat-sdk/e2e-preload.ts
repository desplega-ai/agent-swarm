import { setChatSdkTestHooks } from "../../../integrations/chat-sdk/test-hooks";

// `scripts/e2e/sut.ts` preloads this into the API process it starts; the API entry never does.
// The Teams JWT check, the Teams token request and the Discord Gateway are external edges that
// `CHAT_SDK_API_URL_OVERRIDES` does not redirect. Without the runner's token nothing changes.
const token = process.env.CHAT_SDK_E2E_WEBHOOK_TOKEN;
if (token) {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  setChatSdkTestHooks({
    disableDiscordGateway: true,
    teamsWebhookVerifier: (request) => request.headers.get("authorization") === `Bearer ${token}`,
    teamsToken: () =>
      `${encode({ alg: "none", typ: "JWT" })}.${encode({ exp: Math.floor(Date.now() / 1000) + 3600 })}.sig`,
  });
}
