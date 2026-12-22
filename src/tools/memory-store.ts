import {
  claimsExtensionActor,
  extensionActorId,
  extensionMemoryOwner,
  isExtensionActor,
} from "@desplega/extensions/runtime-operations";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod";
import { getAgentById, getTaskById } from "@/be/db";
import { indexMemoryContent } from "@/be/memory/index-content";
import { assertKeyWritable, MemoryKeyError } from "@/be/memory/key-guard";
import {
  MEMORY_KEY_MAX_LENGTH,
  MEMORY_KEY_PATTERN,
  MEMORY_KEY_PATTERN_MESSAGE,
  resolveStoreKey,
} from "@/be/memory/key-paths";
import { gateMemoryWrite, memoryWriteBlockedMessage, toolWriter } from "@/be/memory/write-gate";
import {
  extensionForbiddenMemoryKey,
  extensionHasOperation,
  extensionMemoryContentTooLarge,
} from "@/tools/extension-scope";
import {
  createToolRegistrar,
  requestExtension,
  swarmToolOutputSchema,
  toolErr,
  toolOk,
} from "@/tools/utils";
import { AgentMemoryScopeSchema } from "@/types";

export const registerMemoryStoreTool = (server: McpServer) => {
  createToolRegistrar(server)(
    "memory-store",
    {
      title: "Store a memory",
      description:
        "Store a learning as a searchable memory: a fix, a pattern, a gotcha, a fact about a repo or a person. Use it when you solve something that will come back. Scope 'agent' is visible only to you. Scope 'swarm' is visible to every agent. Long content is split into chunks and embedded in the background. Search first with memory-search when a similar memory may exist, then edit it with memory-edit instead of storing a duplicate.",
      annotations: { destructiveHint: false },

      inputSchema: z.object({
        content: z
          .string()
          .min(1)
          .describe(
            "The memory body. Markdown is fine. State the fact, the context it applies to, and the evidence.",
          ),
        name: z
          .string()
          .min(1)
          .max(200)
          .optional()
          .describe(
            "Short title used in search results and the UI. Defaults to the first non-empty content line (up to 200 characters). A name that starts with /longterm/ is also used as the key when no key is given.",
          ),
        scope: AgentMemoryScopeSchema.default("agent").describe(
          "'agent' (default): only you can recall it. 'swarm': every agent can recall it.",
        ),
        tags: z
          .union([z.array(z.string()), z.string()])
          .optional()
          .describe(
            "Free-form tags as an array or a comma-separated string, for example a repo name or a topic.",
          ),
        taskId: z
          .uuid()
          .optional()
          .describe("The task this learning came from, when there is one."),
        intent: z
          .string()
          .min(1)
          .optional()
          .describe("Why this is worth remembering. Kept in the audit trail."),
        key: z
          .string()
          .max(MEMORY_KEY_MAX_LENGTH)
          .regex(MEMORY_KEY_PATTERN, MEMORY_KEY_PATTERN_MESSAGE)
          .optional()
          .describe(
            "Optional logical path for this memory, for example '/longterm/facts/swarm-runtime/sqlite-busy-retry'. Lowercase segments joined by '/', starting with '/'. Search it with memory-search keyPrefix and move it with memory-edit newKey. Fails when you already have a memory with this key in this scope. A key under /longterm marks the memory as curated: it never expires and is protected from cleanup. It must start with /longterm/company-story, /longterm/entities/people, /longterm/entities/customers, /longterm/facts, /longterm/decisions, /longterm/workstreams or /longterm/timeline. Paths under /longterm/company-story, /longterm/entities and /longterm/timeline are lead-only. Defaults to an auto key, which makes the memory inbox material.",
          ),
      }),
      outputSchema: swarmToolOutputSchema({
        yourAgentId: z.string().optional(),
        memoryIds: z.array(z.string()).optional(),
        chunks: z.number().int().optional(),
        queued: z.boolean().optional(),
      }),
    },
    async (
      { content, name: requestedName, scope, tags, taskId, intent, key },
      requestInfo,
      _meta,
    ) => {
      const name =
        requestedName ??
        content
          .split(/\r?\n/)
          .find((line) => line.trim())
          ?.trim()
          .slice(0, 200) ??
        "Untitled memory";
      const normalizedTags =
        typeof tags === "string"
          ? tags
              .split(",")
              .map((tag) => tag.trim())
              .filter(Boolean)
          : tags;
      const extension = requestExtension(requestInfo);
      if (!extension && !requestInfo.agentId) {
        return toolErr("Agent ID required. Are you registered in the swarm?");
      }
      if (!extension && claimsExtensionActor(requestInfo.agentId)) {
        return toolErr('Forbidden: memory owner cannot use the reserved "extension:" prefix.');
      }
      const yourAgentId = extension ? undefined : requestInfo.agentId;

      const storeKey = resolveStoreKey(key, requestedName);
      if (extension) {
        if (scope !== "agent") {
          return toolErr(
            'Forbidden: an extension can store memories only in its own scope, not "swarm".',
            { data: { code: "forbidden" } },
          );
        }
        const sizeRefusal = extensionMemoryContentTooLarge(content);
        if (sizeRefusal) return sizeRefusal;
        const keyRefusal = extensionForbiddenMemoryKey(storeKey, name);
        if (keyRefusal) return keyRefusal;
        if (taskId) {
          const task = await getTaskById(taskId);
          if (!isExtensionActor(task?.creatorAgentId, extension.extensionId)) {
            return toolErr(
              `Forbidden: an extension can attach a memory only to a task that it created, not "${taskId}".`,
              { data: { code: "forbidden" } },
            );
          }
        }
      }

      // A /longterm/ name becomes the key, so it must hold up as one. Falling
      // back to an auto key would leave the agent believing it wrote a path.
      if (storeKey && !key && !MEMORY_KEY_PATTERN.test(storeKey)) {
        return toolErr(
          `Name "${storeKey}" starts with /longterm/, so it is used as the key, but it is not a valid key. ${MEMORY_KEY_PATTERN_MESSAGE}`,
          { data: { yourAgentId } },
        );
      }

      try {
        // The key checks (shape, allowed roots, lead-only roots) run inside
        // indexMemoryContent, the same gate POST /api/memory/index passes.
        const ownerId = extension
          ? extensionMemoryOwner(extension.extensionId)
          : requestInfo.agentId!;
        const actorId = extension ? extensionActorId(extension) : requestInfo.agentId!;
        const agent = extension ? undefined : await getAgentById(ownerId);
        const writer = {
          principal: extension ?? {
            kind: "agent" as const,
            agentId: ownerId,
            isLead: agent?.isLead ?? false,
          },
          source: "mcp" as const,
        };
        // Refuse a key the caller may not write before an extension judges it.
        if (storeKey) assertKeyWritable(storeKey, "key", writer);
        const veto = await gateMemoryWrite({
          operation: "store",
          writer: toolWriter(requestInfo, {
            agentId: actorId,
            isLead: !extension && (agent?.isLead ?? false),
          }),
          target: {
            scope,
            source: "manual",
            ownerAgentId: ownerId,
            ...(storeKey ? { key: storeKey } : {}),
            name,
            tags: normalizedTags ?? [],
          },
          content,
        });
        if (veto) {
          return toolErr(memoryWriteBlockedMessage("store", veto), {
            data: { yourAgentId },
          });
        }
        // The caller always owns the row, for both scopes: a swarm memory still
        // records who wrote it (mirrors inject-learning).
        const result = await indexMemoryContent({
          agentId: ownerId,
          content,
          name,
          scope,
          source: "manual",
          sourceTaskId: taskId ?? null,
          tags: normalizedTags,
          intent,
          key: storeKey,
          actorAgentId: actorId,
          ...(extension
            ? {
                changedByAgentId: actorId,
                includeSwarmLinks: extensionHasOperation(extension, "memory-read-swarm"),
              }
            : {}),
          writer,
        });

        return toolOk(
          `Memory "${name}" stored as ${result.chunks} chunk(s) in ${scope} scope. Embedding runs in the background.`,
          {
            data: {
              yourAgentId,
              memoryIds: result.memoryIds,
              chunks: result.chunks,
              queued: result.queued,
            },
          },
        );
      } catch (err) {
        if (err instanceof MemoryKeyError) {
          return toolErr(err.message, { data: { yourAgentId } });
        }
        const message = (err as Error).message;
        if (storeKey && /UNIQUE constraint failed/i.test(message)) {
          return toolErr(
            `Memory store failed: key "${storeKey}" is already used in ${scope} scope. Edit that memory with memory-edit, or pick another key.`,
            { data: { yourAgentId } },
          );
        }
        return toolErr(`Memory store failed: ${message}`, {
          data: { yourAgentId },
        });
      }
    },
  );
};
