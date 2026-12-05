/**
 * Pure helpers for `antigravity_oauth` / `antigravity_oauth_<n>` swarm_config keys.
 *
 * Mirrors `src/providers/codex-oauth/env-keys.ts`: multi-slot Antigravity OAuth
 * credentials live as encrypted global swarm_config rows (`antigravity_oauth_0`,
 * `antigravity_oauth_1`, ...) and never enter child process envs. Readers that
 * only need to know whether a pool exists read the non-secret
 * `ANTIGRAVITY_OAUTH_POOL_SLOTS_ENV` count instead.
 */

export const ANTIGRAVITY_OAUTH_POOL_SLOTS_ENV = "ANTIGRAVITY_OAUTH_POOL_SLOTS";
export const ANTIGRAVITY_OAUTH_SLOT_KEY_RE = /^antigravity_oauth_(\d+)$/;
export const ANTIGRAVITY_OAUTH_CONFIG_KEY_RE = /^antigravity_oauth(_(\d+))?$/;

const MASKED_SECRET_VALUE = "***";

export function isAntigravityOAuthConfigKey(key: string): boolean {
  return ANTIGRAVITY_OAUTH_CONFIG_KEY_RE.test(key);
}

/**
 * Count usable `antigravity_oauth_<n>` slots in a config list.
 * A legacy `antigravity_oauth` row counts as slot 0 when no `antigravity_oauth_0`
 * row has a value, matching `loadAllAntigravityOAuthSlots()`.
 */
export function countAntigravityOAuthPoolSlots(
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
    if (row.key === "antigravity_oauth") {
      hasLegacy = true;
      continue;
    }
    const match = ANTIGRAVITY_OAUTH_SLOT_KEY_RE.exec(row.key);
    if (match) slots.add(Number(match[1]));
  }
  if (hasLegacy && !slots.has(0)) slots.add(0);
  return slots.size;
}

/**
 * True when the config loader recorded at least one usable pool slot, OR when
 * raw `antigravity_oauth_<n>` entries are present in a test env.
 */
export function hasAntigravityOAuthPoolSlots(env: Record<string, string | undefined>): boolean {
  if (Number(env[ANTIGRAVITY_OAUTH_POOL_SLOTS_ENV] ?? 0) > 0) return true;
  for (const [key, value] of Object.entries(env)) {
    if (!ANTIGRAVITY_OAUTH_CONFIG_KEY_RE.test(key)) continue;
    if (typeof value === "string" && value.trim().length > 0) return true;
  }
  return false;
}

/**
 * Return a shallow copy of `env` with every `antigravity_oauth` /
 * `antigravity_oauth_<n>` key removed.
 */
export function stripAntigravityOAuthPoolKeys(
  env: Record<string, string | undefined>,
): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(env)) {
    if (ANTIGRAVITY_OAUTH_CONFIG_KEY_RE.test(key)) continue;
    out[key] = value;
  }
  return out;
}
