import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { checkPins } from "../../scripts/check-bun-version";

const ROOT = join(import.meta.dir, "../..");

const WORKER = [
  "FROM ghcr.io/j178/prek:v1 AS prek",
  "FROM oven/bun:1.4.4 AS bun",
  "FROM oven/bun:1.4.4 AS builder",
  "FROM ubuntu:24.04 AS worker-base",
  "COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun",
].join("\n");

const FILES: Record<string, string> = {
  Dockerfile: "FROM oven/bun:1.4.4 AS builder\nFROM debian:bookworm-slim",
  "Dockerfile.worker": WORKER,
  "apps/evals/Dockerfile": "FROM oven/bun:1.4.4",
  "Dockerfile.ui": "FROM --platform=$BUILDPLATFORM oven/bun:1.4.4 AS builder",
};

function run(overrides: Record<string, string | null> = {}) {
  const files: Record<string, string | null> = { ...FILES, ...overrides };
  return checkPins("1.4.4", async (file) => files[file] ?? null);
}

describe("check-bun-version", () => {
  test("every pin at packageManager passes, the two worker stages counted apart", async () => {
    expect(await run()).toEqual({ problems: [], checked: 5 });
  });

  test("a flagged runtime stage at another version fails", async () => {
    const worker = WORKER.replace(
      "FROM oven/bun:1.4.4 AS bun",
      "FROM --platform=linux/amd64 oven/bun:1.4.3 AS bun",
    );
    const { problems } = await run({ "Dockerfile.worker": worker });
    expect(problems).toEqual([
      "Dockerfile.worker: runtime bun stage FROM oven/bun tag is 1.4.3, expected 1.4.4",
    ]);
  });

  test("a missing runtime stage fails even when the builder pin matches", async () => {
    const worker = WORKER.replace("FROM oven/bun:1.4.4 AS bun\n", "").replace(
      "--from=bun",
      "--from=builder",
    );
    const { problems } = await run({ "Dockerfile.worker": worker });
    expect(problems).toEqual(["Dockerfile.worker: no runtime bun stage FROM oven/bun tag found"]);
  });

  test("a digest-qualified pin fails, with or without a matching tag", async () => {
    const digest = `sha256:${"0".repeat(64)}`;
    const worker = WORKER.replace(
      "FROM oven/bun:1.4.4 AS builder",
      `FROM oven/bun:1.4.4@${digest} AS builder`,
    ).replace("FROM oven/bun:1.4.4 AS bun", `FROM oven/bun@${digest} AS bun`);
    const { problems } = await run({ "Dockerfile.worker": worker });
    expect(problems).toEqual([
      `Dockerfile.worker: builder stage FROM oven/bun tag is 1.4.4@${digest}, expected 1.4.4`,
      "Dockerfile.worker: no runtime bun stage FROM oven/bun tag found",
      `Dockerfile.worker:2: Bun image reference that no pin checks: FROM oven/bun@${digest} AS bun`,
    ]);
  });

  test("a Bun image reference that no pin reads fails", async () => {
    const worker = WORKER.replace("--from=bun", "--from=oven/bun:1.4.3");
    const { problems } = await run({ "Dockerfile.worker": worker });
    expect(problems).toEqual([
      "Dockerfile.worker:5: Bun image reference that no pin checks: COPY --from=oven/bun:1.4.3 /usr/local/bin/bun /usr/local/bin/bun",
    ]);
  });

  test("the repo's pins pass, the real worker file yielding both of its pins", async () => {
    const expected = (
      (await Bun.file(join(ROOT, "package.json")).json()) as { packageManager: string }
    ).packageManager.replace("bun@", "");
    expect(await checkPins(expected, async (file) => Bun.file(join(ROOT, file)).text())).toEqual({
      problems: [],
      checked: 5,
    });
  });
});
