import { beforeEach, describe, expect, mock, test } from "bun:test";
import type { StatusResponse } from "@/api/types";

// `__APP_VERSION__` is a Vite define; the hook reads it when it builds a payload.
(globalThis as { __APP_VERSION__?: string }).__APP_VERSION__ = "test";

type Feedback = {
  message?: string;
  email?: string;
  submission_id?: string;
  org_name?: string;
};

let statusData: StatusResponse | null | undefined;
let userId: string | null;
const submitted: Feedback[] = [];
const events: Array<{ event: string; properties: Record<string, unknown> }> = [];

mock.module("@/api/hooks/use-feedback", () => ({
  useSubmitFeedback: () => ({
    mutateAsync: async (input: Feedback) => {
      submitted.push(input);
    },
  }),
}));
mock.module("@/api/client", () => ({
  api: {
    sendUiEvent: async (event: string, properties: Record<string, unknown>) => {
      events.push({ event, properties });
    },
  },
}));
mock.module("@/api/hooks/use-ui-telemetry", () => require("./use-ui-telemetry"));
mock.module("@/app/status-context", () => ({
  useStatusContext: () => ({ data: statusData, isLoading: false, error: null }),
}));
mock.module("@/contexts/current-user-context", () => ({
  useCurrentUser: () => ({ userId }),
}));

const { useNotificationEvents } = await import("./use-notification-events");

function status(telemetry?: { enabled: boolean }): StatusResponse {
  return {
    identity: { name: "Acme" },
    ...(telemetry ? { telemetry } : {}),
  } as StatusResponse;
}

beforeEach(() => {
  statusData = status({ enabled: true });
  userId = "user-1";
  submitted.length = 0;
  events.length = 0;
});

describe("useNotificationEvents", () => {
  test("trackEvent sends nothing while /status is loading", () => {
    statusData = undefined;
    useNotificationEvents().trackEvent("slack-connect-invite", "view");
    expect(events).toEqual([]);
  });

  test("notifyUs is a user-typed submission and stays ungated", () => {
    statusData = status({ enabled: false });
    useNotificationEvents().notifyUs("slack-connect-invite", "please invite me", "me@acme.com");

    expect(submitted).toHaveLength(1);
    expect(submitted[0]?.email).toBe("me@acme.com");
    expect(submitted[0]?.message).toContain("[notification] key=slack-connect-invite");
    expect(events).toEqual([]);
  });
});
