import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { CHILD_PROCESS_TEST_BUDGET_MS, expectChildOk, runChild } from "./test-proc";

/**
 * `glab auth login` runs as root with HOME=/home/worker, so its config directory
 * is root-owned and every glab call by the worker user fails until it is reclaimed.
 * Runs the real reclaim section of docker-entrypoint.sh with chown stubbed to a log.
 */
const entrypoint = readFileSync(`${import.meta.dir}/../../docker-entrypoint.sh`, "utf8");

function indexOfOrThrow(marker: string): number {
  const index = entrypoint.indexOf(marker);
  if (index === -1) throw new Error(`Could not locate "${marker}" in docker-entrypoint.sh.`);
  return index;
}

const reclaimStart = indexOfOrThrow("# Reclaim skill directories for the worker user.");
const reclaimEnd = indexOfOrThrow("# Optional: initialize a local PostgreSQL");

describe("docker-entrypoint.sh: glab config ownership", () => {
  test(
    "gives the glab config directory back to worker",
    async () => {
      const result = await runChild(
        [
          "bash",
          "-c",
          `set -e\nchown() { echo "chown $*" >&3; }\nexec 3>&1\n${entrypoint.slice(reclaimStart, reclaimEnd)}`,
        ],
        { env: { PATH: process.env.PATH ?? "/usr/bin:/bin" } },
      );
      expectChildOk(result, "reclaim section");
      expect(result.stdout.split("\n")).toContain(
        "chown -R worker:worker /home/worker/.config/glab-cli",
      );
    },
    CHILD_PROCESS_TEST_BUDGET_MS,
  );

  test("reclaims after the root login and before dropping to worker", () => {
    expect(entrypoint.lastIndexOf("glab auth login --hostname")).toBeLessThan(reclaimStart);
    expect(entrypoint.lastIndexOf("gosu worker")).toBeGreaterThan(reclaimEnd);
  });
});
