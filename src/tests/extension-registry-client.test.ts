import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
  getRegistryExtension,
  getRegistryExtensionVersion,
  listRegistryExtensions,
} from "../extensions/registry-client";

/**
 * The limits of a registry request that no black-box run can reach in reasonable time or at all:
 * the 10 s timeout, the 5 MB limit of a streamed answer, the limit of JSON values, and the SSRF guard outside dev and test.
 * The routes are in scripts/e2e/scenarios/extension-registry.ts.
 */

const KEYS = ["EXTENSION_REGISTRY_URL", "NODE_ENV", "ALLOW_PRIVATE_NETWORK_URLS"] as const;
const env = process.env as Record<string, string | undefined>;
let saved: Record<string, string | undefined>;
let server: ReturnType<typeof Bun.serve>;
let requests = 0;
let respond: () => Response | Promise<Response>;

beforeEach(() => {
  saved = Object.fromEntries(KEYS.map((key) => [key, env[key]]));
  requests = 0;
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      requests += 1;
      return respond();
    },
  });
  env.EXTENSION_REGISTRY_URL = `http://127.0.0.1:${server.port}`;
});

afterEach(async () => {
  await server.stop(true);
  for (const key of KEYS) {
    if (saved[key] === undefined) delete env[key];
    else env[key] = saved[key];
  }
});

describe("extension registry client", () => {
  test("a registry that does not answer ends at the timeout", async () => {
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    const spy = spyOn(AbortSignal, "timeout").mockImplementation(() => timeout(50));
    respond = () => new Promise<Response>(() => {});
    try {
      await expect(listRegistryExtensions({})).rejects.toMatchObject({
        code: "registry_unavailable",
        message: "The extension registry is unavailable: it did not answer in 10 seconds.",
      });
      expect(spy).toHaveBeenCalledWith(10_000);
    } finally {
      spy.mockRestore();
    }
  });

  test("a streamed answer over 5 MB is cut off", async () => {
    let sent = 0;
    const chunk = new Uint8Array(1024 * 1024).fill(0x20);
    respond = () =>
      new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            sent += 1;
            if (sent > 64) controller.close();
            else controller.enqueue(chunk);
          },
        }),
      );
    await expect(getRegistryExtension("probe")).rejects.toMatchObject({
      code: "registry_unavailable",
      message: "The extension registry is unavailable: its answer is larger than 5 MB.",
    });
    expect(sent).toBeLessThan(64);
  });

  test("an answer with too many values is refused before the schema check", async () => {
    // 1.7 million invalid items in 5 MB. The schema check alone took 25 s and 6 GB for them.
    const items = Array(1_700_000).fill("{}").join(",");
    const body = Bun.gzipSync(`{"extensions":[${items}]}`);
    respond = () => new Response(body, { headers: { "Content-Encoding": "gzip" } });
    const memoryBefore = process.memoryUsage().rss;
    const start = performance.now();
    for (const read of [
      () => listRegistryExtensions({}),
      () => getRegistryExtension("probe"),
      () => getRegistryExtensionVersion("probe", "1.0.0"),
    ]) {
      await expect(read()).rejects.toMatchObject({
        code: "registry_unavailable",
        message: "The extension registry is unavailable: its answer holds too many values.",
      });
    }
    expect(performance.now() - start).toBeLessThan(5_000);
    expect(process.memoryUsage().rss - memoryBefore).toBeLessThan(1024 ** 3);
  });

  test("outside dev and test, a private registry address is refused before any request", async () => {
    delete env.NODE_ENV;
    delete env.ALLOW_PRIVATE_NETWORK_URLS;
    env.EXTENSION_REGISTRY_URL = `https://127.0.0.1:${server.port}`;
    respond = () => Response.json({ extensions: [] });
    await expect(listRegistryExtensions({})).rejects.toMatchObject({
      code: "registry_unavailable",
      message: expect.stringContaining("Refusing private IPv4 host"),
    });
    expect(requests).toBe(0);
  });
});
