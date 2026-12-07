import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Summary } from "../../packages/ui-e2e/reporter/ingest-payload.ts";
import { buildUploadPlan } from "../../packages/ui-e2e/reporter/publish-plan.ts";

const root = mkdtempSync(join(tmpdir(), "ui-e2e-publish-plan-"));
const firstDirectory = join(root, "all-results/ui-e2e-results-1");
const secondDirectory = join(root, "all-results/ui-e2e-results-2");

function file(directory: string, name: string): string {
  const path = join(directory, name);
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, "");
  return path;
}

for (const path of [
  "smoke/auto.png",
  "smoke/tasks.png",
  "smoke/retry0.png",
  "failure/failed.png",
  "failure/trace.zip",
  "other/auto.png",
]) {
  file(firstDirectory, path);
}
file(firstDirectory, "summary.json");
file(secondDirectory, "summary.json");

test("buildUploadPlan never resolves an attachment outside its shard directory", () => {
  const escaping: Summary = {
    shard: { current: 1, total: 1 },
    startedAt: "2026-09-07T10:00:00.000Z",
    finishedAt: "2026-09-07T10:01:00.000Z",
    results: [
      {
        specId: "chromium > specs/home.spec.ts > home renders",
        titlePath: ["home renders"],
        title: "home renders",
        file: "specs/home.spec.ts",
        status: "passed",
        durationMs: 10,
        retry: 0,
        attachments: [
          {
            name: "screenshot",
            contentType: "image/png",
            path: "/runner/test-results/../../../../etc/hosts",
          },
        ],
      },
    ],
  };
  const plan = buildUploadPlan([{ dir: firstDirectory, summary: escaping }], "e2e/x/main/abcdef0");
  expect(plan.items.filter((item) => item.kind !== "log")).toEqual([]);
  expect(plan.warnings).toEqual([
    "Skipping missing artifact /runner/test-results/../../../../etc/hosts",
  ]);
});
