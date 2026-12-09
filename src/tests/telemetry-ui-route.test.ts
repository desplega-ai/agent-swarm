import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { Readable } from "node:stream";
import "../http/all-routes";
import { isPublicRoute } from "../http/route-def";
import { handleTelemetryUi } from "../http/telemetry-ui";
import { getPathSegments, parseQueryParams } from "../http/utils";
import { _resetTelemetryStateForTests, initTelemetry } from "../telemetry";
import { validateUiEvent } from "../telemetry-ui-events";
import type { HttpRequestAuth } from "../utils/request-auth-context";
import { setRequestAuth } from "../utils/request-auth-context";

const URL_PATH = "/api/telemetry/ui-event";
const OPERATOR: HttpRequestAuth = { kind: "operator", fingerprint: "op:test" };

function jsonReq(body: unknown) {
  const raw = JSON.stringify(body);
  const req = Readable.from([Buffer.from(raw)]) as Readable & {
    method: string;
    url: string;
    headers: Record<string, string>;
  };
  req.method = "POST";
  req.url = URL_PATH;
  req.headers = { "content-type": "application/json" };
  return req;
}

async function post(body: unknown, auth: HttpRequestAuth = OPERATOR) {
  const req = jsonReq(body);
  setRequestAuth(req as never, auth);
  let statusCode = 200;
  const chunks: string[] = [];
  const res = {
    setHeader: () => {},
    writeHead: (code: number) => {
      statusCode = code;
    },
    end: (chunk?: string) => {
      if (chunk) chunks.push(chunk);
    },
  };
  const handled = await handleTelemetryUi(
    req as never,
    res as never,
    getPathSegments(req.url),
    parseQueryParams(req.url),
    undefined,
  );
  return { handled, statusCode, body: chunks.join("") };
}

type Sent = { event: string; source: string; properties: Record<string, unknown> };

async function flush(): Promise<void> {
  for (let i = 0; i < 8; i++) await new Promise((resolve) => setTimeout(resolve, 0));
}

describe("POST /api/telemetry/ui-event", () => {
  const originalFetch = globalThis.fetch;
  const originalFlag = process.env.ANONYMIZED_TELEMETRY;
  let sent: Sent[];

  beforeAll(() => {
    globalThis.fetch = (async (_url: string, init?: { body?: string }) => {
      sent.push(JSON.parse(init?.body ?? "{}"));
      return new Response(null, { status: 202 });
    }) as unknown as typeof fetch;
  });

  afterAll(() => {
    globalThis.fetch = originalFetch;
    if (originalFlag === undefined) delete process.env.ANONYMIZED_TELEMETRY;
    else process.env.ANONYMIZED_TELEMETRY = originalFlag;
    _resetTelemetryStateForTests();
  });

  beforeEach(async () => {
    sent = [];
    process.env.ANONYMIZED_TELEMETRY = "true";
    _resetTelemetryStateForTests();
    await initTelemetry(
      "api-server",
      async (key) => {
        if (key === "telemetry_installation_id") return "install_0123456789abcdef";
        if (key === "telemetry_org_id") return "org_0123456789abcdef";
        return undefined;
      },
      async () => {},
    );
  });

  afterEach(() => {
    process.env.ANONYMIZED_TELEMETRY = "true";
  });

  test("an allowlisted event is sent with the ui emitter", async () => {
    const result = await post({
      event: "popup.shown",
      properties: { popup: "org_name", trigger: "missing_org_name" },
    });
    await flush();
    expect(result.statusCode).toBe(204);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.event).toBe("popup.shown");
    expect(sent[0]?.source).toBe("ui");
    expect(sent[0]?.properties).toMatchObject({ popup: "org_name", trigger: "missing_org_name" });
  });

  test("lead.captured with an invented submission_id gets 400 and sends nothing", async () => {
    // The API never sees the Slack Connect submission, so it cannot vouch for a lead.
    const result = await post({
      event: "lead.captured",
      properties: { channel: "slack_connect", consent: true, submission_id: "invented" },
    });
    await flush();
    expect(result.statusCode).toBe(400);
    expect(result.body).toContain("unknown event");
    expect(sent).toHaveLength(0);
  });

  test.each([
    { event: "identity.lookup", properties: { matched: true } },
    ...["identity_modal", "setup"].map((surface) => ({
      event: "identity.user_created",
      properties: { surface, email_kind: "work", has_function: true, has_company: true },
    })),
    {
      event: "fleet_benchmark.unlocked",
      properties: { fields: ["website", "team_size", "use_case"] },
    },
    ...["compose", "docker", "kubernetes"].map((target) => ({
      event: "setup.worker_command_copied",
      properties: { target, harness: "codex" },
    })),
    ...[
      "prompt",
      "setup",
      "settings",
      "org_name_popup",
      "feedback",
      "fleet_benchmark",
      "telemetry_banner",
      "identity_modal",
    ].map((surface) => ({
      event: "org.profile_updated",
      properties: {
        fields: ["name", "website", "team_size", "use_case", "acquisition_source"],
        surface,
      },
    })),
    {
      event: "popup.submitted",
      properties: {
        popup: "feedback",
        has_message: false,
        has_contact: false,
        answered: 3,
        perks: ["used_by", "slack_connect"],
      },
    },
    ...["notification.viewed", "notification.dismissed", "notification.submitted"].flatMap(
      (event) =>
        ["task_failed", "first_workflow", "default"].map((moment) => ({
          event,
          properties: {
            key: "slack_connect_invite",
            moment,
            ...(event === "notification.submitted" ? { user_function: "engineer" } : {}),
          },
        })),
    ),
  ])("accepts the company-profile catalog event $event with $properties", async ({
    event,
    properties,
  }) => {
    const result = await post({ event, properties });
    await flush();
    expect(result.statusCode).toBe(204);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ event, source: "ui", properties });
  });

  test("telemetry off answers 204 and sends nothing", async () => {
    process.env.ANONYMIZED_TELEMETRY = "false";
    const result = await post({
      event: "popup.shown",
      properties: { popup: "feedback", trigger: "quarterly" },
    });
    await flush();
    expect(result.statusCode).toBe(204);
    expect(sent).toHaveLength(0);
  });

  test("a guest page session gets 403", async () => {
    const result = await post(
      { event: "popup.shown", properties: { popup: "feedback", trigger: "quarterly" } },
      { kind: "guest" },
    );
    expect(result.statusCode).toBe(403);
  });

  test("the route requires the API key (not public), so no auth is a 401", () => {
    expect(isPublicRoute("POST", ["api", "telemetry", "ui-event"])).toBe(false);
  });
});

describe("validateUiEvent", () => {
  test("rejects missing required, unknown keys, wrong types and values below minimum", () => {
    expect(validateUiEvent("popup.shown", { popup: "feedback" })).toEqual([
      'missing required property "trigger"',
    ]);
    expect(validateUiEvent("notification.viewed", { key: "x", is_cloud: true })).toEqual([
      'unknown property "is_cloud"',
    ]);
    expect(
      validateUiEvent("popup.submitted", {
        popup: "feedback",
        score: -1,
        has_message: "yes",
        has_contact: false,
      }),
    ).toEqual(['"score" must be at least 0', '"has_message" must be a boolean']);
    expect(validateUiEvent("notification.viewed", { key: "k".repeat(201) })).toEqual([
      '"key" must be at most 200 characters',
    ]);
    expect(validateUiEvent("org.profile_updated", { fields: ["name"], surface: "prompt" })).toEqual(
      [],
    );
  });
});
