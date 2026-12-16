import { createHash } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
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

function renderedMirror(path: string): string | undefined {
  try {
    return `Instructions from: ${path}\n${readFileSync(path, "utf8")}`.trimEnd();
  } catch {
    return undefined;
  }
}

function mirrorDigest(rendered: string): string {
  return createHash("sha256").update(rendered).digest("hex");
}

/** History replays earlier versions. Only learn from disk, never from notices.
 * The rendered header binds each digest to its exact mirror path. */
export function captureOpencodeMirrors(paths: ReadonlySet<string>, versions: Set<string>): void {
  for (const path of paths) {
    const rendered = renderedMirror(path);
    if (rendered !== undefined) versions.add(mirrorDigest(rendered));
  }
}

/** Native approval always checks against the live mirror, never a cached version. */
export function stripOpencodeProfileMirrors(
  text: string,
  ignored: ReadonlySet<string>,
  ordinary?: { versions: ReadonlySet<string>; notice: boolean },
): string {
  const blocks = text.split(
    /(?=^(?:Instructions from: |The instructions from |New instructions apply from:$|The instructions changed:$))/m,
  );
  const kept = blocks.filter((block) => {
    const source = /^Instructions from: ([^\r\n]+)/.exec(block)?.[1];
    if (source) {
      if (!ignored.has(source)) return true;
      const content = block.trimEnd();
      if (!ordinary) return content !== renderedMirror(source);
      if (ordinary.versions.has(mirrorDigest(content))) return false;
      // The hook has only rendered text. An unsampled SDK version and a
      // repository block with a matching header are indistinguishable here.
      throw new Error(
        "OpenCode refused an unverified profile mirror in the request; retry with a fresh task session after checking profile and repository instructions",
      );
    }
    // Only ordinary transcript notices can describe a mirror by diff instead
    // of full contents. Never apply this exception to repository discovery.
    if (!ordinary?.notice) return true;
    const changed =
      /^The instructions from (.+?) (?:no longer apply\.|changed\. Here's the diff:)\r?$/m.exec(
        block,
      )?.[1];
    return !changed || !ignored.has(changed);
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
