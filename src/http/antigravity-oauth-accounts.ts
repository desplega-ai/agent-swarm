import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import { decryptSecret, getEncryptionKey } from "../be/crypto";
import {
  deleteSwarmConfigByKey,
  getKeyStatuses,
  recordKeyValidation,
  upsertSwarmConfig,
} from "../be/db";
import { getStorage } from "../be/storage";
import {
  antigravityOAuthKeyForSlot,
  MAX_ANTIGRAVITY_OAUTH_SLOT,
} from "../providers/antigravity-oauth/storage";
import {
  deriveAntigravityKeySuffix,
  parseAntigravityCredentials,
  registerAntigravityCredentialSecrets,
} from "../providers/antigravity-oauth/token-file";
import { ensureConfigAdmin, requestSecretReadScope, runConfigWriteSideEffects } from "./config";
import { route } from "./route-def";
import { jsonError } from "./utils";

export const AntigravityAccountSchema = z.object({
  slot: z.number().int().min(0),
  configKey: z.string(),
  suffix: z.string().nullable(),
  email: z.string().nullable(),
  authMethod: z.enum(["consumer", "enterprise", "gcp"]).nullable(),
  tier: z.string().nullable(),
  status: z.enum(["ok", "needs_login", "unchecked"]),
});
export type AntigravityAccount = z.infer<typeof AntigravityAccountSchema>;

export const AntigravityAccountsResponseSchema = z.object({
  accounts: z.array(AntigravityAccountSchema),
});
export type AntigravityAccountsResponse = z.infer<typeof AntigravityAccountsResponseSchema>;

export const CreateAntigravityAccountResponseSchema = z.object({
  slot: z.number().int().min(0).max(MAX_ANTIGRAVITY_OAUTH_SLOT),
  configKey: z.string(),
  duplicateSlots: z.array(z.number().int().min(0)),
  accounts: z.array(AntigravityAccountSchema),
});

const listAccounts = route({
  method: "get",
  path: "/api/antigravity-oauth/accounts",
  pattern: ["api", "antigravity-oauth", "accounts"],
  summary: "List stored Antigravity Google accounts",
  tags: ["Antigravity OAuth"],
  rbac: { permission: "config.read.secrets" },
  responses: {
    200: { description: "Stored account metadata", schema: AntigravityAccountsResponseSchema },
    403: { description: "Caller cannot read all secrets" },
  },
});

const createAccount = route({
  method: "post",
  path: "/api/antigravity-oauth/accounts",
  pattern: ["api", "antigravity-oauth", "accounts"],
  summary: "Store an Antigravity Google account, allocating the first free slot atomically",
  tags: ["Antigravity OAuth"],
  rbac: { permission: "config.write.any" },
  bodyRequired: true,
  body: z.object({
    credentials: z.union([z.string().min(1), z.record(z.string(), z.unknown())]),
    slot: z.number().int().min(0).max(MAX_ANTIGRAVITY_OAUTH_SLOT).optional(),
  }),
  responses: {
    200: {
      description: "Stored account slot and updated account list",
      schema: CreateAntigravityAccountResponseSchema,
    },
    400: { description: "Invalid Antigravity OAuth credentials payload" },
    403: { description: "Config administration and permission to read all secrets required" },
    409: { description: "No Antigravity OAuth slots are available" },
  },
});

const deleteAccount = route({
  method: "delete",
  path: "/api/antigravity-oauth/accounts/{slot}",
  pattern: ["api", "antigravity-oauth", "accounts", null],
  summary: "Remove a stored Antigravity Google account",
  tags: ["Antigravity OAuth"],
  rbac: { permission: "config.delete.any" },
  params: z.object({
    slot: z.coerce.number().int().min(0).max(MAX_ANTIGRAVITY_OAUTH_SLOT),
  }),
  responses: {
    200: { description: "Remaining accounts", schema: AntigravityAccountsResponseSchema },
    403: { description: "Config administration and permission to read all secrets required" },
    404: { description: "Account slot does not exist" },
  },
});

type AccountRow = { key: string; value: string; encrypted: number };

async function accountRows(): Promise<Array<AccountRow & { slot: number }>> {
  const rows: AccountRow[] = await getStorage().repos.config.listAntigravityOauthConfigs();
  const hasSlotZero = rows.some((row) => row.key === "antigravity_oauth_0");
  return rows
    .flatMap((row) => {
      if (row.key === "antigravity_oauth") {
        return hasSlotZero ? [] : [{ ...row, slot: 0 }];
      }
      const match = /^antigravity_oauth_(0|[1-9]\d*)$/.exec(row.key);
      if (!match) return [];
      const slot = Number(match[1]);
      return slot <= MAX_ANTIGRAVITY_OAUTH_SLOT ? [{ ...row, slot }] : [];
    })
    .sort((a, b) => a.slot - b.slot);
}

function readRowCredentials(row: AccountRow) {
  try {
    const value = row.encrypted ? decryptSecret(row.value, getEncryptionKey()) : row.value;
    return parseAntigravityCredentials(value);
  } catch {
    return null;
  }
}

async function accountsResponse(): Promise<AntigravityAccountsResponse> {
  const rows = await accountRows();
  const statuses = await getKeyStatuses("ANTIGRAVITY_OAUTH", "global", null);
  const accounts: AntigravityAccount[] = [];
  for (const row of rows) {
    const account: AntigravityAccount = {
      slot: row.slot,
      configKey: row.key,
      suffix: null,
      email: null,
      authMethod: null,
      tier: null,
      status: "needs_login",
    };
    const creds = readRowCredentials(row);
    if (!creds) {
      accounts.push(account);
      continue;
    }
    account.suffix = deriveAntigravityKeySuffix(creds, row.slot);
    account.email = creds.id_token_email ?? null;
    account.authMethod = creds.auth_method;
    account.tier = creds.user_tier ?? null;
    const status = statuses.find((entry) => entry.keySuffix === account.suffix);
    const benched = Boolean(
      status && status.consecutiveAuthFailures >= 2 && status.status === "rate_limited",
    );
    account.status = benched ? "needs_login" : status ? "ok" : "unchecked";
    accounts.push(account);
  }
  return { accounts };
}

async function ensureSecretRead(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
  if ((await requestSecretReadScope(req)) === "all") return true;
  jsonError(res, "Reading Antigravity accounts requires access to all secrets", 403);
  return false;
}

function rowSlotNumber(key: string): number | null {
  if (key === "antigravity_oauth") return 0;
  const match = /^antigravity_oauth_(0|[1-9]\d*)$/.exec(key);
  if (!match) return null;
  const slot = Number(match[1]);
  return slot <= MAX_ANTIGRAVITY_OAUTH_SLOT ? slot : null;
}

function firstFreeSlot(existingKeys: Set<string>): number | null {
  for (let slot = 0; slot <= MAX_ANTIGRAVITY_OAUTH_SLOT; slot += 1) {
    if (slot === 0 && existingKeys.has("antigravity_oauth")) continue;
    if (!existingKeys.has(antigravityOAuthKeyForSlot(slot))) return slot;
  }
  return null;
}

export async function handleAntigravityOAuthAccounts(
  req: IncomingMessage,
  res: ServerResponse,
  pathSegments: string[],
  queryParams: URLSearchParams,
): Promise<boolean> {
  if (listAccounts.match(req.method, pathSegments)) {
    const parsed = await listAccounts.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    if (!(await ensureSecretRead(req, res))) return true;
    listAccounts.respond(res, 200, await accountsResponse());
    return true;
  }

  if (createAccount.match(req.method, pathSegments)) {
    const parsed = await createAccount.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    if (!(await ensureConfigAdmin(req, res, "config.write.any"))) return true;
    if (!(await ensureSecretRead(req, res))) return true;

    const creds = parseAntigravityCredentials(parsed.body.credentials);
    if (!creds) {
      jsonError(res, "Invalid Antigravity OAuth credentials payload", 400);
      return true;
    }
    registerAntigravityCredentialSecrets(creds);
    const serialized = JSON.stringify(creds);

    const stored = await getStorage().transaction(async () => {
      const existingRows: AccountRow[] =
        await getStorage().repos.config.listAntigravityOauthConfigs();
      const existingKeys = new Set(existingRows.map((row) => row.key));
      const slot = parsed.body.slot ?? firstFreeSlot(existingKeys);
      if (slot === null) return null;

      const duplicateSlots: number[] = [];
      if (creds.id_token_email) {
        const lowerEmail = creds.id_token_email.toLowerCase();
        const seen = new Set<number>();
        for (const row of existingRows) {
          const rowSlot = rowSlotNumber(row.key);
          if (rowSlot === null || rowSlot === slot || seen.has(rowSlot)) continue;
          const rowCreds = readRowCredentials(row);
          if (rowCreds?.id_token_email?.toLowerCase() === lowerEmail) {
            seen.add(rowSlot);
            duplicateSlots.push(rowSlot);
          }
        }
        duplicateSlots.sort((a, b) => a - b);
      }

      const configKey = antigravityOAuthKeyForSlot(slot);
      const keySuffix = deriveAntigravityKeySuffix(creds, slot);
      // If replacing a different account in this slot, retire the previous
      // account's key_status row so its spend cap or auth-failure state never
      // leaks onto the newly connected account.
      const existingAtSlot = existingRows.filter((row) => rowSlotNumber(row.key) === slot);
      const existingSuffixes = existingAtSlot
        .map((row) => {
          const existingCreds = readRowCredentials(row);
          return existingCreds ? deriveAntigravityKeySuffix(existingCreds, slot) : null;
        })
        .filter((s): s is string => Boolean(s));
      const sameAccountRefresh = existingSuffixes.includes(keySuffix);
      if (existingAtSlot.length > 0 && !sameAccountRefresh) {
        for (const oldSuffix of existingSuffixes) {
          await getStorage().repos.config.deleteGlobalKeysAtSlot(
            "ANTIGRAVITY_OAUTH",
            slot,
            oldSuffix,
          );
        }
        if (existingSuffixes.length === 0) {
          await getStorage().repos.config.deleteGlobalKeysAtSlot("ANTIGRAVITY_OAUTH", slot, null);
        }
      }

      await upsertSwarmConfig({
        scope: "global",
        key: configKey,
        value: serialized,
        isSecret: true,
        description: `Antigravity Google OAuth credentials slot ${slot} (stored by antigravity-login)`,
      });
      if (slot === 0 && existingKeys.has("antigravity_oauth")) {
        await deleteSwarmConfigByKey("global", null, "antigravity_oauth");
      }
      await recordKeyValidation(
        "ANTIGRAVITY_OAUTH",
        [{ keyIndex: slot, keySuffix, ok: true }],
        "global",
        null,
        { retireAbsent: false },
      );
      return { slot, configKey, duplicateSlots };
    });

    if (!stored) {
      jsonError(res, "No Antigravity OAuth slots are available", 409);
      return true;
    }

    await runConfigWriteSideEffects("global", stored.configKey, serialized);
    const { accounts } = await accountsResponse();
    createAccount.respond(res, 200, {
      slot: stored.slot,
      configKey: stored.configKey,
      duplicateSlots: stored.duplicateSlots,
      accounts,
    });
    return true;
  }

  if (deleteAccount.match(req.method, pathSegments)) {
    const parsed = await deleteAccount.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    if (!(await ensureConfigAdmin(req, res, "config.delete.any"))) return true;
    if (!(await ensureSecretRead(req, res))) return true;
    const deletedKeys = await getStorage().transaction(async () => {
      const rawRows: AccountRow[] = await getStorage().repos.config.listAntigravityOauthConfigs();
      const matching = rawRows.filter((row) => rowSlotNumber(row.key) === parsed.params.slot);
      if (matching.length === 0) return null;

      const removed: string[] = [];
      for (const row of matching) {
        if (await deleteSwarmConfigByKey("global", null, row.key)) {
          removed.push(row.key);
        }
        const creds = readRowCredentials(row);
        const suffix = creds ? deriveAntigravityKeySuffix(creds, parsed.params.slot) : null;
        await getStorage().repos.config.deleteGlobalKeysAtSlot(
          "ANTIGRAVITY_OAUTH",
          parsed.params.slot,
          suffix,
        );
      }
      return removed.length > 0 ? removed : null;
    });
    if (deletedKeys === null) {
      jsonError(res, "Antigravity account slot does not exist", 404);
      return true;
    }
    for (const key of deletedKeys) {
      await runConfigWriteSideEffects("global", key, "");
    }
    deleteAccount.respond(res, 200, await accountsResponse());
    return true;
  }

  return false;
}
