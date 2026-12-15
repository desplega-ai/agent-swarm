/**
 * `$GROK_HOME/auth.json` helpers.
 *
 * The xAI Grok CLI owns the schema of `auth.json`; it is undocumented and may
 * change between releases. The swarm therefore treats the file as an opaque
 * JSON object: it never reads individual fields, only round-trips the object
 * and derives a non-secret tracking suffix from its token-ish strings.
 */

import { createHash } from "node:crypto";
import { chmod, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { registerVolatileSecret } from "../../utils/secret-scrubber";

export const GROK_AUTH_JSON_FILE = "auth.json";

/** The opaque `auth.json` payload. */
export type GrokAuthJson = Record<string, unknown>;

export function grokAuthJsonPath(grokHome: string): string {
  return join(grokHome, GROK_AUTH_JSON_FILE);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** Parse an auth.json payload (object or JSON string). Returns null when unusable. */
export function parseGrokAuthJson(raw: unknown): GrokAuthJson | null {
  let value = raw;
  if (typeof raw === "string") {
    try {
      value = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  return isRecord(value) && Object.keys(value).length > 0 ? value : null;
}

/** Read `$GROK_HOME/auth.json`, or null when absent/unparseable. */
export async function readGrokAuthJson(grokHome: string): Promise<GrokAuthJson | null> {
  try {
    return parseGrokAuthJson(await readFile(grokAuthJsonPath(grokHome), "utf8"));
  } catch {
    return null;
  }
}

/** Write `$GROK_HOME/auth.json` with owner-only permissions. */
export async function writeGrokAuthJson(grokHome: string, auth: GrokAuthJson): Promise<void> {
  const path = grokAuthJsonPath(grokHome);
  await writeFile(path, `${JSON.stringify(auth, null, 2)}\n`, { mode: 0o600 });
  // writeFile's mode is filtered by the umask; auth.json must stay owner-only.
  await chmod(path, 0o600);
}

/** Every string that looks like token material in the payload. */
export function grokAuthTokenMaterial(auth: GrokAuthJson): string[] {
  const found: string[] = [];
  const walk = (value: unknown, key: string) => {
    if (typeof value === "string") {
      if (/token|secret|key/i.test(key) && value.length >= 8) found.push(value);
      return;
    }
    if (Array.isArray(value)) {
      value.forEach((entry, index) => {
        walk(entry, `${key}[${index}]`);
      });
      return;
    }
    if (isRecord(value)) {
      for (const [childKey, child] of Object.entries(value)) walk(child, childKey);
    }
  };
  for (const [key, value] of Object.entries(auth)) walk(value, key);
  return found;
}

/**
 * Account-ish strings that survive an access/refresh token rotation, so the
 * slot's tracking suffix (and its bench marker) stays the same across a
 * refresh. The auth.json schema is the CLI's, so this is a best-effort scan.
 */
function grokAuthIdentityMaterial(auth: GrokAuthJson): string[] {
  const found: string[] = [];
  const walk = (value: unknown, key: string) => {
    if (typeof value === "string") {
      if (/email|account|user|sub$|subject|org|team|workspace|principal/i.test(key)) {
        found.push(`${key}=${value}`);
      }
      return;
    }
    if (Array.isArray(value)) {
      value.forEach((entry) => {
        walk(entry, key);
      });
      return;
    }
    if (isRecord(value)) {
      for (const [childKey, child] of Object.entries(value)) walk(child, childKey);
    }
  };
  for (const [key, value] of Object.entries(auth)) walk(value, key);
  return found.sort();
}

/**
 * Stable, non-secret 5-character suffix for pool tracking and UI display:
 * `<hash>-<slot>`, mirroring `deriveCodexKeySuffix` and
 * `deriveAntigravityKeySuffix`. Two logins by the same account in different
 * slots never share a status row or bench marker. An account identity in the
 * payload wins over token material so a refresh keeps the same suffix.
 */
export function deriveGrokKeySuffix(auth: GrokAuthJson, slot: number): string {
  const identity = grokAuthIdentityMaterial(auth);
  const material = identity.length > 0 ? identity : grokAuthTokenMaterial(auth);
  const seed = material.length > 0 ? material.join("\0") : JSON.stringify(auth);
  const digest = createHash("sha256").update(`grok:${slot}:${seed}`).digest("base64url");
  return `${digest.slice(0, 5)}-${slot}`;
}

/** Register token material with the volatile secret scrubber. */
export function registerGrokCredentialSecrets(auth: GrokAuthJson): void {
  for (const token of grokAuthTokenMaterial(auth)) {
    registerVolatileSecret(token, "grok-oauth-token");
  }
}

/** Replace this payload's token material in `text`, then scrub known secrets. */
export function redactGrokTokens(text: string, auth: GrokAuthJson): string {
  let out = text;
  for (const token of grokAuthTokenMaterial(auth)) {
    const forms = new Set([token, encodeURIComponent(token), JSON.stringify(token).slice(1, -1)]);
    for (const form of forms) out = out.split(form).join("[REDACTED:grok_oauth_token]");
  }
  return out;
}

/** True when two payloads differ in any field (order-insensitive via JSON). */
export function grokAuthJsonChanged(a: GrokAuthJson | null, b: GrokAuthJson | null): boolean {
  if (a === null || b === null) return a !== b;
  return stableStringify(a) !== stableStringify(b);
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  if (isRecord(value)) {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}
