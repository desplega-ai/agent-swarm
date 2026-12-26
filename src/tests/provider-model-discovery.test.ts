import { expect, test } from "bun:test";
import {
  createModelDiscovery,
  metadataUrl,
  parseDiscoveryConfig,
} from "../utils/provider-model-discovery";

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
  provider: "openrouter",
  baseURL: "https://gateway.example/gateway/v1",
  key: "synthetic-key",
  modelId: "example-large-chat",
};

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
  for (const config of [
    "[]",
    "null",
    '{"openrouter":{"mode":"auto"}}',
    JSON.stringify({ openrouter: { mode: "litellm", baseURL: route.baseURL, ttlMs: 0 } }),
  ]) {
    expect(() => parseDiscoveryConfig(config)).toThrow("PROVIDER_MODEL_DISCOVERY");
  }
});
test("selected key isolation, rotation, URL identity, TTL, single-flight, sanitized facts only", async () => {
  let now = 0;
  let calls = 0;
  const discover = createModelDiscovery({
    now: () => now,
    fetchImpl: (async (_url, init) => {
      calls++;
      expect(new Headers(init?.headers).get("authorization")).toMatch(/^Bearer synthetic/);
      expect(init?.redirect).toBe("error");
      return Response.json(fixture);
    }) as typeof fetch,
  });
  const [first, second] = await Promise.all([discover(route), discover(route)]);
  expect(calls).toBe(1);
  expect(first).toEqual(second);
  expect(first?.limits).toEqual({ input: 922000, output: 128000 });
  expect(JSON.stringify(first)).not.toContain("never-retain");
  await discover({ ...route, key: "synthetic-rotated" });
  await discover({ ...route, baseURL: "https://gateway.example/other/v1" });
  expect(calls).toBe(3);
  now = 300001;
  await discover(route);
  expect(calls).toBe(4);
  expect(await discover({ ...route, key: "a,b" })).toMatchObject({ diagnostic: "invalid-route" });
  expect(calls).toBe(4);
});
test("shortening TTL refreshes successful facts without bypassing failure backoff", async () => {
  let now = 0;
  let calls = 0;
  const discover = createModelDiscovery({
    now: () => now,
    fetchImpl: (async () =>
      ++calls === 1 ? Response.json(fixture) : new Response(null, { status: 503 })) as typeof fetch,
  });
  await discover({ ...route, ttlMs: 3600000 });
  now = 60000;
  expect((await discover({ ...route, ttlMs: 1000 })).stale).toBe(true);
  now += 2000;
  expect((await discover({ ...route, ttlMs: 1000 })).stale).toBe(true);
  expect(calls).toBe(2);
});

test("bounded stale on transient failures, negative backoff, stale expiry and denial invalidation", async () => {
  let now = 0;
  let status = 200;
  let calls = 0;
  const discover = createModelDiscovery({
    now: () => now,
    fetchImpl: (async () => {
      calls++;
      return status === 200
        ? Response.json(fixture)
        : new Response("secret-error-body", { status });
    }) as typeof fetch,
  });
  await discover(route);
  now = 300001;
  status = 503;
  expect(await discover(route)).toMatchObject({
    stale: true,
    limits: { input: 922000 },
    diagnostic: "unavailable",
  });
  await discover(route);
  expect(calls).toBe(2);
  now += 30001;
  status = 401;
  expect(await discover(route)).toMatchObject({ diagnostic: "access-denied" });
  now += 30001;
  status = 503;
  expect((await discover(route)).limits).toBeUndefined();
  now += 30001;
  status = 200;
  await discover(route);
  now += 86400001;
  status = 503;
  expect((await discover(route)).limits).toBeUndefined();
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

test("body timeout keeps stale facts; changed credential scope and provider cannot share them", async () => {
  let now = 0;
  let stalled = false;
  let calls = 0;
  const discover = createModelDiscovery({
    now: () => now,
    fetchImpl: (async () => {
      calls++;
      return stalled ? new Response(new ReadableStream({ start() {} })) : Response.json(fixture);
    }) as typeof fetch,
  });
  await discover(route);
  now = 300001;
  stalled = true;
  expect(await discover({ ...route, timeoutMs: 10 })).toMatchObject({
    stale: true,
    diagnostic: "unavailable",
  });
  stalled = false;
  await discover({ ...route, scope: "another-agent" });
  await discover({ ...route, provider: "helmcode" });
  expect(calls).toBe(4);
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

test("cache and concurrent requests have a fixed process-local bound", async () => {
  let calls = 0;
  const discover = createModelDiscovery({
    fetchImpl: (async () => {
      calls++;
      return Response.json(fixture);
    }) as typeof fetch,
  });
  for (let i = 0; i < 129; i++) await discover({ ...route, key: `synthetic-${i}` });
  await discover({ ...route, key: "synthetic-0" });
  expect(calls).toBe(130);
});

test("credential denial invalidates every cached alias and execution scope, but not other credentials or routes", async () => {
  let now = 0;
  let denied = false;
  let calls = 0;
  const discover = createModelDiscovery({
    now: () => now,
    fetchImpl: (async () => {
      calls++;
      return denied
        ? new Response(null, { status: 403 })
        : Response.json({
            data: [...fixture.data, { ...fixture.data[0], model_name: "example-other-chat" }],
          });
    }) as typeof fetch,
  });
  const other = { ...route, modelId: "example-other-chat", scope: "another-agent" };
  await discover({ ...route, ttlMs: 1 });
  await discover(other);
  await discover({ ...other, key: "synthetic-other-key" });
  await discover({ ...other, baseURL: "https://gateway.example/other/v1" });
  await discover({ ...other, provider: "helmcode" });
  now = 2;
  denied = true;
  expect(await discover(route)).toEqual({ diagnostic: "access-denied" });
  expect(await discover(other)).toEqual({ diagnostic: "access-denied" });
  expect(calls).toBe(6);
  expect((await discover({ ...other, key: "synthetic-other-key" })).limits).toBeDefined();
  expect(
    (await discover({ ...other, baseURL: "https://gateway.example/other/v1" })).limits,
  ).toBeDefined();
  expect((await discover({ ...other, provider: "helmcode" })).limits).toBeDefined();
  now += 30001;
  expect((await discover(other)).limits).toBeUndefined();
});

test("a pre-denial in-flight success cannot return limits or repopulate the credential route", async () => {
  let now = 0;
  let release!: (response: Response) => void;
  let calls = 0;
  const discover = createModelDiscovery({
    now: () => now,
    fetchImpl: (() => {
      calls++;
      if (calls === 1)
        return new Promise<Response>((resolve) => {
          release = resolve;
        });
      return Promise.resolve(new Response(null, { status: calls === 2 ? 401 : 503 }));
    }) as typeof fetch,
  });
  const pending = discover(route);
  const joined = discover(route);
  const other = { ...route, modelId: "example-other-chat" };
  expect(await discover(other)).toEqual({ diagnostic: "access-denied" });
  release(Response.json(fixture));
  expect(await pending).toEqual({ diagnostic: "access-denied" });
  expect(await joined).toEqual({ diagnostic: "access-denied" });
  now = 30001;
  expect((await discover(route)).limits).toBeUndefined();
  expect(calls).toBe(3);
});

test("revoked in-flight limits stay revoked after denial backoff expires and its route entry is evicted", async () => {
  let now = 0;
  let release!: (response: Response) => void;
  let calls = 0;
  const discover = createModelDiscovery({
    now: () => now,
    fetchImpl: (() => {
      calls++;
      return calls === 1
        ? new Promise<Response>((resolve) => {
            release = resolve;
          })
        : Promise.resolve(new Response(null, { status: 403 }));
    }) as typeof fetch,
  });
  const pending = discover(route);
  const joined = discover(route);
  await discover({ ...route, modelId: "example-other-chat" });
  now = 30001;
  for (let i = 0; i < 129; i++) await discover({ ...route, key: `synthetic-denied-${i}` });
  release(Response.json(fixture));
  expect(await pending).toEqual({ diagnostic: "access-denied" });
  expect(await joined).toEqual({ diagnostic: "access-denied" });
  expect((await discover(route)).limits).toBeUndefined();
});

test("denial between inner completion and outer continuations also revokes joined callers", async () => {
  const order: string[] = [];
  const resolvers: Array<(response: Response) => void> = [];
  const discover = createModelDiscovery({
    fetchImpl: (() =>
      new Promise<Response>((resolve) => {
        resolvers.push(resolve);
      })) as typeof fetch,
  });
  const record = (label: string) => (result: unknown) => {
    order.push(label);
    return result;
  };
  const pending = discover(route).then(record("first"));
  const joined = discover(route).then(record("joined"));
  const denial = discover({ ...route, modelId: "example-other-chat" });
  resolvers[0]?.(Response.json(fixture));
  // Place the denial after the inner success but before caller continuations.
  // The order assertion below guards this implementation-specific scheduling.
  for (let i = 0; i < 5; i++) await Promise.resolve();
  resolvers[1]?.(
    new Response(
      new ReadableStream({
        cancel() {
          order.push("denial");
        },
      }),
      { status: 403 },
    ),
  );
  expect(await Promise.all([pending, joined, denial])).toEqual(
    Array(3).fill({ diagnostic: "access-denied" }),
  );
  expect(order).toEqual(["denial", "first", "joined"]);
});

test("stream read failures keep bounded stale facts, while complete malformed bodies invalidate them", async () => {
  let now = 0;
  let response = () => Response.json(fixture);
  const discover = createModelDiscovery({
    now: () => now,
    fetchImpl: (async () => response()) as typeof fetch,
  });
  await discover(route);
  now = 300001;
  response = () =>
    new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"data":['));
        },
        pull(controller) {
          controller.error(new Error("synthetic connection reset with secret"));
        },
      }),
    );
  const stale = await discover(route);
  expect(stale).toMatchObject({
    stale: true,
    diagnostic: "unavailable",
    limits: { input: 922000 },
  });
  expect(JSON.stringify(stale)).not.toContain("secret");
  now += 30001;
  response = () => new Response('{"data":[');
  expect(await discover(route)).toEqual({ diagnostic: "invalid-metadata" });
});
