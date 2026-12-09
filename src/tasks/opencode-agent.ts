import { z } from "zod";

export const OPENCODE_ALLOWED_AGENTS = "OPENCODE_ALLOWED_AGENTS";

// OpenCode's canonical ID is an opaque branded string (including nested IDs).
// Bound task input and reject path syntax/control/wildcard ambiguity; never use
// an ID to open a file or as a shell argument.
export const OpencodeAgentIdSchema = z
  .string()
  .min(1)
  .max(256)
  .refine(
    (id) =>
      id.trim() === id &&
      id !== "swarm" &&
      ![...id].some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127) &&
      !/[\\*?]/.test(id) &&
      id.split("/").every((part) => part !== "" && part !== "." && part !== ".."),
    "Expected an exact native OpenCode agent ID (swarm is reserved)",
  );

const AllowlistSchema = z
  .array(OpencodeAgentIdSchema)
  .max(100)
  .refine((ids) => new Set(ids).size === ids.length);

export function parseOpencodeAgentAllowlist(value: string | undefined): string[] {
  return value === undefined ? [] : AllowlistSchema.parse(JSON.parse(value));
}
