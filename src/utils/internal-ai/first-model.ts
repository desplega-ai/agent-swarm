/**
 * One question to the first configured model that answers it. Task titles and the asks of the
 * inbox walk the same providers and models here.
 *
 * Worker-safe: no bun:sqlite import.
 */

import type { z } from "zod";
import { scrubSecrets } from "../secret-scrubber.js";
import {
  type CompleteStructuredOptions,
  completeStructuredWithModel,
} from "./complete-structured.js";
import { type CredentialKind, type ResolvedCredential, resolveCredentials } from "./credentials.js";

export interface ModelGroup {
  kind: CredentialKind;
  /** Full model strings for this credential kind, best first. */
  models: readonly string[];
}

export interface FirstModelOptions {
  /** Credential lookup env. Defaults to `process.env`. */
  env?: Record<string, string | undefined>;
  /** Optional loopback context for the codex OAuth probe (see `resolveCredentials`). */
  apiUrl?: string;
  apiKey?: string;
  signal?: AbortSignal;
  /** Diagnostic tag forwarded to `completeStructured` logs. */
  callerTag?: string;
  // Test injection points:
  _resolveCredentials?: typeof resolveCredentials;
  _completeStructured?: typeof completeStructuredWithModel;
}

type Question<TZod extends z.ZodTypeAny> = Pick<
  CompleteStructuredOptions<TZod>,
  "zodSchema" | "toolSchema" | "toolName" | "toolDescription" | "systemPrompt" | "userPrompt"
>;

export type FirstModelResult<T> =
  | { ok: true; value: T; model: string; kind: CredentialKind }
  | { ok: false; reason: "no-credentials" | "all-models-failed" };

/**
 * Walks `plan` (provider order, then model order), one call per model. Never throws: an error, or
 * an answer that `read` turns into null, moves on to the next model.
 */
export async function askFirstModel<TZod extends z.ZodTypeAny, T>(
  plan: readonly ModelGroup[],
  question: Question<TZod>,
  read: (data: z.infer<TZod>) => T | null,
  opts: FirstModelOptions & { callerTag: string },
): Promise<FirstModelResult<T>> {
  const { env = process.env, apiUrl, apiKey, signal, callerTag } = opts;
  const resolve = opts._resolveCredentials ?? resolveCredentials;
  const complete = opts._completeStructured ?? completeStructuredWithModel;

  const attempt = async (cred: ResolvedCredential, model: string): Promise<T | null> => {
    try {
      const result = await complete({
        ...question,
        env,
        retries: 1,
        signal,
        callerTag: `${callerTag}:${model}`,
        _credentialOverride: { ...cred, modelDefault: model },
      });
      return result && read(result.data);
    } catch (error) {
      // Provider errors can echo request fragments; scrub before logging.
      console.error(
        scrubSecrets(
          `[${callerTag}] ${model} threw: ${error instanceof Error ? error.message : String(error)}`,
        ),
      );
      return null;
    }
  };

  let sawCredential = false;
  for (const { kind, models } of plan) {
    if (signal?.aborted) break;
    // One lookup per kind, on demand, so the codex OAuth probe (an HTTP call
    // that can rotate a refresh token) runs only when its turn comes.
    const [cred] = await resolve({ env, apiUrl, apiKey, callerTag, kinds: [kind], limit: 1 });
    if (!cred) continue;
    sawCredential = true;
    for (const model of models) {
      if (signal?.aborted) break;
      const value = await attempt(cred, model);
      if (value !== null) return { ok: true, value, model, kind: cred.kind };
    }
  }
  return { ok: false, reason: sawCredential ? "all-models-failed" : "no-credentials" };
}
