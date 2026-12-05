import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { apiKeyAccesses } from "../../scripts/check-api-key-boundary";
import { CHILD_PROCESS_TEST_BUDGET_MS, runChild } from "./test-proc";

describe("API key boundary syntax", () => {
  test("rejects direct reads and writes in each static access form", () => {
    for (const source of [
      "process.env.API_KEY",
      "process.env.AGENT_SWARM_API_KEY = 'key'",
      "process.env['API_KEY']",
      "process['env'][`AGENT_SWARM_API_KEY`]",
      "process.env?.API_KEY",
      "process.env?.['AGENT_SWARM_API_KEY']",
      "process.env /* comment */ . API_KEY",
      "process.env.\nAGENT_SWARM_API_KEY",
      "const { API_KEY } = process.env",
      "const { AGENT_SWARM_API_KEY: key = '' } = process.env",
      "const { ['API_KEY']: key } = process.env",
      "({ API_KEY: key } = process.env)",
      "({ ['AGENT_SWARM_API_KEY']: key } = process.env)",
    ]) {
      expect(apiKeyAccesses("src/probe.ts", source), source).toHaveLength(1);
    }
    expect(apiKeyAccesses("src/probe.tsx", "\nprocess.env['API_KEY']")[0]).toContain(":2:");
  });

  test("accepts helper calls, unrelated keys, comments and string examples", () => {
    for (const source of [
      "const key = getApiKey()",
      "process.env.API_KEY_SUFFIX",
      "const { OTHER_KEY } = process.env",
      "const { API_KEY } = other.env",
      "// process.env.API_KEY",
      "/* process.env['AGENT_SWARM_API_KEY'] */",
      "const example = 'process.env.API_KEY'",
    ]) {
      expect(apiKeyAccesses("src/probe.ts", source), source).toEqual([]);
    }
  });
});

test(
  "the CI shell entry point scans runtime files and preserves its exemptions",
  async () => {
    const repo = await mkdtemp(join(tmpdir(), "root-api-key-boundary-"));
    try {
      await Bun.write(
        join(repo, "src/utils/api-key.ts"),
        "export const key = process.env.API_KEY;",
      );
      await Bun.write(
        join(repo, "src/tests/probe.ts"),
        "process.env.AGENT_SWARM_API_KEY = 'test';",
      );
      await Bun.write(join(repo, "scripts/probe.ts"), "process.env.API_KEY;");
      const gate = resolve(import.meta.dir, "../../scripts/check-api-key-boundary.sh");
      const clean = await runChild(["bash", gate], { cwd: repo });
      expect(clean.exitCode, clean.stderr).toBe(0);
      expect(clean.stdout).toContain("API_KEY boundary check passed.");

      await Bun.write(join(repo, "src/scripts-runtime/probe.tsx"), "process.env['API_KEY'];");
      const bad = await runChild(["bash", gate], { cwd: repo });
      expect(bad.exitCode).toBe(1);
      expect(bad.stderr).toContain("src/scripts-runtime/probe.tsx:1:");
      expect(bad.stderr).not.toContain("src/tests/probe.ts");
      expect(bad.stderr).not.toContain("src/utils/api-key.ts:1:");
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  },
  CHILD_PROCESS_TEST_BUDGET_MS,
);
