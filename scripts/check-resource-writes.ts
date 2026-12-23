#!/usr/bin/env bun
/**
 * check:resource-writes. HTTP handlers and MCP tools write a resource only
 * through its operations module (src/be/resources/), which authorizes and
 * writes in one transaction. A file under src/http/ or src/tools/ fails the
 * check when it reaches a raw mutation of a resource in RESOURCE_WRITES through:
 *
 *   - a value import of the name from any module but the operations module
 *     (`import { createScheduledTask } from "../be/db"`, aliased or not);
 *   - a member of a namespace import or of a dynamic `import()` of such a module
 *     (`db.createScheduledTask`, `(await import("../be/db")).createScheduledTask`);
 *   - the storage repository (`getStorage().repos.schedules.insertScheduledTask`);
 *   - destructuring from any of those;
 *   - an element access by string literal on any object (`db["createScheduledTask"]`).
 *
 * Type-only imports and local names that only look alike do not count. A row's
 * `allowedCallers` lists the files that may call its mutations, each with a
 * reason. A stale entry fails the check. To cover a new resource, add a row.
 * This guard checks only direct writes from src/http/ and src/tools/, so
 * writes through other src/be/ modules (for example src/be/extensions/assets.ts,
 * reached from the extension install route) are out of its scope.
 */
import { readFileSync } from "node:fs";
import { dirname, join, normalize } from "node:path";
import ts from "typescript";
import { listCodeFiles, ROOT } from "./storage-checks/scan";

export type ResourceWrites = {
  resource: string;
  /** The module whose operations callers use instead. */
  operations: string;
  /** Raw db functions and repository methods that write the resource. */
  mutations: readonly string[];
  /** The storage repository of the resource: `getStorage().repos.<repository>`. */
  repository: string;
  /** Files under the scanned directories that may call the mutations, each with a reason. */
  allowedCallers: Readonly<Record<string, string>>;
};

export const SCANNED_DIRS = ["src/http", "src/tools"] as const;

export const RESOURCE_WRITES: readonly ResourceWrites[] = [
  {
    resource: "schedule",
    operations: "src/be/resources/schedules.ts",
    mutations: [
      "createScheduledTask",
      "updateScheduledTask",
      "deleteScheduledTask",
      "insertScheduledTask",
      "setLastError",
      "deleteSpentDeferredSchedules",
    ],
    repository: "schedules",
    allowedCallers: {
      "src/tools/defer-task.ts":
        "books the deferral schedule in the transaction that completes the task; task ownership is its gate, and RESTRICT_WORKER_WRITES lets the deferring worker do it",
    },
  },
  {
    resource: "workflow",
    operations: "src/be/resources/workflows.ts",
    mutations: [
      "createWorkflow",
      "updateWorkflow",
      "deleteWorkflow",
      "createWorkflowVersion",
      "snapshotAndUpdateWorkflow",
      "snapshotAndUpdateWorkflowInTx",
      "insertWorkflow",
      "updateWorkflowColumns",
      "insertVersion",
      "deleteStepsOfWorkflow",
      "deleteRunsOfWorkflow",
    ],
    repository: "workflows",
    allowedCallers: {},
  },
  {
    resource: "script",
    operations: "src/be/resources/scripts.ts",
    // Not listed: the run-time bookkeeping that src/http/scripts.ts and
    // src/http/x.ts do when they run a script (touchScratchScriptLastUsed,
    // restoreScratchScriptLastUsedIfUnchanged, recordScriptApiUsage, and the
    // repository's touchScratchScript, restoreScratchScriptUpdatedAt and
    // recordScriptApiUsage). It is not a caller's write of a script, and an
    // allowedCallers entry would exempt each whole file from this row.
    mutations: [
      "insertScript",
      "upsertScriptRow",
      "upsertScriptByName",
      "deleteScript",
      "purgeExpiredScratchScripts",
      "embedScript",
      "embedUpsertedScript",
      "writeScriptEmbedding",
      "createScriptApi",
      "updateScriptApi",
      "rotateScriptApiSecret",
      "deleteScriptApi",
      "updateScriptMetadata",
      "updateScriptContent",
      "insertScriptVersion",
      "deleteExpiredScratchScripts",
      "replaceArgsJsonSchema",
      "upsertScriptEmbedding",
      "deleteScriptEmbedding",
      "insertScriptApi",
      "setScriptApiToken",
    ],
    repository: "scripts",
    allowedCallers: {},
  },
  {
    resource: "skill",
    operations: "src/be/resources/skills.ts",
    mutations: [
      "createSkill",
      "updateSkill",
      "deleteSkill",
      "upsertSkillFile",
      "upsertSkillFiles",
      "deleteSkillFile",
      "setSkillUpdatedBy",
      "insertSkill",
      "bumpSkillVersion",
      "setUpdatedBy",
    ],
    repository: "skills",
    allowedCallers: {},
  },
  {
    // Skill installs live in the agents repository: `getStorage().repos.agents.installSkill`.
    resource: "skill install",
    operations: "src/be/resources/skills.ts",
    mutations: [
      "installSkill",
      "uninstallSkill",
      "toggleAgentSkill",
      "installSystemDefaultSkillsForAgent",
      "setSkillActive",
      "installSkillIfAbsent",
      "deleteAgentSkills",
    ],
    repository: "agents",
    allowedCallers: {},
  },
  {
    // The extension installer (src/be/extensions/assets.ts) is the only writer of a profile.
    // No HTTP or MCP route writes one: they read through the operations module.
    resource: "agent profile",
    operations: "src/be/resources/agent-profiles.ts",
    mutations: ["insertProfile", "updateProfileContent", "deleteProfile"],
    repository: "agentProfiles",
    allowedCallers: {},
  },
  {
    // The app definition: the `apps` row, its versions and the schema migration that writes
    // rows with it. Row, user-config, sync and action writes are not the definition. The
    // extension installer (src/be/extensions/assets.ts) writes package apps through the
    // operations module too (createManagedApp, updateManagedApp, deleteManagedApp).
    resource: "swarm app",
    operations: "src/be/resources/apps.ts",
    mutations: [
      "createApp",
      "updateApp",
      "deleteApp",
      "snapshotApp",
      "rollbackApp",
      "migrateAppSchema",
      "commitAppDefinitionWrite",
      "importAppBundle",
      "createAppVersion",
      "insertApp",
      "deleteAppFavorites",
      "insertAppVersion",
    ],
    repository: "pages",
    allowedCallers: {},
  },
  {
    // Updates and deletes only: a create (`createPage`) makes a new page, which no extension
    // manages, so the routes and tools make it directly.
    resource: "page",
    operations: "src/be/resources/pages.ts",
    mutations: [
      "updatePage",
      "deletePage",
      "snapshotPage",
      "createPageVersion",
      "deletePageCascade",
      "setPageOwner",
      "insertPageVersion",
    ],
    repository: "pages",
    allowedCallers: {},
  },
];

/** The repo path of an import specifier without its extension, or null for a package. */
function resolveModule(file: string, specifier: string): string | null {
  const path = specifier.startsWith("@/")
    ? `src/${specifier.slice(2)}`
    : specifier.startsWith(".")
      ? normalize(join(dirname(file), specifier))
      : null;
  return path?.replace(/\.tsx?$/, "") ?? null;
}

/** Drop parentheses and `await` around an expression. */
function unwrap(node: ts.Expression): ts.Expression {
  while (ts.isParenthesizedExpression(node) || ts.isAwaitExpression(node)) node = node.expression;
  return node;
}

/** The name of `x.name` or `x["name"]`, else null. */
function memberName(node: ts.Node): string | null {
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
  if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)) {
    return node.argumentExpression.text;
  }
  return null;
}

/** Each place in one file that reaches a mutation of `row`, as `line: what`. */
function violations(file: string, text: string, row: ResourceWrites): string[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const operations = row.operations.replace(/\.tsx?$/, "");
  const mutations = new Set(row.mutations);
  const lineOf = (node: ts.Node) =>
    source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
  const hits: string[] = [];
  const hit = (node: ts.Node, name: string, how: string) =>
    hits.push(`${file}:${lineOf(node)} ${how} ${name}`);

  /** A dynamic `import()` of a module other than the operations module. */
  const isForeignImport = (node: ts.Expression) =>
    ts.isCallExpression(node) &&
    node.expression.kind === ts.SyntaxKind.ImportKeyword &&
    node.arguments[0] !== undefined &&
    ts.isStringLiteralLike(node.arguments[0]) &&
    resolveModule(file, node.arguments[0].text) !== operations;

  // Namespace bindings of foreign modules: `import * as db` and `const db = await import(...)`.
  const namespaces = new Set<string>();
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier))
      continue;
    const clause = statement.importClause;
    if (!clause || clause.isTypeOnly) continue;
    if (resolveModule(file, statement.moduleSpecifier.text) === operations) continue;
    const bindings = clause.namedBindings;
    if (bindings && ts.isNamespaceImport(bindings)) namespaces.add(bindings.name.text);
    if (bindings && ts.isNamedImports(bindings)) {
      for (const element of bindings.elements) {
        const name = (element.propertyName ?? element.name).text;
        if (!element.isTypeOnly && mutations.has(name)) hit(element, name, "imports");
      }
    }
  }
  const collect = (node: ts.Node) => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer &&
      isForeignImport(unwrap(node.initializer))
    ) {
      namespaces.add(node.name.text);
    }
    ts.forEachChild(node, collect);
  };
  collect(source);

  /** An object whose members are raw mutations: a foreign module or the repository. */
  const isMutationSource = (expr: ts.Expression): boolean => {
    const node = unwrap(expr);
    if (ts.isIdentifier(node)) return namespaces.has(node.text);
    if (isForeignImport(node)) return true;
    return (
      memberName(node) === row.repository &&
      memberName((node as ts.PropertyAccessExpression).expression) === "repos"
    );
  };

  const visit = (node: ts.Node) => {
    const name = memberName(node);
    if (name && mutations.has(name)) {
      const object = (node as ts.PropertyAccessExpression | ts.ElementAccessExpression).expression;
      if (ts.isElementAccessExpression(node)) hit(node, name, "reads");
      else if (isMutationSource(object)) hit(node, name, "uses");
    }
    if (
      ts.isVariableDeclaration(node) &&
      ts.isObjectBindingPattern(node.name) &&
      node.initializer &&
      isMutationSource(node.initializer)
    ) {
      for (const element of node.name.elements) {
        const key = element.propertyName ?? element.name;
        if ((ts.isIdentifier(key) || ts.isStringLiteralLike(key)) && mutations.has(key.text)) {
          hit(element, key.text, "destructures");
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return hits;
}

/** `files` maps repo-relative paths under SCANNED_DIRS to their text. */
export function checkResourceWrites(
  files: Readonly<Record<string, string>>,
  table: readonly ResourceWrites[] = RESOURCE_WRITES,
): string[] {
  const failures: string[] = [];
  for (const row of table) {
    const callers = new Set<string>();
    for (const [file, text] of Object.entries(files)) {
      const hits = violations(file, text, row);
      if (hits.length === 0) continue;
      callers.add(file);
      if (row.allowedCallers[file]) continue;
      for (const hit of hits) {
        failures.push(
          `${hit}: write a ${row.resource} through ${row.operations}, or list the file in allowedCallers of scripts/check-resource-writes.ts with a reason.`,
        );
      }
    }
    for (const file of Object.keys(row.allowedCallers)) {
      if (!callers.has(file)) {
        failures.push(
          `allowedCallers of ${row.resource} lists ${file}, which no longer reaches a ${row.resource} mutation: remove the stale entry.`,
        );
      }
    }
  }
  return failures;
}

if (import.meta.main) {
  const files = Object.fromEntries(
    listCodeFiles(SCANNED_DIRS).map((file) => [file, readFileSync(join(ROOT, file), "utf8")]),
  );
  const failures = checkResourceWrites(files);
  for (const failure of failures) console.error(failure);
  if (failures.length) process.exitCode = 1;
  else
    console.log(
      `Resource write check passed (${RESOURCE_WRITES.length} resource(s), ${Object.keys(files).length} files).`,
    );
}
