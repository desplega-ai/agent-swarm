import { describe, expect, test } from "bun:test";
import { join } from "node:path";

/**
 * Every file that a Dockerfile.worker RUN downloads with `curl -o <file>` and then
 * installs or unpacks (dpkg, tar, npm, a shell) must first pass a `sha256sum -c` or
 * `sha512sum -c` against a digest pinned in the Dockerfile, in the same RUN. The
 * worker-full stages run only after merge, so a missing pin is never caught by a build.
 */

type Download = { file: string; verified: boolean; consumed: boolean };

/** Join `\`-continued lines and return each RUN instruction body. */
function runInstructions(dockerfile: string): string[] {
  const runs: string[] = [];
  let current: string | null = null;
  for (const raw of dockerfile.split("\n")) {
    const line = raw.trimEnd();
    if (current === null) {
      if (!/^RUN\s/.test(line)) continue;
      current = line.slice(4);
    } else {
      current += ` ${line.trim()}`;
    }
    if (current.endsWith("\\")) {
      current = current.slice(0, -1);
      continue;
    }
    runs.push(current);
    current = null;
  }
  if (current !== null) runs.push(current);
  return runs;
}

function downloads(dockerfile: string): Download[] {
  const found: Download[] = [];
  for (const run of runInstructions(dockerfile)) {
    // `&&` and `;` separate commands; a pipe stays inside one (echo ... | sha256sum -c -).
    const segments = run.split(/&&|;/).map((s) => s.trim());
    segments.forEach((segment, index) => {
      if (!/^curl\s/.test(segment)) return;
      const match = segment.match(/\s-o\s+("[^"]+"|\S+)/);
      if (!match?.[1]) return;
      const file = match[1].replace(/^"|"$/g, "");
      const later = segments.slice(index + 1);
      const isCheck = (s: string) => /\bsha(256|512)sum\s+(-c|--check)\b/.test(s);
      // An install or unpack step: a key file only named in an apt `signed-by=` is not one.
      const isInstall = (s: string) =>
        /^(?:\w+=\S*\s+)*(dpkg|apt-get|apt|tar|unzip|npm|bash|sh)\s/.test(s);
      const consumeAt = later.findIndex((s) => s.includes(file) && isInstall(s));
      const checkAt = later.findIndex((s) => s.includes(file) && isCheck(s));
      found.push({
        file,
        consumed: consumeAt !== -1,
        verified: checkAt !== -1 && (consumeAt === -1 || checkAt < consumeAt),
      });
    });
  }
  return found;
}

function unverifiedInstalls(dockerfile: string): string[] {
  return downloads(dockerfile)
    .filter((d) => d.consumed && !d.verified)
    .map((d) => d.file);
}

describe("Dockerfile.worker download digests", () => {
  test("the check tells a verified download from an unverified one", () => {
    const checked = [
      "ARG TOOL_SHA256=abc",
      'RUN curl -fsSL "https://example.invalid/tool.deb" -o /tmp/tool.deb \\',
      '    && echo "$TOOL_SHA256  /tmp/tool.deb" | sha256sum -c - \\',
      "    && dpkg -i /tmp/tool.deb \\",
      "    && rm /tmp/tool.deb",
    ].join("\n");
    const unchecked = [
      'RUN curl -fsSL "https://example.invalid/tool.deb" -o /tmp/tool.deb \\',
      "    && dpkg -i /tmp/tool.deb \\",
      "    && rm /tmp/tool.deb",
    ].join("\n");
    const checkedAfterUse = [
      'RUN curl -fsSL "https://example.invalid/t.tgz" -o /tmp/t.tgz \\',
      "    && tar -xzf /tmp/t.tgz \\",
      '    && echo "$T_SHA512  /tmp/t.tgz" | sha512sum -c -',
    ].join("\n");
    expect(unverifiedInstalls(checked)).toEqual([]);
    expect(unverifiedInstalls(unchecked)).toEqual(["/tmp/tool.deb"]);
    expect(unverifiedInstalls(checkedAfterUse)).toEqual(["/tmp/t.tgz"]);
    const keyOnly = [
      "RUN curl -fsSL https://example.invalid/key.asc -o /usr/share/keyrings/k.asc \\",
      '    && echo "deb [signed-by=/usr/share/keyrings/k.asc] https://example.invalid/ x main" \\',
      "      > /etc/apt/sources.list.d/k.list",
    ].join("\n");
    expect(unverifiedInstalls(keyOnly)).toEqual([]);
  });

  test("every downloaded package is digest-checked before it is installed", async () => {
    const source = await Bun.file(join(import.meta.dir, "../..", "Dockerfile.worker")).text();
    const installs = downloads(source).filter((d) => d.consumed);
    // Control: the parser sees the pinned standalone downloads (dsh, amp, goose, kiro, grok, fx).
    expect(installs.filter((d) => d.verified).length).toBeGreaterThanOrEqual(6);
    expect(unverifiedInstalls(source)).toEqual([]);
  });
});
