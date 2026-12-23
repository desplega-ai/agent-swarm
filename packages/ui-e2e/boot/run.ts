import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { assertAllowedTarget, readTarget } from "./policy";
import { balanceShardArgs } from "./shard";

const packageRoot = resolve(import.meta.dir, "..");
const repoRoot = resolve(packageRoot, "../..");

// Spawn the installed bin directly: a bare `npx playwright` would download an
// unrelated package when the workspace install is missing.
async function findPlaywrightBin(): Promise<string> {
  for (const root of [packageRoot, repoRoot]) {
    const candidate = resolve(root, "node_modules/.bin/playwright");
    if (await Bun.file(candidate).exists()) return candidate;
  }
  throw new Error(`Playwright binary not found under ${packageRoot} or ${repoRoot}`);
}

async function run(command: string[], cwd: string, env = process.env): Promise<number> {
  const child = Bun.spawn(command, {
    cwd,
    env,
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  });
  return child.exited;
}

async function main(): Promise<void> {
  const target = readTarget(process.env);
  if (target.mode === "remote") {
    assertAllowedTarget(target.apiUrl);
    console.log(
      `[ui-e2e] target: remote api=${new URL(target.apiUrl).host} ui=${target.uiUrl ?? "static build"} seed=${target.seed}`,
    );
  } else {
    console.log("[ui-e2e] target: local");
  }

  let noBuild = false;
  const passthrough: string[] = [];
  for (const argument of Bun.argv.slice(2)) {
    if (argument === "--") continue;
    if (argument === "--no-build") {
      noBuild = true;
      continue;
    }
    passthrough.push(argument);
  }

  if (!noBuild && !process.env.E2E_UI_URL) {
    const ui = resolve(repoRoot, "apps/ui");
    const env = { ...process.env, VITE_API_URL: "", VITE_API_KEY: "", VITE_DEMO_MODE: "" };
    // UI_E2E_SKIP_TYPECHECK=1 (the CI shards) builds without `tsc -b`: Merge Gate's UI Lint and
    // Type Check job runs it once, in parallel, whenever the shards run.
    if (process.env.UI_E2E_SKIP_TYPECHECK !== "1") {
      const typecheckExit = await run(["bunx", "tsc", "-b"], ui, env);
      if (typecheckExit !== 0) process.exit(typecheckExit);
    }
    // Both commands of apps/ui's build:bundle at the same time. The embed bundle goes to its own
    // directory first, because the dashboard build empties dist.
    const embedDir = await mkdtemp(join(tmpdir(), "ui-e2e-embed-"));
    // Coverage maps the bundle back to apps/ui/src, so the dashboard build needs sourcemaps.
    const coverage = process.env.UI_E2E_COVERAGE === "1" ? ["--sourcemap"] : [];
    const exits = await Promise.all([
      run(["bunx", "vite", "build", ...coverage], ui, env),
      run(["bunx", "vite", "build", "-c", "vite.embed.config.ts", "--outDir", embedDir], ui, env),
    ]);
    const buildExit = exits.find((code) => code !== 0);
    if (buildExit !== undefined) process.exit(buildExit);
    await cp(embedDir, resolve(ui, "dist"), { recursive: true });
    await rm(embedDir, { recursive: true });
  }

  const playwrightExit = await run(
    [await findPlaywrightBin(), "test", ...(await balanceShardArgs(passthrough))],
    packageRoot,
  );
  process.exit(playwrightExit);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
