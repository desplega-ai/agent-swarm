/**
 * Config store persistence for Antigravity OAuth credentials.
 *
 * Mirrors `src/providers/codex-oauth/storage.ts`: credentials are stored as
 * encrypted global `swarm_config` entries keyed as `antigravity_oauth_0`,
 * `antigravity_oauth_1`, etc.
 */

import { parseAntigravityCredentials, redactAntigravityTokens } from "./token-file.js";
import type { AntigravityOAuthCredentials } from "./types.js";

const ANTIGRAVITY_OAUTH_KEY_LEGACY = "antigravity_oauth";
export const MAX_ANTIGRAVITY_OAUTH_SLOT = 100;

export function antigravityOAuthKeyForSlot(slot: number): string {
  return `antigravity_oauth_${slot}`;
}

export async function loadAllAntigravityOAuthSlots(
  apiUrl: string,
  apiKey: string,
  options: { throwOnError?: boolean } = {},
): Promise<Array<{ slot: number; creds: AntigravityOAuthCredentials }>> {
  let res: Response;
  try {
    res = await fetch(`${apiUrl}/api/config/resolved?includeSecrets=true`, {
      headers: { Authorization: `Bearer ${apiKey}` },
    });
  } catch (err) {
    if (options.throwOnError) throw err;
    return [];
  }

  if (!res.ok) {
    if (options.throwOnError) {
      throw new Error(`Failed to load Antigravity OAuth slots: HTTP ${res.status}`);
    }
    return [];
  }

  const data = (await res.json()) as { configs?: Array<{ key: string; value: string }> };
  const slotPattern = /^antigravity_oauth_(\d+)$/;
  const results: Array<{ slot: number; creds: AntigravityOAuthCredentials }> = [];
  let hasSlot0 = false;

  for (const entry of data.configs ?? []) {
    const match = slotPattern.exec(entry.key);
    if (!match || !entry.value) continue;
    const slot = Number(match[1]);
    if (slot === 0) hasSlot0 = true;
    const parsed = parseAntigravityCredentials(entry.value);
    if (parsed) results.push({ slot, creds: parsed });
  }

  if (!hasSlot0) {
    const legacyEntry = data.configs?.find((c) => c.key === ANTIGRAVITY_OAUTH_KEY_LEGACY);
    if (legacyEntry?.value) {
      const parsed = parseAntigravityCredentials(legacyEntry.value);
      if (parsed) results.push({ slot: 0, creds: parsed });
    }
  }

  return results.sort((a, b) => a.slot - b.slot);
}

export async function loadAntigravityOAuth(
  apiUrl: string,
  apiKey: string,
  slot = 0,
): Promise<AntigravityOAuthCredentials | null> {
  const slots = await loadAllAntigravityOAuthSlots(apiUrl, apiKey);
  return slots.find((s) => s.slot === slot)?.creds ?? null;
}

export async function storeAntigravityOAuth(
  apiUrl: string,
  apiKey: string,
  creds: AntigravityOAuthCredentials,
  slot = 0,
): Promise<void> {
  const key = antigravityOAuthKeyForSlot(slot);
  const redact = (text: string) =>
    redactAntigravityTokens(text, [creds.token.access_token, creds.token.refresh_token]);
  let res: Response;
  try {
    res = await fetch(`${apiUrl}/api/config`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        scope: "global",
        key,
        value: JSON.stringify(creds),
        isSecret: true,
        description: `Antigravity Google OAuth credentials slot ${slot} (stored by antigravity-login)`,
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
