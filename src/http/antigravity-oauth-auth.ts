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
  resolveAntigravityOAuthBaseUrl,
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
  status: z.enum(["complete", "failed", "expired", "select_plan"]),
  slot: z.number().int().min(0).max(MAX_ANTIGRAVITY_OAUTH_SLOT).optional(),
  email: z.string().nullable().optional(),
  error: z.string().optional(),
  plans: z.array(z.string()).optional(),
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
  bodyRequired: true,
  body: z.object({
    code: z.string().min(1).optional(),
    plan: z.number().int().positive().optional(),
    slot: z.number().int().min(0).max(MAX_ANTIGRAVITY_OAUTH_SLOT).optional(),
  }),
  responses: {
    200: { description: "Antigravity OAuth completion status", schema: CompleteResponseSchema },
    400: { description: "Invalid code or state mismatch" },
    403: { description: "Config administration required" },
    404: { description: "Unknown sign-in flow" },
    409: { description: "Antigravity sign-in flow was cancelled" },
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
      cancelled: boolean;
      waitDone: () => Promise<void>;
    }
  | {
      kind: "completing";
      expiresAt: number;
      timer: ReturnType<typeof setTimeout>;
      session?: AgyCliOAuthSession;
      cancelled: boolean;
      persisting: boolean;
      abortController: AbortController;
      waitDone: () => Promise<void>;
    }
  | {
      kind: "cancelling";
      expiresAt: number;
      timer: ReturnType<typeof setTimeout>;
      waitTeardown: () => Promise<void>;
    }
  | {
      kind: "cli";
      plans?: string[];
      slot?: number;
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

/**
 * Transition a live CLI flow to `cancelling` and keep its slot occupied in
 * `activeFlows` until `session.cancel()` finishes shutting down the subprocess.
 */
function beginCliTeardown(flowId: string, entry: ActiveFlow): Promise<void> {
  if (entry.kind === "cancelling") return entry.waitTeardown();
  clearTimeout(entry.timer);
  const session =
    entry.kind === "cli" ? entry.session : entry.kind === "completing" ? entry.session : undefined;
  if (!session) {
    activeFlows.delete(flowId);
    return Promise.resolve();
  }
  const teardown = session.cancel().finally(() => {
    if (activeFlows.get(flowId)?.kind === "cancelling") {
      activeFlows.delete(flowId);
    }
  });
  activeFlows.set(flowId, {
    kind: "cancelling",
    expiresAt: entry.expiresAt,
    timer: entry.timer,
    waitTeardown: () => teardown,
  });
  return teardown;
}

async function evictOldestReadyFlow(): Promise<boolean> {
  for (const [id, entry] of activeFlows) {
    if (entry.kind === "starting" || entry.kind === "completing" || entry.kind === "cancelling") {
      continue;
    }
    if (entry.kind === "direct") {
      takeActiveFlow(id);
      return true;
    }
    // Keep the evicted CLI flow reserved as `cancelling` until the old process
    // has actually exited so a new spawn never overlaps with its shutdown.
    await beginCliTeardown(id, entry);
    return true;
  }
  return false;
}

async function registerActiveFlow(
  flowId: string,
  entry:
    | { kind: "starting"; expiresAt: number; cancelled: boolean; waitDone: () => Promise<void> }
    | {
        kind: "completing";
        expiresAt: number;
        session?: AgyCliOAuthSession;
        cancelled: boolean;
        persisting: boolean;
        abortController: AbortController;
        waitDone: () => Promise<void>;
      }
    | { kind: "cli"; expiresAt: number; session: AgyCliOAuthSession }
    | { kind: "direct"; expiresAt: number; flow: DirectGoogleOAuthFlow },
): Promise<boolean> {
  const existing = activeFlows.get(flowId);
  if (existing) {
    clearTimeout(existing.timer);
    activeFlows.delete(flowId);
  }
  while (activeFlows.size >= MAX_CONCURRENT_FLOWS) {
    if (!(await evictOldestReadyFlow())) return false;
  }
  const timer = setTimeout(() => {
    const current = activeFlows.get(flowId);
    if (!current || current.kind === "cancelling") return;
    if (current.kind === "starting") {
      current.cancelled = true;
      return;
    }
    if (current.kind === "completing") {
      if (!current.persisting) {
        current.cancelled = true;
        current.abortController.abort();
        if (current.session) void current.session.cancel();
      }
      return;
    }
    void beginCliTeardown(flowId, current);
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
    if (entry.kind === "cancelling") continue;
    if (entry.expiresAt <= now) {
      if (entry.kind === "starting") {
        entry.cancelled = true;
        continue;
      }
      if (entry.kind === "completing") {
        if (!entry.persisting) {
          entry.cancelled = true;
          entry.abortController.abort();
          if (entry.session) void entry.session.cancel();
        }
        continue;
      }
      void beginCliTeardown(id, entry);
    }
  }
}

/** Test hook: clear any pending Antigravity OAuth flows and kill spawned sessions. */
export async function resetAntigravityAuthFlowsForTesting(): Promise<void> {
  const entries = [...activeFlows.entries()];
  for (const [id, entry] of entries) {
    clearTimeout(entry.timer);
    if (entry.kind === "starting") {
      entry.cancelled = true;
      await entry.waitDone().catch(() => {});
      activeFlows.delete(id);
    } else if (entry.kind === "completing") {
      entry.cancelled = true;
      entry.abortController.abort();
      if (entry.session) await entry.session.cancel();
      await entry.waitDone().catch(() => {});
      activeFlows.delete(id);
    } else if (entry.kind === "cancelling") {
      await entry.waitTeardown().catch(() => {});
      activeFlows.delete(id);
    } else {
      await beginCliTeardown(id, entry);
    }
  }
  activeFlows.clear();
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

    // Only read binary overrides from the deployment env, never from swarm_config.
    const agyBinary = resolveAgyBinary({
      PATH: process.env.PATH,
      AGY_BINARY: getDeploymentEnvValue("AGY_BINARY"),
      ANTIGRAVITY_BINARY: getDeploymentEnvValue("ANTIGRAVITY_BINARY"),
    });

    // The CLI supports business plan selection. Keep the direct flow for the
    // loopback emulator and deployments that have no CLI.
    const useDirect =
      !agyBinary || resolveAntigravityOAuthBaseUrl(process.env.ANTIGRAVITY_OAUTH_BASE_URL);
    const directFlow = useDirect ? await createDirectGoogleOAuthFlow(process.env) : null;
    if (directFlow) {
      if (!(await registerActiveFlow(flowId, { kind: "direct", expiresAt, flow: directFlow }))) {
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

    if (!agyBinary) {
      jsonError(
        res,
        "Interactive Antigravity sign-in needs the `agy` CLI on the API host (or ANTIGRAVITY_OAUTH_CLIENT_SECRET). Run `npx @desplega.ai/agent-swarm antigravity-login` on a machine with a browser instead.",
        409,
      );
      return true;
    }

    // Reserve capacity BEFORE spawning `agy` so overlapping requests cannot
    // exceed MAX_CONCURRENT_FLOWS while waiting for the URL or while evicting.
    let resolveStartDone!: () => void;
    const startDone = new Promise<void>((resolve) => {
      resolveStartDone = resolve;
    });
    if (
      !(await registerActiveFlow(flowId, {
        kind: "starting",
        expiresAt,
        cancelled: false,
        waitDone: () => startDone,
      }))
    ) {
      resolveStartDone();
      jsonError(
        res,
        "Too many Antigravity sign-in flows are starting concurrently. Retry shortly.",
        429,
      );
      return true;
    }

    try {
      const session = await startAgyCliOAuthSession({
        binary: agyBinary,
        remote: true,
        unified: true,
      });
      const reserved = activeFlows.get(flowId);
      if (!reserved || reserved.kind !== "starting" || reserved.cancelled) {
        // Cancelled or reset while starting: hold slot until the spawned CLI exits.
        await session.cancel();
        takeActiveFlow(flowId);
        jsonError(res, "Antigravity sign-in flow was cancelled while starting.", 409);
        return true;
      }
      await registerActiveFlow(flowId, { kind: "cli", expiresAt, session });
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
    } finally {
      resolveStartDone();
    }
    return true;
  }

  if (completeAuthFlow.match(req.method, pathSegments)) {
    const parsed = await completeAuthFlow.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    if (!(await ensureConfigAdmin(req, res, "config.write.any"))) return true;

    sweepExpiredFlows();
    const existing = activeFlows.get(parsed.params.flowId);
    if (
      !existing ||
      existing.kind === "starting" ||
      existing.kind === "completing" ||
      existing.kind === "cancelling"
    ) {
      jsonError(res, "Antigravity sign-in flow not found or expired. Start sign-in again.", 404);
      return true;
    }

    const plan = parsed.body.plan;
    const plans = existing.kind === "cli" ? existing.plans : undefined;
    const rawInput = parsed.body.code?.trim() ?? "";
    if (plans ? plan === undefined || plan > plans.length || rawInput : plan !== undefined) {
      jsonError(res, "Select an available Antigravity plan at the plan selection step.", 400);
      return true;
    }
    const extracted = parseAntigravityAuthorizationInput(rawInput);
    if (!plans && (!extracted.code || /[\r\n]/.test(rawInput))) {
      await beginCliTeardown(parsed.params.flowId, existing);
      jsonError(res, "Paste the authorization code or the full callback URL.", 400);
      return true;
    }
    if (extracted.code) registerVolatileSecret(extracted.code, "antigravity-auth-code");

    // Hold the concurrency reservation until the CLI subprocess exits (or the
    // direct exchange finishes), and honor cancellation before persisting.
    let resolveCompleteDone!: () => void;
    const completeDone = new Promise<void>((resolve) => {
      resolveCompleteDone = resolve;
    });
    const abortController = new AbortController();
    const completingState = {
      kind: "completing" as const,
      expiresAt: existing.expiresAt,
      session: existing.kind === "cli" ? existing.session : undefined,
      cancelled: false,
      persisting: false,
      abortController,
      waitDone: () => completeDone,
    };
    await registerActiveFlow(parsed.params.flowId, completingState);
    const liveEntry = activeFlows.get(parsed.params.flowId);
    if (liveEntry?.kind !== "completing") {
      resolveCompleteDone();
      jsonError(res, "Antigravity sign-in flow was cancelled.", 409);
      return true;
    }
    const activeCompleting = liveEntry;

    let creds: AntigravityOAuthCredentials;
    let awaitingPlan = false;
    try {
      if (existing.kind === "direct") {
        if (!extracted.code) {
          jsonError(res, "Paste the authorization code or the full callback URL.", 400);
          return true;
        }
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
          signal: abortController.signal,
        });
      } else {
        const next = await existing.session.advance(plan ?? rawInput);
        if ("plans" in next && !activeCompleting.cancelled) {
          activeFlows.set(parsed.params.flowId, {
            ...existing,
            timer: activeCompleting.timer,
            plans: next.plans,
            slot: parsed.body.slot,
          });
          awaitingPlan = true;
          completeAuthFlow.respond(res, 200, { status: "select_plan", plans: next.plans });
          return true;
        }
        if ("plans" in next) {
          await existing.session.cancel();
          jsonError(res, "Antigravity sign-in flow was cancelled.", 409);
          return true;
        }
        creds = next;
      }

      if (activeCompleting.cancelled) {
        jsonError(res, "Antigravity sign-in flow was cancelled.", 409);
        return true;
      }

      // Past the point of no return: any concurrent DELETE now sees persisting=true
      // and reports cancelled: false instead of claiming success while saving.
      activeCompleting.persisting = true;
      try {
        const { slot, configKey } = await persistCredentials(
          creds,
          existing.kind === "cli" && plans ? existing.slot : parsed.body.slot,
        );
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
    } catch (error) {
      if (activeCompleting.cancelled) {
        jsonError(res, "Antigravity sign-in flow was cancelled.", 409);
        return true;
      }
      const message = error instanceof Error ? error.message : String(error);
      jsonError(res, scrubSecrets(message).slice(0, 300), 502);
      return true;
    } finally {
      if (!awaitingPlan) takeActiveFlow(parsed.params.flowId);
      resolveCompleteDone();
    }
  }

  if (cancelAuthFlow.match(req.method, pathSegments)) {
    const parsed = await cancelAuthFlow.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    if (!(await ensureConfigAdmin(req, res, "config.write.any"))) return true;

    const entry = activeFlows.get(parsed.params.flowId);
    if (!entry) {
      cancelAuthFlow.respond(res, 200, { cancelled: false });
      return true;
    }
    if (entry.kind === "cancelling") {
      await entry.waitTeardown();
      cancelAuthFlow.respond(res, 200, { cancelled: false });
      return true;
    }
    if (entry.kind === "starting") {
      entry.cancelled = true;
      await entry.waitDone();
      cancelAuthFlow.respond(res, 200, { cancelled: true });
      return true;
    }
    if (entry.kind === "completing") {
      if (entry.persisting) {
        await entry.waitDone();
        cancelAuthFlow.respond(res, 200, { cancelled: false });
        return true;
      }
      entry.cancelled = true;
      entry.abortController.abort();
      if (entry.session) void entry.session.cancel();
      await entry.waitDone();
      cancelAuthFlow.respond(res, 200, { cancelled: true });
      return true;
    }
    await beginCliTeardown(parsed.params.flowId, entry);
    cancelAuthFlow.respond(res, 200, { cancelled: true });
    return true;
  }

  return false;
}
