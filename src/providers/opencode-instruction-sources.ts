import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { TOOLS_MD_PATH, WORKSPACE_CLAUDE_MD_PATH } from "../utils/profile-paths";

/** Exact shared profile mirrors replaced by the runner's private snapshots. */
export function supersededOpencodeInstructionPaths(): string[] {
  return [
    WORKSPACE_CLAUDE_MD_PATH,
    TOOLS_MD_PATH,
    join(process.env.OPENCODE_TEST_HOME ?? homedir(), ".claude", "CLAUDE.md"),
  ].flatMap((path) => {
    try {
      return [path, realpathSync(path)];
    } catch {
      return [path];
    }
  });
}

/** Keep repository sources; remove only SDK-rendered blocks at exact mirror paths. */
export function stripOpencodeProfileMirrors(text: string, ignored: ReadonlySet<string>): string {
  const blocks = text.split(
    /(?=^(?:Instructions from: |The instructions from |New instructions apply from:$|The instructions changed:$))/m,
  );
  const kept = blocks.filter((block) => {
    const source =
      /^Instructions from: ([^\r\n]+)/.exec(block)?.[1] ??
      /^The instructions from (.+?) (?:no longer apply\.|changed\. Here's the diff:)/.exec(
        block,
      )?.[1];
    return !source || !ignored.has(source);
  });
  return kept.length === blocks.length ? text : kept.join("").trimEnd();
}

/** Only classify proven mirror-only SDK notices. Unknown/mixed sources still deny. */
export function isMirrorOnlyInstructionNotice(
  message: { text?: unknown; metadata?: Record<string, unknown> },
  ignored: ReadonlySet<string>,
): boolean {
  const sources = message.metadata?.instructionSources;
  if (
    !ignored.size ||
    !Array.isArray(sources) ||
    !sources.length ||
    !sources.every((key) => key === "core/instructions" || key === "core/cwd-instructions") ||
    typeof message.text !== "string"
  )
    return false;
  const remainder = stripOpencodeProfileMirrors(message.text, ignored);
  // These headers describe added/replaced sources; without a retained source
  // block they contain no instructions. Never remove arbitrary notice text.
  return (
    remainder !== message.text &&
    remainder
      .replace(/^(?:New instructions apply from:|The instructions changed:)\s*$/gm, "")
      .trim() === ""
  );
}
