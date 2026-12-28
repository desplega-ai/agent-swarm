import type { ExecutorMeta, ScriptRunCapture, WorkflowNode } from "../types";
import type { ExecutorResult } from "./executors/base";
import type { ExecutorRegistry } from "./executors/registry";
import { validateJsonSchema } from "./json-schema-validator";
import { recordValidatorScriptRun } from "./script-step-runs";

/** Validate successful output before step validation or checkpointing. */
export function validateOutputSchema(node: WorkflowNode, result: ExecutorResult): string | null {
  if (!node.outputSchema || result.status !== "success") return null;

  const errors = validateJsonSchema(node.outputSchema as Record<string, unknown>, result.output);
  return errors.length > 0 ? `Output schema validation failed: ${errors.join("; ")}` : null;
}

export type ValidationOutcome = "pass" | "halt" | "retry";

export interface ValidationRunResult {
  outcome: ValidationOutcome;
  /** Whether the validation actually passed (true) or failed (false). */
  passed?: boolean;
  /** Context additions if retry is needed */
  retryContext?: Record<string, unknown>;
  /** The validator's own error, when it failed with one. */
  error?: string;
}

/** The step error of a failed validation: the fixed prefix, then the validator's error. */
export function validationStepError(result: ValidationRunResult): string {
  const prefix = result.outcome === "halt" ? "Validation failed (mustPass)" : "Validation failed";
  return result.error ? `${prefix}: ${result.error}` : prefix;
}

/**
 * Normalize executor output to a pass/fail boolean.
 *
 * Different executors use different output shapes to indicate success.
 * This adapter maps each executor type's convention to a uniform boolean.
 */
export function extractPassResult(executorType: string, output: unknown): boolean {
  if (!output || typeof output !== "object") return false;
  const o = output as Record<string, unknown>;

  switch (executorType) {
    case "validate":
      return o.pass === true;
    case "script":
      return o.exitCode === 0;
    case "property-match":
      return o.passed === true;
    case "raw-llm":
      // For raw-llm used as validator, check if the LLM output contains a structured pass result
      if (typeof o.result === "object" && o.result !== null) {
        return (o.result as Record<string, unknown>).pass === true;
      }
      return false;
    default:
      // Generic fallback: check for common pass indicators
      return o.pass === true || o.passed === true || o.exitCode === 0;
  }
}

/**
 * Run per-step validation after a step completes.
 *
 * If the node has no validation config, returns "pass" immediately.
 * Otherwise runs the validation executor and returns the outcome.
 */
export async function runStepValidation(
  registry: ExecutorRegistry,
  stepNode: WorkflowNode,
  stepOutput: unknown,
  context: Record<string, unknown>,
  meta: ExecutorMeta,
): Promise<ValidationRunResult> {
  if (!stepNode.validation) {
    return { outcome: "pass" };
  }

  const validation = stepNode.validation;
  const executorType = validation.executor || "validate";

  const executor = registry.get(executorType);
  const validationConfig = {
    targetNodeId: meta.nodeId,
    ...validation.config,
  };

  // Build a context that includes the step output under its nodeId
  const validationContext: Record<string, unknown> = {
    ...context,
    [meta.nodeId]: stepOutput,
  };

  const startedAt = new Date().toISOString();
  // The validator's own capture: sharing the validated step's would overwrite
  // that step's resolved script with the validator's.
  const scriptRun: ScriptRunCapture = {};
  const result = await executor.run({
    config: validationConfig,
    context: validationContext,
    meta: {
      ...meta,
      stepId: crypto.randomUUID(), // Validation gets its own step ID
      scriptRun: executorType === "swarm-script" ? scriptRun : undefined,
    },
  });

  if (executorType === "swarm-script") {
    // The validator's own step id is not a step row: its history row points at
    // the step it validated.
    await recordValidatorScriptRun(
      {
        runId: meta.runId,
        stepId: meta.stepId,
        config: validationConfig,
        capture: scriptRun,
        startedAt,
        requestedByUserId: meta.requestedByUserId,
      },
      result,
    );
  }

  const passed = result.status === "success" && extractPassResult(executorType, result.output);

  if (passed) {
    return { outcome: "pass", passed: true };
  }

  // Validation failed
  if (validation.mustPass) {
    // A validator that no retry can change (for example a refused inline script) halts the step:
    // a rerun would repeat the step's side effects for nothing.
    if (validation.retry && result.retryable !== false) {
      return {
        outcome: "retry",
        passed: false,
        retryContext: {
          previousOutput: stepOutput,
          validationResult: result.output,
        },
        error: result.error,
      };
    }
    return { outcome: "halt", passed: false, error: result.error };
  }

  // mustPass is false — treat failure as pass (advisory validation)
  return { outcome: "pass", passed: false };
}
