import crypto from "node:crypto";
import {
  getCachedWorkflowsByEventName,
  getWorkflow,
  getWorkflowsByEventName,
  getWorkflowsByScheduleId,
  listWorkflows,
} from "../be/db";
import {
  findAcceptedWorkflowOperation,
  IdempotencyKeyTakenError,
  recordAcceptedWorkflowOperation,
  type WorkflowIdempotencyClaim,
  workflowRequestFingerprint,
} from "../be/db/workflow-idempotency";
import {
  isOntologyEventName,
  type ScheduledTask,
  type TriggerConfig,
  type Workflow,
} from "../types";
import { scrubSecrets } from "../utils/secret-scrubber";
import { startWorkflowExecution } from "./engine";
import { workflowEventTriggerMatches } from "./event-trigger-match";
import type { ExecutorRegistry } from "./executors/registry";
import { resolveInputValue } from "./input";
import { ontologyDeliveryReadError } from "./ontology-access";
import type { OntologyEventPayload } from "./ontology-dispatch";
import { checkOrigin, overEventRateCap, RATE_CAP_ERROR } from "./origin-guard";
import { decideWebhookDelivery, type WebhookDeliverySkip } from "./webhook-filter";

type WebhookTriggerConfig = Extract<TriggerConfig, { type: "webhook" }>;

/** Header name used to look up an HMAC signature when the trigger configures none. */
const DEFAULT_HMAC_HEADER = "X-Hub-Signature-256";

/** Fallback header names checked (case-insensitive) after the trigger's configured header. */
const FALLBACK_HMAC_HEADERS = ["x-hub-signature-256", "x-signature", "x-webhook-signature"];

/** A bag of HTTP headers — values may be a string, a string array, or absent. */
export type HeaderBag = Record<string, string | string[] | undefined>;

/** Case-insensitive header lookup; returns the first value when an array is given. */
function getHeader(headers: HeaderBag, name: string): string | undefined {
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === target) {
      return Array.isArray(value) ? value[0] : value;
    }
  }
  return undefined;
}

/**
 * Resolve the HMAC signature from request headers. Checks the trigger's
 * configured `hmacHeader` first, then well-known fallback header names.
 */
function resolveSignature(headers: HeaderBag, hmacHeader: string): string | undefined {
  for (const name of [hmacHeader, ...FALLBACK_HMAC_HEADERS]) {
    const value = getHeader(headers, name);
    if (value) return value;
  }
  return undefined;
}

/**
 * Resolve the configured `hmacSecret`. Supports `secret.NAME` swarm-secret refs
 * and `${ENV_VAR}` env refs (reusing the workflow input resolver); a plain
 * string is treated as a literal. Resolved per request, never at create time.
 */
async function resolveHmacSecret(raw: string): Promise<string> {
  if (/^secret\..+$/.test(raw) || /^\$\{.+\}$/.test(raw)) {
    try {
      return await resolveInputValue(raw);
    } catch (err) {
      throw new WebhookError(
        `Failed to resolve webhook HMAC secret: ${err instanceof Error ? err.message : String(err)}`,
        500,
      );
    }
  }
  return raw;
}

export async function verifyWebhookRequest(
  trigger: WebhookTriggerConfig,
  rawBody: string,
  headers: HeaderBag,
): Promise<void> {
  if (!trigger.hmacSecret) {
    // `verification` without a secret can never actually check anything — fail closed
    // instead of silently accepting unauthenticated requests on a trigger that looks protected.
    if (trigger.verification) {
      throw new WebhookError(
        "Webhook trigger has `verification` configured but no `hmacSecret`; refusing to accept unverified requests",
        500,
      );
    }
    // A bare `{type:"webhook"}` trigger (no hmacSecret, no verification) is an
    // explicit operator opt-in to an open endpoint — the same posture as the
    // open script-run endpoint we keep for analytics. Declaring a webhook
    // trigger and leaving it unsigned is a deliberate choice, so accept it.
    // What is NOT an opt-in is invoking `/api/webhooks/:workflowId` against a
    // workflow that never declared a webhook trigger at all; `handleWebhookTrigger`
    // rejects that case, which is what makes this opt-in meaningful.
    return;
  }

  const secret = await resolveHmacSecret(trigger.hmacSecret);
  const verification = trigger.verification;

  if (!verification) {
    const hmacHeader = trigger.hmacHeader || DEFAULT_HMAC_HEADER;
    const signature = resolveSignature(headers, hmacHeader);
    if (!signature) {
      throw new WebhookError("Missing signature", 401);
    }

    if (!verifyHmacSignature(secret, rawBody, signature)) {
      throw new WebhookError("Invalid signature", 401);
    }
    return;
  }

  if (verification.format === "standard-webhooks") {
    const key = decodeStandardWebhookSecret(secret);
    if (!key) {
      throw new WebhookError(
        "Webhook trigger `standard-webhooks` secret must be base64 (optionally prefixed with `whsec_`)",
        500,
      );
    }
    const id = getHeader(headers, "webhook-id");
    const timestamp = getHeader(headers, "webhook-timestamp");
    const signature = getHeader(headers, "webhook-signature");
    if (!id || !timestamp || !signature) {
      throw new WebhookError("Missing signature", 401);
    }
    const isValid = verifyStandardWebhookSignature(
      key,
      rawBody,
      { id, timestamp, signature },
      { toleranceSeconds: verification.toleranceSeconds },
    );
    if (!isValid) {
      throw new WebhookError("Invalid signature", 401);
    }
    return;
  }

  const header = verification.header || DEFAULT_HMAC_HEADER;
  const signature = getHeader(headers, header);
  if (!signature) {
    throw new WebhookError("Missing signature", 401);
  }

  let isValid = false;
  switch (verification.format) {
    case "hmac-sha256":
      isValid = verifyHmacSignature(secret, rawBody, signature);
      break;
    case "hmac-sha1":
      isValid = verifyHmacSignature(secret, rawBody, signature, "sha1");
      break;
    case "timestamped-hmac-sha256":
      isValid = verifyTimestampedHmacSignature(secret, rawBody, signature, {
        timestampKey: verification.timestampKey,
        signatureKey: verification.signatureKey,
        toleranceSeconds: verification.toleranceSeconds,
      });
      break;
    case "token-equality":
      isValid = verifyTokenEquality(secret, signature);
      break;
  }

  if (!isValid) {
    throw new WebhookError("Invalid signature", 401);
  }
}

/** Internal dispatch outcome. A run ID can refer to a rejected setup record;
 * admitted records whether execution passed initial setup/readiness/inputs,
 * independently of the run's eventual success or failure.
 */
export type WebhookTriggerResult =
  | { runId: string; skipped?: undefined; admitted: boolean }
  | (WebhookDeliverySkip & { runId?: undefined });

export interface HandleWebhookTriggerOptions {
  /**
   * Skip the "workflow must declare a webhook trigger" gate. ONLY for callers
   * that have already fully authenticated the request against their own
   * integration secret before dispatching (today: the Kapso inbound webhook in
   * `src/http/webhooks.ts`, which verifies the Kapso signature over the raw
   * body first and then dispatches to an operator-registered workflow mapping).
   * Never set this on a path that accepts an unauthenticated request.
   */
  alreadyAuthenticated?: boolean;
  /** Canonical user resolved by an authenticated integration ingress. */
  requestedByUserId?: string;
  /** Return after admission; let the engine supervise the graph walk in background. */
  detach?: boolean;
}

/**
 * Handle an incoming webhook trigger for a workflow.
 *
 * 1. Loads the workflow and finds a webhook trigger in `triggers[]`
 * 2. Rejects the request outright when the workflow declares NO webhook
 *    trigger — being reachable over `/api/webhooks/:workflowId` is opt-in
 * 3. If `hmacSecret` / `verification` is set, resolves the signature header +
 *    secret and verifies the signature against the raw body bytes
 * 4. Parses the raw body as JSON (falling back to the raw string when the
 *    body is non-JSON) so the delivery filter and downstream
 *    `{{trigger.deep.path}}` interpolation see the same value
 * 5. Applies `filter` and the deprecated `events` allowlist. A miss returns
 *    a `skipped` result and does not persist a run. A trigger whose filter
 *    or preset is not the documented shape fails closed with 500
 * 6. Starts the workflow execution with the parsed payload
 */
export async function handleWebhookTrigger(
  workflowId: string,
  payload: unknown,
  headers: HeaderBag,
  registry: ExecutorRegistry,
  options: HandleWebhookTriggerOptions = {},
): Promise<WebhookTriggerResult> {
  const workflow = await getWorkflow(workflowId);
  if (!workflow) {
    throw new WebhookError("Workflow not found", 404);
  }

  if (!workflow.enabled) {
    throw new WebhookError("Workflow is disabled", 400);
  }

  // Find webhook trigger in triggers[]
  const webhookTrigger = workflow.triggers.find((t: TriggerConfig) => t.type === "webhook");

  if (!webhookTrigger) {
    // A schedule-only or manual-only workflow never opted into being startable
    // from the internet. Previously the verification block was skipped entirely
    // when no webhook trigger was found, so anyone who learned the workflow UUID
    // could start a run with fully attacker-controlled trigger data (superagent.sh
    // report c27edfd7, finding b132d7c5). Leaving a DECLARED webhook trigger
    // unsigned stays a supported opt-in; being reachable without declaring one at
    // all is not — that would make the opt-in meaningless.
    if (!options.alreadyAuthenticated) {
      throw new WebhookError("Workflow does not declare a webhook trigger", 404);
    }
  } else {
    // Verify against the RAW body bytes — re-serializing would change whitespace /
    // key order and break HMAC formats. `verifyWebhookRequest` returns early only
    // for a trigger that declares neither `hmacSecret` nor `verification` (the
    // explicit open-endpoint opt-in); a trigger with `verification` but no
    // `hmacSecret` still fails closed there.
    await verifyWebhookRequest(
      webhookTrigger,
      typeof payload === "string" ? payload : JSON.stringify(payload),
      headers,
    );
  }

  // Parse after verification. A non-JSON body stays a string: body clauses
  // miss on it, and a delivery with no body clause still starts a run.
  // Downstream `{{trigger.deep.path}}` uses this value.
  const triggerData = parseTriggerPayload(payload);
  if (webhookTrigger) {
    // After verification, so a bad signature is still a 401. Before the run
    // is persisted, so a dropped delivery writes no rows.
    const decision = decideWebhookDelivery(webhookTrigger, headers, triggerData);
    if (decision.action === "invalid") {
      throw new WebhookError(decision.message, 500);
    }
    if (decision.action === "skip") return decision.skip;
  }

  let admitted = false;
  const runId = await startWorkflowExecution(workflow, triggerData, registry, {
    triggerType: "event",
    requestedByUserId: options.requestedByUserId,
    detach: options.detach,
    accept: async (result) => {
      admitted = result.admitted;
    },
  });
  return { runId, admitted };
}

/**
 * If `payload` is a JSON string, parse and return the resulting value;
 * otherwise return it as-is. Empty / non-JSON strings fall back to the raw
 * value so non-JSON webhooks (text/plain, form-encoded, etc.) still produce
 * a usable workflow run.
 */
function parseTriggerPayload(payload: unknown): unknown {
  if (typeof payload !== "string" || payload.length === 0) return payload;
  try {
    return JSON.parse(payload);
  } catch {
    return payload;
  }
}

/**
 * Boot-time, non-blocking inventory: list every enabled workflow that declares
 * an OPEN webhook trigger (neither `hmacSecret` nor `verification`). That is a
 * supported configuration — an intentionally public endpoint, like the open
 * script-run endpoint — so this is informational, not a misconfiguration
 * warning. It exists so an operator auditing a deployment can see, in one line
 * at startup, exactly which workflows anyone holding the URL can start. Never
 * throws — a scan failure must not block server startup.
 */
export async function logOpenWebhookTriggers(): Promise<void> {
  try {
    const open = (await listWorkflows({ enabled: true })).filter((workflow) =>
      workflow.triggers.some(
        (trigger) => trigger.type === "webhook" && !trigger.hmacSecret && !trigger.verification,
      ),
    );
    if (open.length === 0) return;
    console.log(
      `[workflows] ${open.length} enabled workflow(s) expose an open (unsigned) webhook trigger — ` +
        "anyone with the URL can start them, which is a supported opt-in. " +
        "Set `hmacSecret` on a trigger to require a signature: " +
        open.map((workflow) => `${workflow.name} (${workflow.id})`).join(", "),
    );
  } catch (err) {
    console.error("[workflows] Failed to inventory open webhook triggers:", err);
  }
}

/**
 * Start every enabled workflow subscribed to a named in-process event whose
 * trigger `match` fields accept the payload. Returns the workflow run IDs in
 * workflow-list order. A failed subscriber start is logged without preventing
 * delivery to the remaining subscribers.
 *
 * A payload with a `delivery_id` (GitHub `X-GitHub-Delivery`, the Jira
 * webhook identifier) starts at most one run per workflow for that delivery:
 * the key is recorded in the run's own transaction, so a redelivery, a retry
 * or a concurrent duplicate finds it and starts nothing.
 */
export async function handleEventTrigger(
  eventName: string,
  payload: unknown,
  registry: ExecutorRegistry,
): Promise<string[]> {
  const ontology = isOntologyEventName(eventName);
  const workflows = ontology
    ? await getCachedWorkflowsByEventName(eventName)
    : await getWorkflowsByEventName(eventName);
  const deliveryId = eventDeliveryId(payload);

  const runIds: string[] = [];
  for (const workflow of workflows) {
    if (!(await workflowEventTriggerMatches(workflow, eventName, payload))) continue;
    let originChain: string[] | undefined;
    if (ontology) {
      const event = payload as OntologyEventPayload;
      const skip = await ontologySkipReason(workflow, eventName, event);
      if (skip) {
        console.log(
          `[workflows] ${eventName} ${event.rowId}: skipped workflow ${workflow.id}: ${skip}`,
        );
        continue;
      }
      originChain = [...(event.origin?.chain ?? []), `workflow:${workflow.id}`];
    }
    const claim: WorkflowIdempotencyClaim | undefined = deliveryId
      ? {
          principal: `event:${eventName}`,
          operation: "workflow.trigger",
          targetId: workflow.id,
          key: deliveryId,
          fingerprint: workflowRequestFingerprint("workflow.trigger", { eventName, deliveryId }),
        }
      : undefined;
    try {
      if (claim && (await findAcceptedWorkflowOperation(claim))) {
        console.log(
          `[workflows] ${eventName} delivery ${deliveryId} already started workflow ${workflow.id}; skipping`,
        );
        continue;
      }
      const runId = await startWorkflowExecution(workflow, payload, registry, {
        triggerType: "event",
        ...(originChain ? { originChain, rateCap: true } : {}),
        accept: claim
          ? async (run) => {
              await recordAcceptedWorkflowOperation(claim, {
                workflowId: workflow.id,
                runId: run.runId,
                status: 201,
                body: { runId: run.runId, skipped: run.skipped },
              });
            }
          : undefined,
      });
      runIds.push(runId);
    } catch (err) {
      // A concurrent copy of this delivery committed its run first.
      if (err instanceof IdempotencyKeyTakenError) continue;
      console.error(
        `[workflows] Failed to start workflow ${workflow.id} for ${eventName} event trigger:`,
        scrubSecrets(err instanceof Error ? err.message : String(err)),
      );
    }
  }
  return runIds;
}

/**
 * Why a row or task event must not start this workflow: its creator can no
 * longer read the record, the workflow is already in the event's origin chain
 * (or the chain is full), or it hit the per-minute cap. The cap here is the
 * fast path; `startWorkflowExecution` rechecks it inside the run transaction.
 */
async function ontologySkipReason(
  workflow: Workflow,
  eventName: string,
  event: OntologyEventPayload,
): Promise<string | null> {
  const denied = await ontologyDeliveryReadError(workflow, eventName, event);
  if (denied) return `creator cannot read it (${denied})`;
  const origin = checkOrigin(event.origin?.chain ?? [], `workflow:${workflow.id}`);
  if (!origin.ok) return origin.reason;
  if (await overEventRateCap(workflow.id)) return RATE_CAP_ERROR;
  return null;
}

function eventDeliveryId(payload: unknown): string | undefined {
  if (!payload || typeof payload !== "object") return undefined;
  const id = (payload as { delivery_id?: unknown }).delivery_id;
  return typeof id === "string" && id ? id : undefined;
}

/**
 * Handle a schedule trigger: find workflows linked to this schedule and execute them.
 * Returns an array of workflow run IDs. Empty array means no workflows matched
 * (caller should fall through to standalone task creation).
 */
export async function handleScheduleTrigger(
  scheduleId: string,
  schedule: ScheduledTask,
  registry: ExecutorRegistry,
): Promise<string[]> {
  const workflows = await getWorkflowsByScheduleId(scheduleId);
  if (workflows.length === 0) return [];

  const runIds: string[] = [];
  let firstFailure: Error | undefined;
  for (const workflow of workflows) {
    const triggerData = {
      scheduleId,
      scheduleName: schedule.name,
      firedAt: new Date().toISOString(),
    };
    try {
      const runId = await startWorkflowExecution(workflow, triggerData, registry, {
        triggerType: "schedule",
        triggeredByAgentId: schedule.createdByAgentId,
        requestedByUserId: schedule.createdBy,
        scheduleId,
      });
      runIds.push(runId);
      console.log(
        `[Triggers] Schedule "${schedule.name}" triggered workflow "${workflow.name}" (run: ${runId})`,
      );
    } catch (err) {
      const failure = err instanceof Error ? err : new Error(String(err));
      firstFailure ??= failure;
      console.error(
        `[Triggers] Schedule ${scheduleId} failed to start workflow ${workflow.id}:`,
        scrubSecrets(failure.message),
      );
    }
  }
  // An empty result means no bindings and creates a standalone task. If every start
  // failed, keep the scheduler's error policy. A partial success keeps its cadence.
  if (runIds.length === 0 && firstFailure) throw firstFailure;
  return runIds;
}

/**
 * Verify an HMAC signature (SHA-256 by default, SHA-1 for senders such as Vercel).
 * Supports both `<algorithm>=<hex>` format and raw hex.
 */
export function verifyHmacSignature(
  secret: string,
  body: string,
  providedSignature: string,
  algorithm: "sha256" | "sha1" = "sha256",
): boolean {
  const hmac = crypto.createHmac(algorithm, secret);
  hmac.update(body);
  const expectedHex = hmac.digest("hex");

  // Support "sha256=<hex>" / "sha1=<hex>" format (GitHub-style)
  const prefix = `${algorithm}=`;
  const normalizedProvided = providedSignature.startsWith(prefix)
    ? providedSignature.slice(prefix.length)
    : providedSignature;

  // Constant-time comparison
  try {
    return crypto.timingSafeEqual(
      Buffer.from(normalizedProvided, "hex"),
      Buffer.from(expectedHex, "hex"),
    );
  } catch {
    return false;
  }
}

export function verifyTimestampedHmacSignature(
  secret: string,
  body: string,
  headerValue: string,
  opts: {
    timestampKey?: string;
    signatureKey?: string;
    toleranceSeconds?: number;
  } = {},
  nowMs = Date.now(),
): boolean {
  const timestampKey = opts.timestampKey ?? "t";
  const signatureKey = opts.signatureKey ?? "v1";
  const toleranceSeconds = opts.toleranceSeconds ?? 300;
  const parsed = parseSignatureHeader(headerValue);
  const timestampValue = parsed.get(timestampKey)?.[0];
  const signatures = parsed.get(signatureKey) ?? [];

  if (!timestampValue || signatures.length === 0 || !/^\d+$/.test(timestampValue)) {
    return false;
  }

  const timestampSeconds = Number(timestampValue);
  if (!Number.isSafeInteger(timestampSeconds)) {
    return false;
  }

  const ageSeconds = Math.abs(nowMs / 1000 - timestampSeconds);
  if (ageSeconds > toleranceSeconds) {
    return false;
  }

  const hmac = crypto.createHmac("sha256", secret);
  hmac.update(`${timestampValue}.${body}`);
  const expectedHex = hmac.digest("hex");
  const expected = Buffer.from(expectedHex, "hex");

  return signatures.some((signature) => timingSafeEqualHex(signature, expected));
}

const STANDARD_WEBHOOK_SECRET_PREFIX = "whsec_";

/**
 * Decode a Standard Webhooks signing secret: strip an optional `whsec_` prefix,
 * then base64-decode. Returns null when the remainder is not valid, non-empty
 * base64 — a misconfigured secret must fail closed, not sign with garbage bytes.
 */
export function decodeStandardWebhookSecret(secret: string): Buffer | null {
  const encoded = secret.startsWith(STANDARD_WEBHOOK_SECRET_PREFIX)
    ? secret.slice(STANDARD_WEBHOOK_SECRET_PREFIX.length)
    : secret;
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded) || encoded.length % 4 === 1) {
    return null;
  }
  const key = Buffer.from(encoded, "base64");
  return key.length > 0 ? key : null;
}

/**
 * Verify a Standard Webhooks (https://www.standardwebhooks.com/) symmetric
 * signature. Signed content is `{webhook-id}.{webhook-timestamp}.{raw body}`,
 * HMAC-SHA256 keyed with the decoded secret. `webhook-signature` is a
 * space-delimited list of `<version>,<base64>` entries; any matching `v1` entry
 * passes (secret rotation), other versions (e.g. asymmetric `v1a`) are skipped.
 */
export function verifyStandardWebhookSignature(
  key: Buffer,
  body: string,
  headers: { id: string; timestamp: string; signature: string },
  opts: { toleranceSeconds?: number } = {},
  nowMs = Date.now(),
): boolean {
  const toleranceSeconds = opts.toleranceSeconds ?? 300;
  if (!/^\d+$/.test(headers.timestamp)) {
    return false;
  }
  const timestampSeconds = Number(headers.timestamp);
  if (!Number.isSafeInteger(timestampSeconds)) {
    return false;
  }
  if (Math.abs(nowMs / 1000 - timestampSeconds) > toleranceSeconds) {
    return false;
  }

  const expected = Buffer.from(
    crypto
      .createHmac("sha256", key)
      .update(`${headers.id}.${headers.timestamp}.${body}`)
      .digest("base64"),
  );

  return headers.signature.split(" ").some((entry) => {
    const separatorIndex = entry.indexOf(",");
    if (separatorIndex <= 0 || entry.slice(0, separatorIndex) !== "v1") return false;
    const provided = Buffer.from(entry.slice(separatorIndex + 1));
    return provided.length === expected.length && crypto.timingSafeEqual(provided, expected);
  });
}

export function verifyTokenEquality(secret: string, providedToken: string): boolean {
  const secretDigest = crypto.createHash("sha256").update(secret).digest();
  const providedDigest = crypto.createHash("sha256").update(providedToken).digest();
  return crypto.timingSafeEqual(providedDigest, secretDigest);
}

function parseSignatureHeader(headerValue: string): Map<string, string[]> {
  const parsed = new Map<string, string[]>();
  for (const part of headerValue.split(",")) {
    const trimmed = part.trim();
    const separatorIndex = trimmed.indexOf("=");
    if (separatorIndex <= 0) continue;

    const key = trimmed.slice(0, separatorIndex).trim();
    const value = trimmed.slice(separatorIndex + 1).trim();
    const values = parsed.get(key) ?? [];
    values.push(value);
    parsed.set(key, values);
  }
  return parsed;
}

function timingSafeEqualHex(providedHex: string, expected: Buffer): boolean {
  try {
    return crypto.timingSafeEqual(Buffer.from(providedHex, "hex"), expected);
  } catch {
    return false;
  }
}

/**
 * Error class for webhook-specific errors with HTTP status codes.
 */
export class WebhookError extends Error {
  constructor(
    message: string,
    public readonly statusCode: number,
  ) {
    super(message);
    this.name = "WebhookError";
  }
}
