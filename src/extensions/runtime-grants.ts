import {
  EXTENSION_RUNTIME_OPERATIONS,
  EXTENSION_STATE_OPERATIONS,
  isGrantableRuntimeOperation,
  MAX_RUNTIME_GRANTS,
  reachesLessThanLegacy,
  SHARED_STATE_GRANT_PREFIX,
  TASK_CONTENT_READ_OPERATION,
} from "@desplega/extensions/runtime-operations";
import ts from "typescript";
import {
  getExtensionById,
  getExtensionVersion,
  insertExtensionRun,
  listExtensionVersions,
} from "../be/extensions/db";
import { modifiedSeededMemoryReaderScripts } from "../be/seed-scripts";
import { getStorage } from "../be/storage";
import { SDK_NAMESPACES, SDK_TOOL_NAME_MAP } from "../scripts-runtime/sdk-allowlist";
import type { Extension, ExtensionManifest } from "../types";
import { isCatalogContent } from "./catalog";
import {
  isTaskContentEvent,
  REDUCED_TASK_KEY_SET,
  type TaskContentEventName,
} from "./task-content";

/**
 * Administrator runtime grants (extensions stack, PR 5 and step 6a).
 *
 * A grant lets one version of one installation, with exactly the content hash of its stored
 * snapshot, use one runtime operation from `@desplega/extensions/runtime-operations`. The
 * grants of the active version apply. An admin can also prepare the grants of any other stored
 * version before activating it: a staged one before an upgrade, an older one before a rollback.
 *
 * Install is consent: an install, an upgrade or an activation also grants the operations that
 * the version's code uses (`scanRuntimeOperations`), in the same transaction, when someone
 * consents (`grantConsent`): the caller may grant (`extension.grant`), or the version has
 * exactly the content of the catalog entry of its name in this image. Other callers, for
 * example a Lead with other content, add nothing new: an upgrade keeps what the extension
 * already has (`keptRuntimeGrants`), and a version that needs more stays staged until an admin
 * grants or activates it. An operation that no grant allows (`unsupported`) is never granted.
 *
 * A principal-mode installation (src/extensions/principal.ts) gets exactly these operations,
 * plus its own KV state. A legacy installation still acts through its `ext:` agent and does
 * not read them until step 6b converts it, or until a version stored from migration 463 on
 * becomes active (`missingRuntimeGrants` asks for its grants first).
 */

/** A refused grant change. `status` is the HTTP answer. */
export class RuntimeGrantError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 404 | 409,
  ) {
    super(message);
    this.name = "RuntimeGrantError";
  }
}

export type RuntimeGrants = {
  extensionId: string;
  activeVersion: number;
  /** Content hash of the active version snapshot. Null when the snapshot is missing. */
  activeContentHash: string | null;
  /** Granted operations, sorted. Only grants of the active version and content hash count. */
  operations: string[];
  grantedBy: string | null;
  grantedAt: string | null;
  /** The newest version above the active one (installed, not active yet), with its grants. */
  staged: { version: number; contentHash: string; operations: string[] } | null;
};

async function versionGrants(extensionId: string, version: number, contentHash: string) {
  const rows = await getStorage().repos.extensions.listPermissions(
    extensionId,
    version,
    contentHash,
  );
  // Sorted here: a database collation may order punctuation differently.
  return { rows, operations: rows.map((row) => row.operation).sort() };
}

/** The newest stored version above the active one, if any: an install that is not active yet. */
async function stagedVersion(extension: Pick<Extension, "id" | "activeVersion">) {
  const [newest] = await listExtensionVersions(extension.id);
  return newest && newest.version > extension.activeVersion ? newest : null;
}

/**
 * The grants that apply to the active version now, and those prepared for a staged version.
 * A grant of another version or of other content never counts.
 */
export async function activeRuntimeGrants(
  extension: Pick<Extension, "id" | "activeVersion">,
): Promise<RuntimeGrants> {
  const snapshot = await getExtensionVersion(extension.id, extension.activeVersion);
  const active = snapshot
    ? await versionGrants(extension.id, extension.activeVersion, snapshot.contentHash)
    : { rows: [], operations: [] };
  const staged = await stagedVersion(extension);
  return {
    extensionId: extension.id,
    activeVersion: extension.activeVersion,
    activeContentHash: snapshot?.contentHash ?? null,
    operations: active.operations,
    grantedBy: active.rows[0]?.created_by ?? null,
    grantedAt: active.rows[0]?.createdAt ?? null,
    staged: staged
      ? {
          version: staged.version,
          contentHash: staged.contentHash,
          operations: (await versionGrants(extension.id, staged.version, staged.contentHash))
            .operations,
        }
      : null,
  };
}

/** The runtime operations a version's code names, against the grants of that version. */
export type VersionRuntimeOperations = {
  version: number;
  contentHash: string;
  /**
   * Grantable operations that the code calls on a `swarm` receiver, from a syntax scan of its
   * source files (`scanRuntimeOperations`). Install and activation grant them with consent.
   */
  used: string[];
  /** Operations granted to this version and content hash. */
  granted: string[];
  /** `used` operations without a grant: denied until someone grants them. */
  ungranted: string[];
  /** SDK operations that the code calls and no grant allows: always denied. */
  unsupported: string[];
  /** Uses that the scan cannot match to an operation, in words: maybe denied, or another answer. */
  unmapped: string[];
};

const SOURCE_FILE = /\.(?:ts|mts|js|mjs)$/;

function scriptKind(path: string): ts.ScriptKind {
  if (/\.[jt]sx$/.test(path)) return ts.ScriptKind.TSX;
  return /\.m?js$/.test(path) ? ts.ScriptKind.JS : ts.ScriptKind.TS;
}

/** `node` without the wrappers that do not change its value: parentheses, `!`, `as`, `satisfies`, `<T>`. */
function unwrap(node: ts.Expression): ts.Expression {
  let inner = node;
  while (
    ts.isParenthesizedExpression(inner) ||
    ts.isNonNullExpression(inner) ||
    ts.isAsExpression(inner) ||
    ts.isSatisfiesExpression(inner) ||
    ts.isTypeAssertionExpression(inner)
  ) {
    inner = inner.expression;
  }
  return inner;
}

/** `swarm` or `<anything>.swarm`, through `unwrap`: the receiver of an SDK call. */
function isSwarmReceiver(node: ts.Expression): boolean {
  const receiver = unwrap(node);
  if (ts.isIdentifier(receiver)) return receiver.text === "swarm";
  return ts.isPropertyAccessExpression(receiver) && receiver.name.text === "swarm";
}

/** The text of a string literal without substitutions, through `unwrap`. */
function literalText(node: ts.Expression): string | null {
  const inner = unwrap(node);
  return ts.isStringLiteral(inner) || ts.isNoSubstitutionTemplateLiteral(inner) ? inner.text : null;
}

/** A node that starts a lexical scope: names declared in it are not visible outside it. */
function isScope(node: ts.Node): boolean {
  return (
    ts.isSourceFile(node) ||
    ts.isBlock(node) ||
    ts.isModuleBlock(node) ||
    ts.isCaseBlock(node) ||
    ts.isCatchClause(node) ||
    ts.isForStatement(node) ||
    ts.isForInStatement(node) ||
    ts.isForOfStatement(node) ||
    ts.isFunctionLike(node)
  );
}

/** The nearest scope that contains `node`. */
function scopeOf(node: ts.Node): ts.Node {
  let scope = node.parent;
  while (!isScope(scope)) scope = scope.parent;
  return scope;
}

/**
 * The scope of a `var`: the nearest function, class static block or module that contains
 * `node`, not a block.
 */
function functionScopeOf(node: ts.Node): ts.Node {
  let scope = node.parent;
  while (
    !ts.isSourceFile(scope) &&
    !ts.isModuleBlock(scope) &&
    !ts.isFunctionLike(scope) &&
    !ts.isClassStaticBlockDeclaration(scope)
  ) {
    scope = scope.parent;
  }
  return scope;
}

/** Each identifier that a declaration name binds, also inside a destructuring pattern. */
function boundNames(name: ts.BindingName): string[] {
  if (ts.isIdentifier(name)) return [name.text];
  return name.elements.flatMap((element) =>
    ts.isOmittedExpression(element) ? [] : boundNames(element.name),
  );
}

const SAFE_EVENT_FIELDS: Readonly<Record<TaskContentEventName, ReadonlySet<string>>> = {
  "post.task.created": new Set(),
  "post.task.blocked": new Set(["extension", "origin", "source"]),
  "post.task.completed": new Set(),
  "post.task.failed": new Set(),
  "post.task.cancelled": new Set(),
  "post.task.superseded": new Set(["supersededBy"]),
  "post.task.progress": new Set(),
  "post.task.skipped": new Set(),
  "post.task.reopened": new Set(["previousStatus", "previousAgentId"]),
  "post.task.unassigned": new Set(),
  "post.task.budgetRefused": new Set([
    "agentId",
    "cause",
    "agentSpendUsd",
    "agentBudgetUsd",
    "globalSpendUsd",
    "globalBudgetUsd",
    "userSpendUsd",
    "userBudgetUsd",
    "resetAt",
  ]),
  "pre.task.followUp": new Set(["status", "workerAgentId", "leadAgentId"]),
  "pre.task.steer": new Set(["mode", "source"]),
  "pre.heartbeat.remediate": new Set([
    "classification",
    "proposedAction",
    "reason",
    "taskAgeMs",
    "sessionHeartbeatAgeMs",
  ]),
};

const SAFE_NESTED_FIELDS: Readonly<
  Partial<Record<TaskContentEventName, Readonly<Record<string, ReadonlySet<string>>>>>
> = {
  "post.task.blocked": {
    requester: new Set(["agentId"]),
    context: new Set(["scheduleId", "workflowRunId", "workflowRunStepId", "parentTaskId"]),
  },
  "pre.task.steer": { sender: new Set(["kind", "agentId"]) },
  "pre.heartbeat.remediate": {
    session: new Set([
      "id",
      "agentId",
      "taskId",
      "triggerType",
      "inboxMessageId",
      "runnerSessionId",
      "providerSessionId",
      "runtimeInstanceId",
      "startedAt",
      "lastHeartbeatAt",
    ]),
  },
};

function allowedNestedFields(
  event: TaskContentEventName,
  prop: string,
): ReadonlySet<string> | null {
  const taskProp =
    event === "pre.task.followUp" ? "completedTask" : event === "post.task.blocked" ? null : "task";
  if (prop === taskProp) return REDUCED_TASK_KEY_SET;
  return SAFE_NESTED_FIELDS[event]?.[prop] ?? null;
}

function unwrapUp(node: ts.Node): ts.Node {
  let current = node;
  while (
    current.parent &&
    (ts.isParenthesizedExpression(current.parent) ||
      ts.isNonNullExpression(current.parent) ||
      ts.isAsExpression(current.parent) ||
      ts.isSatisfiesExpression(current.parent) ||
      ts.isTypeAssertionExpression(current.parent))
  ) {
    current = current.parent;
  }
  return current;
}

function propertyAccessOf(
  expr: ts.Node,
): { access: ts.PropertyAccessExpression; name: string } | null {
  const outer = unwrapUp(expr);
  const parent = outer.parent;
  if (parent && ts.isPropertyAccessExpression(parent) && parent.expression === outer) {
    return { access: parent, name: parent.name.text };
  }
  return null;
}

function propertyNameText(name: ts.PropertyName | ts.BindingName): string | null {
  if (
    ts.isIdentifier(name) ||
    ts.isStringLiteral(name) ||
    ts.isNoSubstitutionTemplateLiteral(name)
  ) {
    return name.text;
  }
  return null;
}

function isValueReference(id: ts.Identifier): boolean {
  const parent = id.parent;
  if (!parent) return false;
  if (ts.isPropertyAccessExpression(parent) && parent.name === id) return false;
  if (ts.isPropertyAssignment(parent) && parent.name === id) return false;
  if (
    (ts.isVariableDeclaration(parent) ||
      ts.isParameter(parent) ||
      ts.isFunctionDeclaration(parent) ||
      ts.isFunctionExpression(parent) ||
      ts.isClassDeclaration(parent) ||
      ts.isClassExpression(parent) ||
      ts.isMethodDeclaration(parent) ||
      ts.isPropertyDeclaration(parent) ||
      ts.isGetAccessorDeclaration(parent) ||
      ts.isSetAccessorDeclaration(parent) ||
      ts.isPropertySignature(parent) ||
      ts.isTypeAliasDeclaration(parent) ||
      ts.isInterfaceDeclaration(parent)) &&
    parent.name === id
  ) {
    return false;
  }
  if (ts.isBindingElement(parent) && (parent.name === id || parent.propertyName === id)) {
    return false;
  }
  if (
    (ts.isLabeledStatement(parent) || ts.isBreakOrContinueStatement(parent)) &&
    parent.label === id
  ) {
    return false;
  }
  for (let cur: ts.Node = parent; cur; cur = cur.parent) {
    if (ts.isTypeNode(cur)) return false;
    if (ts.isExpression(cur) || ts.isStatement(cur)) break;
  }
  return true;
}

function declaresInScope(node: ts.Node, target: string): boolean {
  if (ts.isFunctionLike(node)) {
    return node.parameters.some((p) => boundNames(p.name).includes(target));
  }
  if (ts.isCatchClause(node) && node.variableDeclaration) {
    return boundNames(node.variableDeclaration.name).includes(target);
  }
  if (ts.isBlock(node)) {
    return node.statements.some(
      (stmt) =>
        (ts.isVariableStatement(stmt) &&
          stmt.declarationList.declarations.some((d) => boundNames(d.name).includes(target))) ||
        ((ts.isFunctionDeclaration(stmt) || ts.isClassDeclaration(stmt)) &&
          stmt.name?.text === target),
    );
  }
  return false;
}

function anyFreeRefMatches(
  root: ts.Node,
  target: string,
  predicate: (id: ts.Identifier) => boolean,
): boolean {
  let matched = false;
  const walk = (node: ts.Node): void => {
    if (matched) return;
    if (node !== root && declaresInScope(node, target)) return;
    if (ts.isIdentifier(node) && node.text === target && isValueReference(node)) {
      if (predicate(node)) {
        matched = true;
        return;
      }
    }
    ts.forEachChild(node, walk);
  };
  walk(root);
  return matched;
}

function refNeedsGrant(id: ts.Identifier, allowed: ReadonlySet<string>): boolean {
  const access = propertyAccessOf(id);
  return !access || !allowed.has(access.name);
}

function bindingNeedsGrant(
  pattern: ts.ObjectBindingPattern,
  allowed: ReadonlySet<string>,
): boolean {
  for (const element of pattern.elements) {
    if (element.dotDotDotToken) return true;
    const prop = propertyNameText(element.propertyName ?? element.name);
    if (!prop || !allowed.has(prop)) return true;
  }
  return false;
}

/** A use of the SDK object `swarm` as a value, also under another name or key. */
function isSwarmUse(node: ts.Node): boolean {
  if (ts.isIdentifier(node)) return node.text === "swarm" && isValueReference(node);
  if (ts.isPropertyAccessExpression(node)) return node.name.text === "swarm";
  if (ts.isElementAccessExpression(node)) {
    const key = literalText(node.argumentExpression);
    const target = unwrap(node.expression);
    return key === "swarm" || (key === null && ts.isIdentifier(target) && target.text === "ctx");
  }
  // `{ swarm: other }` gives it another name. `{ swarm }` in a pattern keeps the name.
  if (!ts.isBindingElement(node) && !ts.isPropertyAssignment(node)) return false;
  const name = ts.isBindingElement(node) ? node.propertyName : node.name;
  return name !== undefined && propertyNameText(name) === "swarm";
}

/** The members of a script `ctx` that call the API like `ctx.swarm`: `ctx.db`, `ctx.sheets`, ... */
const CTX_CLIENTS: ReadonlySet<string> = new Set(["db", ...Object.keys(SDK_NAMESPACES)]);

function isCtx(node: ts.Expression): boolean {
  const target = unwrap(node);
  return ts.isIdentifier(target) && target.text === "ctx";
}

/** True for the `ctx` parameter of a default export: `export default (args, <here>) => ...`. */
function isEntryCtx(node: ts.Node): boolean {
  if (!ts.isParameter(node) || node.parent.parameters[1] !== node) return false;
  const fn = node.parent;
  return ts.isFunctionDeclaration(fn)
    ? fn.modifiers?.some((item) => item.kind === ts.SyntaxKind.DefaultKeyword) === true
    : ts.isExportAssignment(unwrapUp(fn).parent);
}

/** A use of a member in CTX_CLIENTS: `ctx.db`, `ctx["db"]`, or `{ db }` taken from `ctx`. */
function isCtxClientUse(node: ts.Node): boolean {
  if (ts.isPropertyAccessExpression(node)) {
    return CTX_CLIENTS.has(node.name.text) && isCtx(node.expression);
  }
  if (ts.isElementAccessExpression(node)) {
    return CTX_CLIENTS.has(literalText(node.argumentExpression) ?? "") && isCtx(node.expression);
  }
  const isBinding = ts.isBindingElement(node);
  if (!isBinding && !ts.isPropertyAssignment(node) && !ts.isShorthandPropertyAssignment(node)) {
    return false;
  }
  const name = propertyNameText((isBinding && node.propertyName) || node.name);
  if (!name || !CTX_CLIENTS.has(name)) return false;
  const holder = node.parent.parent;
  if (ts.isVariableDeclaration(holder)) {
    return holder.initializer !== undefined && isCtx(holder.initializer);
  }
  if (ts.isBinaryExpression(holder)) return holder.left === node.parent && isCtx(holder.right);
  return isEntryCtx(holder);
}

function isInsideTypeNode(node: ts.Node): boolean {
  for (let cur = node.parent; cur; cur = cur.parent) {
    if (ts.isTypeNode(cur)) return true;
    if (ts.isExpression(cur) || ts.isStatement(cur)) break;
  }
  return false;
}

/** True when `fn` references `arguments` outside nested non-arrow functions. */
function referencesArguments(fn: ts.ArrowFunction | ts.FunctionExpression): boolean {
  let found = false;
  const walk = (node: ts.Node): void => {
    if (found) return;
    if (
      node !== fn &&
      (ts.isFunctionExpression(node) ||
        ts.isFunctionDeclaration(node) ||
        ts.isMethodDeclaration(node) ||
        ts.isGetAccessorDeclaration(node) ||
        ts.isSetAccessorDeclaration(node))
    ) {
      return;
    }
    if (ts.isIdentifier(node) && node.text === "arguments" && isValueReference(node)) {
      found = true;
      return;
    }
    ts.forEachChild(node, walk);
  };
  walk(fn.body);
  return found;
}

/**
 * True when `handlerArg` registered on `event` reads a task-content field or cannot be proven
 * to read only reduced fields (conservative: admin install grants it so nothing breaks silently).
 */
function hookHandlerNeedsTaskContent(
  event: TaskContentEventName,
  handlerArg: ts.Expression,
): boolean {
  const fn = unwrap(handlerArg);
  if (!ts.isArrowFunction(fn) && !ts.isFunctionExpression(fn)) return true;
  if (referencesArguments(fn)) return true;
  const param = fn.parameters[0];
  if (!param) return false;
  if (param.dotDotDotToken) return true;
  const safeTop = SAFE_EVENT_FIELDS[event];

  if (ts.isIdentifier(param.name)) {
    return anyFreeRefMatches(fn.body, param.name.text, (id) => {
      const top = propertyAccessOf(id);
      if (!top) return true;
      if (safeTop.has(top.name)) return false;
      const nested = allowedNestedFields(event, top.name);
      if (!nested) return true;
      const sub = propertyAccessOf(top.access);
      return !sub || !nested.has(sub.name);
    });
  }

  if (ts.isObjectBindingPattern(param.name)) {
    for (const element of param.name.elements) {
      if (element.dotDotDotToken) return true;
      const prop = propertyNameText(element.propertyName ?? element.name);
      if (!prop) return true;
      if (safeTop.has(prop)) continue;
      const nested = allowedNestedFields(event, prop);
      if (!nested) return true;
      if (ts.isObjectBindingPattern(element.name)) {
        if (bindingNeedsGrant(element.name, nested)) return true;
      } else if (ts.isIdentifier(element.name)) {
        if (anyFreeRefMatches(fn.body, element.name.text, (id) => refNeedsGrant(id, nested))) {
          return true;
        }
      } else {
        return true;
      }
    }
    return false;
  }

  return true;
}

/**
 * The runtime operations that a bundle's hook and script code calls: each `ctx.swarm.<method>(`
 * or `swarm.<method>(` call, and for each KV call (`ctx.swarm.kv_*`) the `ext:` namespace of
 * its `namespace` argument, written as a string literal or as a `const` initialized with one.
 * Install and activation grant the `used` operations automatically when someone consents
 * (`grantConsent`), and an admin can grant them before activation.
 *
 * The scan reads the syntax tree (TypeScript's parser, as the import allowlist does), not the
 * text: a comment, a string, or a method of another receiver (`foo.db_query(`) names nothing.
 * A namespace identifier means the declaration that the KV call sees: the nearest scope around
 * the call that declares the name. A `const` of the same name in another function grants
 * nothing, and a parameter, a `let` or a function of that name hides an outer `const`. So does
 * a `var` anywhere in the function or module, also inside a block.
 * It finds only calls written out on a `swarm` receiver, and `ctx.db.query(`, which calls
 * `db_query`. `unmapped` names every other use of `swarm` (a computed method name, an aliased
 * receiver), of `ctx.db` and of the SDK namespaces (`ctx.sheets`, ...), each KV or memory call
 * whose namespace or scope no grant covers or the text does not show, and each `kv_get` or
 * `config_get` call with options that an extension gets another answer for. Such a call gets no
 * automatic grant, so its version needs consent to become active.
 * `const swarm = ctx.swarm` keeps the name, and so does `ctx.swarm` passed to a function of the
 * same file as its parameter `swarm`: the scan finds the calls on them.
 * `hooksFile` (`manifest.assets.hooks`) is always scanned, whatever its file extension.
 */
export function scanRuntimeOperations(
  files: Record<string, string>,
  hooksFile?: string,
): {
  used: string[];
  unsupported: string[];
  unmapped: string[];
} {
  const methods = SDK_TOOL_NAME_MAP as Record<string, string>;
  const grantable = EXTENSION_RUNTIME_OPERATIONS as readonly string[];
  const state = EXTENSION_STATE_OPERATIONS as readonly string[];
  const used = new Set<string>();
  const unsupported = new Set<string>();
  const unmapped = new Set<string>();
  for (const [path, content] of Object.entries(files)) {
    if (!SOURCE_FILE.test(path) && path !== hooksFile) continue;
    const source = ts.createSourceFile(
      path,
      content,
      ts.ScriptTarget.Latest,
      true,
      scriptKind(path),
    );
    // Per scope, each name it declares: the string of a `const` literal, or null for any other
    // declaration (a `let`, a parameter, a function, a `const` with another initializer).
    const bindings = new Map<ts.Node, Map<string, string | null>>();
    // The function that a name means, or null when the file declares the name in another way too.
    const functions = new Map<string, ts.SignatureDeclaration | null>();
    const bind = (scope: ts.Node, name: string, value: string | null, from?: ts.Node): void => {
      functions.set(name, from && ts.isFunctionLike(from) && !functions.has(name) ? from : null);
      const names = bindings.get(scope) ?? new Map<string, string | null>();
      // Two declarations of one name in one scope (a `var` twice): the value is not known.
      bindings.set(scope, names.set(name, names.has(name) ? null : value));
    };
    const kvCalls: ts.CallExpression[] = [];
    const memorySearchCalls: ts.CallExpression[] = [];
    const configCalls: ts.CallExpression[] = [];
    const ctxClientUses: ts.Node[] = [];
    const swarmUses: ts.Node[] = [];
    const hookRegistrations: Array<{ eventArg: ts.Expression; handlerArg: ts.Expression }> = [];
    const taskEventLiterals: ts.Expression[] = [];
    const visit = (node: ts.Node): void => {
      if (ts.isVariableDeclaration(node)) {
        const list = ts.isVariableDeclarationList(node.parent) ? node.parent : undefined;
        const constant = list !== undefined && (list.flags & ts.NodeFlags.Const) !== 0;
        const value = constant && node.initializer ? literalText(node.initializer) : null;
        // A `var` (no let, const or using flag) binds its whole function or module, not its block.
        const isVar = list !== undefined && (list.flags & ts.NodeFlags.BlockScoped) === 0;
        const scope = isVar ? functionScopeOf(node) : scopeOf(node);
        for (const name of boundNames(node.name)) {
          const from = constant && node.initializer ? unwrap(node.initializer) : undefined;
          bind(scope, name, ts.isIdentifier(node.name) ? value : null, from);
        }
      } else if (ts.isParameter(node)) {
        for (const name of boundNames(node.name)) bind(scopeOf(node), name, null);
      } else if (
        (ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node)) &&
        node.name !== undefined
      ) {
        bind(scopeOf(node), node.name.text, null, node);
      }
      if (isSwarmUse(node)) swarmUses.push(node);
      if (isCtxClientUse(node)) ctxClientUses.push(node);
      if (
        (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) &&
        isTaskContentEvent(node.text as never) &&
        !isInsideTypeNode(node)
      ) {
        taskEventLiterals.push(node);
      }
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        isSwarmReceiver(node.expression.expression)
      ) {
        const tool = methods[node.expression.name.text];
        if (tool === "get-config") configCalls.push(node);
        if (tool && state.includes(tool)) {
          kvCalls.push(node);
        } else if (tool === "memory-search") {
          memorySearchCalls.push(node);
        } else if (tool && grantable.includes(tool)) used.add(tool);
        else if (tool) unsupported.add(tool);
      }
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === "on" &&
        node.arguments[0] &&
        node.arguments[1]
      ) {
        hookRegistrations.push({
          eventArg: node.arguments[0],
          handlerArg: node.arguments[1],
        });
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
    /** The literal of the `const` that `identifier` names where it is written, else null. */
    const resolve = (identifier: ts.Identifier): string | null => {
      for (let node: ts.Node = identifier; node.parent; node = node.parent) {
        const names = bindings.get(node.parent);
        if (names?.has(identifier.text)) return names.get(identifier.text) ?? null;
      }
      return null;
    };
    /**
     * The string of property `propName` in an object literal argument. `isKnown` is false when the
     * text does not show it: another expression, a spread, a computed name or a computed value.
     */
    const readObjectString = (argument: ts.Expression | undefined, propName: string) => {
      const options = argument && unwrap(argument);
      let value: string | null = null;
      if (!options || !ts.isObjectLiteralExpression(options)) return { value, isKnown: !options };
      let isKnown = true;
      for (const property of options.properties) {
        const name = property.name && propertyNameText(property.name);
        if (!name) isKnown = false;
        if (name !== propName) continue;
        const item = unwrap(
          (ts.isPropertyAssignment(property)
            ? property.initializer
            : property.name) as ts.Expression,
        );
        value = literalText(item) ?? (ts.isIdentifier(item) ? resolve(item) : null);
        if (value === null) isKnown = false;
      }
      return { value, isKnown };
    };
    /** Whether the argument may hold one of `names`: it names one, or the text does not show it. */
    const mayHold = (argument: ts.Expression | undefined, names: readonly string[]): boolean => {
      const options = argument && unwrap(argument);
      if (!options) return false;
      if (!ts.isObjectLiteralExpression(options)) return true;
      return options.properties.some((property) => {
        const name = property.name && propertyNameText(property.name);
        return !name || names.includes(name);
      });
    };
    const report = (node: ts.Node, why: string): void => {
      const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
      const text = node.getText(source).replace(/\s+/g, " ").slice(0, 80);
      unmapped.add(`${text} (${path}:${line}, ${why})`);
    };
    for (const use of swarmUses) {
      const outer = unwrapUp(use);
      const { parent } = outer;
      const method = ts.isElementAccessExpression(use) ? null : propertyAccessOf(use);
      const call = method?.access.parent;
      const isDirectCall =
        call &&
        ts.isCallExpression(call) &&
        call.expression === method.access &&
        method.name in methods;
      // The declaration that takes the value: `const swarm = ...`, or a parameter `swarm`.
      let target: ts.Node | undefined = parent;
      if (ts.isCallExpression(parent) && ts.isIdentifier(parent.expression)) {
        const index = parent.arguments.indexOf(outer as ts.Expression);
        const isKnown = !parent.arguments.slice(0, index).some(ts.isSpreadElement);
        target = isKnown ? functions.get(parent.expression.text)?.parameters[index] : undefined;
      }
      const keepsName =
        target &&
        (ts.isVariableDeclaration(target) || (ts.isParameter(target) && !target.dotDotDotToken)) &&
        target.name.getText(source) === "swarm";
      if (!isDirectCall && !keepsName) report(parent, "not a direct call of a known method");
    }
    for (const use of ctxClientUses) {
      const query = propertyAccessOf(use);
      const call = query?.access.parent;
      const isDbQuery =
        ts.isPropertyAccessExpression(use) &&
        use.name.text === "db" &&
        query?.name === "query" &&
        call !== undefined &&
        ts.isCallExpression(call) &&
        call.expression === query.access;
      if (isDbQuery) used.add("db-query");
      else report(unwrapUp(use).parent, "no grant is known for this use of ctx");
    }
    for (const call of configCalls) {
      if (mayHold(call.arguments[0], ["repoId", "includeSecrets"])) {
        report(call, "an extension can get another answer with repoId or includeSecrets");
      }
    }
    for (const call of kvCalls) {
      const method = (call.expression as ts.PropertyAccessExpression).name.text;
      if (methods[method] === "kv-get" && mayHold(call.arguments[0], ["path", "offset", "limit"])) {
        report(call, "an extension can get another answer with path, offset or limit");
      }
      const { value, isKnown } = readObjectString(call.arguments[0], "namespace");
      const grant = `${SHARED_STATE_GRANT_PREFIX}${value}`;
      if (isGrantableRuntimeOperation(grant)) used.add(grant);
      // Without a namespace, the call uses the extension's own state, which needs no grant.
      if (!isKnown || (value && !used.has(grant))) report(call, "it has no known ext: namespace");
    }
    for (const call of memorySearchCalls) {
      const { value: scope, isKnown } = readObjectString(call.arguments[0], "scope");
      if (!isKnown) report(call, "its scope is not known");
      if (scope === "swarm") {
        used.add("memory-read-swarm");
      } else if (scope === "all") {
        used.add("memory-search");
        used.add("memory-read-swarm");
      } else {
        used.add("memory-search");
      }
    }
    const analyzedEventArgs = new Set<ts.Node>();
    for (const reg of hookRegistrations) {
      const arg = unwrap(reg.eventArg);
      const directLiteral = literalText(arg);
      if (directLiteral !== null) {
        analyzedEventArgs.add(arg);
        if (
          isTaskContentEvent(directLiteral as never) &&
          hookHandlerNeedsTaskContent(directLiteral as TaskContentEventName, reg.handlerArg)
        ) {
          used.add(TASK_CONTENT_READ_OPERATION);
        }
      } else {
        const fn = unwrap(reg.handlerArg);
        const zeroArg =
          (ts.isArrowFunction(fn) || ts.isFunctionExpression(fn)) &&
          fn.parameters.length === 0 &&
          !referencesArguments(fn);
        if (!zeroArg) used.add(TASK_CONTENT_READ_OPERATION);
      }
    }
    // Any gated event literal outside an analyzed `.on(literal, fn)` call requests the grant.
    for (const literal of taskEventLiterals) {
      if (!analyzedEventArgs.has(literal)) {
        used.add(TASK_CONTENT_READ_OPERATION);
        break;
      }
    }
  }
  const sorted = (names: Set<string>) => [...names].sort();
  return { used: sorted(used), unsupported: sorted(unsupported), unmapped: sorted(unmapped) };
}

/** `scanRuntimeOperations` of a stored version. */
function scanSnapshot(snapshot: { filesJson: string; manifestJson: string }) {
  const manifest = JSON.parse(snapshot.manifestJson) as ExtensionManifest;
  return scanRuntimeOperations(
    JSON.parse(snapshot.filesJson) as Record<string, string>,
    manifest.assets.hooks,
  );
}

/** What `version` uses and is granted. Null when the version is not stored. */
export async function versionRuntimeOperations(
  extensionId: string,
  version: number,
): Promise<VersionRuntimeOperations | null> {
  const snapshot = await getExtensionVersion(extensionId, version);
  if (!snapshot) return null;
  const scanned = scanSnapshot(snapshot);
  const { operations: granted } = await versionGrants(extensionId, version, snapshot.contentHash);
  return {
    version,
    contentHash: snapshot.contentHash,
    used: scanned.used,
    granted,
    ungranted: scanned.used.filter((operation) => !granted.includes(operation)),
    unsupported: scanned.unsupported,
    unmapped: scanned.unmapped,
  };
}

/**
 * The operations that `version` would use without a grant once it is active: its ungranted and
 * its unsupported operations, and its `unmapped` calls, sorted. Empty when it would still run as
 * a legacy installation (a legacy installation that activates a version stored before migration
 * 463), which ignores grants. Null when the version is not stored.
 */
export async function missingRuntimeGrants(
  extension: Pick<Extension, "id" | "identityMode">,
  version: number,
): Promise<string[] | null> {
  const snapshot = await getExtensionVersion(extension.id, version);
  if (!snapshot) return null;
  if (extension.identityMode === "legacy" && snapshot.identityMode !== "principal") return [];
  const operations = await versionRuntimeOperations(extension.id, version);
  return operations
    ? [...operations.ungranted, ...operations.unsupported, ...operations.unmapped].sort()
    : null;
}

/** The runtime operations of the active version and of a staged one, for the extension detail. */
export async function extensionRuntimeOperations(
  extension: Pick<Extension, "id" | "activeVersion">,
): Promise<{ active: VersionRuntimeOperations | null; staged: VersionRuntimeOperations | null }> {
  const staged = await stagedVersion(extension);
  return {
    active: await versionRuntimeOperations(extension.id, extension.activeVersion),
    staged: staged ? await versionRuntimeOperations(extension.id, staged.version) : null,
  };
}

/** Sorted, unique operations. Throws 400 for too many grants or an unknown operation. */
function normalizeOperations(operations: readonly string[]): string[] {
  if (operations.length > MAX_RUNTIME_GRANTS) {
    throw new RuntimeGrantError(`Send at most ${MAX_RUNTIME_GRANTS} operations.`, 400);
  }
  const unknown = [...new Set(operations.filter((op) => !isGrantableRuntimeOperation(op)))];
  if (unknown.length > 0) {
    throw new RuntimeGrantError(
      `Unknown runtime operations: ${unknown.map((op) => JSON.stringify(op)).join(", ")}. Grant only a supported operation or an exact kv-namespace:ext:<namespace>.`,
      400,
    );
  }
  return [...new Set(operations)].sort();
}

async function recordGrantChange(
  extension: Extension,
  version: number,
  event: "replaced" | "revoked",
  operations: readonly string[],
): Promise<void> {
  await insertExtensionRun({
    extensionId: extension.id,
    version,
    event: `lifecycle.runtime-grants.${event}`,
    action: "continue",
    message: `Runtime grants: ${operations.length > 0 ? operations.join(", ") : "none"}.`,
    subject: extension.name,
  });
}

/**
 * Who consents to grant a version the operations its code uses, at install or activation:
 * - `catalog`: the version has exactly the content of the catalog entry of its name in this
 *   image. That code ships in the image and is reviewed in this repository, so the grant needs
 *   no admin, whoever installs or activates it (a Lead, a worker, the operator key). Its
 *   `config` is not part of that content: the caller chooses it.
 * - `admin`: the caller may grant (`extension.grant`): an admin user with RBAC on, or the
 *   operator key or a dashboard user with RBAC off.
 * The task requester is never consent: a Lead can name any requester on a task it creates.
 */
export type GrantConsent = "admin" | "catalog";

/**
 * The consent for content `contentHash` of installation `name`, or null without one. Pass the
 * hash computed from the content itself, or null when it is not known: then only the caller
 * can consent. `callerMayGrant` runs only for content that is not catalog content, so that the
 * permission audit records an `extension.grant` check only when it decides the grant.
 */
export function grantConsent(
  name: string,
  contentHash: string | null,
  callerMayGrant: () => boolean,
): GrantConsent | null {
  if (contentHash !== null && isCatalogContent(name, contentHash)) return "catalog";
  return callerMayGrant() ? "admin" : null;
}

/** An automatic grant at install or activation: who consents, and who acts. */
export type ConsentedGrant = {
  consent: GrantConsent;
  /**
   * The audit user of the call. It becomes `created_by` of the new grant rows for `admin`
   * consent. For `catalog` consent `created_by` stays null: the run log names the consent, and
   * the audit user of a Lead (a task requester) never consents.
   */
  actor: string | null;
  /** The agent that called, recorded on the run log entry. */
  agentId?: string;
};

/**
 * The stored version that holds content `contentHash`: the newest version, or the active one
 * after a rollback (the extension row then holds the content of the active version). Null for
 * content that neither holds.
 */
export async function storedVersionWithContent(
  extension: Pick<Extension, "id" | "version" | "activeVersion">,
  contentHash: string,
): Promise<number | null> {
  for (const version of new Set([extension.version, extension.activeVersion])) {
    if ((await getExtensionVersion(extension.id, version))?.contentHash === contentHash) {
      return version;
    }
  }
  return null;
}

/**
 * Memory write operations gated on pristine seeded memory-reading scripts.
 * `memory-delete`, `memory-search`, `memory-get`, and `memory-read-swarm` stay
 * ungated because they cannot write extension text into `agent_memory`.
 */
export const SEEDED_MEMORY_SCRIPT_GATED_OPERATIONS = ["memory-store", "memory-edit"] as const;

/** Sorted unique subset of `operations` that is gated on pristine seeded memory scripts. */
export function gatedMemoryWriteOperations(operations: readonly string[]): string[] {
  return [...new Set(operations)]
    .filter((op) => (SEEDED_MEMORY_SCRIPT_GATED_OPERATIONS as readonly string[]).includes(op))
    .sort();
}

/** Plain refusal message naming the blocked operations, edited scripts, and how to fix it. */
export function seededMemoryScriptGateMessage(
  blockedOps: readonly string[],
  modifiedScripts: readonly string[],
): string {
  return `Cannot grant ${blockedOps.join(", ")} while edited copies of seeded memory scripts exist: ${modifiedScripts.join(", ")}. Restore the seeded version of those scripts, then grant again.`;
}

/**
 * Throw 409 when `operations` includes a gated memory write operation and any seeded
 * `agent_memory` reader script has been modified from this image's seeded version.
 */
export async function assertMemoryWriteGrantsAllowed(operations: readonly string[]): Promise<void> {
  const gated = gatedMemoryWriteOperations(operations);
  if (gated.length === 0) return;
  const modified = await modifiedSeededMemoryReaderScripts();
  if (modified.length > 0) {
    throw new RuntimeGrantError(seededMemoryScriptGateMessage(gated, modified), 409);
  }
}

/**
 * The operations that an automatic grant adds: `operations` that the version is not granted
 * yet (`granted`). When any added operation is blocked by an edited seeded memory script, or
 * when the version would hold more than MAX_RUNTIME_GRANTS grants, it adds nothing and
 * `skipped` says why: the install or activation then goes on as without consent.
 */
export function plannedRuntimeGrants(
  version: number,
  granted: readonly string[],
  operations: readonly string[],
  modifiedMemoryScripts: readonly string[] = [],
): { operations: string[]; skipped: string | null } {
  const added = [...new Set(operations)].filter((op) => !granted.includes(op)).sort();
  const gated = gatedMemoryWriteOperations(added);
  if (gated.length > 0 && modifiedMemoryScripts.length > 0) {
    return {
      operations: [],
      skipped: `Granted nothing automatically: ${seededMemoryScriptGateMessage(gated, modifiedMemoryScripts)}`,
    };
  }
  const total = granted.length + added.length;
  if (total <= MAX_RUNTIME_GRANTS) return { operations: added, skipped: null };
  return {
    operations: [],
    skipped: `Granted nothing automatically: version ${version} would hold ${total} runtime grants, more than the limit of ${MAX_RUNTIME_GRANTS}. An admin grants them with PUT /api/extensions/{id}/runtime-grants.`,
  };
}

/** The operations granted to one stored version and content hash, sorted. */
export async function grantedRuntimeOperations(
  extensionId: string,
  version: number,
  contentHash: string,
): Promise<string[]> {
  return (await versionGrants(extensionId, version, contentHash)).operations;
}

/** `created_by` of a grant kept from the code of a legacy version, which had no grant row. */
const LEGACY_UPGRADE_ACTOR = "system:extension-legacy-upgrade";

/** `seed_state` key of an admin's removal of `operation` from the installation. */
function removedGrantKey(extensionId: string, operation: string): string {
  return `extension-grant-removed:${extensionId}:${operation}`;
}

/** Remember the operations that an admin removed, so that no upgrade keeps them. */
async function markGrantsRemoved(extensionId: string, operations: Iterable<string>): Promise<void> {
  const { maintenance } = getStorage().repos;
  for (const operation of new Set(operations)) {
    await maintenance.setState(removedGrantKey(extensionId, operation), "removed");
  }
}

/** An admin granted `operations` again: an upgrade may keep them from now on. */
async function clearRemovedGrants(id: string, operations: readonly string[]): Promise<void> {
  const { maintenance } = getStorage().repos;
  for (const operation of operations) {
    const key = removedGrantKey(id, operation);
    if ((await maintenance.getState(key)) === "removed") await maintenance.setState(key, "granted");
  }
}

/** Drop the removal records of an uninstalled extension. */
export async function forgetRemovedGrants(extensionId: string): Promise<void> {
  await getStorage().repos.maintenance.deleteStatesLike(removedGrantKey(extensionId, "%"));
}

/**
 * Lock the extension row in the caller's transaction, as every grant write does: a grant change
 * by an admin then runs before or after the rest of the transaction.
 */
export async function lockRuntimeGrants(extensionId: string): Promise<void> {
  await getStorage().repos.extensions.addPermissions({
    extensionId,
    version: 0,
    contentHash: "",
    operations: [],
    actor: null,
    now: "",
  });
}

/** What the code of a stored version uses. Empty when it cannot be read. */
function usedOperations(snapshot: { filesJson: string; manifestJson: string }): string[] {
  try {
    return scanSnapshot(snapshot).used;
  } catch {
    return [];
  }
}

/** A grant that an upgrade keeps: `actor` becomes its `created_by`, `reason` goes to the run log. */
export type KeptGrant = { operation: string; actor: string | null; reason: string };

/**
 * The grants that an upgrade of `extension` keeps without new consent, out of `operations` (what
 * the new version uses, is not granted, and nobody consents to). The extension already has an
 * operation when its active version holds the grant now, or, for a legacy installation (it has
 * no grants and acts through its `ext:` agent), when the code of its active version uses it and
 * the operation reaches as much for an extension (EXTENSION_EQUAL_REACH_OPERATIONS).
 *
 * An operation that an admin removed is never kept, also when the removal named another stored
 * version (`markGrantsRemoved`), until an admin grants it again. `task-content-read` is also kept
 * when `operations` does not name it.
 * Call it for an upgrade only: a rollback keeps nothing.
 */
export async function keptRuntimeGrants(
  extension: Pick<Extension, "id" | "activeVersion" | "identityMode">,
  operations: readonly string[],
): Promise<KeptGrant[]> {
  const snapshot = await getExtensionVersion(extension.id, extension.activeVersion);
  if (!snapshot) return [];
  const { maintenance } = getStorage().repos;
  const from = `version ${extension.activeVersion}`;
  const { rows } = await versionGrants(extension.id, extension.activeVersion, snapshot.contentHash);
  const isLegacy = extension.identityMode === "legacy";
  const legacyUsed = isLegacy
    ? usedOperations(snapshot).filter((operation) => operations.includes(operation))
    : [];
  const kept: KeptGrant[] = [];
  for (const operation of [...new Set([...operations, TASK_CONTENT_READ_OPERATION])].sort()) {
    if (isLegacy && reachesLessThanLegacy(operation)) continue;
    const row = rows.find((item) => item.operation === operation);
    if (!row && !legacyUsed.includes(operation)) continue;
    const key = removedGrantKey(extension.id, operation);
    if ((await maintenance.getState(key)) === "removed") continue;
    const actor = row ? row.created_by : LEGACY_UPGRADE_ACTOR;
    const reason = row
      ? `granted to ${from} by ${actor ?? "the operator key or catalog content"}`
      : `used by ${from}, which ran as a legacy agent without grants`;
    kept.push({ operation, actor, reason });
  }
  return kept;
}

/**
 * Write the grants that an upgrade keeps, in the caller's transaction, under the row lock of
 * `lockRuntimeGrants`. `required` are the operations that the caller relied on to activate the
 * version: when one is no longer kept (an admin removed it meanwhile), or would pass the limit,
 * it throws a 409 that rolls back the upgrade. Any other grant that would pass the limit is
 * left out. Returns the operations it added, sorted.
 */
export async function carryRuntimeGrants(input: {
  extension: Pick<Extension, "id" | "name">;
  version: number;
  contentHash: string;
  grants: readonly KeptGrant[];
  required: readonly string[];
  agentId?: string;
}): Promise<string[]> {
  const { extension, version, contentHash } = input;
  await assertMemoryWriteGrantsAllowed(input.grants.map((grant) => grant.operation));
  const snapshot = await getExtensionVersion(extension.id, version);
  const held =
    snapshot?.contentHash === contentHash
      ? (await versionGrants(extension.id, version, contentHash)).operations
      : null;
  const added: KeptGrant[] = [];
  // The required ones first, so that the limit leaves out another one.
  const rank = (grant: KeptGrant) => (input.required.includes(grant.operation) ? 0 : 1);
  for (const grant of [...input.grants].sort((a, b) => rank(a) - rank(b))) {
    if (!held || held.includes(grant.operation)) continue;
    if (held.length + added.length >= MAX_RUNTIME_GRANTS) break;
    await getStorage().repos.extensions.addPermissions({
      extensionId: extension.id,
      version,
      contentHash,
      operations: [grant.operation],
      actor: grant.actor,
      now: new Date().toISOString(),
    });
    added.push(grant);
  }
  const now = [...(held ?? []), ...added.map((grant) => grant.operation)];
  const lost = input.required.filter((operation) => !now.includes(operation));
  if (lost.length > 0) {
    throw new RuntimeGrantError(
      `The grants of this extension changed during this request: version ${version} can no longer keep ${lost.join(", ")}. Nothing changed. Send the request again.`,
      409,
    );
  }
  if (added.length === 0) return [];
  await insertExtensionRun({
    extensionId: extension.id,
    version,
    event: "lifecycle.runtime-grants.carried",
    action: "continue",
    message: `Runtime grants kept on upgrade, without new consent: ${added.map((grant) => `${grant.operation} (${grant.reason})`).join(", ")}.`,
    agentId: input.agentId,
    subject: extension.name,
  });
  return added.map((grant) => grant.operation).sort();
}

/**
 * Add `operations` to the grants of one stored version, in the caller's transaction, so that a
 * failed write rolls back the install or the activation too. Only the operations that the
 * version is not granted yet get a row: an existing grant keeps its row (who set it, and when).
 * Each operation must be grantable. The caller plans within the limit (`plannedRuntimeGrants`).
 * Over the limit under the row lock (a concurrent grant change), it throws a 409 that rolls back.
 * It records a `lifecycle.runtime-grants.consented` run (consent `admin`) or `.catalog` run
 * (consent `catalog`). Nothing is written when `contentHash` is not the stored content of that
 * version: a grant binds only to the code that was scanned. Returns the added operations, sorted.
 */
export async function addRuntimeGrants(input: {
  extension: Pick<Extension, "id" | "name">;
  version: number;
  contentHash: string;
  operations: readonly string[];
  grant: ConsentedGrant;
}): Promise<string[]> {
  if (input.operations.length === 0) return [];
  const unknown = input.operations.filter((op) => !isGrantableRuntimeOperation(op));
  if (unknown.length > 0) {
    throw new RuntimeGrantError(`Unknown runtime operations: ${unknown.join(", ")}.`, 400);
  }
  await assertMemoryWriteGrantsAllowed(input.operations);
  const snapshot = await getExtensionVersion(input.extension.id, input.version);
  if (snapshot?.contentHash !== input.contentHash) return [];
  const added = await getStorage().repos.extensions.addPermissions({
    extensionId: input.extension.id,
    version: input.version,
    contentHash: input.contentHash,
    operations: input.operations,
    actor: input.grant.consent === "catalog" ? null : input.grant.actor,
    now: new Date().toISOString(),
  });
  if (added === null) throw new RuntimeGrantError("Extension not found", 404);
  if (input.grant.consent === "admin") {
    await clearRemovedGrants(input.extension.id, input.operations);
  }
  if (added.length === 0) return [];
  // The plan checked the limit before the row lock. `addPermissions` took that lock, and the
  // caller's transaction holds it, so check again here: an admin PUT between the plan and this
  // write can push the version past the limit. Then refuse: the caller's transaction rolls back.
  const total = (await versionGrants(input.extension.id, input.version, input.contentHash)).rows
    .length;
  if (total > MAX_RUNTIME_GRANTS) {
    throw new RuntimeGrantError(
      `The grants of version ${input.version} changed during this request: it would hold ${total} runtime grants, more than the limit of ${MAX_RUNTIME_GRANTS}. Nothing changed. Send the request again.`,
      409,
    );
  }
  await insertExtensionRun({
    extensionId: input.extension.id,
    version: input.version,
    event: `lifecycle.runtime-grants.${input.grant.consent === "catalog" ? "catalog" : "consented"}`,
    action: "continue",
    message:
      input.grant.consent === "catalog"
        ? `Runtime grants added for catalog content of this image: ${added.join(", ")}.`
        : `Runtime grants added by the caller of the install or activation: ${added.join(", ")}.`,
    agentId: input.grant.agentId,
    subject: input.extension.name,
  });
  return added;
}

/**
 * Replace the grants of one version of the installation. The caller names the version and
 * content hash it reviewed: any stored version (the active one, a staged one before an upgrade,
 * an older one before a rollback) with that version's content hash. A version that is not
 * stored, or another content hash, is refused with 409. An empty list revokes that version's
 * grants.
 */
export async function replaceRuntimeGrants(input: {
  extensionId: string;
  version: number;
  contentHash: string;
  operations: readonly string[];
  actor: string | null;
}): Promise<RuntimeGrants> {
  const operations = normalizeOperations(input.operations);
  const storage = getStorage();
  return await storage.transaction(async () => {
    const extension = await getExtensionById(input.extensionId);
    if (!extension) throw new RuntimeGrantError("Extension not found", 404);
    if (extension.source === "builtin") {
      throw new RuntimeGrantError(
        `Runtime grants cannot be changed on built-in extension "${extension.name}"`,
        409,
      );
    }
    const snapshot = await getExtensionVersion(extension.id, input.version);
    const stale = () =>
      new RuntimeGrantError(
        `Version ${input.version} with this content hash is not a stored version of this extension. Read the extension again and review the version you grant.`,
        409,
      );
    if (snapshot?.contentHash !== input.contentHash) throw stale();
    await assertMemoryWriteGrantsAllowed(operations);
    await lockRuntimeGrants(extension.id);
    // The new list is complete: what the version holds, or what its code uses, and the list
    // leaves out is removed, as with a PATCH. Without this, an upgrade could keep it.
    const had = (await versionGrants(extension.id, input.version, input.contentHash)).operations;
    const removed = [...had, ...usedOperations(snapshot)].filter(
      (operation) => !operations.includes(operation),
    );
    // The repository locks the extension row, so an activation runs before or after this write.
    const written = await storage.repos.extensions.replacePermissions({
      extensionId: extension.id,
      version: input.version,
      contentHash: input.contentHash,
      operations,
      actor: input.actor,
      now: new Date().toISOString(),
    });
    if (!written) throw stale();
    if (input.version > extension.activeVersion) {
      // A staged version: an upgrade keeps task-content-read also when the code does not use it,
      // so the list always decides. The running version keeps its own grant.
      if (!operations.includes(TASK_CONTENT_READ_OPERATION)) {
        removed.push(TASK_CONTENT_READ_OPERATION);
      }
    } else if (removed.includes(TASK_CONTENT_READ_OPERATION)) {
      await storage.repos.extensions.deletePermissionOperation(
        extension.id,
        TASK_CONTENT_READ_OPERATION,
      );
    }
    await markGrantsRemoved(extension.id, removed);
    await clearRemovedGrants(extension.id, operations);
    await recordGrantChange(extension, input.version, "replaced", operations);
    return await activeRuntimeGrants(extension);
  });
}

/**
 * Add `add` to and remove `remove` from the grants of one stored version, in one write under the
 * extension row lock. Unlike a replace, it changes only the operations it names: a grant that
 * another admin set or revoked since the caller read the grants stays as it is. The version and
 * content hash rules are those of `replaceRuntimeGrants`. The version holds at most
 * MAX_RUNTIME_GRANTS grants after the change: a larger result writes nothing (400).
 */
export async function changeRuntimeGrants(input: {
  extensionId: string;
  version: number;
  contentHash: string;
  add: readonly string[];
  remove: readonly string[];
  actor: string | null;
}): Promise<RuntimeGrants> {
  const add = normalizeOperations(input.add);
  const remove = normalizeOperations(input.remove);
  if (add.length === 0 && remove.length === 0) {
    throw new RuntimeGrantError("Send at least one operation in add or remove.", 400);
  }
  const both = add.filter((operation) => remove.includes(operation));
  if (both.length > 0) {
    throw new RuntimeGrantError(
      `Send an operation in add or in remove, not both: ${both.join(", ")}.`,
      400,
    );
  }
  const storage = getStorage();
  return await storage.transaction(async () => {
    const extension = await getExtensionById(input.extensionId);
    if (!extension) throw new RuntimeGrantError("Extension not found", 404);
    if (extension.source === "builtin") {
      throw new RuntimeGrantError(
        `Runtime grants cannot be changed on built-in extension "${extension.name}"`,
        409,
      );
    }
    const snapshot = await getExtensionVersion(extension.id, input.version);
    const stale = () =>
      new RuntimeGrantError(
        `Version ${input.version} with this content hash is not a stored version of this extension. Read the extension again and review the version you grant.`,
        409,
      );
    if (snapshot?.contentHash !== input.contentHash) throw stale();
    await assertMemoryWriteGrantsAllowed(add);
    const changed = await storage.repos.extensions.changePermissions({
      extensionId: extension.id,
      version: input.version,
      contentHash: input.contentHash,
      add,
      remove,
      actor: input.actor,
      now: new Date().toISOString(),
    });
    if (changed === null) throw stale();
    const { operations: granted, added, removed } = changed;
    // Under the row lock, so two changes cannot pass the limit together. The throw rolls back.
    if (granted.length > MAX_RUNTIME_GRANTS) {
      throw new RuntimeGrantError(
        `Version ${input.version} would hold ${granted.length} runtime grants, more than the limit of ${MAX_RUNTIME_GRANTS}. Remove grants first.`,
        400,
      );
    }
    // Removing task-content-read clears it across every stored version in the same transaction.
    const removedTaskContentElsewhere =
      remove.includes(TASK_CONTENT_READ_OPERATION) &&
      (await storage.repos.extensions.deletePermissionOperation(
        extension.id,
        TASK_CONTENT_READ_OPERATION,
      )) > 0;
    const loggedRemoved =
      removedTaskContentElsewhere && !removed.includes(TASK_CONTENT_READ_OPERATION)
        ? [...removed, TASK_CONTENT_READ_OPERATION].sort()
        : removed;
    await markGrantsRemoved(extension.id, remove);
    await clearRemovedGrants(extension.id, add);
    // The log names only the rows that changed. A change that changed nothing (a retry) logs nothing.
    if (added.length > 0 || loggedRemoved.length > 0) {
      await insertExtensionRun({
        extensionId: extension.id,
        version: input.version,
        event: "lifecycle.runtime-grants.changed",
        action: "continue",
        message: `Runtime grants added: ${added.length > 0 ? added.join(", ") : "none"}. Removed: ${loggedRemoved.length > 0 ? loggedRemoved.join(", ") : "none"}. Now: ${granted.length > 0 ? granted.join(", ") : "none"}.`,
        subject: extension.name,
      });
    }
    return await activeRuntimeGrants(extension);
  });
}

/** Delete every grant of the installation, for all versions. */
export async function revokeRuntimeGrants(extensionId: string): Promise<RuntimeGrants> {
  return await getStorage().transaction(async () => {
    const extension = await getExtensionById(extensionId);
    if (!extension) throw new RuntimeGrantError("Extension not found", 404);
    if (extension.source === "builtin") {
      throw new RuntimeGrantError(
        `Runtime grants cannot be changed on built-in extension "${extension.name}"`,
        409,
      );
    }
    await lockRuntimeGrants(extension.id);
    for (const stored of await listExtensionVersions(extension.id)) {
      const { version, contentHash } = stored;
      const { operations } = await versionGrants(extension.id, version, contentHash);
      const used = version === extension.activeVersion ? usedOperations(stored) : [];
      await markGrantsRemoved(extension.id, [...operations, ...used]);
    }
    await getStorage().repos.extensions.deletePermissions(extension.id);
    await recordGrantChange(extension, extension.activeVersion, "revoked", []);
    return await activeRuntimeGrants(extension);
  });
}
