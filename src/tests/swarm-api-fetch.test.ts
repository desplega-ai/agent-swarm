import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import {
  API_HEADERS_ENV,
  ApiHeadersError,
  ApiProxyRedirectError,
  readApiHeaders,
  swarmApiFetch,
  withApiHeaders,
} from "../utils/swarm-api-fetch";

const API = "https://swarm.example.com";
const SECRET = "s3cr3t-proxy-token-Zq9";
const VALID = JSON.stringify({ "x-idp-token": SECRET });

function headerOf(init: RequestInit, name: string): string | null {
  return new Headers(init.headers).get(name);
}

/** Run `fn`, expect an ApiHeadersError, and return its message. */
function errorOf(fn: () => unknown): string {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(ApiHeadersError);
    return (error as Error).message;
  }
  throw new Error("expected an ApiHeadersError");
}

/** The message names the variable and the shape, and holds no part of the value. */
function expectSafeMessage(message: string, raw: string, ...fragments: string[]) {
  expect(message).toContain(API_HEADERS_ENV);
  expect(message).toContain("must be a JSON object of header name to string value");
  expect(message).not.toContain(raw);
  for (const fragment of [SECRET, ...fragments]) expect(message).not.toContain(fragment);
}

describe("readApiHeaders", () => {
  test("returns no headers when the variable is not set", () => {
    expect(readApiHeaders({})).toEqual([]);
  });

  test("returns no headers when the variable is blank", () => {
    expect(readApiHeaders({ [API_HEADERS_ENV]: "  \n\t " })).toEqual([]);
  });

  test("returns every entry of a valid map", () => {
    const raw = JSON.stringify({
      "x-forwarded-access-token": SECRET,
      "Proxy-Authorization": "Bearer t",
    });
    expect(readApiHeaders({ [API_HEADERS_ENV]: ` ${raw} ` })).toEqual([
      ["x-forwarded-access-token", SECRET],
      ["Proxy-Authorization", "Bearer t"],
    ]);
  });

  test("rejects invalid JSON without echoing it", () => {
    const raw = `{"x-idp-token":${SECRET}}`;
    const message = errorOf(() => readApiHeaders({ [API_HEADERS_ENV]: raw }));
    expect(message).toContain("the value is not valid JSON");
    expectSafeMessage(message, raw);
  });

  test.each([
    [`["${SECRET}"]`, "the value is an array, not an object"],
    ["null", "the value is null, not an object"],
    [JSON.stringify(SECRET), "the value is a string, not an object"],
    ["4242", "the value is a number, not an object"],
    ["true", "the value is a boolean, not an object"],
  ])("rejects the non-object %s", (raw, reason) => {
    const message = errorOf(() => readApiHeaders({ [API_HEADERS_ENV]: raw }));
    expect(message).toContain(reason);
    // "null" names the JSON type here, so only the literal value is checked for it.
    expectSafeMessage(message, raw === "null" ? SECRET : raw, "4242");
  });

  test.each([
    [{ "x-idp-token": 4242 }, "entry 1 has a number value, not a string"],
    [{ "x-ok": "a", "x-idp-token": null }, "entry 2 has null value, not a string"],
    [{ "x-idp-token": [SECRET] }, "entry 1 has an array value, not a string"],
    [{ "x-idp-token": { token: SECRET } }, "entry 1 has an object value, not a string"],
  ])("rejects a non-string value %#", (map, reason) => {
    const raw = JSON.stringify(map);
    const message = errorOf(() => readApiHeaders({ [API_HEADERS_ENV]: raw }));
    expect(message).toContain(reason);
    expectSafeMessage(message, raw, "4242", "x-idp-token");
  });

  test.each([
    { "x idp token": SECRET },
    { "": SECRET },
    { "x-idp-token:": SECRET },
    { [`${SECRET}\n`]: "v" },
  ])("rejects an invalid header name %#", (map) => {
    const raw = JSON.stringify(map);
    const message = errorOf(() => readApiHeaders({ [API_HEADERS_ENV]: raw }));
    expect(message).toContain("entry 1 has an invalid header name");
    expectSafeMessage(message, raw, "x idp token", "x-idp-token");
  });

  test("rejects a value with a line break", () => {
    const raw = JSON.stringify({ "x-idp-token": `${SECRET}\r\nx-evil: 1` });
    const message = errorOf(() => readApiHeaders({ [API_HEADERS_ENV]: raw }));
    expect(message).toContain("entry 1 has a value with a character an HTTP header does not allow");
    expectSafeMessage(message, raw, "x-evil");
  });

  test.each([
    ["U+0100", "\u0100"],
    ["a control character", "\u0001"],
    ["DEL", "\u007f"],
    ["NUL", "\u0000"],
  ])("rejects a value with %s before any request", (_label, char) => {
    const value = `${SECRET}${char}tail`;
    // Header construction would fail later, after the browser login.
    if (char === "\u0100") expect(() => new Headers({ "x-idp-token": value })).toThrow();
    const raw = JSON.stringify({ "x-ok": "a", "x-idp-token": value });
    const message = errorOf(() => readApiHeaders({ [API_HEADERS_ENV]: raw }));
    expect(message).toContain("entry 2 has a value with a character an HTTP header does not allow");
    expectSafeMessage(message, raw, value, "tail");
  });

  test("accepts a tab and Latin-1 text, which a header can carry", () => {
    const value = `${SECRET}\t\u00e9`;
    const raw = JSON.stringify({ "x-idp-token": value });
    expect(readApiHeaders({ [API_HEADERS_ENV]: raw })).toEqual([["x-idp-token", value]]);
    expect(() => new Headers({ "x-idp-token": value })).not.toThrow();
  });

  test.each([
    "authorization",
    "Authorization",
    "AUTHORIZATION",
    "content-type",
    "Content-Type",
    "x-swarm-user-id",
    "Cookie",
    "host",
    "content-length",
  ])("rejects an override of the CLI-set header %s", (name) => {
    const raw = JSON.stringify({ "x-ok": "a", [name]: `Bearer ${SECRET}` });
    const message = errorOf(() => readApiHeaders({ [API_HEADERS_ENV]: raw }));
    expect(message).toContain("entry 2 replaces a header the CLI sets itself");
    expectSafeMessage(message, raw);
  });

  test("rejects the same header name twice in different case", () => {
    const raw = `{"x-idp-token":"${SECRET}","X-Idp-Token":"${SECRET}"}`;
    const message = errorOf(() => readApiHeaders({ [API_HEADERS_ENV]: raw }));
    expect(message).toContain("entry 2 repeats a header name of an earlier entry");
    expectSafeMessage(message, raw, "x-idp-token");
  });
});

describe("withApiHeaders", () => {
  test("adds the headers and manual redirect on an API-URL request", () => {
    const init = withApiHeaders(
      API,
      `${API}/api/config`,
      { headers: { Authorization: "Bearer k" } },
      { [API_HEADERS_ENV]: VALID },
    );
    expect(headerOf(init, "x-idp-token")).toBe(SECRET);
    expect(headerOf(init, "Authorization")).toBe("Bearer k");
    expect(init.redirect).toBe("manual");
  });

  test("returns the init unchanged when the variable is not set or blank", () => {
    const original = { headers: { Authorization: "Bearer k" } };
    expect(withApiHeaders(API, `${API}/api/config`, original, {})).toBe(original);
    expect(withApiHeaders(API, `${API}/api/config`, original, { [API_HEADERS_ENV]: " " })).toBe(
      original,
    );
  });

  test("sends no extra header to a different host, scheme or port", () => {
    const env = { [API_HEADERS_ENV]: VALID };
    for (const url of [
      "https://other.example.com/api/config",
      "http://swarm.example.com/api/config",
      "https://swarm.example.com:8443/api/config",
      "not a url",
    ]) {
      const original = { headers: { Authorization: "Bearer k" } };
      const init = withApiHeaders(API, url, original, env);
      expect(init).toBe(original);
      expect(headerOf(init, "x-idp-token")).toBeNull();
    }
  });

  test("matches the origin when the API URL has a trailing slash", () => {
    const init = withApiHeaders(
      `${API}/`,
      `${API}/api/keys/available`,
      {},
      {
        [API_HEADERS_ENV]: VALID,
      },
    );
    expect(headerOf(init, "x-idp-token")).toBe(SECRET);
  });

  test("an invalid variable fails even for a request to another origin", () => {
    const message = errorOf(() =>
      withApiHeaders(API, "https://other.example.com/", {}, { [API_HEADERS_ENV]: "[]" }),
    );
    expect(message).toContain("the value is an array");
  });

  test("rejects a header that this request already sets, case-insensitively", () => {
    const raw = JSON.stringify({ "X-Request-Tag": SECRET });
    const message = errorOf(() =>
      withApiHeaders(
        API,
        `${API}/api/config`,
        { headers: { "x-request-tag": "cli" } },
        { [API_HEADERS_ENV]: raw },
      ),
    );
    expect(message).toContain("entry 1 replaces a header that this request already sets");
    expectSafeMessage(message, raw, "X-Request-Tag");
  });
});

describe("swarmApiFetch against a local server", () => {
  const seen: { path: string; token: string | null; auth: string | null }[] = [];
  let api: ReturnType<typeof Bun.serve>;
  let other: ReturnType<typeof Bun.serve>;

  beforeAll(() => {
    other = Bun.serve({
      port: 0,
      fetch(req) {
        seen.push({
          path: `other${new URL(req.url).pathname}`,
          token: req.headers.get("x-idp-token"),
          auth: req.headers.get("authorization"),
        });
        return Response.json({ ok: true });
      },
    });
    api = Bun.serve({
      port: 0,
      fetch(req) {
        const path = new URL(req.url).pathname;
        seen.push({
          path,
          token: req.headers.get("x-idp-token"),
          auth: req.headers.get("authorization"),
        });
        if (path === "/redirect") {
          return new Response(null, {
            status: 302,
            headers: { Location: `http://127.0.0.1:${other.port}/landing` },
          });
        }
        if (path === "/reflect") {
          const token = req.headers.get("x-idp-token") ?? "";
          // A proxy can echo the header in the body, the reason phrase and a response header.
          return new Response(`proxy rejected X-IDP-TOKEN: ${token.toUpperCase()}`, {
            status: 403,
            statusText: `Forbidden ${token}`,
            headers: { "x-proxy-echo": token, "www-authenticate": `Bearer error="${token}"` },
          });
        }
        return Response.json({ ok: true });
      },
    });
  });

  afterEach(() => {
    seen.length = 0;
  });

  afterAll(() => {
    api.stop(true);
    other.stop(true);
  });

  test("the API server receives the extra header next to the CLI's own headers", async () => {
    const apiUrl = `http://127.0.0.1:${api.port}`;
    const res = await swarmApiFetch(
      apiUrl,
      `${apiUrl}/api/config`,
      { headers: { Authorization: "Bearer k" } },
      { [API_HEADERS_ENV]: VALID },
    );
    expect(res.status).toBe(200);
    expect(seen).toEqual([{ path: "/api/config", token: SECRET, auth: "Bearer k" }]);
  });

  test("the API server receives no extra header when the variable is not set", async () => {
    const apiUrl = `http://127.0.0.1:${api.port}`;
    await swarmApiFetch(apiUrl, `${apiUrl}/api/config`, {}, {});
    expect(seen).toEqual([{ path: "/api/config", token: null, auth: null }]);
  });

  test("a request to another origin carries no extra header", async () => {
    const apiUrl = `http://127.0.0.1:${api.port}`;
    await swarmApiFetch(
      apiUrl,
      `http://127.0.0.1:${other.port}/x`,
      {},
      {
        [API_HEADERS_ENV]: VALID,
      },
    );
    expect(seen).toEqual([{ path: "other/x", token: null, auth: null }]);
  });

  test("a redirect is not followed and fails as a proxy rejection", async () => {
    const apiUrl = `http://127.0.0.1:${api.port}`;
    const error = await swarmApiFetch(
      apiUrl,
      `${apiUrl}/redirect`,
      { headers: { Authorization: "Bearer k" } },
      { [API_HEADERS_ENV]: VALID },
    ).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ApiProxyRedirectError);
    expect((error as Error).message).toContain("HTTP 302");
    expect((error as Error).message).not.toContain(SECRET);
    // The headers never reach the other host.
    expect(seen).toEqual([{ path: "/redirect", token: SECRET, auth: "Bearer k" }]);
  });

  test("an error answer keeps only the status: no body, reason phrase or header", async () => {
    const apiUrl = `http://127.0.0.1:${api.port}`;
    const res = await swarmApiFetch(apiUrl, `${apiUrl}/reflect`, {}, { [API_HEADERS_ENV]: VALID });
    expect(res.status).toBe(403);
    expect(res.statusText).toBe("");
    expect([...res.headers.keys()]).toEqual(["content-type"]);
    const text = await res.text();
    expect(text).toBe(`response body hidden because ${API_HEADERS_ENV} is set`);
    for (const form of [SECRET, SECRET.toLowerCase(), SECRET.toUpperCase()]) {
      expect(text).not.toContain(form);
    }
  });

  test("without the variable an error answer is passed on unchanged", async () => {
    const apiUrl = `http://127.0.0.1:${api.port}`;
    const res = await swarmApiFetch(apiUrl, `${apiUrl}/reflect`, {}, {});
    expect(res.status).toBe(403);
    expect(await res.text()).toBe("proxy rejected X-IDP-TOKEN: ");
    expect(res.headers.get("x-proxy-echo")).toBe("");
  });

  test("a success body is not changed", async () => {
    const apiUrl = `http://127.0.0.1:${api.port}`;
    const res = await swarmApiFetch(
      apiUrl,
      `${apiUrl}/api/config`,
      {},
      { [API_HEADERS_ENV]: VALID },
    );
    expect(await res.json()).toEqual({ ok: true });
  });

  test("an invalid variable fails before any request is sent", async () => {
    const apiUrl = `http://127.0.0.1:${api.port}`;
    await expect(
      swarmApiFetch(apiUrl, `${apiUrl}/api/config`, {}, { [API_HEADERS_ENV]: "{" }),
    ).rejects.toBeInstanceOf(ApiHeadersError);
    expect(seen).toEqual([]);
  });
});
