import { describe, expect, test } from "bun:test";
import { validateBundle } from "../be/extensions/validate";
import { loadBundleFixture } from "./fixtures/extensions/load";

describe("extension bundle validation", () => {
  test.each(["../escape.ts"])("rejects unsafe hooks path %s", async (path) => {
    const bundle = await loadBundleFixture("minimal");
    bundle.manifest.assets.hooks = path;
    const result = await validateBundle(bundle);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.diagnostics.join("\n")).toContain("relative POSIX file path");
  });

  test("reports each unsafe file key", async () => {
    const bundle = await loadBundleFixture("minimal");
    bundle.files["../escape.ts"] = "";
    bundle.files["nested/../escape.ts"] = "";
    const result = await validateBundle(bundle);
    expect(result).toEqual({
      ok: false,
      diagnostics: [
        'Unsafe bundle file path: "../escape.ts"',
        'Unsafe bundle file path: "nested/../escape.ts"',
      ],
    });
  });

  test("accepts zod and stdlib imports", async () => {
    const bundle = await loadBundleFixture("minimal");
    bundle.files["hooks.ts"] = `import { table } from "stdlib";
import type { SwarmExtension } from "swarm-extension";
import { z } from "zod";
export const config = z.object({ label: z.string() });
const extension: SwarmExtension = () => { void table([{ ok: true }]); };
export default extension;
`;
    expect(await validateBundle(bundle)).toEqual({ ok: true, manifest: bundle.manifest });
  });

  test("rejects forbidden bare and relative imports", async () => {
    const badImport = await validateBundle(await loadBundleFixture("bad-import"));
    expect(badImport.ok).toBe(false);
    if (!badImport.ok) expect(badImport.diagnostics.join("\n")).toContain("node:fs");

    const relative = await loadBundleFixture("minimal");
    relative.files["hooks.ts"] = `import "./helper";\n${relative.files["hooks.ts"]}`;
    const relativeResult = await validateBundle(relative);
    expect(relativeResult.ok).toBe(false);
    if (!relativeResult.ok) {
      expect(relativeResult.diagnostics.join("\n")).toContain("Relative imports are not allowed");
    }
  });

  test("rejects computed imports, require, and import-equals", async () => {
    const cases = [
      ['const name = "zod"; void import(name);', "Computed import()"],
      ['const name = "zod"; void require(name);', "Computed require()"],
      ['import fs = require("node:fs"); void fs;', "node:fs"],
    ] as const;

    for (const [prefix, diagnostic] of cases) {
      const bundle = await loadBundleFixture("minimal");
      bundle.files["hooks.ts"] = `${prefix}\n${bundle.files["hooks.ts"]}`;
      const result = await validateBundle(bundle);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.diagnostics.join("\n")).toContain(diagnostic);
    }
  });

  test("rejects worker runtime and reserved assets", async () => {
    const worker = await validateBundle(await loadBundleFixture("worker-runtime"));
    expect(worker.ok).toBe(false);
    if (!worker.ok) expect(worker.diagnostics).toContain('runtime "worker" is not supported in v1');

    // Pre-catalog string-shaped asset lists are not the current schema.
    const reserved = await validateBundle(await loadBundleFixture("reserved-assets"));
    expect(reserved.ok).toBe(false);
    if (!reserved.ok) expect(reserved.diagnostics.join("\n")).toContain("assets.skills.0");
  });

  test("workflow files and skill directories must ship with the bundle", async () => {
    const bundle = await loadBundleFixture("minimal");
    bundle.manifest = {
      ...bundle.manifest,
      assets: {
        ...bundle.manifest.assets,
        workflows: [{ file: "workflows/flow.yaml" }],
        skills: [{ dir: "skills/minimal-guide" }],
      },
    };
    expect(await validateBundle(bundle)).toEqual({
      ok: false,
      diagnostics: [
        'Referenced file "workflows/flow.yaml" is missing from files',
        'Referenced file "skills/minimal-guide/SKILL.md" is missing from files',
      ],
    });

    bundle.files["workflows/flow.yaml"] = "name: minimal-flow";
    bundle.files["skills/minimal-guide/SKILL.md"] = "---\nname: minimal-guide\n---";
    bundle.files["skills/minimal-guide/files/notes.md"] = "notes";
    expect((await validateBundle(bundle)).ok).toBe(true);

    bundle.files["skills/minimal-guide/stray.md"] = "not under files/";
    expect(await validateBundle(bundle)).toEqual({
      ok: false,
      diagnostics: [
        "Files not referenced by the manifest are not allowed: skills/minimal-guide/stray.md",
      ],
    });
  });

  test("rejects asset names without the extension prefix", async () => {
    const bundle = await loadBundleFixture("with-assets");
    bundle.manifest.assets.scripts = [
      { name: "echo", file: "scripts/echo.ts", description: "Echo the configured label" },
    ];
    bundle.manifest.assets.schedules = [{ name: "hourly", script: "echo", intervalMs: 3_600_000 }];
    const result = await validateBundle(bundle);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      const diagnostics = result.diagnostics.join("\n");
      expect(diagnostics).toContain(
        'assets.scripts.0.name: script name must start with "with-assets-"',
      );
      expect(diagnostics).toContain(
        'assets.schedules.0.name: schedule name must start with "with-assets-"',
      );
    }
  });

  test("rejects schedules for undeclared scripts and without exactly one trigger", async () => {
    const cases = [
      [
        { name: "with-assets-orphan", script: "with-assets-missing", intervalMs: 60_000 },
        'schedule script "with-assets-missing" is not declared in assets.scripts',
      ],
      [
        { name: "with-assets-none", script: "with-assets-echo" },
        "schedule needs exactly one of cronExpression or intervalMs",
      ],
      [
        {
          name: "with-assets-both",
          script: "with-assets-echo",
          cronExpression: "0 9 * * *",
          intervalMs: 60_000,
        },
        "schedule needs exactly one of cronExpression or intervalMs",
      ],
    ] as const;
    for (const [schedule, diagnostic] of cases) {
      const bundle = await loadBundleFixture("with-assets");
      bundle.manifest.assets.schedules = [schedule];
      const result = await validateBundle(bundle);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.diagnostics.join("\n")).toContain(diagnostic);
    }
  });

  test("rejects derived task fields in a modify result and an unfinished run status", async () => {
    const bundle = await loadBundleFixture("minimal");
    bundle.files["hooks.ts"] = `import type { SwarmExtension } from "swarm-extension";
const extension: SwarmExtension = (api) => {
  api.on("pre.task.create", () => ({ action: "modify", data: { status: "draft" } }));
};
export default extension;
`;
    const result = await validateBundle(bundle);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.diagnostics.join("\n")).toContain("status");

    // The published declaration must carry WorkflowRunStatus, or the status degrades to any.
    bundle.files["hooks.ts"] = `import type { SwarmExtension } from "swarm-extension";
const extension: SwarmExtension = (api) => {
  api.on("post.workflow.runFinished", (event) => {
    const status: typeof event.status = "running";
    void status;
  });
};
export default extension;
`;
    const running = await validateBundle(bundle);
    expect(running.ok).toBe(false);
    if (!running.ok) expect(running.diagnostics.join("\n")).toContain(`TS2322: Type '"running"'`);
  });
});
