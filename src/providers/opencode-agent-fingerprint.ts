import { createHash } from "node:crypto";
import {
  isMirrorOnlyInstructionNotice,
  matchesLiveOpencodeMirror,
  stripOpencodeProfileMirrors,
} from "./opencode-instruction-sources";

const INSTRUCTION_KEYS = ["core/instructions", "core/cwd-instructions"] as const;
export type NativeInstruction = { key: string; text: string };

/** Stable source content only, not generated model identity/session counters. */
export function nativeInstructionsFromRaw(
  raw: {
    source: string;
    parts: ReadonlyArray<{
      slot: string;
      ref?: { kind: string; source?: string; name?: string };
      text?: string;
    }>;
  },
  ignored: ReadonlySet<string> = new Set(),
): NativeInstruction[] {
  if (raw.source !== "live")
    throw new Error("Cannot approve native instructions without a live preflight");
  return INSTRUCTION_KEYS.flatMap((key) => {
    const parts = raw.parts.filter(
      (part) =>
        part.slot === "system" &&
        part.ref?.kind === "instruction" &&
        part.ref.source === key &&
        !(
          part.ref.name &&
          ignored.has(part.ref.name) &&
          typeof part.text === "string" &&
          matchesLiveOpencodeMirror(part.ref.name, part.text)
        ),
    );
    if (parts.some((part) => typeof part.text !== "string"))
      throw new Error("Native instruction contents are unavailable");
    const text = parts
      .map((part) => part.text!)
      .filter(Boolean)
      .join("\n\n");
    return text ? [{ key, text: ignored.size ? text.trimEnd() : text }] : [];
  });
}

export function nativeInstructionsFromContext(
  event: {
    system: ReadonlyArray<{
      metadata?: { experimental?: { instructions?: ReadonlyArray<{ key: string; text: string }> } };
    }>;
    messages?: ReadonlyArray<{ metadata?: Record<string, unknown> }>;
  },
  ignored: ReadonlySet<string> = new Set(),
): NativeInstruction[] {
  assertNativeInstructionHistory(event.messages ?? [], ignored);
  const entries = event.system.flatMap((part) => part.metadata?.experimental?.instructions ?? []);
  return INSTRUCTION_KEYS.flatMap((key) => {
    const selected = entries.filter((entry) => entry.key === key);
    if (selected.some((entry) => typeof entry.text !== "string"))
      throw new Error("Native instruction contents are unavailable");
    const text = selected
      .map((entry) => stripOpencodeProfileMirrors(entry.text, ignored))
      .filter(Boolean)
      .join("\n\n");
    return text ? [{ key, text: ignored.size ? text.trimEnd() : text }] : [];
  });
}

/** Stored history retains notice metadata that SDK model messages may omit. */
export function assertNativeInstructionHistory(
  messages: ReadonlyArray<{ text?: unknown; metadata?: Record<string, unknown> }>,
  ignored: ReadonlySet<string> = new Set(),
): void {
  for (const message of messages) {
    if (message.metadata?.notice !== "instructions") continue;
    if (isMirrorOnlyInstructionNotice(message, ignored)) continue;
    // Initial hashes do not describe later instruction-update messages. Refuse
    // continuation instead of accepting changed sources through conversation history.
    throw new Error(
      "Native instructions changed during this attempt; administrator reapproval required",
    );
  }
}

export function nativeApprovalArtifact(agent: unknown, instructions: NativeInstruction[]) {
  return { version: 1, agent, instructions };
}

/** Canonical JSON: include every effective SDK field; preserve array rule order. */
export function canonicalOpencodeAgent(value: unknown): string {
  const normalize = (input: unknown): unknown => {
    if (input === null || typeof input === "string" || typeof input === "boolean") return input;
    if (typeof input === "number" && Number.isFinite(input)) return input;
    if (Array.isArray(input)) return input.map(normalize);
    if (typeof input === "object" && Object.getPrototypeOf(input) === Object.prototype) {
      return Object.fromEntries(
        Object.entries(input)
          .filter(([, v]) => v !== undefined)
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([key, v]) => [key, normalize(v)]),
      );
    }
    throw new Error("Native OpenCode definition contains unsupported non-JSON data");
  };
  return JSON.stringify(normalize(value));
}

export function fingerprintOpencodeAgent(definition: unknown): string {
  return `sha256:${createHash("sha256").update(canonicalOpencodeAgent(definition)).digest("hex")}`;
}

export function verifyOpencodeAgentFingerprint(definition: unknown, approved: string): void {
  if (
    !/^sha256:[a-f0-9]{64}$/.test(approved) ||
    fingerprintOpencodeAgent(definition) !== approved
  ) {
    throw new Error(
      "Native OpenCode definition fingerprint is not approved; administrator reapproval required",
    );
  }
}
