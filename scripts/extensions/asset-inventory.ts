#!/usr/bin/env bun
/**
 * Asset inventory for the plan 1b rehearsal (phase 8). Capture reads a local API with GET
 * requests and writes keyed digests. Compare checks two captures and fails on any difference
 * that an expectation does not explain.
 *
 * Capture:
 *   SWARM_API_KEY=... ASSET_INVENTORY_KEY_FILE=/private/key \
 *   bun --no-env-file scripts/extensions/asset-inventory.ts --api http://127.0.0.1:PORT \
 *     --out /private/inventory.json [--label A]
 * Compare:
 *   [ASSET_INVENTORY_KEY_FILE=/private/key] bun --no-env-file scripts/extensions/asset-inventory.ts \
 *     --before a.json --after b.json [--expect expected.json] [--report report.json]
 *
 * Exit codes: 0 no unexplained difference, 1 unexplained difference, truncated list or unused expectation,
 * 2 usage, key or input error, 3 capture failure.
 *
 * Self-contained on purpose: node builtins and fetch only, so one file runs against the
 * current API and against v2.19.4 and v2.19.5. Do not import application modules.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import { closeSync, fstatSync, openSync, readFileSync, writeSync } from "node:fs";
import { parseArgs } from "node:util";

export const INVENTORY_FORMAT = "asset-inventory/v1";
export const REPORT_FORMAT = "asset-inventory-report/v1";
export const ABSENT = "(absent)";

const DIGEST_PREFIX = "hmac-sha256:";
const KEY_ID_LABEL = "asset-inventory/v1 key-id";
const DIGEST_LABEL = "asset-inventory/v1 value\u0000";
const MAX_PLAIN_STRING = 200;
const REQUEST_TIMEOUT_MS = 120_000;
const TASK_PAGE = 1000;
const RUN_PAGE = 100;
const SCRIPT_RUN_PAGE = 500;
const EXTENSION_RUN_LIMIT = 500;
const APPROVAL_LIMIT = 1_000_000;
const MAX_PAGES = 100_000;
const PROXY_ENV = [
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",
];
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "[::1]"]);

// ─── Types ───────────────────────────────────────────────────────────────────

export type PlainScalar = null | boolean | number | string;
export type PlainValue = PlainScalar | PlainScalar[];

export type InventoryRecord = {
  kind: string;
  id: string;
  identity: string;
  plain: Record<string, PlainValue>;
  digests: Record<string, string>;
  refs: string[];
};

export type RouteCoverage = { status: "ok" | "absent"; requests: number; items: number };

export type Inventory = {
  format: typeof INVENTORY_FORMAT;
  label: string | null;
  capturedAt: string;
  keyId: string;
  server: { origin: string; version: string | null };
  /** `truncated`: identity prefixes whose records the API returned only in part. */
  coverage: { routes: Record<string, RouteCoverage>; limits: string[]; truncated: string[] };
  records: InventoryRecord[];
};

export type ChangeKind = "added" | "removed" | "changed" | "duplicate-identity" | "truncated";

export type Difference = {
  kind: string;
  id: string;
  identity: string;
  change: ChangeKind;
  field?: string;
  side?: "before" | "after";
  before?: unknown;
  after?: unknown;
};

export type Expectation = {
  kind: string;
  id?: string;
  identity?: string;
  change: ChangeKind;
  field?: string;
  side?: "before" | "after";
  before?: unknown;
  after?: unknown;
  reason: string;
  optional?: boolean;
};

export type ExpectationResult = {
  explained: { difference: Difference; reasons: string[] }[];
  unexplained: Difference[];
  unusedRules: Expectation[];
};

export type RecordSpec = {
  id: string;
  scope?: string | null;
  scopeId?: string | null;
  /** Omit for records without a natural name: the identity then uses `id`. */
  name?: string | null;
};

export class InventoryError extends Error {
  constructor(
    message: string,
    readonly exitCode: 2 | 3,
  ) {
    super(message);
    this.name = "InventoryError";
  }
}

// ─── Key and digests ─────────────────────────────────────────────────────────

/** Accepts 32 raw bytes, 64 hex characters, or base64 of 32 bytes (one trailing newline allowed). */
export function parseInventoryKey(bytes: Uint8Array): Uint8Array {
  if (bytes.length === 32) return Uint8Array.from(bytes);
  const text = new TextDecoder("utf-8", { fatal: false }).decode(bytes).replace(/\r?\n$/, "");
  if (/^[0-9a-fA-F]{64}$/.test(text)) return Uint8Array.from(Buffer.from(text, "hex"));
  if (/^[A-Za-z0-9+/]{43}=$/.test(text)) {
    const decoded = Buffer.from(text, "base64");
    if (decoded.length === 32) return Uint8Array.from(decoded);
  }
  throw new InventoryError(
    "The key file must hold 32 random bytes: raw, 64 hex characters, or base64.",
    2,
  );
}

/** Reads the key file. The file must be a regular file that only its owner can read. */
export function readInventoryKeyFile(path: string): Uint8Array {
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch {
    throw new InventoryError("Cannot open the key file named by ASSET_INVENTORY_KEY_FILE.", 2);
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new InventoryError("The key file is not a regular file.", 2);
    if ((stat.mode & 0o077) !== 0) {
      throw new InventoryError("The key file is readable by group or others. Use mode 0600.", 2);
    }
    return parseInventoryKey(readFileSync(fd));
  } finally {
    closeSync(fd);
  }
}

/** JSON with sorted object keys. Undefined object members are dropped, as in JSON.stringify. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    const encoded = JSON.stringify(value);
    return encoded === undefined ? "null" : encoded;
  }
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  const entries = Object.keys(value as Record<string, unknown>)
    .filter((key) => (value as Record<string, unknown>)[key] !== undefined)
    .sort()
    .map(
      (key) => `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`,
    );
  return `{${entries.join(",")}}`;
}

export function keyedDigest(key: Uint8Array, value: unknown): string {
  const mac = createHmac("sha256", key)
    .update(DIGEST_LABEL)
    .update(canonicalJson(value))
    .digest("hex");
  return `${DIGEST_PREFIX}${mac}`;
}

export function inventoryKeyId(key: Uint8Array): string {
  return createHmac("sha256", key).update(KEY_ID_LABEL).digest("hex");
}

// ─── Local API guard ─────────────────────────────────────────────────────────

/** Accepts only http://127.0.0.1:PORT or http://[::1]:PORT with no path, query or credentials. */
export function assertLocalApi(url: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new InventoryError("--api is not a valid URL.", 2);
  }
  const problems: string[] = [];
  if (parsed.protocol !== "http:") problems.push("use http:");
  if (!LOOPBACK_HOSTS.has(parsed.hostname)) problems.push("use host 127.0.0.1 or [::1]");
  if (parsed.port === "") problems.push("give an explicit port");
  if (parsed.username !== "" || parsed.password !== "") problems.push("remove credentials");
  if (parsed.pathname !== "/" || parsed.search !== "" || parsed.hash !== "") {
    problems.push("remove the path, query and fragment");
  }
  if (problems.length > 0) {
    throw new InventoryError(`--api must be a loopback origin: ${problems.join(", ")}.`, 2);
  }
  return new URL(parsed.origin);
}

// ─── Record building ─────────────────────────────────────────────────────────

const SENSITIVE_KEY =
  /secret|token|password|passwd|credential|api[-_]?key|authorization|cookie|private/i;
/** Content, inputs and settings: always digested, whatever the value type. */
const SENSITIVE_FIELDS = new Set([
  "args",
  "argsJsonSchema",
  "body",
  "config",
  "configJson",
  "content",
  "context",
  "cooldown",
  "data",
  "definition",
  "description",
  "env",
  "error",
  "headers",
  "input",
  "inputs",
  "manifest",
  "manifestJson",
  "metadata",
  "output",
  "params",
  "prompt",
  "query",
  "questions",
  "responses",
  "result",
  "scriptArgs",
  "settings",
  "signature",
  "source",
  "task",
  "taskPreview",
  "taskTemplate",
  "triggerSchema",
  "triggers",
  "value",
]);
const PLAIN_KEYS = new Set([
  "id",
  "name",
  "scope",
  "kind",
  "type",
  "status",
  "state",
  "key",
  "role",
  "path",
  "version",
  "timezone",
  "cronExpression",
  "transport",
  "executor",
  "fsMode",
  "method",
  "authMode",
  "mimeType",
  "harness",
  "provider",
]);
const PLAIN_SUFFIX = /(Id|Ids|At|By|Name|Names|Type|Status|State|Version|Scope|Kind)$/;
const PLAIN_LIST_KEYS = new Set([
  "requires",
  "requiredParams",
  "operatorFields",
  "differingFields",
  "operations",
  "activeOperations",
]);
const NESTED_PLAIN_KEYS = new Set(["managedBy", "replaces", "owner", "assetOwner", "installed"]);
const KIND_PLAIN_KEYS: Record<string, ReadonlySet<string>> = {
  extension: new Set(["source", "runtime"]),
  "extension-version": new Set(["source", "runtime"]),
  task: new Set(["source"]),
};
const REF_KEY = /(Id|Ids|Name|Names)$/;
const REF_EXACT_KEYS = new Set(["skill", "skills", "agent", "agents", "workflow", "script"]);
const REF_SKIP_KEYS = new Set(["env", "headers"]);
/** Workflow node link fields. Only these nested references keep a raw value. */
const RAW_LINK_PATH =
  /^definition\.nodes\[\d+\]\.config\.(scriptName|agentId|workflowId|scheduleId)$/;

function isShortString(value: unknown): value is string {
  return typeof value === "string" && value.length <= MAX_PLAIN_STRING && !/[\r\n]/.test(value);
}

function isPlainScalar(value: unknown): value is PlainScalar {
  return (
    value === null ||
    typeof value === "boolean" ||
    (typeof value === "number" && Number.isFinite(value)) ||
    isShortString(value)
  );
}

function isPlainKey(kind: string, key: string): boolean {
  return (
    PLAIN_KEYS.has(key) || PLAIN_SUFFIX.test(key) || (KIND_PLAIN_KEYS[kind]?.has(key) ?? false)
  );
}

function isSensitiveField(kind: string, key: string): boolean {
  if (SENSITIVE_KEY.test(key)) return true;
  return SENSITIVE_FIELDS.has(key) && !(KIND_PLAIN_KEYS[kind]?.has(key) ?? false);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function classifyInto(
  key: Uint8Array,
  kind: string,
  raw: Record<string, unknown>,
  prefix: string,
  plain: Record<string, PlainValue>,
  digests: Record<string, string>,
): void {
  for (const field of Object.keys(raw).sort()) {
    const value = raw[field];
    if (value === undefined) continue;
    const path = `${prefix}${field}`;
    if (isSensitiveField(kind, field)) {
      digests[path] = keyedDigest(key, value);
    } else if (value === null || typeof value === "boolean") {
      plain[path] = value;
    } else if (typeof value === "number" && Number.isFinite(value)) {
      plain[path] = value;
    } else if (typeof value === "string") {
      if (isPlainKey(kind, field) && isShortString(value)) plain[path] = value;
      else digests[path] = keyedDigest(key, value);
    } else if (Array.isArray(value)) {
      const listable = isPlainKey(kind, field) || PLAIN_LIST_KEYS.has(field);
      if (listable && value.every(isPlainScalar)) plain[path] = value as PlainScalar[];
      else digests[path] = keyedDigest(key, value);
    } else if (isObject(value) && (NESTED_PLAIN_KEYS.has(field) || isPlainKey(kind, field))) {
      classifyInto(key, kind, value, `${path}.`, plain, digests);
    } else {
      digests[path] = keyedDigest(key, value);
    }
  }
}

/**
 * Nested references as "path=value". Workflow node link fields (RAW_LINK_PATH) keep the raw
 * ID or name. Every other reference comes from inputs, arguments, manifests or settings, so
 * its value is a keyed digest. Hide arbitrary parameter keys in paths as well.
 */
function collectRefs(
  key: Uint8Array,
  value: unknown,
  path: string,
  depth: number,
  out: Set<string>,
): void {
  if (Array.isArray(value)) {
    for (const [index, item] of value.entries()) {
      collectRefs(key, item, `${path}[${index}]`, depth + 1, out);
    }
    return;
  }
  if (!isObject(value)) return;
  for (const field of Object.keys(value)) {
    if (SENSITIVE_KEY.test(field) || REF_SKIP_KEYS.has(field)) continue;
    if (depth === 0 && NESTED_PLAIN_KEYS.has(field)) continue;
    const child = value[field];
    const childPath = path === "" ? field : `${path}.${field}`;
    // Top-level reference fields are already plain; refs record nested references only.
    if (depth > 0 && (REF_KEY.test(field) || REF_EXACT_KEYS.has(field))) {
      const rawLink = RAW_LINK_PATH.test(childPath);
      const refPath =
        rawLink ||
        /^definition\.nodes\[\d+\]\.config\.skills$/.test(childPath) ||
        childPath === "params.targetAgentId"
          ? childPath
          : keyedDigest(key, childPath);
      if (typeof child === "string") {
        const raw = rawLink && isShortString(child);
        out.add(`${refPath}=${raw ? child : keyedDigest(key, child)}`);
      } else if (Array.isArray(child)) {
        child.forEach((item, index) => {
          if (typeof item === "string") out.add(`${refPath}[${index}]=${keyedDigest(key, item)}`);
        });
      }
    }
    if (typeof child === "object" && child !== null)
      collectRefs(key, child, childPath, depth + 1, out);
  }
}

function identityPart(value: string | null | undefined): string {
  if (value === null || value === undefined || value === "") return "-";
  return value.replaceAll("%", "%25").replaceAll("|", "%7C");
}

export function recordIdentity(kind: string, spec: Omit<RecordSpec, "id">): string {
  return [kind, spec.scope, spec.scopeId, spec.name].map(identityPart).join("|");
}

/**
 * Splits one raw API object into plain values (identifiers, state, timers, actors), keyed
 * digests (content and every other field) and nested references.
 */
export function buildRecord(
  key: Uint8Array,
  kind: string,
  raw: Record<string, unknown>,
  spec: RecordSpec,
): InventoryRecord {
  const plain: Record<string, PlainValue> = {};
  const digests: Record<string, string> = {};
  classifyInto(key, kind, raw, "", plain, digests);
  const refs = new Set<string>();
  // Runtime payloads contain arbitrary user keys. Their digests already cover each value.
  if (
    kind === "workflow" ||
    kind === "schedule" ||
    kind === "extension" ||
    kind === "extension-version"
  ) {
    collectRefs(key, raw, "", 0, refs);
  }
  return {
    kind,
    id: spec.id,
    // Records without a natural name (tasks, runs) use the ID, so each identity stays unique.
    identity: recordIdentity(kind, {
      ...spec,
      name: spec.name === undefined ? spec.id : spec.name,
    }),
    plain,
    digests,
    refs: [...refs].sort(),
  };
}

// ─── Comparison ──────────────────────────────────────────────────────────────

function recordKey(record: { kind: string; id: string }): string {
  return `${record.kind}\u0000${record.id}`;
}

export function findDuplicateIdentities(
  records: readonly InventoryRecord[],
): { kind: string; identity: string; ids: string[] }[] {
  const groups = new Map<string, { kind: string; identity: string; ids: Set<string> }>();
  for (const record of records) {
    const groupKey = `${record.kind}\u0000${record.identity}`;
    const group = groups.get(groupKey) ?? {
      kind: record.kind,
      identity: record.identity,
      ids: new Set<string>(),
    };
    group.ids.add(record.id);
    groups.set(groupKey, group);
  }
  return [...groups.values()]
    .filter((group) => group.ids.size > 1)
    .map((group) => ({ kind: group.kind, identity: group.identity, ids: [...group.ids].sort() }))
    .sort((a, b) => compareText(`${a.kind}|${a.identity}`, `${b.kind}|${b.identity}`));
}

function indexRecords(
  records: readonly InventoryRecord[],
  side: string,
): Map<string, InventoryRecord> {
  const index = new Map<string, InventoryRecord>();
  for (const record of records) {
    const key = recordKey(record);
    if (index.has(key)) {
      throw new InventoryError(`The ${side} inventory repeats a ${record.kind} record.`, 2);
    }
    index.set(key, record);
  }
  return index;
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function fieldValue(map: Record<string, unknown>, field: string): unknown {
  return Object.hasOwn(map, field) ? map[field] : ABSENT;
}

function sameValue(a: unknown, b: unknown): boolean {
  return canonicalJson(a) === canonicalJson(b);
}

function compareRecordFields(
  before: InventoryRecord,
  after: InventoryRecord,
  out: Difference[],
): void {
  const base = {
    kind: after.kind,
    id: after.id,
    identity: after.identity,
    change: "changed" as const,
  };
  if (before.identity !== after.identity) {
    out.push({ ...base, field: "identity", before: before.identity, after: after.identity });
  }
  for (const section of ["plain", "digests"] as const) {
    const fields = new Set([...Object.keys(before[section]), ...Object.keys(after[section])]);
    for (const field of [...fields].sort()) {
      const was = fieldValue(before[section], field);
      const now = fieldValue(after[section], field);
      if (!sameValue(was, now))
        out.push({ ...base, field: `${section}.${field}`, before: was, after: now });
    }
  }
  if (!sameValue(before.refs, after.refs)) {
    out.push({ ...base, field: "refs", before: before.refs, after: after.refs });
  }
}

/**
 * Pairs a removed and an added record that share kind and identity: the asset was rebuilt with
 * a new ID. The identity must be unique on each side and carry a name.
 */
function pairRebuilt(
  before: readonly InventoryRecord[],
  after: readonly InventoryRecord[],
  beforeIndex: Map<string, InventoryRecord>,
  afterIndex: Map<string, InventoryRecord>,
): Map<string, InventoryRecord> {
  const group = (records: readonly InventoryRecord[]) => {
    const groups = new Map<string, InventoryRecord[]>();
    for (const record of records) {
      const groupKey = `${record.kind}\u0000${record.identity}`;
      groups.set(groupKey, [...(groups.get(groupKey) ?? []), record]);
    }
    return groups;
  };
  const afterGroups = group(after);
  const pairs = new Map<string, InventoryRecord>();
  for (const [groupKey, olds] of group(before)) {
    const news = afterGroups.get(groupKey);
    if (olds.length !== 1 || news?.length !== 1) continue;
    const [was, now] = [olds[0]!, news[0]!];
    if (was.identity.endsWith("|-")) continue;
    if (afterIndex.has(recordKey(was)) || beforeIndex.has(recordKey(now))) continue;
    pairs.set(recordKey(was), now);
  }
  return pairs;
}

/** Every difference between two inventories: server, coverage, records and duplicate identities. */
export function compareInventories(before: Inventory, after: Inventory): Difference[] {
  const out: Difference[] = [];
  if (before.server.version !== after.server.version) {
    out.push({
      kind: "server",
      id: "version",
      identity: "server|-|-|version",
      change: "changed",
      field: "version",
      before: before.server.version,
      after: after.server.version,
    });
  }
  const routes = new Set([
    ...Object.keys(before.coverage.routes),
    ...Object.keys(after.coverage.routes),
  ]);
  for (const route of [...routes].sort()) {
    const was = before.coverage.routes[route]?.status ?? ABSENT;
    const now = after.coverage.routes[route]?.status ?? ABSENT;
    if (was !== now) {
      out.push({
        kind: "coverage",
        id: route,
        identity: `coverage|-|-|${identityPart(route)}`,
        change: "changed",
        field: "status",
        before: was,
        after: now,
      });
    }
  }
  const limitsBefore = new Set(before.coverage.limits);
  const limitsAfter = new Set(after.coverage.limits);
  for (const limit of [...new Set([...limitsBefore, ...limitsAfter])].sort()) {
    if (limitsBefore.has(limit) && limitsAfter.has(limit)) continue;
    const added = limitsAfter.has(limit);
    out.push({
      kind: "coverage-limit",
      id: limit,
      identity: `coverage-limit|-|-|${identityPart(limit)}`,
      change: added ? "added" : "removed",
      ...(added ? { after: limit } : { before: limit }),
    });
  }

  // A partial list cannot prove that a record was added or removed. No rule explains this.
  const prefixes: string[] = [];
  for (const [side, inventory] of [
    ["before", before],
    ["after", after],
  ] as const) {
    for (const prefix of [...(inventory.coverage.truncated ?? [])].sort()) {
      prefixes.push(prefix);
      out.push({
        kind: "coverage-truncated",
        id: prefix,
        identity: prefix,
        change: "truncated",
        side,
      });
    }
  }
  const partial = (record: InventoryRecord) =>
    prefixes.some((prefix) => record.identity.startsWith(prefix));

  const beforeIndex = indexRecords(before.records, "before");
  const afterIndex = indexRecords(after.records, "after");
  const rebuilt = pairRebuilt(before.records, after.records, beforeIndex, afterIndex);
  const rebuiltAfter = new Set([...rebuilt.values()].map(recordKey));
  const keys = [...new Set([...beforeIndex.keys(), ...afterIndex.keys()])].sort(compareText);
  for (const key of keys) {
    const was = beforeIndex.get(key);
    const now = afterIndex.get(key) ?? rebuilt.get(key);
    if (was && now) {
      if (was.id !== now.id) {
        const { kind, id, identity } = now;
        out.push({ kind, id, identity, change: "changed", field: "id", before: was.id, after: id });
      }
      compareRecordFields(was, now, out);
    } else if (was && !partial(was)) {
      out.push({
        kind: was.kind,
        id: was.id,
        identity: was.identity,
        change: "removed",
        before: was,
      });
    } else if (now && !rebuiltAfter.has(key) && !partial(now)) {
      out.push({ kind: now.kind, id: now.id, identity: now.identity, change: "added", after: now });
    }
  }

  for (const [side, records] of [
    ["before", before.records],
    ["after", after.records],
  ] as const) {
    for (const group of findDuplicateIdentities(records)) {
      out.push({
        kind: group.kind,
        id: group.ids.join(","),
        identity: group.identity,
        change: "duplicate-identity",
        side,
      });
    }
  }
  return out;
}

function ruleMatches(rule: Expectation, diff: Difference): boolean {
  if (rule.kind !== diff.kind || rule.change !== diff.change) return false;
  if (rule.id !== undefined && rule.id !== diff.id) return false;
  if (rule.identity !== undefined && rule.identity !== diff.identity) return false;
  if (rule.field !== undefined && rule.field !== diff.field) return false;
  if (rule.side !== undefined && rule.side !== diff.side) return false;
  // A pinned value needs the same value on the difference. A missing value never matches.
  for (const side of ["before", "after"] as const) {
    if (!Object.hasOwn(rule, side)) continue;
    if (!Object.hasOwn(diff, side) || !sameValue(rule[side], diff[side])) return false;
  }
  return true;
}

/** Each difference must match a rule. Each non-optional rule must match a difference. */
export function applyExpectations(
  differences: readonly Difference[],
  rules: readonly Expectation[],
): ExpectationResult {
  const used = new Set<number>();
  const explained: ExpectationResult["explained"] = [];
  const unexplained: Difference[] = [];
  for (const difference of differences) {
    const reasons: string[] = [];
    rules.forEach((rule, index) => {
      if (!ruleMatches(rule, difference)) return;
      used.add(index);
      reasons.push(rule.reason);
    });
    if (reasons.length > 0) explained.push({ difference, reasons });
    else unexplained.push(difference);
  }
  const unusedRules = rules.filter((rule, index) => !used.has(index) && rule.optional !== true);
  return { explained, unexplained, unusedRules };
}

/** `truncated` is left out on purpose: no rule can explain a partial list. */
const CHANGE_KINDS: readonly ChangeKind[] = ["added", "removed", "changed", "duplicate-identity"];
const RULE_KEYS = new Set([
  "kind",
  "id",
  "identity",
  "change",
  "field",
  "side",
  "before",
  "after",
  "reason",
  "optional",
]);

export function parseExpectations(value: unknown): Expectation[] {
  const list = isObject(value) && Array.isArray(value.expectations) ? value.expectations : value;
  if (!Array.isArray(list)) throw new InventoryError("Expectations must be a JSON array.", 2);
  return list.map((item, index) => {
    const where = `Expectation ${index}`;
    if (!isObject(item)) throw new InventoryError(`${where} is not an object.`, 2);
    const unknown = Object.keys(item).filter((field) => !RULE_KEYS.has(field));
    if (unknown.length > 0) {
      throw new InventoryError(`${where} has unknown fields: ${unknown.join(", ")}.`, 2);
    }
    if (typeof item.kind !== "string" || item.kind === "") {
      throw new InventoryError(`${where} needs a kind.`, 2);
    }
    if (!CHANGE_KINDS.includes(item.change as ChangeKind)) {
      throw new InventoryError(`${where} needs change: ${CHANGE_KINDS.join(", ")}.`, 2);
    }
    if (typeof item.reason !== "string" || item.reason.trim() === "") {
      throw new InventoryError(`${where} needs a reason.`, 2);
    }
    for (const field of ["id", "identity", "field"] as const) {
      if (item[field] !== undefined && (typeof item[field] !== "string" || !item[field].trim())) {
        throw new InventoryError(`${where} field ${field} must be a nonempty string.`, 2);
      }
    }
    if (item.id === undefined && item.identity === undefined) {
      throw new InventoryError(`${where} needs an id or an identity.`, 2);
    }
    if (
      item.change === "changed" &&
      (!item.field || !Object.hasOwn(item, "before") || !Object.hasOwn(item, "after"))
    ) {
      throw new InventoryError(`${where} needs a field and both values.`, 2);
    }
    if (item.change === "duplicate-identity" && !item.side) {
      throw new InventoryError(`${where} needs a side for the duplicate identity.`, 2);
    }
    const pinned = item.change === "added" ? "after" : item.change === "removed" ? "before" : null;
    if (
      pinned &&
      (item.kind === "coverage-limit" ? typeof item[pinned] !== "string" : !isObject(item[pinned]))
    ) {
      throw new InventoryError(`${where} needs ${pinned}: the full ${item.change} record.`, 2);
    }
    if (item.side !== undefined && item.side !== "before" && item.side !== "after") {
      throw new InventoryError(`${where} side must be before or after.`, 2);
    }
    if (item.optional !== undefined && typeof item.optional !== "boolean") {
      throw new InventoryError(`${where} optional must be a boolean.`, 2);
    }
    return item as Expectation;
  });
}

export function parseInventory(value: unknown, label: string): Inventory {
  const fail = (problem: string) =>
    new InventoryError(`${label} is not an inventory: ${problem}.`, 2);
  if (!isObject(value) || value.format !== INVENTORY_FORMAT)
    throw fail(`format is not ${INVENTORY_FORMAT}`);
  if (typeof value.keyId !== "string" || !/^[0-9a-f]{64}$/.test(value.keyId))
    throw fail("bad keyId");
  if (!isObject(value.server) || !isObject(value.coverage))
    throw fail("missing server or coverage");
  const { routes, limits, truncated } = value.coverage;
  const strings = (list: unknown) =>
    Array.isArray(list) && list.every((item) => typeof item === "string");
  if (!isObject(routes) || !strings(limits) || !strings(truncated)) throw fail("bad coverage");
  if (!Array.isArray(value.records)) throw fail("records is not an array");
  for (const record of value.records) {
    if (
      !isObject(record) ||
      typeof record.kind !== "string" ||
      typeof record.id !== "string" ||
      typeof record.identity !== "string" ||
      !isObject(record.plain) ||
      !isObject(record.digests) ||
      !Array.isArray(record.refs)
    ) {
      throw fail("a record has the wrong shape");
    }
  }
  return value as Inventory;
}

// ─── Capture ─────────────────────────────────────────────────────────────────

type GetOptions = { optional?: boolean };

/** Error name and code only: error messages can quote URLs that hold asset names. */
function errorLabel(error: unknown): string {
  const name = error instanceof Error && /^\w{1,40}$/.test(error.name) ? error.name : "Error";
  const code = isObject(error) && typeof error.code === "string" ? error.code : "";
  return /^[A-Z][A-Z0-9_]{0,40}$/.test(code) ? `${name} ${code}` : name;
}

class ApiReader {
  readonly routes: Record<string, RouteCoverage> = {};

  constructor(
    private readonly origin: URL,
    private readonly apiKey: string,
  ) {}

  /** GET one path. Returns undefined when an optional route answers 404. */
  async get(route: string, path: string, options: GetOptions = {}): Promise<unknown> {
    const coverage = this.coverage(route);
    coverage.requests += 1;
    const url = new URL(path, this.origin);
    if (url.origin !== this.origin.origin) {
      throw new InventoryError(`Refusing a request outside ${this.origin.origin}.`, 3);
    }
    let response: Response;
    try {
      response = await fetch(url, {
        method: "GET",
        redirect: "manual",
        headers: { Authorization: `Bearer ${this.apiKey}`, Accept: "application/json" },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (error) {
      throw new InventoryError(`GET ${route} failed (${errorLabel(error)}).`, 3);
    }
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel();
      throw new InventoryError(
        `GET ${route} answered a redirect (${response.status}). Refused.`,
        3,
      );
    }
    if (response.status === 404 && options.optional) {
      await response.body?.cancel();
      coverage.status = "absent";
      return undefined;
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new InventoryError(`GET ${route} answered ${response.status}.`, 3);
    }
    const text = await response.text();
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw new InventoryError(`GET ${route} did not answer JSON.`, 3);
    }
  }

  count(route: string, items: number): void {
    this.coverage(route).items += items;
  }

  markAbsent(route: string): void {
    this.coverage(route).status = "absent";
  }

  private coverage(route: string): RouteCoverage {
    let coverage = this.routes[route];
    if (!coverage) {
      coverage = { status: "ok", requests: 0, items: 0 };
      this.routes[route] = coverage;
    }
    return coverage;
  }
}

function seg(value: string): string {
  return encodeURIComponent(value);
}

function str(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}

function requireId(raw: Record<string, unknown>, route: string): string {
  const id = str(raw.id);
  if (!id) throw new InventoryError(`GET ${route} returned an item without an id.`, 3);
  return id;
}

/** Returns the named array from a response body, or the body itself when it is an array. */
function listFrom(body: unknown, field: string, route: string): Record<string, unknown>[] {
  const list = Array.isArray(body) ? body : isObject(body) ? body[field] : undefined;
  if (!Array.isArray(list) || !list.every(isObject)) {
    throw new InventoryError(`GET ${route} did not return a ${field} list.`, 3);
  }
  return list;
}

/** A nested list that may be absent. Any other shape fails the capture instead of dropping rows. */
function optionalList(value: unknown, where: string): Record<string, unknown>[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || !value.every(isObject)) {
    throw new InventoryError(`GET ${where} has an unknown shape.`, 3);
  }
  return value;
}

/** Returns the wrapped object (for example `{ script: {...} }`) or the body itself. */
function objectFrom(body: unknown, field: string, route: string): Record<string, unknown> {
  if (isObject(body) && isObject(body[field])) return body[field];
  if (isObject(body)) return body;
  throw new InventoryError(`GET ${route} did not return an object.`, 3);
}

type Page = {
  items: Record<string, unknown>[];
  total?: number;
  nextOffset?: number;
  hasMore?: boolean;
};

async function collectPages(
  reader: ApiReader,
  route: string,
  pageSize: number,
  load: (offset: number) => Promise<Page>,
): Promise<Record<string, unknown>[]> {
  const items: Record<string, unknown>[] = [];
  const seen = new Set<string>();
  let offset = 0;
  let total: number | undefined;
  for (let pages = 0; pages < MAX_PAGES; pages++) {
    const page = await load(offset);
    if (page.total !== undefined) total = page.total;
    for (const item of page.items) {
      const id = requireId(item, route);
      if (seen.has(id)) throw new InventoryError(`GET ${route} repeated an item across pages.`, 3);
      seen.add(id);
      items.push(item);
    }
    let done: boolean;
    if (page.items.length === 0) done = true;
    else if (page.hasMore !== undefined) done = !page.hasMore;
    else if (total !== undefined) done = offset + page.items.length >= total;
    else done = page.items.length < pageSize;
    if (done) {
      if (total !== undefined && items.length !== total) {
        throw new InventoryError(
          `GET ${route} paging returned ${items.length} items but reported ${total}.`,
          3,
        );
      }
      reader.count(route, items.length);
      return items;
    }
    offset = page.nextOffset ?? offset + page.items.length;
  }
  throw new InventoryError(`GET ${route} exceeded ${MAX_PAGES} pages.`, 3);
}

/**
 * Extension detail `files` is a path-to-content map. An array of `{ path, content }` is also
 * accepted. Any other shape fails the capture instead of dropping files.
 */
export function extensionFiles(files: unknown): { path: string; content: unknown }[] {
  if (files === undefined || files === null) return [];
  const entries = Array.isArray(files)
    ? files.map((file) =>
        isObject(file) ? ([file.path, file.content] as const) : ([null, null] as const),
      )
    : isObject(files)
      ? Object.entries(files)
      : null;
  if (!entries || entries.some(([path]) => typeof path !== "string" || path === "")) {
    throw new InventoryError("GET /api/extensions/{id} returned files in an unknown shape.", 3);
  }
  return entries
    .map(([path, content]) => ({ path: path as string, content }))
    .sort((a, b) => compareText(a.path, b.path));
}

function totalFrom(body: unknown): number | undefined {
  if (!isObject(body)) return undefined;
  if (typeof body.total === "number") return body.total;
  if (isObject(body.page) && typeof body.page.total === "number") return body.page.total;
  return undefined;
}

export const STATIC_COVERAGE_LIMITS: readonly string[] = [
  "Visible skills are the server view from GET /api/agents/{id}/skills. Worker filesystems are not read.",
  "GET /api/agents does not list extension principals (ext:*).",
  "Secret values are never revealed: script API secrets are not read, and config and extension config digests cover the redacted values the API returns.",
  "Version histories of scripts and workflows are not captured. Current records and extension versions are.",
  "Schema migrations, seed_state and maintenance markers are not exposed by the API. Check them in the database.",
  "Workflow runs use the display view of GET /api/workflow-runs/{id}. Check pinned principals and replay state separately in the database.",
  "Per-agent MCP server installs are not captured.",
];

export type CaptureOptions = {
  api: string;
  apiKey: string;
  key: Uint8Array;
  label?: string | null;
  /** Complete extension_runs ID to extensionId map from the frozen database. */
  extensionRunIds?: unknown;
  now?: () => Date;
};

/** GETs one run detail `{ run, <extra> }`. The run must carry the listed ID. */
async function runDetail(
  reader: ApiReader,
  route: string,
  runId: string,
  extra: string,
): Promise<Record<string, unknown> & { run: Record<string, unknown> }> {
  const body = await reader.get(route, route.replace("{id}", seg(runId)));
  if (
    !isObject(body) ||
    !isObject(body.run) ||
    body.run.id !== runId ||
    !Array.isArray(body[extra])
  ) {
    throw new InventoryError(`GET ${route} has an unknown shape.`, 3);
  }
  reader.count(route, 1);
  return { ...body, run: body.run };
}

/** Reads every asset, ownership row, agent skill set and work item from a local API. */
export async function captureInventory(options: CaptureOptions): Promise<Inventory> {
  const origin = assertLocalApi(options.api);
  const reader = new ApiReader(origin, options.apiKey);
  const key = options.key;
  const records: InventoryRecord[] = [];
  const limits: string[] = [...STATIC_COVERAGE_LIMITS];
  const truncated: string[] = [];
  const missingDetail = new Set<string>();
  const add = (kind: string, raw: Record<string, unknown>, spec: RecordSpec) =>
    records.push(buildRecord(key, kind, raw, spec));

  const health = await reader.get("/health", "/health");
  const version = isObject(health) ? str(health.version) : null;

  // Skills, all scopes: list for IDs, detail for content and ownership, then bundled files.
  const skills = listFrom(await reader.get("/api/skills", "/api/skills"), "skills", "/api/skills");
  reader.count("/api/skills", skills.length);
  for (const item of skills) {
    const id = requireId(item, "/api/skills");
    const detail = objectFrom(
      await reader.get("/api/skills/{id}", `/api/skills/${seg(id)}`),
      "skill",
      "/api/skills/{id}",
    );
    const skill = { ...item, ...detail };
    add("skill", skill, {
      id,
      scope: str(skill.scope),
      scopeId: str(skill.ownerAgentId),
      name: str(skill.name),
    });
    const files = listFrom(
      await reader.get("/api/skills/{id}/files", `/api/skills/${seg(id)}/files`),
      "files",
      "/api/skills/{id}/files",
    );
    reader.count("/api/skills/{id}/files", files.length);
    for (const manifest of files) {
      const path = str(manifest.path);
      if (!path)
        throw new InventoryError("GET /api/skills/{id}/files returned a file without a path.", 3);
      const encoded = path.split("/").map(seg).join("/");
      const file = objectFrom(
        await reader.get(
          "/api/skills/{id}/files/{path}",
          `/api/skills/${seg(id)}/files/${encoded}`,
        ),
        "file",
        "/api/skills/{id}/files/{path}",
      );
      add("skill-file", { ...manifest, ...file }, { id: `${id}/${path}`, scopeId: id, name: path });
    }
  }

  // Scripts, all scopes including scratch.
  const scripts = listFrom(
    await reader.get("/api/scripts", "/api/scripts?includeScratch=true"),
    "scripts",
    "/api/scripts",
  );
  reader.count("/api/scripts", scripts.length);
  for (const item of scripts) {
    const id = requireId(item, "/api/scripts");
    const detail = objectFrom(
      await reader.get("/api/scripts/{id}", `/api/scripts/${seg(id)}`),
      "script",
      "/api/scripts/{id}",
    );
    const script = { ...item, ...detail };
    add("script", script, {
      id,
      scope: str(script.scope),
      scopeId: str(script.scopeId),
      name: str(script.name),
    });
    const apis = listFrom(
      await reader.get("/api/scripts/{id}/apis", `/api/scripts/${seg(id)}/apis`),
      "apis",
      "/api/scripts/{id}/apis",
    );
    reader.count("/api/scripts/{id}/apis", apis.length);
    for (const api of apis) {
      const apiId = requireId(api, "/api/scripts/{id}/apis");
      add("script-api", api, {
        id: apiId,
        scopeId: id,
        name: str(api.name) ?? str(api.slug) ?? apiId,
      });
    }
  }

  // Workflows with full detail and every run page.
  const workflows = listFrom(
    await reader.get("/api/workflows", "/api/workflows"),
    "workflows",
    "/api/workflows",
  );
  reader.count("/api/workflows", workflows.length);
  for (const item of workflows) {
    const id = requireId(item, "/api/workflows");
    const detail = objectFrom(
      await reader.get("/api/workflows/{id}", `/api/workflows/${seg(id)}`),
      "workflow",
      "/api/workflows/{id}",
    );
    const workflow = { ...item, ...detail };
    add("workflow", workflow, { id, scopeId: str(workflow.key), name: str(workflow.name) });
    const runs = await collectPages(
      reader,
      "/api/workflows/{id}/runs",
      RUN_PAGE,
      async (offset) => {
        const body = await reader.get(
          "/api/workflows/{id}/runs",
          `/api/workflows/${seg(id)}/runs?limit=${RUN_PAGE}&offset=${offset}`,
        );
        const page = isObject(body) && isObject(body.page) ? body.page : {};
        return {
          items: listFrom(body, "runs", "/api/workflows/{id}/runs"),
          total: totalFrom(body),
          hasMore: typeof page.hasMore === "boolean" ? page.hasMore : undefined,
          nextOffset: typeof page.nextOffset === "number" ? page.nextOffset : undefined,
        };
      },
    );
    for (const run of runs) {
      const runId = requireId(run, "/api/workflows/{id}/runs");
      const detail = await runDetail(reader, "/api/workflow-runs/{id}", runId, "steps");
      const full = { ...run, ...detail.run, steps: detail.steps, parent: detail.parent };
      add("workflow-run", full, { id: runId });
    }
  }

  // Schedules with full detail. The list hides completed one-time schedules by default.
  const schedules = listFrom(
    await reader.get("/api/schedules", "/api/schedules?hideCompleted=false"),
    "schedules",
    "/api/schedules",
  );
  reader.count("/api/schedules", schedules.length);
  for (const item of schedules) {
    const id = requireId(item, "/api/schedules");
    const detail = objectFrom(
      await reader.get("/api/schedules/{id}", `/api/schedules/${seg(id)}`),
      "schedule",
      "/api/schedules/{id}",
    );
    const schedule = { ...item, ...detail };
    add("schedule", schedule, { id, scopeId: str(schedule.key), name: str(schedule.name) });
  }

  // Extensions: detail, files, managed assets, dependent copies, versions and runs.
  const runIds = new Map<string, string>();
  const extensions = listFrom(
    await reader.get("/api/extensions", "/api/extensions"),
    "extensions",
    "/api/extensions",
  );
  reader.count("/api/extensions", extensions.length);
  for (const item of extensions) {
    const id = requireId(item, "/api/extensions");
    const body = await reader.get("/api/extensions/{id}", `/api/extensions/${seg(id)}`);
    if (!isObject(body))
      throw new InventoryError("GET /api/extensions/{id} did not return an object.", 3);
    const extension = { ...item, ...objectFrom(body, "extension", "/api/extensions/{id}") };
    const name = str(extension.name) ?? id;
    add(
      "extension",
      {
        ...extension,
        manifest: body.manifest,
        operations: body.operations,
        activeOperations: body.activeOperations,
      },
      { id, name },
    );
    /** A nested detail list. A missing key (older APIs) marks the route absent, not empty. */
    const nested = <T>(field: string, read: (value: unknown) => T[]): T[] => {
      const route = `/api/extensions/{id}#${field}`;
      if (!Object.hasOwn(body, field)) {
        reader.markAbsent(route);
        missingDetail.add(field);
        return [];
      }
      const list = read(body[field]);
      reader.count(route, list.length);
      return list;
    };
    const files = nested("files", extensionFiles);
    for (const file of files) {
      add("extension-file", file, { id: `${id}/${file.path}`, scopeId: name, name: file.path });
    }
    const assets = nested("assets", (value) => optionalList(value, "/api/extensions/{id} assets"));
    for (const asset of assets) {
      const assetKind = str(asset.kind) ?? "-";
      const assetId = str(asset.id) ?? "-";
      add("extension-asset", asset, {
        id: `${id}/${assetKind}/${assetId}`,
        scope: str(asset.scope),
        scopeId: name,
        name: `${assetKind}/${str(asset.name) ?? assetId}`,
      });
    }
    const copies = nested("dependentCopies", (value) =>
      optionalList(value, "/api/extensions/{id} dependentCopies"),
    );
    for (const copy of copies) {
      const copyKind = str(copy.kind) ?? "-";
      const copyId = str(copy.id) ?? "-";
      add("extension-dependent-copy", copy, {
        id: `${id}/${copyKind}/${copyId}`,
        scopeId: name,
        name: `${copyKind}/${str(copy.name) ?? copyId}`,
      });
    }
    const versions = listFrom(
      await reader.get("/api/extensions/{id}/versions", `/api/extensions/${seg(id)}/versions`),
      "versions",
      "/api/extensions/{id}/versions",
    );
    reader.count("/api/extensions/{id}/versions", versions.length);
    for (const entry of versions) {
      const number = typeof entry.version === "number" ? String(entry.version) : "-";
      add("extension-version", entry, { id: `${id}@${number}`, scopeId: name, name: number });
    }
    const runs = listFrom(
      await reader.get(
        "/api/extensions/{id}/runs",
        `/api/extensions/${seg(id)}/runs?limit=${EXTENSION_RUN_LIMIT}`,
      ),
      "runs",
      "/api/extensions/{id}/runs",
    );
    reader.count("/api/extensions/{id}/runs", runs.length);
    // The route has no offset: a full page may hide older runs.
    if (runs.length >= EXTENSION_RUN_LIMIT && options.extensionRunIds === undefined) {
      truncated.push(recordIdentity("extension-run", { scopeId: id }).slice(0, -1));
    }
    for (const run of runs) {
      const runId = requireId(run, "/api/extensions/{id}/runs");
      runIds.set(runId, id);
      add("extension-run", run, { id: runId, scopeId: id });
    }
  }
  // The old API cannot distinguish the retention limit from an incomplete result.
  // Only an independent, complete list can prove that a full page contains every run.
  const witness = options.extensionRunIds;
  if (witness !== undefined) {
    if (!isObject(witness) || Object.values(witness).some((id) => typeof id !== "string")) {
      throw new InventoryError(
        "Supply a JSON object that maps each run ID to its extension ID.",
        2,
      );
    }
    if (!sameValue(witness, Object.fromEntries(runIds))) {
      throw new InventoryError("The API and database extension run IDs differ.", 3);
    }
  }
  for (const field of [...missingDetail].sort()) {
    limits.push(`GET /api/extensions/{id} returns no ${field} on this API.`);
  }

  const replaced = await reader.get(
    "/api/extensions/replaced-assets",
    "/api/extensions/replaced-assets",
    {
      optional: true,
    },
  );
  if (replaced === undefined) {
    limits.push("GET /api/extensions/replaced-assets is absent on this API.");
  } else {
    const assets = listFrom(replaced, "assets", "/api/extensions/replaced-assets");
    reader.count("/api/extensions/replaced-assets", assets.length);
    for (const asset of assets) {
      const assetKind = str(asset.kind) ?? "-";
      const assetId = str(asset.assetId) ?? "-";
      add("replaced-asset", asset, {
        id: `${assetKind}/${assetId}`,
        scopeId: str(asset.extensionName),
        name: `${assetKind}/${str(asset.name) ?? assetId}`,
      });
    }
  }

  // Agents and each agent's visible skills.
  const agents = listFrom(await reader.get("/api/agents", "/api/agents"), "agents", "/api/agents");
  reader.count("/api/agents", agents.length);
  for (const item of agents) {
    const id = requireId(item, "/api/agents");
    const detail = objectFrom(
      await reader.get("/api/agents/{id}", `/api/agents/${seg(id)}`),
      "agent",
      "/api/agents/{id}",
    );
    const agent = { ...item, ...detail };
    const name = str(agent.name);
    add("agent", agent, { id, name });
    const body = await reader.get("/api/agents/{id}/skills", `/api/agents/${seg(id)}/skills`);
    const visible = listFrom(body, "skills", "/api/agents/{id}/skills");
    reader.count("/api/agents/{id}/skills", visible.length);
    const entries = visible
      .map((skill) => `${str(skill.name) ?? "-"}=${str(skill.id) ?? "-"}`)
      .sort();
    const signature = isObject(body) ? str(body.signature) : null;
    records.push({
      kind: "agent-visible-skills",
      id,
      identity: recordIdentity("agent-visible-skills", { name }),
      plain: {
        agentName: name,
        count: visible.length,
        serverSignature: signature,
        skills: entries,
      },
      digests: {
        skillScopes: keyedDigest(
          key,
          visible
            .map((skill) => [skill.id, skill.scope, skill.type, skill.isActive])
            .sort((a, b) => compareText(canonicalJson(a), canonicalJson(b))),
        ),
      },
      refs: [],
    });
  }

  const profiles = await reader.get("/api/agent-profiles", "/api/agent-profiles", {
    optional: true,
  });
  if (profiles === undefined) {
    limits.push("GET /api/agent-profiles is absent on this API.");
  } else {
    const list = listFrom(profiles, "profiles", "/api/agent-profiles");
    reader.count("/api/agent-profiles", list.length);
    for (const item of list) {
      const id = requireId(item, "/api/agent-profiles");
      const detail = objectFrom(
        await reader.get("/api/agent-profiles/{id}", `/api/agent-profiles/${seg(id)}`),
        "profile",
        "/api/agent-profiles/{id}",
      );
      const profile = { ...item, ...detail };
      add("agent-profile", profile, { id, name: str(profile.name) });
    }
  }

  const servers = listFrom(
    await reader.get("/api/mcp-servers", "/api/mcp-servers"),
    "servers",
    "/api/mcp-servers",
  );
  reader.count("/api/mcp-servers", servers.length);
  for (const server of servers) {
    add("mcp-server", server, {
      id: requireId(server, "/api/mcp-servers"),
      scope: str(server.scope),
      scopeId: str(server.ownerAgentId),
      name: str(server.name),
    });
  }

  const configs = listFrom(
    await reader.get("/api/config", "/api/config"),
    "configs",
    "/api/config",
  );
  reader.count("/api/config", configs.length);
  for (const config of configs) {
    add("config", config, {
      id: requireId(config, "/api/config"),
      scope: str(config.scope),
      scopeId: str(config.scopeId),
      name: str(config.key),
    });
  }

  // Work: tasks, approvals and script runs.
  const tasks = await collectPages(reader, "/api/tasks", TASK_PAGE, async (offset) => {
    const body = await reader.get(
      "/api/tasks",
      `/api/tasks?scope=all&includeHeartbeat=true&orderBy=createdAt&includeTotal=true&fields=full&limit=${TASK_PAGE}&offset=${offset}`,
    );
    return { items: listFrom(body, "tasks", "/api/tasks"), total: totalFrom(body) };
  });
  for (const task of tasks) add("task", task, { id: requireId(task, "/api/tasks") });

  const approvals = listFrom(
    await reader.get("/api/approval-requests", `/api/approval-requests?limit=${APPROVAL_LIMIT}`),
    "approvalRequests",
    "/api/approval-requests",
  );
  reader.count("/api/approval-requests", approvals.length);
  if (approvals.length >= APPROVAL_LIMIT) {
    truncated.push("approval-request|");
    limits.push(`Approval requests reached ${APPROVAL_LIMIT}. Older requests are not captured.`);
  }
  for (const approval of approvals) {
    add("approval-request", approval, { id: requireId(approval, "/api/approval-requests") });
  }

  const scriptRuns = await collectPages(
    reader,
    "/api/script-runs",
    SCRIPT_RUN_PAGE,
    async (offset) => {
      const body = await reader.get(
        "/api/script-runs",
        `/api/script-runs?limit=${SCRIPT_RUN_PAGE}&offset=${offset}`,
      );
      return { items: listFrom(body, "runs", "/api/script-runs"), total: totalFrom(body) };
    },
  );
  for (const run of scriptRuns) {
    const runId = requireId(run, "/api/script-runs");
    const detail = await runDetail(reader, "/api/script-runs/{id}", runId, "journal");
    add("script-run", { ...run, ...detail.run, journal: detail.journal }, { id: runId });
  }

  records.sort((a, b) => compareText(recordKey(a), recordKey(b)));
  for (let index = 1; index < records.length; index++) {
    if (recordKey(records[index - 1]!) === recordKey(records[index]!)) {
      throw new InventoryError(`The API returned one ${records[index]!.kind} record twice.`, 3);
    }
  }
  return {
    format: INVENTORY_FORMAT,
    label: options.label ?? null,
    capturedAt: (options.now ?? (() => new Date()))().toISOString(),
    keyId: inventoryKeyId(key),
    server: { origin: origin.origin, version },
    coverage: { routes: sortObject(reader.routes), limits, truncated: truncated.sort() },
    records,
  };
}

function sortObject<T>(value: Record<string, T>): Record<string, T> {
  return Object.fromEntries(Object.entries(value).sort(([a], [b]) => compareText(a, b)));
}

// ─── CLI ─────────────────────────────────────────────────────────────────────

const USAGE = `usage:
  SWARM_API_KEY=... ASSET_INVENTORY_KEY_FILE=<key> bun --no-env-file scripts/extensions/asset-inventory.ts \\
    --api http://127.0.0.1:PORT --out <inventory.json> [--label <text>] [--extension-run-ids <file>]
  [ASSET_INVENTORY_KEY_FILE=<key>] bun --no-env-file scripts/extensions/asset-inventory.ts \\
    --before <a.json> --after <b.json> [--expect <expected.json>] [--report <report.json>]`;

/** Creates the file exclusively with mode 0600. An existing file is an error. */
function writePrivateFile(path: string, content: string): void {
  let fd: number;
  try {
    fd = openSync(path, "wx", 0o600);
  } catch (error) {
    const code = isObject(error) && typeof error.code === "string" ? error.code : "error";
    throw new InventoryError(`Cannot create ${path} (${code}). Choose a new private path.`, 2);
  }
  try {
    const stat = fstatSync(fd);
    if ((stat.mode & 0o077) !== 0)
      throw new InventoryError(`${path} is not private (mode 0600).`, 2);
    writeSync(fd, content);
  } finally {
    closeSync(fd);
  }
}

function readJsonFile(path: string, label: string): unknown {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    throw new InventoryError(`Cannot read ${label} file ${path}.`, 2);
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new InventoryError(`${label} file ${path} is not JSON.`, 2);
  }
}

function sameKeyId(a: string, b: string): boolean {
  const left = Buffer.from(a, "hex");
  const right = Buffer.from(b, "hex");
  return left.length === right.length && timingSafeEqual(left, right);
}

function envKey(): Uint8Array | null {
  const path = process.env.ASSET_INVENTORY_KEY_FILE;
  return path ? readInventoryKeyFile(path) : null;
}

async function runCapture(values: Record<string, string | undefined>): Promise<number> {
  if (!values.api || !values.out)
    throw new InventoryError(`Capture needs --api and --out.\n${USAGE}`, 2);
  assertLocalApi(values.api);
  const proxies = PROXY_ENV.filter((name) => process.env[name]);
  if (proxies.length > 0) {
    throw new InventoryError(`Unset proxy variables before capture: ${proxies.join(", ")}.`, 2);
  }
  const apiKey = process.env.SWARM_API_KEY;
  if (!apiKey) throw new InventoryError("Set SWARM_API_KEY to the local API key.", 2);
  const key = envKey();
  if (!key)
    throw new InventoryError("Set ASSET_INVENTORY_KEY_FILE to the shared 32-byte key file.", 2);
  const inventory = await captureInventory({
    api: values.api,
    apiKey,
    key,
    label: values.label ?? null,
    extensionRunIds:
      values["extension-run-ids"] === undefined
        ? undefined
        : readJsonFile(values["extension-run-ids"], "extension run IDs"),
  });
  writePrivateFile(values.out, `${JSON.stringify(inventory, null, 2)}\n`);
  const byKind: Record<string, number> = {};
  for (const record of inventory.records) byKind[record.kind] = (byKind[record.kind] ?? 0) + 1;
  console.log(
    JSON.stringify({
      ok: true,
      mode: "capture",
      out: values.out,
      label: inventory.label,
      version: inventory.server.version,
      records: inventory.records.length,
      byKind: sortObject(byKind),
      limits: inventory.coverage.limits.length,
    }),
  );
  return 0;
}

function runCompare(values: Record<string, string | undefined>): number {
  if (!values.before || !values.after) {
    throw new InventoryError(`Compare needs --before and --after.\n${USAGE}`, 2);
  }
  const before = parseInventory(readJsonFile(values.before, "before"), "before");
  const after = parseInventory(readJsonFile(values.after, "after"), "after");
  if (!sameKeyId(before.keyId, after.keyId)) {
    throw new InventoryError(
      "The inventories use different keys. Capture both with one key file.",
      2,
    );
  }
  const key = envKey();
  if (key && !sameKeyId(inventoryKeyId(key), before.keyId)) {
    throw new InventoryError("ASSET_INVENTORY_KEY_FILE does not match the inventory key.", 2);
  }
  const rules = values.expect ? parseExpectations(readJsonFile(values.expect, "expect")) : [];
  const differences = compareInventories(before, after);
  const result = applyExpectations(differences, rules);
  const ok = result.unexplained.length === 0 && result.unusedRules.length === 0;
  if (values.report) {
    const report = {
      format: REPORT_FORMAT,
      ok,
      before: {
        label: before.label,
        capturedAt: before.capturedAt,
        version: before.server.version,
      },
      after: { label: after.label, capturedAt: after.capturedAt, version: after.server.version },
      summary: {
        differences: differences.length,
        explained: result.explained.length,
        unexplained: result.unexplained.length,
        unusedRules: result.unusedRules.length,
      },
      unexplained: result.unexplained,
      unusedRules: result.unusedRules,
      explained: result.explained,
      coverageLimits: { before: before.coverage.limits, after: after.coverage.limits },
    };
    writePrivateFile(values.report, `${JSON.stringify(report, null, 2)}\n`);
  }
  console.log(
    JSON.stringify({
      ok,
      mode: "compare",
      differences: differences.length,
      explained: result.explained.length,
      unexplained: result.unexplained.length,
      unusedRules: result.unusedRules.length,
      report: values.report ?? null,
    }),
  );
  // Kinds and field paths only: IDs, identities and values can hold names, so they stay in the report.
  result.unexplained.slice(0, 20).forEach((diff, index) => {
    console.error(
      `unexplained[${index}] ${diff.change} ${diff.kind}${diff.field ? ` ${diff.field}` : ""}`,
    );
  });
  if (result.unexplained.length > 20) console.error(`... ${result.unexplained.length - 20} more`);
  return ok ? 0 : 1;
}

export async function main(argv: string[]): Promise<number> {
  let values: Record<string, string | boolean | undefined>;
  try {
    ({ values } = parseArgs({
      args: argv,
      strict: true,
      allowPositionals: false,
      options: {
        api: { type: "string" },
        out: { type: "string" },
        label: { type: "string" },
        "extension-run-ids": { type: "string" },
        before: { type: "string" },
        after: { type: "string" },
        expect: { type: "string" },
        report: { type: "string" },
        help: { type: "boolean" },
      },
    }));
  } catch (error) {
    console.error(`${error instanceof Error ? error.message : "invalid arguments"}\n${USAGE}`);
    return 2;
  }
  if (values.help) {
    console.log(USAGE);
    return 0;
  }
  const strings = values as Record<string, string | undefined>;
  const capture =
    strings.api !== undefined ||
    strings.out !== undefined ||
    strings.label !== undefined ||
    strings["extension-run-ids"] !== undefined;
  const compare = ["before", "after", "expect", "report"].some(
    (name) => strings[name] !== undefined,
  );
  try {
    if (capture && compare)
      throw new InventoryError(`Use capture or compare options, not both.\n${USAGE}`, 2);
    if (capture) return await runCapture(strings);
    if (compare) return runCompare(strings);
    throw new InventoryError(USAGE, 2);
  } catch (error) {
    if (error instanceof InventoryError) {
      console.error(error.message);
      return error.exitCode;
    }
    console.error(`Unexpected failure (${errorLabel(error)}).`);
    return 3;
  }
}

if (import.meta.main) {
  process.exit(await main(process.argv.slice(2)));
}
