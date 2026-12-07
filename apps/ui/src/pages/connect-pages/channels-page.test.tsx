import { describe, expect, mock, test } from "bun:test";
import type { ChatSdkAdapterStatus, ChatSdkStatusResponse, SwarmConfig } from "../../api/types";

// `@/` does not resolve under bun test, and other files stub some of these
// modules process-wide: map each one the page imports to the real file.
for (const path of [
  "components/integrations/channel-status-chip",
  "components/integrations/integration-card",
  "components/shared/beta-tag",
  "components/shared/brand-logo",
  "components/shared/empty-state",
  "components/shared/provider-icon",
  "components/ui/alert",
  "components/ui/badge",
  "components/ui/button",
  "components/ui/card",
  "components/ui/dropdown-menu",
  "components/ui/input",
  "components/ui/skeleton",
  "components/ui/tooltip",
  "hooks/use-url-search-state",
  "lib/channel-cards",
  "lib/integrations-catalog",
  "lib/integrations-status",
  "lib/utils",
]) {
  mock.module(`@/${path}`, () => require(`../../${path}`));
}

const configs: SwarmConfig[] = [];
let chatStatus: ChatSdkStatusResponse | undefined;

mock.module("@/api/hooks/use-config-api", () => ({
  useConfigs: () => ({ data: configs, isLoading: false, error: null }),
  useUpsertConfigsBatch: () => ({ isPending: false, mutateAsync: async () => ({}) }),
}));
mock.module("@/api/hooks/use-integrations-meta", () => ({
  useEnvPresence: () => ({ data: {} }),
}));
mock.module("@/api/hooks/use-feature-gate", () => ({
  useFeatureGate: () => ({ supported: true }),
}));
mock.module("@/lib/use-can", () => ({ ...require("../../lib/use-can"), useCan: () => true }));
mock.module("@/api/hooks/use-chat-sdk", () => ({
  useChatSdkStatus: () => ({ data: chatStatus, isLoading: false, error: null }),
  useInvalidateChatSdkStatus: () => () => Promise.resolve(),
  useRegisterTelegramWebhook: () => ({ isPending: false, mutate: () => {} }),
}));
const { adapterChannelState } = await import("../../lib/channel-cards");

function adapter(
  name: ChatSdkAdapterStatus["name"],
  patch: Partial<ChatSdkAdapterStatus> = {},
): ChatSdkAdapterStatus {
  return {
    name,
    configured: false,
    enabled: true,
    health: "disabled",
    connected: false,
    webhookUrl: `https://swarm.example/api/integrations/chat/${name}/webhook`,
    ...patch,
  };
}

function status(
  adapters: ChatSdkAdapterStatus[],
  patch: Partial<ChatSdkStatusResponse> = {},
): ChatSdkStatusResponse {
  const byName = new Map(adapters.map((a) => [a.name, a]));
  return {
    enabled: true,
    slackClash: false,
    adapters: (["telegram", "slack", "discord", "teams"] as const).map(
      (name) => byName.get(name) ?? adapter(name),
    ),
    ...patch,
  };
}

describe("adapterChannelState", () => {
  test("the server's connected flag makes it Connected", () => {
    const s = status([adapter("telegram", { configured: true, health: "ok", connected: true })]);
    expect(adapterChannelState(s, "telegram")).toEqual({ chip: "connected" });
  });

  test("saved but failing is Configured, with the health error as the detail", () => {
    const s = status([
      adapter("telegram", { configured: true, health: "error", error: "Unauthorized" }),
    ]);
    expect(adapterChannelState(s, "telegram")).toEqual({
      chip: "configured",
      detail: "Unauthorized",
    });
  });
});
