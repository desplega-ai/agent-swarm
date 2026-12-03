#!/usr/bin/env bun
/**
 * Asserts that every Bun version pin in the repo equals `packageManager` in
 * package.json. `packageManager` is the single source of truth: setup-bun reads
 * it in CI (`bun-version-file: package.json`), but Dockerfiles cannot, so their
 * literal tags are checked here. A missing pin is a failure too.
 *
 * Usage: bun scripts/check-bun-version.ts
 * Exit 1 with a per-pin report when any pin drifts.
 */

const PACKAGE_JSON = "package.json";

export type Pin = {
  file: string;
  /** Line-anchored regex with one capture group: the version. Every match must equal packageManager. */
  pattern: RegExp;
  /** Human label for the report. */
  what: string;
};

/**
 * `FROM [--flag ...] [docker.io/]oven/bun:<tag>`, or only the stage named `stage`. Flags such
 * as `--platform` are accepted so a qualified FROM is still checked, never skipped. The capture
 * is the whole reference after the colon, so a digest (`:<tag>@sha256:...`) never equals the
 * version and fails: Docker builds from the digest, which this check cannot tie to the tag.
 */
function fromOvenBun(stage?: string): RegExp {
  const as = stage ? `\\s+AS\\s+${stage}(?:\\s|$)` : "";
  return new RegExp(`^FROM\\s+(?:--\\S+\\s+)*(?:docker\\.io/)?oven/bun:(\\S+)${as}`, "gim");
}

export const PINS: Pin[] = [
  { file: "Dockerfile", pattern: fromOvenBun(), what: "FROM oven/bun tag" },
  // Two pins, each required on its own: the compile stage and the stage worker-base copies
  // its runtime /usr/local/bin/bun from.
  {
    file: "Dockerfile.worker",
    pattern: fromOvenBun("builder"),
    what: "builder stage FROM oven/bun tag",
  },
  {
    file: "Dockerfile.worker",
    pattern: fromOvenBun("bun"),
    what: "runtime bun stage FROM oven/bun tag",
  },
  { file: "apps/evals/Dockerfile", pattern: fromOvenBun(), what: "FROM oven/bun tag" },
  { file: "Dockerfile.ui", pattern: fromOvenBun(), what: "FROM oven/bun tag" },
];

/** Any Bun image reference, so one that no pin pattern reads (`COPY --from=oven/bun:x`) fails. */
const BUN_IMAGE_REF = /oven\/bun[:@]/i;

/**
 * Check every pin against `expected`. `read` returns a file's text, or null when it is missing.
 * Returns one line per problem and the number of pins read.
 */
export async function checkPins(
  expected: string,
  read: (file: string) => Promise<string | null>,
  pins: Pin[] = PINS,
): Promise<{ problems: string[]; checked: number }> {
  const problems: string[] = [];
  let checked = 0;
  const covered = new Map<string, Set<number>>();

  for (const pin of pins) {
    const text = await read(pin.file);
    if (text === null) {
      problems.push(`${pin.file}: file not found`);
      continue;
    }
    const lines = covered.get(pin.file) ?? new Set<number>();
    covered.set(pin.file, lines);
    const matches = [...text.matchAll(pin.pattern)];
    if (matches.length === 0) {
      problems.push(`${pin.file}: no ${pin.what} found`);
      continue;
    }
    for (const match of matches) {
      checked += 1;
      lines.add(text.slice(0, match.index).split("\n").length);
      const found = match[1];
      if (found !== expected) {
        problems.push(`${pin.file}: ${pin.what} is ${found}, expected ${expected}`);
      }
    }
  }

  for (const [file, lines] of covered) {
    const text = (await read(file)) ?? "";
    text.split("\n").forEach((line, index) => {
      if (BUN_IMAGE_REF.test(line) && !/^\s*#/.test(line) && !lines.has(index + 1)) {
        problems.push(
          `${file}:${index + 1}: Bun image reference that no pin checks: ${line.trim()}`,
        );
      }
    });
  }

  return { problems, checked };
}

async function readPackageManagerVersion(): Promise<string> {
  const packageJson = (await Bun.file(PACKAGE_JSON).json()) as { packageManager?: unknown };
  const raw = packageJson.packageManager;
  const match = typeof raw === "string" ? raw.match(/^bun@(\d+\.\d+\.\d+)$/) : null;
  if (!match) {
    throw new Error(
      `${PACKAGE_JSON} packageManager must look like "bun@X.Y.Z", got ${String(raw)}`,
    );
  }
  return match[1];
}

async function main(): Promise<void> {
  const expected = await readPackageManagerVersion();
  const { problems, checked } = await checkPins(expected, async (path) => {
    const file = Bun.file(path);
    return (await file.exists()) ? file.text() : null;
  });

  if (problems.length > 0) {
    console.error(
      [
        `Bun version pins are out of sync with ${PACKAGE_JSON} packageManager (bun@${expected}).`,
        ...problems.map((problem) => `  - ${problem}`),
        "Update the pins above (or packageManager) so every Bun version matches, then confirm `bun install --frozen-lockfile` still passes on the new runtime.",
      ].join("\n"),
    );
    process.exit(1);
  }

  console.log(`${checked} Bun version pin(s) match ${PACKAGE_JSON} packageManager bun@${expected}`);
}

if (import.meta.main) await main();
