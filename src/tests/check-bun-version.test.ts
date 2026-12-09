import { describe, expect, test } from "bun:test";
import { checkPins } from "../../scripts/check-bun-version";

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
});
