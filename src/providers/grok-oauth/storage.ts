/**
 * Config store persistence for Grok (SuperGrok) OAuth credentials.
 *
 * Mirrors `src/providers/codex-oauth/storage.ts` and
 * `src/providers/antigravity-oauth/storage.ts`: credentials are opaque
 * `auth.json` payloads stored as encrypted global `swarm_config` entries keyed
 * `grok_oauth_0`, `grok_oauth_1`, ... The runner materialises the selected
 * slot into the per-session `$GROK_HOME`, and the adapter writes a refreshed
 * payload back to its originating slot under a `grok:<slot>` refresh lock.
 */

import {
  deriveGrokKeySuffix,
  type GrokAuthJson,
  grokAuthJsonChanged,
  parseGrokAuthJson,
  redactGrokTokens,
} from "./auth-json";

export const GROK_OAUTH_KEY_LEGACY = "grok_oauth";
export const MAX_GROK_OAUTH_SLOT = 100;

/** Refresh-lock TTL/wait mirrors the Codex pool (`src/oauth/ensure-token.ts`). */
const REFRESH_LOCK_TTL_MS = 2 * 60 * 1000;
const REFRESH_LOCK_WAIT_MS = 30 * 1000;
const REFRESH_LOCK_POLL_MS = 250;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function grokOAuthKeyForSlot(slot: number): string {
  return `grok_oauth_${slot}`;
}

/** The `oauth_refresh_locks` key that serialises refreshes of one slot. */
export function grokRefreshLockKey(slot: number): string {
  return `grok:${slot}`;
}

async function acquireGrokRefreshLock(
  apiUrl: string,
  apiKey: string,
  slot: number,
): Promise<string | null> {
  const res = await fetch(`${apiUrl}/api/oauth/refresh-locks/${grokRefreshLockKey(slot)}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({ ttlMs: REFRESH_LOCK_TTL_MS }),
  });
  if (res.status === 409) return null;
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(
      `Failed to acquire grok-oauth refresh lock (slot ${slot}): HTTP ${res.status} ${text}`,
    );
  }
  const data = (await res.json()) as { owner: string };
  return data.owner;
}

async function releaseGrokRefreshLock(
  apiUrl: string,
  apiKey: string,
  slot: number,
  owner: string,
): Promise<void> {
  try {
    await fetch(`${apiUrl}/api/oauth/refresh-locks/${grokRefreshLockKey(slot)}`, {
      method: "DELETE",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({ owner }),
    });
  } catch (err) {
    console.error(`[grok-oauth] Failed to release refresh lock for slot ${slot} (non-fatal):`, err);
  }
}

export interface GrokOAuthSlotRecord {
  slot: number;
  auth: GrokAuthJson;
  lastUpdatedAt?: string;
}

export async function loadAllGrokOAuthSlots(
  apiUrl: string,
  apiKey: string,
  options: { throwOnError?: boolean } = {},
): Promise<GrokOAuthSlotRecord[]> {
  let res: Response;
  try {
    // Always read only global rows so an agent-scoped grok_oauth_<n> row can
    // never shadow a global pool slot or leak back into global storage on refresh.
    res = await fetch(`${apiUrl}/api/config?scope=global&includeSecrets=true`, {
      headers: { Authorization: `Bearer ${apiKey}` },
    });
  } catch (err) {
    if (options.throwOnError) throw err;
    return [];
  }

  if (!res.ok) {
    if (options.throwOnError)
      throw new Error(`Failed to load Grok OAuth slots: HTTP ${res.status}`);
    return [];
  }

  const data = (await res.json()) as {
    configs?: Array<{ key: string; value: string; scope?: string; lastUpdatedAt?: string }>;
  };
  const globalConfigs = (data.configs ?? []).filter(
    (entry) => entry.scope === undefined || entry.scope === "global",
  );
  const slotPattern = /^grok_oauth_(\d+)$/;
  const results: GrokOAuthSlotRecord[] = [];
  let hasSlot0 = false;

  for (const entry of globalConfigs) {
    const match = slotPattern.exec(entry.key);
    if (!match || !entry.value) continue;
    const slot = Number(match[1]);
    if (slot === 0) hasSlot0 = true;
    const auth = parseGrokAuthJson(entry.value);
    if (auth) {
      results.push({
        slot,
        auth,
        ...(entry.lastUpdatedAt ? { lastUpdatedAt: entry.lastUpdatedAt } : {}),
      });
    }
  }

  if (!hasSlot0) {
    const legacyEntry = globalConfigs.find((c) => c.key === GROK_OAUTH_KEY_LEGACY);
    if (legacyEntry?.value) {
      const auth = parseGrokAuthJson(legacyEntry.value);
      if (auth) {
        results.push({
          slot: 0,
          auth,
          ...(legacyEntry.lastUpdatedAt ? { lastUpdatedAt: legacyEntry.lastUpdatedAt } : {}),
        });
      }
    }
  }

  return results.sort((a, b) => a.slot - b.slot);
}

export async function loadGrokOAuthSlotRecord(
  apiUrl: string,
  apiKey: string,
  slot = 0,
): Promise<GrokOAuthSlotRecord | null> {
  const slots = await loadAllGrokOAuthSlots(apiUrl, apiKey);
  return slots.find((s) => s.slot === slot) ?? null;
}

export async function loadGrokOAuth(
  apiUrl: string,
  apiKey: string,
  slot = 0,
): Promise<GrokAuthJson | null> {
  return (await loadGrokOAuthSlotRecord(apiUrl, apiKey, slot))?.auth ?? null;
}

/** Store a fresh login (operator key, `PUT /api/config`). */
export async function storeGrokOAuth(
  apiUrl: string,
  apiKey: string,
  auth: GrokAuthJson,
  slot = 0,
): Promise<void> {
  const key = grokOAuthKeyForSlot(slot);
  const redact = (text: string) => redactGrokTokens(text, auth);
  let res: Response;
  try {
    res = await fetch(`${apiUrl}/api/config`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        scope: "global",
        key,
        value: JSON.stringify(auth),
        isSecret: true,
        description: `Grok SuperGrok OAuth credentials slot ${slot} (stored by grok-login)`,
      }),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to store ${key} config: ${redact(message)}`);
  }
  if (!res.ok) {
    const text = redact(await res.text().catch(() => ""));
    throw new Error(`Failed to store ${key} config: HTTP ${res.status} ${text}`);
  }
}

/**
 * Persist a refreshed payload to one slot while holding its refresh lock.
 * Uses the agent-writable route (see `src/http/grok-oauth-slots.ts`).
 */
/** Atomically allocate the next free global slot and store a fresh login. */
export async function allocateAndStoreGrokOAuth(
  apiUrl: string,
  apiKey: string,
  auth: GrokAuthJson,
): Promise<{ slot: number; key: string }> {
  const redact = (text: string) => redactGrokTokens(text, auth);
  let res: Response;
  try {
    res = await fetch(`${apiUrl}/api/grok-oauth/slots`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({ auth }),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to allocate grok_oauth slot: ${redact(message)}`);
  }
  if (!res.ok) {
    const text = redact(await res.text().catch(() => ""));
    throw new Error(`Failed to allocate grok_oauth slot: HTTP ${res.status} ${text}`);
  }
  return (await res.json()) as { slot: number; key: string };
}

export async function storeRefreshedGrokOAuth(
  apiUrl: string,
  apiKey: string,
  auth: GrokAuthJson,
  slot: number,
  lockOwner: string,
  precondition?: { expectedUpdatedAt?: string; expectedAuth?: GrokAuthJson },
): Promise<void> {
  const key = grokOAuthKeyForSlot(slot);
  const redact = (text: string) => redactGrokTokens(text, auth);
  let res: Response;
  try {
    res = await fetch(`${apiUrl}/api/grok-oauth/slots/${slot}/credentials`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        lockOwner,
        auth,
        ...(precondition?.expectedUpdatedAt
          ? { expectedUpdatedAt: precondition.expectedUpdatedAt }
          : {}),
        ...(precondition?.expectedAuth ? { expectedAuth: precondition.expectedAuth } : {}),
      }),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to store ${key} config: ${redact(message)}`);
  }
  if (!res.ok) {
    const text = redact(await res.text().catch(() => ""));
    throw new Error(`Failed to store ${key} config: HTTP ${res.status} ${text}`);
  }
}

/**
 * Write a session's possibly-refreshed `auth.json` back to the slot it came
 * from, and only that slot.
 *
 * The Grok CLI may rotate the refresh token in place. Two concurrent sessions
 * on one slot would then each hold a token the other invalidated, so the
 * write-back is serialised by the `grok:<slot>` lock and re-reads the stored
 * payload first: when another session already persisted a newer payload, this
 * session's file is stale and is discarded instead of overwriting it.
 *
 * Best-effort: a failure never fails the task that already ran.
 */
export async function persistGrokOAuthAfterSession(
  apiUrl: string,
  apiKey: string,
  slot: number,
  initialAuth: GrokAuthJson,
  currentAuth: GrokAuthJson | null,
): Promise<void> {
  if (!currentAuth || !grokAuthJsonChanged(initialAuth, currentAuth)) return;

  const waitStartedAt = Date.now();
  for (;;) {
    let owner: string | null = null;
    try {
      owner = await acquireGrokRefreshLock(apiUrl, apiKey, slot);
    } catch (err) {
      console.error(
        `[grok-oauth] Could not acquire refresh lock for slot ${slot} (non-fatal):`,
        err,
      );
      return;
    }
    if (!owner) {
      if (Date.now() - waitStartedAt > REFRESH_LOCK_WAIT_MS) {
        console.error(
          `[grok-oauth] Timed out waiting for slot ${slot} refresh lock; discarding refresh`,
        );
        return;
      }
      await sleep(REFRESH_LOCK_POLL_MS);
      continue;
    }

    try {
      const record = await loadGrokOAuthSlotRecord(apiUrl, apiKey, slot);
      if (!record || grokAuthJsonChanged(record.auth, initialAuth)) {
        console.log(
          `[grok-oauth] Slot ${slot} was refreshed by another session; keeping its newer credentials`,
        );
        return;
      }
      await storeRefreshedGrokOAuth(apiUrl, apiKey, currentAuth, slot, owner, {
        expectedUpdatedAt: record.lastUpdatedAt,
        expectedAuth: initialAuth,
      });
      console.log(
        `[grok-oauth] Persisted refreshed credentials to slot ${slot} [${deriveGrokKeySuffix(currentAuth, slot)}]`,
      );
      return;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(
        `[grok-oauth] Failed to persist refreshed slot ${slot} (non-fatal): ${message}`,
      );
      return;
    } finally {
      await releaseGrokRefreshLock(apiUrl, apiKey, slot, owner);
    }
  }
}
