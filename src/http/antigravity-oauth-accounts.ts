import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import { decryptSecret, getEncryptionKey } from "../be/crypto";
import { deleteSwarmConfigByKey, getKeyStatuses } from "../be/db";
import { getStorage } from "../be/storage";
import { MAX_ANTIGRAVITY_OAUTH_SLOT } from "../providers/antigravity-oauth/storage";
import {
  deriveAntigravityKeySuffix,
  parseAntigravityCredentials,
} from "../providers/antigravity-oauth/token-file";
import { ensureConfigAdmin, requestSecretReadScope, runConfigWriteSideEffects } from "./config";
import { route } from "./route-def";
import { jsonError } from "./utils";

export const AntigravityAccountSchema = z.object({
  slot: z.number().int().min(0),
  configKey: z.string(),
  suffix: z.string().nullable(),
  email: z.string().nullable(),
  authMethod: z.enum(["consumer", "enterprise"]).nullable(),
  tier: z.string().nullable(),
  status: z.enum(["ok", "needs_login", "unchecked"]),
});
export type AntigravityAccount = z.infer<typeof AntigravityAccountSchema>;

export const AntigravityAccountsResponseSchema = z.object({
  accounts: z.array(AntigravityAccountSchema),
});
export type AntigravityAccountsResponse = z.infer<typeof AntigravityAccountsResponseSchema>;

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
    const slotStatuses = statuses.filter(
      (entry) => entry.keySuffix === account.suffix || entry.keyIndex === row.slot,
    );
    const status = slotStatuses.find((entry) => entry.keySuffix === account.suffix);
    const benched = slotStatuses.some(
      (entry) => entry.consecutiveAuthFailures >= 2 && entry.status === "rate_limited",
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

  if (deleteAccount.match(req.method, pathSegments)) {
    const parsed = await deleteAccount.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    if (!(await ensureConfigAdmin(req, res, "config.delete.any"))) return true;
    if (!(await ensureSecretRead(req, res))) return true;
    const deletedKey = await getStorage().transaction(async () => {
      const rows = await accountRows();
      const account = rows.find((row) => row.slot === parsed.params.slot);
      if (!account || !(await deleteSwarmConfigByKey("global", null, account.key))) return null;
      const creds = readRowCredentials(account);
      const suffix = creds ? deriveAntigravityKeySuffix(creds, account.slot) : null;
      await getStorage().repos.config.deleteGlobalKeysAtSlot(
        "ANTIGRAVITY_OAUTH",
        account.slot,
        suffix,
      );
      return account.key;
    });
    if (deletedKey === null) {
      jsonError(res, "Antigravity account slot does not exist", 404);
      return true;
    }
    await runConfigWriteSideEffects("global", deletedKey, "");
    deleteAccount.respond(res, 200, await accountsResponse());
    return true;
  }

  return false;
}
