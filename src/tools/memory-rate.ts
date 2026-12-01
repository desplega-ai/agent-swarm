import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod";
import { getAgentById } from "@/be/db";
import {
  memoryProjectVisibilityEnabled,
  resolveMemoryProjectContext,
} from "@/be/memory/project-visibility";
import { applyRating, ExplicitSelfDuplicateError } from "@/be/memory/raters/store";
import { REFERENCES_SOURCE_MAX_LENGTH, sanitizeReferencesSource } from "@/be/memory/raters/types";
import { createToolRegistrar, swarmToolOutputSchema, toolErr, toolOk } from "@/tools/utils";
import { getApiKey } from "@/utils/api-key";
import { getScriptApiBaseUrl } from "@/utils/constants";
import { getCurrentRequestAuth } from "@/utils/request-auth-context";

/**
 * Plan: thoughts/taras/plans/2026-05-05-memory-rater-v1.5/step-5.md §1
 *       thoughts/taras/plans/2026-05-05-memory-rater-v1.5/step-6.md §5
 *
 * Worker-facing MCP tool. Posts a single explicit-self `RatingEvent` to the
 * existing `POST /api/memory/rate` endpoint shipped in step-3 and surfaces
 * server status codes as structured `{ success, message }` output instead of
 * throwing — so an agent that mis-uses the tool gets a clear, recoverable
 * answer rather than a tool-call exception.
 *
 * Step-6 added the optional `referencesSource` field — Q2 free-form contract:
 * ≤512 chars, control-char strip, NUL byte rejection. Convention-only shape
 * `<source>:<identifier>` is documentation, NOT enforcement.
 */

const DUPLICATE_MESSAGE =
  "Memory already rated for this task. Use a follow-up memory_rerate tool (coming soon) to override.";

const REFERENCES_SOURCE_DESCRIPTION =
  "Optional external source ID this memory references. Free-form string, " +
  'convention "<source>:<identifier>" (e.g. "github:owner/repo#N", ' +
  '"linear:KEY-N", "customer:<slug>", "slack:<channel>:<ts>", ' +
  '"agentmail:<thread-id>"). Pick any prefix that fits — no closed enum. ' +
  "When present, an edge from this memory to the external source is " +
  "created/updated.";

export const registerMemoryRateTool = (server: McpServer) => {
  createToolRegistrar(server)(
    "memory_rate",
    {
      title: "Rate a memory",
      description:
        "Rate a memory you used in the current task. Call this when a " +
        "retrieved memory was clearly useful (or actively misleading) so " +
        "the swarm learns to surface better memories next time.",
      annotations: { destructiveHint: false },
      inputSchema: z.object({
        id: z
          .string()
          .min(1)
          .optional()
          .describe("Memory ID returned by memory-search (or use memoryId)."),
        memoryId: z.string().min(1).optional().describe("Alias for id, matching memory-get."),
        useful: z
          .boolean()
          .describe("true = this memory helped solve the task; false = misled or wasted time."),
        note: z
          .string()
          .optional()
          .describe(
            "Reason, stored up to 500 characters for telemetry; not surfaced to other agents.",
          ),
        referencesSource: z
          .string()
          .min(1)
          .max(REFERENCES_SOURCE_MAX_LENGTH)
          .optional()
          .describe(REFERENCES_SOURCE_DESCRIPTION),
      }),
      outputSchema: swarmToolOutputSchema(),
    },
    async ({ id, memoryId, useful, note, referencesSource }, requestInfo, _meta) => {
      if (id && memoryId && id !== memoryId) {
        return toolErr("id and memoryId must identify the same memory; supply only one.");
      }
      const resolvedMemoryId = id ?? memoryId;
      if (!resolvedMemoryId)
        return toolErr("Supply id (or its alias memoryId) from memory-search.");
      if (!requestInfo.agentId) {
        return toolErr("Agent ID required. Are you registered in the swarm?");
      }
      if (!requestInfo.sourceTaskId) {
        return toolErr(
          "memory_rate must be called from within a task — no source task ID was found.",
        );
      }

      let cleanedReferencesSource: string | undefined;
      if (referencesSource !== undefined) {
        const cleaned = sanitizeReferencesSource(referencesSource);
        if (cleaned === null) {
          return toolErr(
            "referencesSource must not contain NUL bytes or strip to empty after control-char removal.",
          );
        }
        cleanedReferencesSource = cleaned;
      }

      const event = {
        memoryId: resolvedMemoryId,
        signal: useful ? 1 : -1,
        weight: 1.0,
        source: "explicit-self" as const,
        reasoning: (note ?? "").slice(0, 500),
        taskId: requestInfo.sourceTaskId,
        ...(cleanedReferencesSource !== undefined
          ? { referencesSource: cleanedReferencesSource }
          : {}),
      };

      try {
        if (memoryProjectVisibilityEnabled()) {
          // Reuse the caller's authenticated task context. The legacy HTTP
          // bridge uses the server's API key and cannot carry this identity.
          const { agentId } = requestInfo;
          const agent = await getAgentById(agentId);
          const isLead = agent?.isLead === true;
          const context = await resolveMemoryProjectContext(
            { kind: "agent", agentId, isLead },
            getCurrentRequestAuth(),
            event.taskId,
          );
          if (context?.taskId !== event.taskId) {
            return toolErr("Memory rating requires an authorized task.");
          }
          const result = await applyRating([event], {
            taskId: event.taskId,
            requireRetrieval: true,
            viewer: {
              agentId,
              canReadOthers: isLead,
              allowedVisibilities: context.allowedVisibilities,
            },
          });
          return result.applied
            ? toolOk(`Memory ${resolvedMemoryId} rated as ${useful ? "useful" : "not useful"}.`)
            : toolErr(result.rejected[0]?.reason ?? "Memory rating was rejected.");
        }

        const apiUrl = getScriptApiBaseUrl();
        const apiKey = getApiKey();
        const response = await fetch(`${apiUrl}/api/memory/rate`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
            "X-Agent-ID": requestInfo.agentId,
          },
          body: JSON.stringify({ events: [event] }),
        });

        if (response.status === 409) {
          return toolErr(DUPLICATE_MESSAGE);
        }

        if (response.status === 400) {
          let serverError = "";
          try {
            const body = (await response.json()) as { error?: string };
            serverError = body?.error ?? "";
          } catch {
            // body wasn't JSON
          }
          const msg = serverError
            ? `Memory rating rejected: ${serverError}. The memory must have been retrieved by this task before it can be rated.`
            : "Memory rating rejected. The memory must have been retrieved by this task before it can be rated.";
          return toolErr(msg);
        }

        if (!response.ok) {
          return toolErr(`Memory rating failed (HTTP ${response.status}).`);
        }

        return toolOk(`Memory ${resolvedMemoryId} rated as ${useful ? "useful" : "not useful"}.`);
      } catch (err) {
        if (err instanceof ExplicitSelfDuplicateError) return toolErr(DUPLICATE_MESSAGE);
        return toolErr(`Memory rating failed: ${(err as Error).message}`);
      }
    },
  );
};
