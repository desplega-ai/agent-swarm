import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod";
import { getAgentById } from "@/be/db";
import { indexMemoryContent } from "@/be/memory/index-content";
import { MemoryKeyError } from "@/be/memory/key-guard";
import {
  MEMORY_KEY_MAX_LENGTH,
  MEMORY_KEY_PATTERN,
  MEMORY_KEY_PATTERN_MESSAGE,
  resolveStoreKey,
} from "@/be/memory/key-paths";
import { memoryProjectVisibilityEnabled } from "@/be/memory/project-visibility";
import {
  MemoryVisibilityError,
  MemoryWriteVisibilitySchema,
  resolveMemoryWriteVisibility,
} from "@/be/memory/project-write";
import { createToolRegistrar, swarmToolOutputSchema, toolErr, toolOk } from "@/tools/utils";
import { AgentMemoryScopeSchema } from "@/types";
import { getCurrentRequestAuth } from "@/utils/request-auth-context";

export const registerMemoryStoreTool = (server: McpServer) => {
  createToolRegistrar(server)(
    "memory-store",
    {
      title: "Store a memory",
      description:
        "Store a learning as a searchable memory: a fix, a pattern, a gotcha, a fact about a repo or a person. When project memory is enabled, an authorized project task defaults to sharing within that project. Long content is split into chunks and embedded in the background. Search first with memory-search when a similar memory may exist, then edit it with memory-edit instead of storing a duplicate.",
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
        scope: AgentMemoryScopeSchema.optional().describe(
          "'agent': only you can recall it within your visibility context. 'swarm': other agents with access can recall it. Defaults to 'swarm' for project memory and 'agent' otherwise.",
        ),
        visibility: MemoryWriteVisibilitySchema.optional().describe(
          "With project memory enabled, 'project' uses the project granted on your task and 'shared' publishes swarm-wide with permission. Omit to use the task's project by default.",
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
      {
        content,
        name: requestedName,
        scope: requestedScope,
        visibility,
        tags,
        taskId,
        intent,
        key,
      },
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
      if (!requestInfo.agentId) {
        return toolErr("Agent ID required. Are you registered in the swarm?");
      }

      const storeKey = resolveStoreKey(key, requestedName);
      // A /longterm/ name becomes the key, so it must hold up as one. Falling
      // back to an auto key would leave the agent believing it wrote a path.
      if (storeKey && !key && !MEMORY_KEY_PATTERN.test(storeKey)) {
        return toolErr(
          `Name "${storeKey}" starts with /longterm/, so it is used as the key, but it is not a valid key. ${MEMORY_KEY_PATTERN_MESSAGE}`,
          { data: { yourAgentId: requestInfo.agentId } },
        );
      }

      let scope = requestedScope ?? "agent";
      try {
        if (visibility === "shared" && requestedScope === "agent") {
          throw new MemoryVisibilityError("Shared memory requires swarm scope.", 400);
        }
        // The key checks (shape, allowed roots, lead-only roots) run inside
        // indexMemoryContent, the same gate POST /api/memory/index passes.
        const agent =
          storeKey || memoryProjectVisibilityEnabled()
            ? await getAgentById(requestInfo.agentId)
            : undefined;
        const principal = {
          kind: "agent" as const,
          agentId: requestInfo.agentId,
          isLead: agent?.isLead ?? false,
        };
        if (
          memoryProjectVisibilityEnabled() &&
          taskId &&
          requestInfo.sourceTaskId &&
          taskId !== requestInfo.sourceTaskId
        ) {
          throw new MemoryVisibilityError("The memory task must match the current task.", 403);
        }
        const write = await resolveMemoryWriteVisibility({
          principal,
          auth: getCurrentRequestAuth(),
          taskId:
            taskId ?? (memoryProjectVisibilityEnabled() ? requestInfo.sourceTaskId : undefined),
          visibility,
          source: "mcp",
        });
        scope = requestedScope ?? (write.visibility ? "swarm" : "agent");
        // The caller always owns the row, for both scopes: a swarm memory still
        // records who wrote it (mirrors inject-learning).
        const result = await indexMemoryContent({
          agentId: requestInfo.agentId,
          content,
          name,
          scope,
          source: "manual",
          sourceTaskId: write.taskId ?? null,
          visibility: write.visibility,
          tags: normalizedTags,
          intent,
          key: storeKey,
          writer: {
            principal,
            source: "mcp",
          },
        });

        return toolOk(
          `Memory "${name}" stored as ${result.chunks} chunk(s) in ${scope} scope. Embedding runs in the background.`,
          {
            data: {
              yourAgentId: requestInfo.agentId,
              memoryIds: result.memoryIds,
              chunks: result.chunks,
              queued: result.queued,
            },
          },
        );
      } catch (err) {
        if (err instanceof MemoryKeyError || err instanceof MemoryVisibilityError) {
          return toolErr(err.message, { data: { yourAgentId: requestInfo.agentId } });
        }
        const message = (err as Error).message;
        if (storeKey && /UNIQUE constraint failed/i.test(message)) {
          return toolErr(
            `Memory store failed: key "${storeKey}" is already used in ${scope} scope. Edit that memory with memory-edit, or pick another key.`,
            { data: { yourAgentId: requestInfo.agentId } },
          );
        }
        return toolErr(`Memory store failed: ${message}`, {
          data: { yourAgentId: requestInfo.agentId },
        });
      }
    },
  );
};
