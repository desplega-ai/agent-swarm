import { describe, expect, test } from "bun:test";
import { join } from "node:path";

/**
 * Every `npm install` that a Dockerfile.worker RUN executes as root must pass
 * `--ignore-scripts`, so no dependency's lifecycle script runs as root during the
 * image build. A top-level package whose own install step is needed runs that step
 * explicitly, by path, after the install. The worker-full stages run only after
 * merge, so a missing flag there is never caught by a PR build.
 */

type NpmInstall = { stage: string; user: string; command: string; ignoresScripts: boolean };

/** Join `\`-continued lines and return each instruction with its keyword. */
function instructions(dockerfile: string): { keyword: string; body: string }[] {
  const out: { keyword: string; body: string }[] = [];
  let current: string | null = null;
  for (const raw of dockerfile.split("\n")) {
    const line = raw.trimEnd();
    if (current === null) {
      if (/^\s*#/.test(line) || !/^[A-Z]+\s/.test(line)) continue;
      current = line;
    } else {
      // Heredoc bodies and comments inside a continued RUN carry no flags.
      if (/^\s*#/.test(line)) continue;
      current += ` ${line.trim()}`;
    }
    if (current.endsWith("\\")) {
      current = current.slice(0, -1);
      continue;
    }
    const match = current.match(/^([A-Z]+)\s+(.*)$/);
    if (match?.[1] && match[2] !== undefined) out.push({ keyword: match[1], body: match[2] });
    current = null;
  }
  return out;
}

function npmInstalls(dockerfile: string): NpmInstall[] {
  const found: NpmInstall[] = [];
  // A stage starts as root unless it builds FROM an earlier stage, whose last USER it keeps.
  const finalUser = new Map<string, string>();
  let stage = "";
  let user = "root";
  for (const { keyword, body } of instructions(dockerfile)) {
    if (keyword === "FROM") {
      if (stage) finalUser.set(stage, user);
      const [, base = "", name = ""] = body.match(/^(\S+)(?:\s+AS\s+(\S+))?/i) ?? [];
      user = finalUser.get(base) ?? "root";
      stage = name || base;
      continue;
    }
    if (keyword === "USER") {
      user = body.trim().split(":")[0] ?? "root";
      continue;
    }
    if (keyword !== "RUN") continue;
    for (const segment of body.split(/&&|;|\|\|/).map((s) => s.trim())) {
      if (!/\bnpm\s+(install|i|ci|add)\b/.test(segment)) continue;
      found.push({
        stage,
        user,
        command: segment,
        ignoresScripts: /(^|\s)--ignore-scripts\b/.test(segment),
      });
    }
  }
  if (stage) finalUser.set(stage, user);
  return found;
}

function rootInstallsRunningScripts(dockerfile: string): string[] {
  return npmInstalls(dockerfile)
    .filter((i) => (i.user === "root" || i.user === "0") && !i.ignoresScripts)
    .map((i) => `${i.stage}: ${i.command}`);
}

describe("Dockerfile.worker npm lifecycle scripts", () => {
  test("the check tells a root install with scripts from a safe one", () => {
    const sample = [
      "FROM ubuntu:24.04 AS base",
      "RUN npm install -g scripted-tool@1.0.0",
      "USER worker",
      "RUN npm install -g --prefix /home/worker/.tool worker-tool@1.0.0",
      "USER root",
      "RUN HOME=/root npm install -g --ignore-scripts quiet-tool@1.0.0 \\",
      "    && rm -rf /root/.npm",
      "RUN sh -c 'cd /opt/deps && npm install --no-audit --no-fund \\",
      "      && ls'",
      "USER worker",
      "FROM base AS leaf",
      "RUN npm install leaf-as-worker@1.0.0",
      "USER root",
      "RUN npm ci --ignore-scripts",
    ].join("\n");

    const installs = npmInstalls(sample);
    expect(installs.map((i) => [i.stage, i.user, i.ignoresScripts])).toEqual([
      ["base", "root", false],
      ["base", "worker", false],
      ["base", "root", true],
      ["base", "root", false],
      ["leaf", "worker", false],
      ["leaf", "root", true],
    ]);
    expect(rootInstallsRunningScripts(sample)).toEqual([
      "base: npm install -g scripted-tool@1.0.0",
      "base: npm install --no-audit --no-fund",
    ]);
  });

  test("the check finds the image's npm installs and their users", async () => {
    const dockerfile = await Bun.file(join(import.meta.dir, "../../Dockerfile.worker")).text();
    const installs = npmInstalls(dockerfile);
    // The OpenCode CLI installs as `worker`; the SDK installs as root with the flag.
    expect(installs.find((i) => i.command.includes("@opencode/cli@"))?.user).toBe("worker");
    expect(installs.find((i) => i.command.includes("@opencode/sdk@"))).toMatchObject({
      user: "root",
      ignoresScripts: true,
    });
    expect(installs.filter((i) => i.user === "root").length).toBeGreaterThanOrEqual(8);
  });

  test("no npm install runs dependency lifecycle scripts as root", async () => {
    const dockerfile = await Bun.file(join(import.meta.dir, "../../Dockerfile.worker")).text();
    expect(rootInstallsRunningScripts(dockerfile)).toEqual([]);
  });
});
