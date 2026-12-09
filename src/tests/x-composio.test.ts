import { describe, expect, mock, test } from "bun:test";

import { parseComposioArgs, runComposioCommand } from "../commands/x";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("parseComposioArgs", () => {
  test("rejects absolute endpoint URLs so API keys are not routed elsewhere", () => {
    expect(() => parseComposioArgs(["GET", "https://evil.example/tools"], {})).toThrow(
      "endpoint must be a Composio API path",
    );
  });
});

describe("runComposioCommand", () => {
  test("routes request to Composio with x-api-key auth and pretty JSON output", async () => {
    const out: string[] = [];
    const fetchMock = mock(async (url: string | URL | Request, init?: RequestInit) => {
      expect(String(url)).toBe("https://backend.composio.dev/api/v3.1/tools?limit=10");
      expect(init?.method).toBe("GET");
      expect((init?.headers as Record<string, string>)["x-api-key"]).toBe("example-ck_test_secret");
      return jsonResponse({ ok: true, token: "example-ck_test_secret" });
    });

    await runComposioCommand(["GET", "/tools", "--query", "limit=10"], {
      env: { COMPOSIO_API_KEY: "example-ck_test_secret" },
      fetch: fetchMock,
      log: (message) => out.push(message),
      error: (message) => out.push(message),
      exit: () => {
        throw new Error("should not exit");
      },
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(out.join("\n")).toContain('"ok": true');
    expect(out.join("\n")).toContain("[REDACTED:COMPOSIO_API_KEY]");
    expect(out.join("\n")).not.toContain("example-ck_test_secret");
  });

  test("uses org key header when --org is passed", async () => {
    const fetchMock = mock(async (_url: string | URL | Request, init?: RequestInit) => {
      expect((init?.headers as Record<string, string>)["x-org-api-key"]).toBe(
        "example-org_secret_value",
      );
      expect((init?.headers as Record<string, string>)["x-api-key"]).toBeUndefined();
      return jsonResponse({ ok: true });
    });

    await runComposioCommand(["GET", "/org/projects", "--org"], {
      env: { COMPOSIO_ORG_API_KEY: "example-org_secret_value" },
      fetch: fetchMock,
      log: () => {},
      error: () => {},
      exit: () => {
        throw new Error("should not exit");
      },
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
