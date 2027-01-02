import { expect, test } from "bun:test";
import {
  discoverProviderModel,
  metadataUrl,
  parseDiscoveryConfig,
} from "../utils/provider-model-discovery";

function createModelDiscovery({ fetchImpl = fetch }: { fetchImpl?: typeof fetch } = {}) {
  return (route: Parameters<typeof discoverProviderModel>[0]) =>
    discoverProviderModel(route, fetchImpl);
}

const fixture = {
  data: [
    {
      model_name: "example-large-chat",
      model_info: { max_input_tokens: 922000, max_output_tokens: 128000 },
      litellm_params: { api_key: "never-retain" },
    },
  ],
};
const route = {
  baseURL: "https://gateway.example/gateway/v1",
  key: "synthetic-key",
  modelId: "example-large-chat",
};

test("each session reads current limits and outages never reuse another session's facts", async () => {
  let calls = 0;
  const discover = createModelDiscovery({
    fetchImpl: (async (_, init) => {
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer synthetic-key");
      calls++;
      if (calls === 1) return Response.json(fixture);
      if (calls === 2)
        return Response.json({
          data: [{ model_name: route.modelId, model_info: { max_input_tokens: 32000 } }],
        });
      return new Response(null, { status: 503 });
    }) as typeof fetch,
  });
  expect((await discover(route)).limits?.input).toBe(922000);
  expect((await discover(route)).limits?.input).toBe(32000);
  expect(await discover(route)).toEqual({ diagnostic: "unavailable" });
  expect(calls).toBe(3);
});

test("path contract retains prefix, forbids userinfo/query/unsafe scheme", () => {
  expect(metadataUrl(route.baseURL)).toBe("https://gateway.example/gateway/model/info");
  expect(metadataUrl("https://gateway.example/gateway")).toBe(
    "https://gateway.example/gateway/model/info",
  );
  for (const url of [
    "ftp://gateway.example",
    "https://user:pass@gateway.example",
    "https://gateway.example?a=b",
    "https://gateway.example/#fragment",
  ]) {
    expect(() => metadataUrl(url)).toThrow();
  }
});
test("config is opt-in and strictly bounded", () => {
  expect(parseDiscoveryConfig(undefined)).toEqual({});
  expect(parseDiscoveryConfig("{}")).toEqual({});
  const valid = {
    mode: "litellm",
    baseURL: route.baseURL,
    limits: { [route.modelId]: { context: 922000 } },
  };
  expect(parseDiscoveryConfig(JSON.stringify({ openrouter: valid })).openrouter).toEqual(valid);
  for (const override of [
    { baseURL: "https://user:password@example.org/v1" },
    { limits: { alias: { input: 1.5 } } },
    { limits: { alias: { output: 0 } } },
    { limits: { alias: { context: Number.MAX_SAFE_INTEGER + 1 } } },
    { limits: { alias: { unknown: 1 } } },
    { limits: Object.fromEntries(Array.from({ length: 257 }, (_, i) => [i, {}])) },
  ]) {
    expect(() =>
      parseDiscoveryConfig(JSON.stringify({ openrouter: { ...valid, ...override } })),
    ).toThrow("PROVIDER_MODEL_DISCOVERY");
  }
  for (const config of [
    "[]",
    "null",
    '{"openrouter":{"mode":"auto"}}',
    JSON.stringify({ openrouter: { mode: "litellm", baseURL: route.baseURL, ttlMs: 300000 } }),
  ]) {
    expect(() => parseDiscoveryConfig(config)).toThrow("PROVIDER_MODEL_DISCOVERY");
  }
});
test("malformed, oversized, denied, unsupported and redirect responses never expose raw bodies", async () => {
  for (const response of [
    new Response("secret"),
    Response.json({ data: {} }),
    new Response("secret", { status: 403 }),
    new Response("secret", { status: 404 }),
    new Response("secret", { status: 405 }),
    new Response("secret", { status: 429 }),
    new Response("secret", { status: 302 }),
    new Response("x".repeat(1048577)),
  ]) {
    const discover = createModelDiscovery({ fetchImpl: (async () => response) as typeof fetch });
    const result = await discover(route);
    expect(result.limits).toBeUndefined();
    expect(JSON.stringify(result)).not.toContain("secret");
  }
});
test("timeout covers headers and body even for an uncooperative injected fetch", async () => {
  const discover = createModelDiscovery({
    fetchImpl: (() => new Promise(() => {})) as typeof fetch,
  });
  expect(await discover({ ...route, timeoutMs: 10 })).toMatchObject({ diagnostic: "unavailable" });
});

test("a stalled body times out without session facts", async () => {
  const discover = createModelDiscovery({
    fetchImpl: (async () => new Response(new ReadableStream())) as typeof fetch,
  });
  expect(await discover({ ...route, timeoutMs: 10 })).toEqual({ diagnostic: "unavailable" });
});

test("concurrent calls isolate selected keys and never retain raw metadata", async () => {
  const discover = createModelDiscovery({
    fetchImpl: (async (_, init) =>
      new Headers(init?.headers).get("authorization") === "Bearer synthetic-key"
        ? Response.json(fixture)
        : new Response(null, { status: 403 })) as typeof fetch,
  });
  const [ok, denied] = await Promise.all([discover(route), discover({ ...route, key: "other" })]);
  expect(ok.limits).toEqual({ input: 922000, output: 128000 });
  expect(JSON.stringify(ok)).not.toContain("never-retain");
  expect(denied).toEqual({ diagnostic: "access-denied" });
  expect(await discover({ ...route, key: "a,b" })).toEqual({ diagnostic: "invalid-route" });
});

test("real cross-origin redirects never forward the bearer", async () => {
  let received = 0;
  const target = Bun.serve({
    port: 0,
    fetch: () => {
      received++;
      return Response.json(fixture);
    },
  });
  const source = Bun.serve({
    port: 0,
    fetch: () => Response.redirect(`http://127.0.0.1:${target.port}/model/info`),
  });
  try {
    expect(
      (await createModelDiscovery()({ ...route, baseURL: `http://127.0.0.1:${source.port}/v1` }))
        .limits,
    ).toBeUndefined();
    expect(received).toBe(0);
  } finally {
    source.stop(true);
    target.stop(true);
  }
});

test("interrupted streams are transient; completed malformed bodies are invalid", async () => {
  let response = new Response(
    new ReadableStream({
      start(c) {
        c.error(new Error("secret"));
      },
    }),
  );
  const discover = createModelDiscovery({ fetchImpl: (async () => response) as typeof fetch });
  expect(await discover(route)).toEqual({ diagnostic: "unavailable" });
  response = new Response('{"data":[');
  expect(await discover(route)).toEqual({ diagnostic: "invalid-metadata" });
});
