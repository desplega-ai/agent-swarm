import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { Glob } from "bun";

const ROOT = join(import.meta.dir, "../..");
const SHIPPED = [
  "src/be/seed-scripts/catalog/weekly-dreaming-*.ts",
  "templates/{workflows,schedules}/weekly-dreaming/*",
];
/** The placeholder memory id that the verify script reads as its negative control. */
const ALLOWED = new Set(["00000000-0000-4000-8000-00000000dead"]);

/** Every shape an id of one swarm can have, so the ids themselves stay out of this public repo. */
const PRIVATE: Record<string, RegExp> = {
  "agent, org or drive id": /\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/gi,
  "user id or content hash": /\b[0-9a-f]{32,64}\b/gi,
  "Slack id": /\b[UWCDGTB]0[0-9A-Z]{7,}\b/g,
  "Slack timestamp": /\b1\d{9}\.\d{6}\b/g,
  "person, company or agent name": /\b(?:taras|desplega|picateclas)\b/gi,
  "email address": /\b[\w.+-]+@[\w-]+\.[a-z]{2,}\b/gi,
};

function findPrivate(text: string): string[] {
  return Object.entries(PRIVATE).flatMap(([kind, pattern]) =>
    [...text.matchAll(pattern)].map((m) => m[0]).flatMap((hit) => (ALLOWED.has(hit) ? [] : [kind])),
  );
}

async function shippedFiles(): Promise<Array<{ path: string; text: string }>> {
  const paths = SHIPPED.flatMap((pattern) => [...new Glob(pattern).scanSync(ROOT)]);
  return Promise.all(
    paths.map(async (path) => ({ path, text: await Bun.file(join(ROOT, path)).text() })),
  );
}

describe("weekly-dreaming ships nothing of one swarm", () => {
  test("no id, name or address in the scripts and templates", async () => {
    const files = await shippedFiles();
    // 12 scripts, their shared prelude, and config + content of the two templates.
    expect(files).toHaveLength(17);
    const found = files.flatMap(({ path, text }) => findPrivate(text).map((k) => `${path}: ${k}`));
    expect(found).toEqual([]);
  });

  test("control: each kind is found once it is put into a shipped file", async () => {
    const [file] = await shippedFiles();
    const planted: Record<string, string> = {
      "agent, org or drive id": crypto.randomUUID(),
      "user id or content hash": crypto.randomUUID().replaceAll("-", ""),
      "Slack id": "U0EXAMPLE99",
      "Slack timestamp": "1700000000.123456",
      "person, company or agent name": "Taras",
      "email address": "someone@example.com",
    };
    expect(Object.keys(planted)).toEqual(Object.keys(PRIVATE));
    for (const [kind, value] of Object.entries(planted)) {
      expect(findPrivate(`${file!.text}\n// ${value}\n`), kind).toEqual([kind]);
    }
  });
});
