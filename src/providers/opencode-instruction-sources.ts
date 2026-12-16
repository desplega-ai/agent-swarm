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
    const contents = new TextDecoder().decode(readFileSync(path));
    return `Instructions from: ${path}\n${contents}`.trimEnd();
  } catch {
    return undefined;
  }
}

/** Raw SDK parts carry the source path independently of the rendered header. */
export function matchesLiveOpencodeMirror(path: string, text: string): boolean {
  return text.trimEnd() === renderedMirror(path);
}

function mirrorDigest(rendered: string): string {
  return createHash("sha256").update(rendered).digest("hex");
}

type OpencodeMirrorVersions = Map<string, Map<number, Set<string>>>;

/** History replays earlier versions. Only learn from disk, never from notices. */
export function captureOpencodeMirrors(
  paths: ReadonlySet<string>,
  versions: OpencodeMirrorVersions = new Map(),
): OpencodeMirrorVersions {
  for (const path of paths) {
    const rendered = renderedMirror(path);
    if (rendered === undefined) continue;
    const lengths = versions.get(path) ?? new Map<number, Set<string>>();
    const digests = lengths.get(rendered.length) ?? new Set<string>();
    digests.add(mirrorDigest(rendered));
    lengths.set(rendered.length, digests);
    versions.set(path, lengths);
  }
  return versions;
}

/** Native approval always checks against the live mirror, never a cached version. */
export function stripOpencodeProfileMirrors(
  text: string,
  ignored: ReadonlySet<string>,
  ordinary?: { versions: OpencodeMirrorVersions; notice: boolean },
): string {
  const starts =
    /(?=^(?:Instructions from: |The instructions from |New instructions apply from:$|The instructions changed:$))/gm;
  const boundaries = [
    0,
    ...Array.from(text.matchAll(starts), (match) => match.index).filter(Boolean),
    text.length,
  ];
  const kept: string[] = [];
  for (let i = 0; i < boundaries.length - 1; i++) {
    const start = boundaries[i]!;
    const block = text.slice(start, boundaries[i + 1]);
    const source = /^Instructions from: ([^\r\n]+)/.exec(block)?.[1];
    if (source && ignored.has(source)) {
      // An instruction-like line can also be literal Markdown inside a mirror.
      // Verify the entire rendered version, then advance to the next block.
      let matchedEnd = start;
      let matchedBlock = i;
      const match = (length: number, verify: (candidate: string) => boolean) => {
        const end = start + length;
        if (end <= matchedEnd || end > text.length) return;
        let lastBlock = i;
        // The final boundary is text.length and end cannot exceed it.
        while (boundaries[lastBlock + 1]! < end) lastBlock++;
        if (text.slice(end, boundaries[lastBlock + 1]).trim() !== "") return;
        if (verify(text.slice(start, end))) {
          matchedEnd = end;
          matchedBlock = lastBlock;
        }
      };
      if (ordinary) {
        for (const [length, digests] of ordinary.versions.get(source) ?? []) {
          match(length, (candidate) => digests.has(mirrorDigest(candidate)));
        }
      } else {
        const live = renderedMirror(source);
        if (live !== undefined) match(live.length, (candidate) => candidate === live);
      }
      if (matchedEnd > start) {
        i = matchedBlock;
        continue;
      }
      if (!ordinary) {
        kept.push(block);
        continue;
      }
      // The hook has only rendered text. An unsampled SDK version and a
      // repository block with a matching header are indistinguishable here.
      throw new Error(
        "OpenCode refused an unverified profile mirror in the request; retry with a fresh task session after checking profile and repository instructions",
      );
    }
    // Only ordinary transcript notices can describe a mirror by diff instead
    // of full contents. Never apply this exception to repository discovery.
    const changed = ordinary?.notice
      ? /^The instructions from (.+?) (?:no longer apply\.|changed\. Here's the diff:)\r?$/m.exec(
          block,
        )?.[1]
      : undefined;
    if (!changed || !ignored.has(changed)) kept.push(block);
  }
  return kept.length === boundaries.length - 1 ? text : kept.join("").trimEnd();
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
