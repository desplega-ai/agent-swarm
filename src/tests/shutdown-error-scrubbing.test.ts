import { describe, expect, test } from "bun:test";

const shutdownSourcePath = `${import.meta.dir}/../http/index.ts`;
const shutdownSource = await Bun.file(shutdownSourcePath).text();

describe("shutdown signal handlers", () => {
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    test(`${signal} routes its rejection through scrubSecrets`, () => {
      const handler = shutdownSource.match(
        new RegExp(`process\\.on\\("${signal}",[\\s\\S]*?\\n  \\}\\);`),
      )?.[0];

      expect(handler).toBeDefined();
      expect(handler).toContain("shutdown().catch(");
      expect(handler).toContain("scrubSecrets(");
      // The raw rejection must not be handed to console.error.
      expect(handler).not.toMatch(/console\.error\([^)]*,\s*err\s*\)/);
    });
  }
});
