/**
 * Pure helpers for `grok_oauth` / `grok_oauth_<n>` swarm_config keys.
 *
 * Mirrors `src/providers/codex-oauth/env-keys.ts` and
 * `src/providers/antigravity-oauth/env-keys.ts`: SuperGrok OAuth sessions live
 * as encrypted global swarm_config rows (`grok_oauth_0`, `grok_oauth_1`, ...)
 * and never enter child process envs. Readers that only need to know whether a
 * pool exists read the non-secret `GROK_OAUTH_POOL_SLOTS` count instead.
 */

export const GROK_OAUTH_POOL_SLOTS_ENV = "GROK_OAUTH_POOL_SLOTS";
export const GROK_OAUTH_SLOT_KEY_RE = /^grok_oauth_(\d+)$/;
export const GROK_OAUTH_CONFIG_KEY_RE = /^grok_oauth(_(\d+))?$/;

const MASKED_SECRET_VALUE = "***";

export function isGrokOAuthConfigKey(key: string): boolean {
  return GROK_OAUTH_CONFIG_KEY_RE.test(key);
}

/**
 * Count usable `grok_oauth_<n>` slots in a config list. A legacy
 * `grok_oauth` row counts as slot 0 when no `grok_oauth_0` row has a value,
 * matching `loadAllGrokOAuthSlots()`.
 */
export function countGrokOAuthPoolSlots(
  configs: ReadonlyArray<{
    key: string;
    value?: string | null;
    isSecret?: boolean;
    exportToEnv?: boolean;
  }>,
): number {
  const slots = new Set<number>();
  let hasLegacy = false;
  for (const row of configs) {
    if (row.exportToEnv === false) continue;
    const value = row.value?.trim();
    if (!value || (row.isSecret && value === MASKED_SECRET_VALUE)) continue;
    if (row.key === "grok_oauth") {
      hasLegacy = true;
      continue;
    }
    const match = GROK_OAUTH_SLOT_KEY_RE.exec(row.key);
    if (match) slots.add(Number(match[1]));
  }
  if (hasLegacy && !slots.has(0)) slots.add(0);
  return slots.size;
}

/**
 * True when the config loader recorded at least one usable pool slot, or when
 * raw `grok_oauth_<n>` entries are present in a test env.
 */
export function hasGrokOAuthPoolSlots(env: Record<string, string | undefined>): boolean {
  if (Number(env[GROK_OAUTH_POOL_SLOTS_ENV] ?? 0) > 0) return true;
  for (const [key, value] of Object.entries(env)) {
    if (!GROK_OAUTH_CONFIG_KEY_RE.test(key)) continue;
    if (typeof value === "string" && value.trim().length > 0) return true;
  }
  return false;
}

/** Return a shallow copy of `env` with every `grok_oauth` / `grok_oauth_<n>` key removed. */
export function stripGrokOAuthPoolKeys(
  env: Record<string, string | undefined>,
): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(env)) {
    if (GROK_OAUTH_CONFIG_KEY_RE.test(key)) continue;
    out[key] = value;
  }
  return out;
}
