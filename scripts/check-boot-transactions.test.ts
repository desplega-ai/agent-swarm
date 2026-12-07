import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import ts from "typescript";
import { applyBootBaseline, bootTransactionViolations } from "./check-boot-transactions";

function inspect(text: string) {
  const file = resolve(import.meta.dir, "__boot_transaction_control.ts");
  const options: ts.CompilerOptions = {
    target: ts.ScriptTarget.ESNext,
    module: ts.ModuleKind.Preserve,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    types: ["bun"],
    skipLibCheck: true,
  };
  const host = ts.createCompilerHost(options);
  const read = host.getSourceFile.bind(host);
  host.getSourceFile = (name, languageVersion, onError, create) =>
    name === file
      ? ts.createSourceFile(
          file,
          `import { Database } from "bun:sqlite";\nconst db = new Database(":memory:");\n${text}`,
          ts.ScriptTarget.Latest,
          true,
        )
      : read(name, languageVersion, onError, create);
  const program = ts.createProgram([file], options, host);
  return bootTransactionViolations(program.getSourceFile(file)!, program.getTypeChecker());
}

describe("raw boot transaction invocation", () => {
  test("accepts direct and stored immediate wrappers, and ignores async storage transactions", () => {
    const result = inspect(`
      db.transaction(() => {}).immediate();
      const batch = db.transaction(() => 1);
      while (batch.immediate() > 0) break;
      const storage = { transaction: async (fn: () => void) => fn() };
      storage.transaction(() => {});
      // db.transaction(() => {})();
      const example = 'db.transaction(() => {})()';
    `);
    expect(result).toEqual({ transactions: 2, violations: [] });
  });

  test("rejects default, deferred, exclusive, escaped, and unused raw wrappers", () => {
    const result = inspect(`
      db.transaction(() => {})();
      db.transaction(() => {}).deferred();
      db.transaction(() => {}).exclusive();
      const batch = db.transaction(() => {});
      batch();
      const escaped = db.transaction(() => {});
      consume(escaped);
      const unused = db.transaction(() => {});
    `);
    expect(result.transactions).toBe(6);
    expect(result.violations.map((violation) => violation.mode)).toEqual([
      "default",
      "escape or other mode",
      "escape or other mode",
      "default",
      "escape or other mode",
      "escape or other mode",
    ]);
  });

  test("scopes the baseline to one default invocation per shipped legacy function", () => {
    const file = "packages/storage-sqlite/src/boot/legacy-data.ts";
    const original = inspect(`
      function storeEncryptedOAuthSecrets() { db.transaction(() => {})(); }
      function replaceCredentialBindingBlob() { db.transaction(() => {})(); }
      function storeEncryptedSecretConfigs() { const txn = db.transaction(() => {}); txn(); }
    `).violations.map((violation) => ({ ...violation, file }));
    expect(applyBootBaseline(original, new Set([file]))).toEqual({ failures: [], exceptions: 3 });
    expect(applyBootBaseline([...original, original[0]!], new Set([file])).failures).toHaveLength(
      1,
    );
    expect(applyBootBaseline(original.slice(1), new Set([file])).failures[0]).toContain("stale");
    expect(
      applyBootBaseline(
        original.map((violation) => ({ ...violation, file: "src/be/new-seeder.ts" })),
        new Set(),
      ).failures,
    ).toHaveLength(3);
  });
});
