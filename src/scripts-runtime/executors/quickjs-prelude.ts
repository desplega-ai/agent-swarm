import { DURABLE_OBJECT_RESERVED_METHODS } from "../durable-object-base";
import { SWARM_TOOL_ERROR_JS } from "../swarm-tool-error";

/**
 * JavaScript that the quickjs runner evaluates inside the sandbox before the
 * user bundle. It rebuilds the script `ctx` (swarm, api, mcp, db, stdlib, logger)
 * on top of the host functions:
 *
 *  - `__host_call(path, argsJson)`: async host call, resolves to a JSON envelope.
 *  - `__host_sync(op, json)`: sync host call, returns a JSON envelope.
 *    `crypto.random` returns that many random bytes.
 *  - `__host_log(stream, text)`: append to the captured stdout or stderr.
 *  - `__host_sleep(ms)`: resolves after `ms` on the host clock.
 *  - `__host_done(json)`: reports the final outcome of the run.
 *
 * Every value crosses the boundary as JSON. The sandbox has no other way out.
 * `SANDBOX_WEB_SHIMS` (quickjs-web-shims.ts) runs first and adds URL,
 * URLSearchParams, TextEncoder and TextDecoder.
 * `__swarm_shape` (injected before this file) lists the configured api/mcp
 * connections, the `ctx.fs` methods, the `ctx.db` dialect and the SDK namespaces, so `ctx` matches the native executor exactly.
 */
export const SANDBOX_PRELUDE = String.raw`(() => {
"use strict";
const shape = globalThis.__swarm_shape;

const SwarmToolError = ${SWARM_TOOL_ERROR_JS};
const unwrap = (json) => {
  const envelope = JSON.parse(json);
  if (envelope.error !== undefined) {
    const payload = envelope.error;
    if (payload.name === "SwarmToolError") {
      throw new SwarmToolError(payload.message, {
        code: payload.code,
        tool: payload.tool,
        status: payload.status,
        suggestions: payload.suggestions,
      });
    }
    const error = new Error(payload.message);
    if (payload.name) error.name = payload.name;
    throw error;
  }
  return envelope.value;
};
const hostCall = async (path, args) =>
  unwrap(await __host_call(path, JSON.stringify(args === undefined ? null : args)));
const hostSync = (op, value) => unwrap(__host_sync(op, JSON.stringify(value === undefined ? null : value)));

// ── console ──
const format = (value) => {
  if (typeof value === "string") return value;
  if (value instanceof Error) return value.stack ? value.name + ": " + value.message + "\n" + value.stack : String(value);
  try {
    const json = JSON.stringify(value);
    return json === undefined ? String(value) : json;
  } catch {
    return String(value);
  }
};
const logTo = (stream) => (...args) => __host_log(stream, args.map(format).join(" ") + "\n");
const console = {
  log: logTo("stdout"),
  info: logTo("stdout"),
  debug: logTo("stdout"),
  warn: logTo("stderr"),
  error: logTo("stderr"),
};

// ── timers ──
let timerSeq = 0;
const timers = new Set();
const setTimeout = (fn, ms, ...args) => {
  const id = ++timerSeq;
  timers.add(id);
  __host_sleep(Number(ms) || 0).then(() => {
    if (timers.delete(id)) fn(...args);
  });
  return id;
};
const clearTimeout = (id) => {
  timers.delete(id);
};
// Shares the timer ids with setTimeout, so either clear function stops either.
const setInterval = (fn, ms, ...args) => {
  const id = ++timerSeq;
  const delay = Math.max(1, Number(ms) || 0);
  timers.add(id);
  const tick = () =>
    __host_sleep(delay).then(() => {
      if (!timers.has(id)) return;
      tick();
      fn(...args);
    });
  tick();
  return id;
};
const clearInterval = clearTimeout;

// ── crypto (bytes come from the host CSPRNG) ──
const INTEGER_ARRAYS = [Int8Array, Uint8Array, Uint8ClampedArray, Int16Array, Uint16Array, Int32Array, Uint32Array, BigInt64Array, BigUint64Array];
const getRandomValues = (array) => {
  if (!INTEGER_ARRAYS.some((type) => array instanceof type)) {
    throw new TypeError("crypto.getRandomValues: the argument must be an integer TypedArray");
  }
  new Uint8Array(array.buffer, array.byteOffset, array.byteLength).set(hostSync("crypto.random", array.byteLength));
  return array;
};
const randomUUID = () => {
  const bytes = hostSync("crypto.random", 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.map((b) => (b + 256).toString(16).slice(1)).join("");
  return hex.slice(0, 8) + "-" + hex.slice(8, 12) + "-" + hex.slice(12, 16) + "-" + hex.slice(16, 20) + "-" + hex.slice(20);
};
const MAX_DIGEST_INPUT_BYTES = 16 * 1024 * 1024;
const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);
const sha256Bytes = (input) => {
  const len = input.byteLength;
  const paddedLen = Math.ceil((len + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(input, 0);
  padded[len] = 0x80;
  const view = new DataView(padded.buffer);
  const bitLenHi = Math.floor((len * 8) / 0x100000000);
  const bitLenLo = (len * 8) >>> 0;
  view.setUint32(paddedLen - 8, bitLenHi, false);
  view.setUint32(paddedLen - 4, bitLenLo, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;
  const w = new Uint32Array(64);
  const rotr = (x, n) => (x >>> n) | (x << (32 - n));

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i++) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;
    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }
    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  const out = new ArrayBuffer(32);
  const outView = new DataView(out);
  outView.setUint32(0, h0, false);
  outView.setUint32(4, h1, false);
  outView.setUint32(8, h2, false);
  outView.setUint32(12, h3, false);
  outView.setUint32(16, h4, false);
  outView.setUint32(20, h5, false);
  outView.setUint32(24, h6, false);
  outView.setUint32(28, h7, false);
  return out;
};
const normalizeDigestAlgorithm = (algorithm) => {
  if (typeof algorithm === "string") return algorithm.toUpperCase();
  if (algorithm !== null && typeof algorithm === "object" && typeof algorithm.name === "string") {
    return algorithm.name.toUpperCase();
  }
  return "";
};
const digest = async (algorithm, data) => {
  const name = normalizeDigestAlgorithm(algorithm);
  if (name !== "SHA-256") {
    const err = new Error("quickjs executor: crypto.subtle.digest supports SHA-256 only");
    err.name = "NotSupportedError";
    throw err;
  }
  let bytes;
  if (data instanceof ArrayBuffer) {
    bytes = new Uint8Array(data);
  } else if (ArrayBuffer.isView(data)) {
    bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  } else {
    throw new TypeError("crypto.subtle.digest: data must be an ArrayBuffer or ArrayBufferView");
  }
  if (bytes.byteLength > MAX_DIGEST_INPUT_BYTES) {
    throw new RangeError(
      "quickjs executor: crypto.subtle.digest input exceeds " + MAX_DIGEST_INPUT_BYTES + " bytes"
    );
  }
  return sha256Bytes(bytes);
};
const subtle = Object.freeze({ digest });
const crypto = Object.freeze({ getRandomValues, randomUUID, subtle });

// ── Redacted ──
const redactedEntries = new WeakMap();
const redactedProto = Object.freeze({
  toString() {
    return "<redacted>";
  },
  toJSON() {
    return "<redacted>";
  },
});
const entryOf = (self) => {
  const entry = redactedEntries.get(self);
  if (!entry) throw new Error("Redacted value was not in registry");
  return entry;
};
const hostRedacted = (hostId) => {
  const value = Object.create(redactedProto);
  redactedEntries.set(value, { hostId });
  return value;
};
const Redacted = Object.freeze({
  make(value, meta = { type: "user", isSecret: false }) {
    const redacted = Object.create(redactedProto);
    redactedEntries.set(redacted, { value, meta });
    return redacted;
  },
  value(self) {
    const entry = entryOf(self);
    return "hostId" in entry ? hostSync("redacted.value", entry.hostId) : entry.value;
  },
  meta(self) {
    const entry = entryOf(self);
    return "hostId" in entry ? hostSync("redacted.meta", entry.hostId) : entry.meta;
  },
  isSecret(self) {
    return Redacted.meta(self).isSecret;
  },
});

const config = Object.freeze({
  apiKey: hostRedacted("system:apiKey"),
  agentId: hostRedacted("system:agentId"),
  mcpBaseUrl: hostRedacted("system:mcpBaseUrl"),
  runtimeInstanceId: shape.hasRuntimeInstanceId ? hostRedacted("system:runtimeInstanceId") : undefined,
  extensionToken: undefined,
  get(key) {
    return hostSync("config.has", key) ? hostRedacted("user:" + key) : undefined;
  },
});

// ── fetch ──
class Headers {
  constructor(init) {
    this._map = new Map();
    const pairs = init == null ? [] : Array.isArray(init) ? init
      : typeof init.entries === "function" ? Array.from(init.entries()) : Object.entries(init);
    for (const [key, value] of pairs) this._map.set(String(key).toLowerCase(), String(value));
  }
  get(key) {
    const value = this._map.get(String(key).toLowerCase());
    return value === undefined ? null : value;
  }
  has(key) {
    return this._map.has(String(key).toLowerCase());
  }
  set(key, value) {
    this._map.set(String(key).toLowerCase(), String(value));
  }
  entries() {
    return this._map.entries();
  }
  keys() {
    return this._map.keys();
  }
  forEach(callback) {
    this._map.forEach((value, key) => callback(value, key, this));
  }
  [Symbol.iterator]() {
    return this._map.entries();
  }
}
class Response {
  constructor(raw) {
    this.status = raw.status;
    this.statusText = raw.statusText;
    this.ok = raw.ok;
    this.url = raw.url;
    this.headers = new Headers(raw.headers);
    this._body = raw.body;
    this.bodyUsed = false;
  }
  async text() {
    this.bodyUsed = true;
    return this._body;
  }
  async json() {
    this.bodyUsed = true;
    return JSON.parse(this._body);
  }
}
const BASE64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const toBase64 = (bytes) => {
  let out = "";
  let i = 0;
  for (; i + 2 < bytes.length; i += 3) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2];
    out += BASE64[n >> 18] + BASE64[(n >> 12) & 63] + BASE64[(n >> 6) & 63] + BASE64[n & 63];
  }
  if (i < bytes.length) {
    const n = (bytes[i] << 16) | ((bytes[i + 1] || 0) << 8);
    out += BASE64[n >> 18] + BASE64[(n >> 12) & 63] + (i + 1 < bytes.length ? BASE64[(n >> 6) & 63] : "=") + "=";
  }
  return out;
};
// Binary bodies cross the host boundary as base64; the host decodes them.
const encodeBody = (body, headers) => {
  if (body == null) return {};
  if (typeof body === "string") return { body };
  if (body instanceof globalThis.URLSearchParams) {
    if (!headers.has("content-type")) headers.set("content-type", "application/x-www-form-urlencoded;charset=UTF-8");
    return { body: body.toString() };
  }
  if (body instanceof ArrayBuffer) return { bodyBase64: toBase64(new Uint8Array(body)) };
  if (ArrayBuffer.isView(body)) {
    return { bodyBase64: toBase64(new Uint8Array(body.buffer, body.byteOffset, body.byteLength)) };
  }
  throw new TypeError(
    "quickjs executor: fetch body must be a string, Uint8Array, ArrayBuffer or URLSearchParams (JSON.stringify objects first)",
  );
};
const toRequest = (input, init) => {
  const options = init || {};
  const url = typeof input === "string" ? input : input && (input.href || input.url) ? input.href || input.url : String(input);
  const headerMap = new Headers(options.headers);
  const body = encodeBody(options.body, headerMap);
  const headerList = Array.from(headerMap.entries());
  const headers = options.headers == null && headerList.length === 0 ? undefined : headerList;
  const request = { url, method: options.method, headers, ...body };
  if (options.retries !== undefined) request.retries = options.retries;
  if (options.timeoutMs !== undefined) request.timeoutMs = options.timeoutMs;
  return request;
};
const fetch = async (input, init) => new Response(await hostCall("fetch", [toRequest(input, init)]));

// ── retry (mirrors stdlib/retry.ts; sleeps on the host clock) ──
const RETRYABLE_STATUSES = new Set([429, 502, 503, 504]);
const retryAfterMs = (value) => {
  if (value === null || value === undefined) return undefined;
  const trimmed = String(value).trim();
  if (trimmed === "") return undefined;
  if (/^\d+(\.\d+)?$/.test(trimmed)) return Math.round(Number(trimmed) * 1000);
  const date = Date.parse(trimmed);
  return Number.isNaN(date) ? undefined : Math.max(0, date - Date.now());
};
const failedStatus = (value) => {
  if (!value || typeof value !== "object") return undefined;
  if (typeof value.status !== "number") return undefined;
  if (value.ok !== false && value.success !== false) return undefined;
  const headers = value.headers;
  let retryAfter;
  if (headers && typeof headers.get === "function") retryAfter = headers.get("retry-after");
  else if (headers && typeof headers === "object" && typeof headers["retry-after"] === "string") retryAfter = headers["retry-after"];
  return { status: value.status, retryAfter };
};
const checkNumber = (name, value, fallback, integer) => {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new TypeError("retry: \x60" + name + "\x60 must be a non-negative number");
  }
  if (integer && !Number.isInteger(value)) {
    throw new TypeError("retry: \x60" + name + "\x60 must be a non-negative integer");
  }
  return value;
};
// No AbortController in the sandbox, so any object with aborted / reason /
// addEventListener works as a signal. The host sleep cannot be cancelled; the
// wait just stops listening to it, and the run's close() ends it.
const abortReason = (signal) => {
  if (signal.reason !== undefined) return signal.reason;
  const error = new Error("This operation was aborted");
  error.name = "AbortError";
  return error;
};
const abortableSleep = (ms, signal) => {
  if (!signal) return __host_sleep(ms);
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(abortReason(signal));
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      reject(abortReason(signal));
    };
    if (typeof signal.addEventListener === "function") signal.addEventListener("abort", onAbort, { once: true });
    __host_sleep(ms).then(() => {
      if (typeof signal.removeEventListener === "function") signal.removeEventListener("abort", onAbort);
      if (settled) return;
      settled = true;
      if (signal.aborted) reject(abortReason(signal));
      else resolve();
    });
  });
};
const retryCall = async (fn, options) => {
  if (typeof fn !== "function") throw new TypeError("retry: first argument must be a function");
  const opts = options || {};
  const retries = checkNumber("retries", opts.retries, 3, true);
  const minDelayMs = checkNumber("minDelayMs", opts.minDelayMs, 200, false);
  const maxDelayMs = checkNumber("maxDelayMs", opts.maxDelayMs, 5000, false);
  const budgetMs = checkNumber("budgetMs", opts.budgetMs, 30000, false);
  const retryOn = opts.retryOn;
  if (retryOn !== undefined && typeof retryOn !== "function") {
    throw new TypeError("retry: \x60retryOn\x60 must be a function");
  }
  const signal = opts.signal;
  const started = Date.now();
  for (let attempt = 1; ; attempt++) {
    if (signal && signal.aborted) throw abortReason(signal);
    let threw = false;
    let value;
    try {
      value = await fn(attempt);
    } catch (error) {
      threw = true;
      value = error;
    }
    const settle = () => {
      if (threw) throw value;
      return value;
    };
    if (attempt > retries) return settle();
    const info = threw ? undefined : failedStatus(value);
    const again = retryOn ? await retryOn(value, attempt) : threw || (info !== undefined && RETRYABLE_STATUSES.has(info.status));
    if (!again) return settle();
    const waitFor = info && info.status === 429 ? retryAfterMs(info.retryAfter) : undefined;
    const ceiling = Math.min(maxDelayMs, minDelayMs * 2 ** (attempt - 1));
    const delay = waitFor !== undefined ? Math.min(maxDelayMs, waitFor) : Math.round(ceiling / 2 + (Math.random() * ceiling) / 2);
    if (Date.now() - started + delay > budgetMs) return settle();
    await abortableSleep(delay, signal);
  }
};
const retry = Object.assign(retryCall, {
  wrap(fn, options) {
    if (typeof fn !== "function") throw new TypeError("retry.wrap: first argument must be a function");
    return (...args) => retryCall(() => fn(...args), options);
  },
});

const unavailable = (name) => () => {
  throw new Error(name + " is not available in the quickjs executor (no filesystem access)");
};
// stdlib.fetch retries in the sandbox, so a retryOn function runs here and the
// waits use the host clock. Mirrors runtimeFetch in stdlib/fetch.ts. Bodies are
// serialized once, so every sandbox body can be replayed.
const IDEMPOTENT_METHODS = new Set(["GET", "HEAD", "OPTIONS", "PUT", "DELETE"]);
const TRANSIENT_5XX = new Set([502, 503, 504]);
const stdlibFetch = async (input, options) => {
  const opts = options || {};
  const retryOption = opts.retry;
  let config = {};
  if (retryOption === false) config = { retries: 0 };
  else if (retryOption && typeof retryOption === "object") config = retryOption;
  else if (retryOption === undefined && opts.retries !== undefined) config = { retries: Math.max(0, opts.retries - 1) };
  const { idempotencyKey, retryOn: userRetryOn, ...retryOptions } = config;
  const init = { ...opts };
  delete init.retry;
  delete init.retries;
  const headerMap = new Headers(opts.headers);
  if (idempotencyKey && !headerMap.has("idempotency-key")) {
    headerMap.set("idempotency-key", idempotencyKey === true ? randomUUID() : String(idempotencyKey));
    init.headers = headerMap;
  }
  const method = String(opts.method || "GET").toUpperCase();
  const repeatSafe = IDEMPOTENT_METHODS.has(method) || headerMap.has("idempotency-key");
  const request = toRequest(input, init);
  request.retry = false;
  // The signal cannot reach the host fetch, so an abort lands between attempts.
  const signal = opts.signal || retryOptions.signal;
  return retryCall(async () => {
    let response;
    try {
      response = new Response(await hostCall("stdlib.fetch", [request]));
    } catch (error) {
      if (signal && signal.aborted) throw abortReason(signal);
      throw error;
    }
    if (signal && signal.aborted) throw abortReason(signal);
    return response;
  }, {
    ...retryOptions,
    signal,
    retryOn: async (value, attempt) => {
      if (signal && signal.aborted) return false;
      if (userRetryOn) return userRetryOn(value, attempt);
      if (value instanceof Response) return value.status === 429 || (repeatSafe && TRANSIENT_5XX.has(value.status));
      return repeatSafe;
    },
  });
};
const stdlibFetchJson = async (input, options) => {
  const response = await stdlibFetch(input, options);
  const contentType = response.headers.get("content-type") || "";
  const text = await response.text();
  return contentType.includes("application/json") ? JSON.parse(text) : text;
};

const stdlib = Object.freeze({
  fetch: stdlibFetch,
  fetchJson: stdlibFetchJson,
  glob: unavailable("ctx.stdlib.glob"),
  grep: unavailable("ctx.stdlib.grep"),
  table: (rows) => hostSync("table", rows),
  retry,
  Redacted,
});

// ── ctx ──
const method = (path) => (...args) => hostCall(path, args);
const room = Object.freeze({
  get: method("swarm.room.get"),
  change: method("swarm.room.change"),
  reset: method("swarm.room.reset"),
  decode: method("swarm.room.decode"),
});
const swarm = new Proxy({ room, config }, {
  get(target, prop) {
    if (typeof prop !== "string") return undefined;
    if (prop in target) return target[prop];
    if (prop === "then") return undefined;
    return method("swarm." + prop);
  },
});
const registry = (kind) => {
  const out = {};
  for (const [slug, names] of Object.entries(shape[kind])) {
    const client = {};
    for (const name of names) client[name] = method(kind + "." + slug + "." + name);
    out[slug] = client;
  }
  return out;
};
// ctx.fs / ctx.sh run on the host (script-fs.ts): agent-fs at /afs, scratch memory elsewhere.
const fs = Object.freeze(Object.fromEntries(shape.fs.map((name) => [name, method("fs." + name)])));
const sh = (command, options) => hostCall("sh", options === undefined ? [command] : [command, options]);
// ctx.<ns>.<m> for each SDK_NAMESPACES entry; the host calls SDK method <ns>_<m> and unwraps it.
const namespaces = Object.fromEntries(
  Object.entries(shape.namespaces).map(([ns, names]) => [
    ns,
    Object.freeze(Object.fromEntries(names.map((name) => [name, method(ns + "." + name)]))),
  ]),
);
// ctx.db.query runs on the host (script-db.ts) through ctx.swarm.db_query.
const db = Object.freeze({ dialect: shape.dbDialect, query: (sql, params) => hostCall("db.query", params === undefined ? [sql] : [sql, params]) });
const caller = globalThis.__swarm_caller;
const ctx = Object.freeze({ ...namespaces, swarm, api: registry("api"), mcp: registry("mcp"), fs, sh, db, stdlib, logger: console, caller: caller === null ? null : Object.freeze(caller) });

const define = (name, value) =>
  Object.defineProperty(globalThis, name, { value, writable: true, configurable: true, enumerable: false });
define("console", console);
define("setTimeout", setTimeout);
define("clearTimeout", clearTimeout);
define("setInterval", setInterval);
define("clearInterval", clearInterval);
define("crypto", crypto);
define("fetch", fetch);
define("Headers", Headers);
define("Response", Response);
define("__swarm_stdlib", stdlib);
define("__swarm_ctx", ctx);
})();
`;

/**
 * Runs the script's default export with `(args, ctx)` after the optional
 * zod `argsSchema` check, the same contract as `eval-harness.ts`.
 */
export const SANDBOX_EPILOGUE = String.raw`(async () => {
  const isStructuralSchemaNode = (schema) => {
    if (!schema || typeof schema !== "object") return false;
    const def = schema._zod && schema._zod.def;
    if (!def || typeof def !== "object") return false;
    if (def.coerce) return false;
    if (Array.isArray(def.checks) && def.checks.length > 0) return false;
    switch (def.type) {
      case "string":
      case "number":
        return !def.format;
      case "boolean":
      case "literal":
      case "enum":
        return true;
      case "optional":
      case "nullable":
        return isStructuralSchemaNode(def.innerType);
      case "array":
        return isStructuralSchemaNode(def.element);
      case "object": {
        const rawShape = typeof def.shape === "function" ? def.shape() : def.shape;
        if (!rawShape || typeof rawShape !== "object") return false;
        return Object.values(rawShape).every(isStructuralSchemaNode);
      }
      default:
        return false;
    }
  };
  const isHostValidationEquivalent = (schema, value) => {
    if (!schema || typeof schema !== "object") return false;
    const def = schema._zod && schema._zod.def;
    if (!def || typeof def !== "object") return false;
    if (def.coerce) return false;
    if (Array.isArray(def.checks) && def.checks.length > 0) return false;
    switch (def.type) {
      case "string":
        return typeof value === "string" && !def.format;
      case "number":
        return typeof value === "number" && Number.isFinite(value) && !def.format;
      case "boolean":
        return typeof value === "boolean";
      case "literal": {
        const rawValues = def.values;
        const values = Array.isArray(rawValues)
          ? rawValues
          : rawValues instanceof Set
            ? Array.from(rawValues)
            : [];
        return (
          values.length > 0 &&
          values.some((v) => v === value && typeof v !== "bigint" && typeof v !== "symbol")
        );
      }
      case "enum": {
        if (schema._zod && schema._zod.values instanceof Set) {
          return schema._zod.values.has(value);
        }
        const entriesObj = def.entries && typeof def.entries === "object" ? def.entries : null;
        if (!entriesObj) return false;
        const entries = Object.values(entriesObj).filter(
          (v) => !(typeof v === "string" && typeof entriesObj[v] === "number"),
        );
        return entries.length > 0 && entries.includes(value);
      }
      case "optional":
        return value === undefined
          ? isStructuralSchemaNode(def.innerType)
          : isHostValidationEquivalent(def.innerType, value);
      case "nullable":
        return value === null
          ? isStructuralSchemaNode(def.innerType)
          : isHostValidationEquivalent(def.innerType, value);
      case "array":
        return (
          Array.isArray(value) &&
          isStructuralSchemaNode(def.element) &&
          value.every((item) => isHostValidationEquivalent(def.element, item))
        );
      case "object": {
        if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
        const shape = typeof def.shape === "function" ? def.shape() : def.shape;
        if (!shape || typeof shape !== "object") return false;
        for (const key of Object.keys(value)) {
          if (!Object.hasOwn(shape, key)) return false;
        }
        for (const [key, propSchema] of Object.entries(shape)) {
          if (!Object.hasOwn(value, key) && key in value) return false;
          const propValue = value[key];
          if (!isHostValidationEquivalent(propSchema, propValue)) return false;
        }
        return true;
      }
      default:
        return false;
    }
  };
  const mod = globalThis.__swarm_module;
  const durable = globalThis.__swarm_durable;
  if (durable && !mod?.default?.__swarmDurable) {
    throw new Error("this script is not a DurableObject");
  }
  if (!durable && mod?.default?.__swarmDurable) {
    throw new Error("this script is a DurableObject. Call it with object: { id, method }");
  }
  if (!mod || typeof mod.default !== "function") {
    throw new Error(
      "Swarm script must export a default function. Script must export default async function (args, ctx): args FIRST, ctx second.",
    );
  }
  const hostValidatedArgs = globalThis.__swarm_host_validated_args === true;
  let args = globalThis.__swarm_args;
  if (
    mod.argsSchema &&
    typeof mod.argsSchema === "object" &&
    "parse" in mod.argsSchema &&
    !(hostValidatedArgs && isHostValidationEquivalent(mod.argsSchema, args))
  ) {
    try {
      args = mod.argsSchema.parse(args);
    } catch (error) {
      if (error && typeof error === "object" && Array.isArray(error.issues)) {
        const issues = error.issues
          .map((issue) => "  " + (issue.path.length ? issue.path.join(".") : "(root)") + ": " + issue.message)
          .join("\n");
        throw new Error("argsSchema validation failed:\n" + issues);
      }
      throw error;
    }
  }
  if (durable) {
    const obj = new mod.default(durable.id);
    obj.state = durable.state === undefined ? await obj.initialState() : durable.state;
    if (durable.storedCodeVersion < durable.codeVersion && typeof obj.migrate === "function") {
      obj.state = await obj.migrate(obj.state, durable.storedCodeVersion);
    }
    const method = durable.method;
    let prototype = mod.default.prototype;
    let descriptor;
    while (Object.getPrototypeOf(prototype)?.constructor?.__swarmDurable) {
      descriptor = Object.getOwnPropertyDescriptor(prototype, method);
      if (descriptor) break;
      prototype = Object.getPrototypeOf(prototype);
    }
    if (
      method.startsWith("_") ||
      ${JSON.stringify([...DURABLE_OBJECT_RESERVED_METHODS])}.includes(method) ||
      typeof descriptor?.value !== "function"
    ) {
      throw new Error('DurableObject method "' + method + '" is not callable');
    }
    return {
      __swarmDurable: 1,
      result: (await obj[method](args, globalThis.__swarm_ctx)) ?? null,
      state: obj.state,
      destroyed: Boolean(obj._destroyed),
      idleTtlSec: mod.default.idleTtlSec ?? null,
    };
  }
  return await mod.default(args, globalThis.__swarm_ctx);
})().then(
  (value) => {
    let json;
    try {
      json = JSON.stringify({ ok: true, result: value === undefined ? null : value });
    } catch (error) {
      json = JSON.stringify({
        ok: false,
        error: { name: "TypeError", message: "Script result is not JSON-serializable: " + error.message, stack: "" },
      });
    }
    __host_done(json);
  },
  (error) =>
    __host_done(
      JSON.stringify({
        ok: false,
        error: {
          name: (error && error.name) || "Error",
          message: error && error.message !== undefined ? String(error.message) : String(error),
          stack: (error && error.stack) || "",
        },
      }),
    ),
);
`;
