import { beforeEach, describe, expect, mock, test } from "bun:test";

// Dummy connection: an API URL with no explicit port or path.
let apiUrl = "https://api.example.test";
const API_KEY = "dummy-bearer";
// Keep every export: the API client imports more than `getConfig`.
const realConfig = { ...require("../config") };
mock.module("@/lib/config", () => ({
  ...realConfig,
  getConfig: () => ({ apiUrl, apiKey: API_KEY }),
}));

const { createSwarmActionHandlers } = await import("./swarm-actions");

type Recorded = { url: string; auth: string | undefined };
let recorded: Recorded[];

const recordingFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const headers = (init?.headers ?? {}) as Record<string, string>;
  recorded.push({ url: String(input), auth: headers.Authorization });
  return new Response("{}", { status: 200 });
}) as typeof fetch;

async function call(endpoint: string): Promise<void> {
  const handlers = createSwarmActionHandlers({
    fetchImpl: recordingFetch,
    onResponse: () => {},
    onError: () => {},
  });
  try {
    await handlers["swarm.call"]({ method: "GET", endpoint });
  } catch {
    // A rejected call may halt the chain by throwing; only the fetch record matters here.
  }
}

beforeEach(() => {
  recorded = [];
  apiUrl = "https://api.example.test";
});

describe("swarm.call stays on the API origin", () => {
  test("control: a leading-slash endpoint goes to the API origin with the bearer", async () => {
    await call("/api/tasks");
    expect(recorded).toEqual([
      { url: "https://api.example.test/api/tasks", auth: `Bearer ${API_KEY}` },
    ]);
  });

  test("an endpoint without a leading slash never sends the bearer to another origin", async () => {
    await call(".other.example/api/tasks");
    for (const r of recorded) {
      expect(new URL(r.url).origin).toBe(new URL(apiUrl).origin);
    }
    expect(recorded).toEqual([]);
  });

  test("an absolute or protocol-relative endpoint is rejected without a fetch", async () => {
    await call("//other.example/api/tasks");
    await call("https://other.example/api/tasks");
    expect(recorded).toEqual([]);
  });
});
