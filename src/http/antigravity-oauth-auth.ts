import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import { decryptSecret, getEncryptionKey } from "../be/crypto";
import { deleteSwarmConfigByKey, recordKeyValidation, upsertSwarmConfig } from "../be/db";
import { getStorage } from "../be/storage";
import {
  type AgyCliOAuthSession,
  createDirectGoogleOAuthFlow,
  type DirectGoogleOAuthFlow,
  exchangeDirectGoogleAuthCode,
  parseAntigravityAuthorizationInput,
  resolveAgyBinary,
  startAgyCliOAuthSession,
} from "../providers/antigravity-oauth/flow";
import {
  antigravityOAuthKeyForSlot,
  MAX_ANTIGRAVITY_OAUTH_SLOT,
} from "../providers/antigravity-oauth/storage";
import {
  deriveAntigravityKeySuffix,
  parseAntigravityCredentials,
  registerAntigravityCredentialSecrets,
} from "../providers/antigravity-oauth/token-file";
import type { AntigravityOAuthCredentials } from "../providers/antigravity-oauth/types";
import { registerVolatileSecret, scrubSecrets } from "../utils/secret-scrubber";
import { ensureConfigAdmin, runConfigWriteSideEffects } from "./config";
import { getDeploymentEnvValue } from "./core";
import { route } from "./route-def";
import { jsonError } from "./utils";

const FLOW_TTL_MS = 10 * 60 * 1_000;
const MAX_CONCURRENT_FLOWS = 8;

const StartResponseSchema = z.object({
  flowId: z.string().uuid(),
  authorizationUrl: z.string().url(),
  expiresAt: z.string().datetime(),
  mode: z.enum(["cli", "direct"]),
});

const CompleteResponseSchema = z.object({
  status: z.enum(["complete", "failed", "expired"]),
  slot: z.number().int().min(0).max(MAX_ANTIGRAVITY_OAUTH_SLOT).optional(),
  email: z.string().nullable().optional(),
  error: z.string().optional(),
});

const CancelResponseSchema = z.object({
  cancelled: z.boolean(),
});

const startAuthFlow = route({
  method: "post",
  path: "/api/antigravity-oauth/auth",
  pattern: ["api", "antigravity-oauth", "auth"],
  summary: "Start an Antigravity Google OAuth sign-in flow",
  tags: ["Antigravity OAuth"],
  rbac: { permission: "config.write.any" },
  body: z.object({}).optional(),
  responses: {
    200: { description: "OAuth sign-in flow started", schema: StartResponseSchema },
    403: { description: "Config administration required" },
    409: { description: "Interactive Antigravity sign-in is unavailable on this API host" },
    429: { description: "Too many Antigravity sign-in flows are starting concurrently" },
    502: { description: "Failed to start Antigravity sign-in" },
  },
});

const completeAuthFlow = route({
  method: "post",
  path: "/api/antigravity-oauth/auth/{flowId}/complete",
  pattern: ["api", "antigravity-oauth", "auth", null, "complete"],
  summary: "Complete an Antigravity Google OAuth flow with the pasted authorization code or URL",
  tags: ["Antigravity OAuth"],
  rbac: { permission: "config.write.any" },
  params: z.object({ flowId: z.string().uuid() }),
  body: z.object({
    code: z.string().min(1),
    slot: z.number().int().min(0).max(MAX_ANTIGRAVITY_OAUTH_SLOT).optional(),
  }),
  responses: {
    200: { description: "Antigravity OAuth completion status", schema: CompleteResponseSchema },
    400: { description: "Invalid code or state mismatch" },
    403: { description: "Config administration required" },
    404: { description: "Unknown sign-in flow" },
    502: { description: "Google token exchange failed" },
  },
});

const cancelAuthFlow = route({
  method: "delete",
  path: "/api/antigravity-oauth/auth/{flowId}",
  pattern: ["api", "antigravity-oauth", "auth", null],
  summary: "Cancel an in-progress Antigravity Google OAuth flow",
  tags: ["Antigravity OAuth"],
  rbac: { permission: "config.write.any" },
  params: z.object({ flowId: z.string().uuid() }),
  responses: {
    200: { description: "Flow cancelled", schema: CancelResponseSchema },
    403: { description: "Config administration required" },
  },
});

type ActiveFlow =
  | {
      kind: "starting";
      expiresAt: number;
      timer: ReturnType<typeof setTimeout>;
    }
  | {
      kind: "completing";
      expiresAt: number;
      timer: ReturnType<typeof setTimeout>;
      session?: AgyCliOAuthSession;
    }
  | {
      kind: "cli";
      expiresAt: number;
      timer: ReturnType<typeof setTimeout>;
      session: AgyCliOAuthSession;
    }
  | {
      kind: "direct";
      expiresAt: number;
      timer: ReturnType<typeof setTimeout>;
      flow: DirectGoogleOAuthFlow;
    };

const activeFlows = new Map<string, ActiveFlow>();

function evictOldestReadyFlow(): boolean {
  for (const [id, entry] of activeFlows) {
    if (entry.kind === "starting" || entry.kind === "completing") continue;
    const evicted = takeActiveFlow(id);
    if (evicted?.kind === "cli") void evicted.session.cancel();
    return true;
  }
  return false;
}

function cancelEntrySession(entry: ActiveFlow): Promise<void> | undefined {
  if (entry.kind === "cli") return entry.session.cancel();
  if (entry.kind === "completing" && entry.session) return entry.session.cancel();
  return undefined;
}

function registerActiveFlow(
  flowId: string,
  entry:
    | { kind: "starting"; expiresAt: number }
    | { kind: "completing"; expiresAt: number; session?: AgyCliOAuthSession }
    | { kind: "cli"; expiresAt: number; session: AgyCliOAuthSession }
    | { kind: "direct"; expiresAt: number; flow: DirectGoogleOAuthFlow },
): boolean {
  const existing = activeFlows.get(flowId);
  if (existing) {
    clearTimeout(existing.timer);
    activeFlows.delete(flowId);
  }
  while (activeFlows.size >= MAX_CONCURRENT_FLOWS) {
    if (!evictOldestReadyFlow()) return false;
  }
  const timer = setTimeout(() => {
    const current = activeFlows.get(flowId);
    if (!current) return;
    activeFlows.delete(flowId);
    void cancelEntrySession(current);
  }, FLOW_TTL_MS);
  timer.unref?.();
  activeFlows.set(flowId, { ...entry, timer });
  return true;
}

function takeActiveFlow(flowId: string): ActiveFlow | undefined {
  const entry = activeFlows.get(flowId);
  if (!entry) return undefined;
  activeFlows.delete(flowId);
  clearTimeout(entry.timer);
  return entry;
}

function sweepExpiredFlows(): void {
  const now = Date.now();
  for (const [id, entry] of activeFlows) {
    if (entry.expiresAt <= now) {
      activeFlows.delete(id);
      clearTimeout(entry.timer);
      void cancelEntrySession(entry);
    }
  }
}

/** Test hook: clear any pending Antigravity OAuth flows and kill spawned sessions. */
export async function resetAntigravityAuthFlowsForTesting(): Promise<void> {
  const entries = [...activeFlows.values()];
  activeFlows.clear();
  for (const entry of entries) {
    clearTimeout(entry.timer);
    await cancelEntrySession(entry);
  }
}

function firstFreeSlot(configKeys: Set<string>): number | null {
  for (let slot = 0; slot <= MAX_ANTIGRAVITY_OAUTH_SLOT; slot += 1) {
    if (slot === 0 && configKeys.has("antigravity_oauth")) continue;
    if (!configKeys.has(antigravityOAuthKeyForSlot(slot))) return slot;
  }
  return null;
}

async function persistCredentials(
  creds: AntigravityOAuthCredentials,
  requestedSlot?: number,
): Promise<{ slot: number; configKey: string }> {
  registerAntigravityCredentialSecrets(creds);
  return await getStorage().transaction(async () => {
    const existingRows = await getStorage().repos.config.listAntigravityOauthConfigs();
    const existingKeys = new Set(existingRows.map((config) => config.key));
    const slot = requestedSlot ?? firstFreeSlot(existingKeys);
    if (slot === null) {
      throw new Error("No Antigravity OAuth slots are available");
    }
    const configKey = antigravityOAuthKeyForSlot(slot);
    const keySuffix = deriveAntigravityKeySuffix(creds, slot);

    // If replacing a different account at this slot, retire the previous
    // account's api_key_status row so its spend cap or auth-failure state
    // never carries over to the new account.
    const existingAtSlot = existingRows.filter(
      (row) => row.key === configKey || (slot === 0 && row.key === "antigravity_oauth"),
    );
    const existingSuffixes = existingAtSlot
      .map((row) => {
        try {
          const raw = row.encrypted ? decryptSecret(row.value, getEncryptionKey()) : row.value;
          const parsed = parseAntigravityCredentials(raw);
          return parsed ? deriveAntigravityKeySuffix(parsed, slot) : null;
        } catch {
          return null;
        }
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
      value: JSON.stringify(creds),
      isSecret: true,
      description: `Antigravity Google OAuth credentials slot ${slot} (stored by dashboard sign-in)`,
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
    return { slot, configKey };
  });
}

export async function handleAntigravityOAuthAuth(
  req: IncomingMessage,
  res: ServerResponse,
  pathSegments: string[],
  queryParams: URLSearchParams,
): Promise<boolean> {
  if (startAuthFlow.match(req.method, pathSegments)) {
    const parsed = await startAuthFlow.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    if (!(await ensureConfigAdmin(req, res, "config.write.any"))) return true;

    sweepExpiredFlows();

    const flowId = crypto.randomUUID();
    const expiresAt = Date.now() + FLOW_TTL_MS;

    // Prefer direct PKCE HTTP flow when configured (e.g. loopback emulator/test
    // or explicit OAuth client secret); otherwise spawn `agy acp --login`.
    const directFlow = await createDirectGoogleOAuthFlow(process.env);
    if (directFlow) {
      if (!registerActiveFlow(flowId, { kind: "direct", expiresAt, flow: directFlow })) {
        jsonError(
          res,
          "Too many Antigravity sign-in flows are starting concurrently. Retry shortly.",
          429,
        );
        return true;
      }
      startAuthFlow.respond(res, 200, {
        flowId,
        authorizationUrl: directFlow.url,
        expiresAt: new Date(expiresAt).toISOString(),
        mode: "direct",
      });
      return true;
    }

    // Only read binary overrides from the deployment env, never from swarm_config.
    const agyBinary = resolveAgyBinary({
      PATH: process.env.PATH,
      AGY_BINARY: getDeploymentEnvValue("AGY_BINARY"),
      ANTIGRAVITY_BINARY: getDeploymentEnvValue("ANTIGRAVITY_BINARY"),
    });
    if (!agyBinary) {
      jsonError(
        res,
        "Interactive Antigravity sign-in needs the `agy` CLI on the API host (or ANTIGRAVITY_OAUTH_CLIENT_SECRET). Run `npx @desplega.ai/agent-swarm antigravity-login` on a machine with a browser instead.",
        409,
      );
      return true;
    }

    // Reserve capacity synchronously BEFORE spawning `agy` so overlapping
    // requests cannot exceed MAX_CONCURRENT_FLOWS while waiting for the URL.
    if (!registerActiveFlow(flowId, { kind: "starting", expiresAt })) {
      jsonError(
        res,
        "Too many Antigravity sign-in flows are starting concurrently. Retry shortly.",
        429,
      );
      return true;
    }

    try {
      const session = await startAgyCliOAuthSession({ binary: agyBinary, remote: true });
      const reserved = activeFlows.get(flowId);
      if (!reserved || reserved.kind !== "starting") {
        // Cancelled or reset while starting: immediately kill the spawned CLI.
        await session.cancel();
        jsonError(res, "Antigravity sign-in flow was cancelled while starting.", 409);
        return true;
      }
      registerActiveFlow(flowId, { kind: "cli", expiresAt, session });
      startAuthFlow.respond(res, 200, {
        flowId,
        authorizationUrl: session.authorizationUrl,
        expiresAt: new Date(expiresAt).toISOString(),
        mode: "cli",
      });
    } catch (error) {
      takeActiveFlow(flowId);
      const message = error instanceof Error ? error.message : String(error);
      jsonError(res, scrubSecrets(message).slice(0, 300), 502);
    }
    return true;
  }

  if (completeAuthFlow.match(req.method, pathSegments)) {
    const parsed = await completeAuthFlow.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    if (!(await ensureConfigAdmin(req, res, "config.write.any"))) return true;

    sweepExpiredFlows();
    const existing = activeFlows.get(parsed.params.flowId);
    if (!existing || existing.kind === "starting" || existing.kind === "completing") {
      jsonError(res, "Antigravity sign-in flow not found or expired. Start sign-in again.", 404);
      return true;
    }

    const rawInput = parsed.body.code.trim();
    const extracted = parseAntigravityAuthorizationInput(rawInput);
    if (!extracted.code) {
      const removed = takeActiveFlow(parsed.params.flowId);
      if (removed?.kind === "cli") void removed.session.cancel();
      jsonError(res, "Paste the authorization code or the full callback URL.", 400);
      return true;
    }
    registerVolatileSecret(extracted.code, "antigravity-auth-code");

    // Hold the concurrency reservation until the CLI subprocess exits so
    // overlapping completions + new starts cannot exceed MAX_CONCURRENT_FLOWS.
    registerActiveFlow(parsed.params.flowId, {
      kind: "completing",
      expiresAt: existing.expiresAt,
      session: existing.kind === "cli" ? existing.session : undefined,
    });

    let creds: AntigravityOAuthCredentials;
    try {
      if (existing.kind === "direct") {
        if (extracted.state && extracted.state !== existing.flow.state) {
          jsonError(res, "OAuth state mismatch. Start sign-in again.", 400);
          return true;
        }
        creds = await exchangeDirectGoogleAuthCode({
          code: extracted.code,
          verifier: existing.flow.verifier,
          redirectUri: existing.flow.redirectUri,
          clientId: existing.flow.clientId,
          clientSecret: existing.flow.clientSecret,
          tokenUrl: existing.flow.tokenUrl,
          userInfoUrl: existing.flow.userInfoUrl,
        });
      } else {
        creds = await existing.session.complete(rawInput);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      jsonError(res, scrubSecrets(message).slice(0, 300), 502);
      return true;
    } finally {
      takeActiveFlow(parsed.params.flowId);
    }

    try {
      const { slot, configKey } = await persistCredentials(creds, parsed.body.slot);
      await runConfigWriteSideEffects("global", configKey, JSON.stringify(creds));
      completeAuthFlow.respond(res, 200, {
        status: "complete",
        slot,
        email: creds.id_token_email ?? null,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      jsonError(res, scrubSecrets(message).slice(0, 300), 500);
    }
    return true;
  }

  if (cancelAuthFlow.match(req.method, pathSegments)) {
    const parsed = await cancelAuthFlow.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    if (!(await ensureConfigAdmin(req, res, "config.write.any"))) return true;

    const entry = takeActiveFlow(parsed.params.flowId);
    if (entry) {
      await cancelEntrySession(entry);
      cancelAuthFlow.respond(res, 200, { cancelled: true });
      return true;
    }
    cancelAuthFlow.respond(res, 200, { cancelled: false });
    return true;
  }

  return false;
}
