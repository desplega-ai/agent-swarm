import ts from "typescript";
import {
  EXTENSION_RUNTIME_OPERATIONS,
  EXTENSION_STATE_OPERATIONS,
  isGrantableRuntimeOperation,
  SHARED_STATE_GRANT_PREFIX,
  TASK_CONTENT_READ_OPERATION,
} from "./runtime-operations";
import { SDK_NAMESPACES, SDK_TOOL_NAME_MAP } from "./script-sdk";
import {
  isTaskContentEvent,
  REDUCED_TASK_KEY_SET,
  type TaskContentEventName,
} from "./task-content";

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
