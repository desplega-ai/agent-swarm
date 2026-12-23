import {
  type AppDefinition,
  type AppValidationIssue,
  isIso8601Date,
  SYSTEM_COLUMN_KINDS,
} from "./definition";

interface JsonSchema {
  type?: string | string[];
  properties?: Record<string, JsonSchema>;
  required?: string[];
  additionalProperties?: boolean | JsonSchema;
  enum?: unknown[];
  const?: unknown;
  items?: JsonSchema;
  anyOf?: JsonSchema[];
  // A bare `z.unknown()` prop (e.g. Tree.nodes) serializes to a schema carrying
  // only `description` and no `type` — a valid, type-less JSON Schema.
  description?: string;
}

export interface AppCatalog {
  componentTypes: string[];
  actionTypes: string[];
  components: Record<string, { description: string; slots?: string[]; props: JsonSchema }>;
  actions: Record<string, { description: string; params: JsonSchema }>;
}

interface SchemaValidationResult {
  issues: AppValidationIssue[];
  stateRefs: StateRef[];
}

interface StateRef {
  path: string;
  value: string;
  /** A write target (`$bindState`, `ui.set`): only page-local `/local/<name>` state. */
  write?: boolean;
  /** A `${path}` read inside a `$template` string. */
  template?: boolean;
  /** A template read written without a leading slash (`${name}`): a repeat item field first. */
  bare?: boolean;
}

/**
 * `${path}` reads inside a `{ "$template": "..." }` object, as state refs. json-render resolves a
 * bare `${app/x}` as `/app/x`, so a missing leading slash is added before the bans see it.
 */
function templateStateRefs(value: unknown, path: string): StateRef[] {
  if (!isPlainObject(value) || typeof value.$template !== "string") return [];
  const templatePath = appendPath(path, "$template");
  return [...value.$template.matchAll(/\$\{([^}]+)\}/g)].map((match) => {
    const read = match[1]!;
    return {
      path: templatePath,
      value: read.startsWith("/") ? read : `/${read}`,
      template: true,
      bare: !read.startsWith("/"),
    };
  });
}

export const ELEMENT_KEYS = new Set([
  "type",
  "props",
  "children",
  "on",
  "visible",
  "repeat",
  "watch",
]);
// Components whose `id` claims a `/ui/<id>/...` state slot. Mirrored by the
// element assembler (`apps/ui/src/lib/json-render/assemble.ts`), which
// namespaces these ids per instance; `apps-element-assembly.test.ts` keeps the
// two lists equal.
const UI_STATE_COMPONENTS = new Set([
  "PageFrame",
  "SearchInput",
  "Select",
  "NumberInput",
  "Tabs",
  "Chips",
  "Tree",
  "SchemaForm",
  "SessionThread",
  "Table",
  "Accordion",
  "DateRange",
]);

// A SchemaForm or SessionThread id is spliced into `/ui/<id>/value`, so it must
// be a plain token.
const SCHEMA_FORM_ID = /^[A-Za-z0-9_-]+$/;
const PLAIN_TOKEN_ID_COMPONENTS = new Set(["SchemaForm", "SessionThread"]);

/** Mirrors `APP_SESSION_KEY_PATTERN` (`src/tasks/context-key.ts`). */
const SESSION_KEY = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * `SessionThread.sessionKey` lands in a server-built context key, so a literal
 * must be a plain token (a binding is checked by the server at send time).
 * `scope: "shared"` is reserved for a follow-up PR (planned: an
 * everyone:write `session_shares` row on the root when it is created). A
 * literal `attachments.dir` follows the Form file field's `dir` rule, and the
 * literal file limits must be positive (the schema walker skips
 * `exclusiveMinimum`).
 */
function sessionThreadIssues(
  props: Record<string, unknown>,
  propsPath: string,
): AppValidationIssue[] {
  const issues: AppValidationIssue[] = [];
  if (typeof props.sessionKey === "string" && !SESSION_KEY.test(props.sessionKey)) {
    issues.push(
      issue(
        `${propsPath}.sessionKey`,
        "SessionThread sessionKey must match ^[A-Za-z0-9_-]{1,128}$",
      ),
    );
  }
  if (props.scope === "shared") {
    issues.push(issue(`${propsPath}.scope`, 'scope "shared" is not supported yet'));
  }
  const attachments = props.attachments;
  if (!isPlainObject(attachments)) return issues;
  if (typeof attachments.dir === "string" && !isAgentFsPath(attachments.dir)) {
    issues.push(
      issue(`${propsPath}.attachments.dir`, 'must be an absolute agent-fs path without ".."'),
    );
  }
  for (const limit of ["maxFiles", "maxBytes"]) {
    const value = attachments[limit];
    if (typeof value === "number" && value <= 0) {
      issues.push(issue(`${propsPath}.attachments.${limit}`, "must be a positive integer"));
    }
  }
  return issues;
}
const RESERVED_UI_IDS = new Set(["__proto__", "constructor", "prototype"]);

/**
 * Props that hold a plain action chain (an array of `{ action, params }`),
 * keyed by component type. Chains nested one level deeper (an array prop
 * whose items each carry a chain) are listed in `ITEM_ACTION_CHAINS`.
 */
/** Mirrors `INPUT_KEYS` (apps/ui `catalog.ts`): the `onKeyDown:<Key>` props an Input accepts. */
const INPUT_KEYS = [
  "Backspace",
  "Delete",
  "Enter",
  "Escape",
  "Tab",
  "ArrowLeft",
  "ArrowRight",
  "ArrowUp",
  "ArrowDown",
  "Home",
  "End",
];

const PROP_ACTION_CHAINS: Record<string, readonly string[]> = {
  Input: ["onInput", "onPaste", ...INPUT_KEYS.map((key) => `onKeyDown:${key}`)],
  Table: ["onRowClick", "onRetry"],
  Form: ["onSubmit"],
  Kanban: ["onMove", "onCardClick"],
  Calendar: ["onSelect"],
  CardGrid: ["onClick"],
  SchemaForm: ["onChange"],
  Approval: ["onResolved"],
  Files: ["onSelect"],
  Timeline: ["onSelect"],
  LogStream: ["onTrace"],
  SessionThread: ["onDispatch"],
};

/**
 * `[arrayProp, chainKey]` pairs: every item of `props[arrayProp]` carries an
 * action chain under `chainKey` (Table `rowActions[].actions`, Table
 * `bulkActions[].actions`, Table `columns[].onChange`, Drawer footer `actions[].actions`).
 */
const ITEM_ACTION_CHAINS: Record<string, readonly (readonly [string, string])[]> = {
  Table: [
    ["rowActions", "actions"],
    ["bulkActions", "actions"],
    ["columns", "onChange"],
  ],
  Drawer: [["actions", "actions"]],
  Dialog: [["actions", "actions"]],
};

/** Route-driven panels: open exactly while their declared page `param` is set. */
const ROUTE_PANEL_TYPES = new Set(["Drawer", "Dialog"]);

/** The `$chain` keys an `Approval.onResolved` chain may read (first path segment). */
const APPROVAL_CHAIN_KEYS = new Set(["status", "responses", "resolvedBy"]);

/** Every `{ $chain: key }` sentinel nested in `value`, with its path. */
function collectChainSentinels(
  value: unknown,
  path: string,
  found: { path: string; key: string }[],
): void {
  if (Array.isArray(value)) {
    for (const [index, child] of value.entries()) {
      collectChainSentinels(child, appendPath(path, index), found);
    }
    return;
  }
  if (!isPlainObject(value)) return;
  if (Object.keys(value).length === 1 && typeof value.$chain === "string") {
    found.push({ path, key: value.$chain });
    return;
  }
  for (const [key, child] of Object.entries(value)) {
    collectChainSentinels(child, appendPath(path, key), found);
  }
}

/**
 * Approval publishes `{ status, responses, resolvedBy }` to its own
 * `props.onResolved` chain. An element-level `on.resolved` is never emitted
 * (json-render resolves `on` params itself and cannot see `$chain`), and an
 * unknown `$chain` key stays an unresolved sentinel that fails the step.
 */
function approvalIssues(element: Record<string, unknown>, elementPath: string) {
  const issues: AppValidationIssue[] = [];
  if (isPlainObject(element.on) && Object.hasOwn(element.on, "resolved")) {
    issues.push(
      issue(
        `${elementPath}.on.resolved`,
        "Approval runs its resolved chain from props.onResolved, not on.resolved",
      ),
    );
  }
  const props = isPlainObject(element.props) ? element.props : {};
  const found: { path: string; key: string }[] = [];
  collectChainSentinels(props.onResolved, `${elementPath}.props.onResolved`, found);
  for (const { path, key } of found) {
    // `$chain` reads a JSON-pointer path: `responses/<questionId>` reaches one answer.
    const head = key.replace(/^\//, "").split("/")[0]!;
    if (key === "" || APPROVAL_CHAIN_KEYS.has(head)) continue;
    issues.push(
      issue(path, `unknown $chain key "${key}"; Approval publishes status, responses, resolvedBy`),
    );
  }
  return issues;
}

/** Every `[path, chain]` nested in an element's item-chain props. */
function itemActionChains(type: unknown, props: Record<string, unknown>, propsPath: string) {
  const chains: { path: string; chain: unknown }[] = [];
  for (const [arrayProp, chainKey] of ITEM_ACTION_CHAINS[String(type)] ?? []) {
    const items = props[arrayProp];
    if (!Array.isArray(items)) continue;
    for (const [index, item] of items.entries()) {
      if (!isPlainObject(item) || !Object.hasOwn(item, chainKey)) continue;
      chains.push({
        path: `${propsPath}.${arrayProp}.${index}.${chainKey}`,
        chain: item[chainKey],
      });
    }
  }
  return chains;
}

/** Props naming a row field of the bound `data` query's model, per type. */
const DATA_FIELD_PROPS: Record<string, readonly string[]> = {
  Kanban: ["columnField", "titleField", "idField"],
  Calendar: ["startField", "endField", "titleField", "idField"],
  ContributionGraph: ["dateField", "countField"],
  Chart: ["x"],
};
const CONDITION_KEYS = new Set(["eq", "neq", "gt", "gte", "lt", "lte", "not"]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function isStateBinding(value: unknown): value is { $state: string } {
  return (
    isPlainObject(value) && Object.keys(value).length === 1 && typeof value.$state === "string"
  );
}

function isStateCondition(value: unknown): value is { $state: string } {
  return (
    isPlainObject(value) &&
    typeof value.$state === "string" &&
    Object.keys(value).some((key) => CONDITION_KEYS.has(key))
  );
}

function isParamBinding(value: unknown): value is { $param: string } {
  return (
    isPlainObject(value) && Object.keys(value).length === 1 && typeof value.$param === "string"
  );
}

function isRepeatBinding(value: unknown): boolean {
  if (!isPlainObject(value)) return false;
  const keys = Object.keys(value);
  if (keys.length !== 1) return false;
  if (keys[0] === "$item") return typeof value.$item === "string";
  return keys[0] === "$index" && value.$index === true;
}

function collectRepeatBindingPaths(value: unknown, path: string, paths: string[]): void {
  if (isRepeatBinding(value)) {
    paths.push(path);
    return;
  }
  if (Array.isArray(value)) {
    for (const [index, child] of value.entries()) {
      collectRepeatBindingPaths(child, appendPath(path, index), paths);
    }
    return;
  }
  if (!isPlainObject(value)) return;
  for (const [key, child] of Object.entries(value)) {
    collectRepeatBindingPaths(child, appendPath(path, key), paths);
  }
}

/**
 * Expression operators and their operand counts `[min, max]`. Mirrors
 * `apps/ui/src/lib/json-render/expressions.ts`.
 */
const EXPRESSION_ARITY: Record<string, readonly [number, number]> = {
  $add: [1, Infinity],
  $sub: [2, 2],
  $mul: [1, Infinity],
  $div: [2, 2],
  $min: [1, Infinity],
  $max: [1, Infinity],
  $split: [1, 3],
  $join: [1, 2],
  $length: [1, 1],
  $eq: [2, 2],
  $neq: [2, 2],
  $not: [1, 1],
  $if: [2, 3],
};

/** The operator of a `{ "$op": [...] }` expression object, or null. */
function expressionOp(value: unknown): string | null {
  if (!isPlainObject(value)) return null;
  const keys = Object.keys(value);
  return keys.length === 1 && Object.hasOwn(EXPRESSION_ARITY, keys[0]!) ? keys[0]! : null;
}

/** Svg shapes: valid only as children of an `Svg`. */
const SVG_SHAPES = new Set(["Rect", "Line", "Path", "Circle", "SvgText"]);
/** Mirrors `SVG_PATH_DATA` (apps/ui `catalog.ts`): path commands and numbers only. */
const SVG_PATH_DATA = /^[MmLlHhVvCcSsQqTtAaZz0-9eE.,\s+-]*$/;

function isBindStateBinding(value: unknown): value is { $bindState: string } {
  return (
    isPlainObject(value) && Object.keys(value).length === 1 && typeof value.$bindState === "string"
  );
}

function isBindItemBinding(value: unknown): value is { $bindItem: string } {
  return (
    isPlainObject(value) && Object.keys(value).length === 1 && typeof value.$bindItem === "string"
  );
}

function isActionSentinel(value: unknown): boolean {
  if (!isPlainObject(value) || Object.keys(value).length !== 1) return false;
  if (typeof value.$row === "string") return true;
  if (value.$rowIndex === true) return true;
  if (typeof value.$form === "string") return true;
  // Chain-derived scope published by a component that runs a task chain —
  // see `action-params.ts`'s `$chain` sentinel.
  return typeof value.$chain === "string";
}

function appendPath(path: string, part: string | number): string {
  return path ? `${path}.${part}` : String(part);
}

function issue(path: string, message: string): AppValidationIssue {
  return { path, message };
}

function dedupeIssues(issues: AppValidationIssue[]): AppValidationIssue[] {
  const seen = new Set<string>();
  return issues.filter(({ path, message }) => {
    const key = `${path}\0${message}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function typeMatches(value: unknown, type: string): boolean {
  switch (type) {
    case "null":
      return value === null;
    case "object":
      return isPlainObject(value);
    case "array":
      return Array.isArray(value);
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "boolean":
      return typeof value === "boolean";
    default:
      return true;
  }
}

function equalJsonValue(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (
    (Array.isArray(left) && Array.isArray(right)) ||
    (isPlainObject(left) && isPlainObject(right))
  ) {
    return JSON.stringify(left) === JSON.stringify(right);
  }
  return false;
}

function validateSchema(
  value: unknown,
  schema: JsonSchema,
  path: string,
  allowActionSentinels: boolean,
  skipPath?: (path: string) => boolean,
): SchemaValidationResult {
  if (isStateBinding(value)) {
    return { issues: [], stateRefs: [{ path, value: value.$state }] };
  }

  if (isRepeatBinding(value)) return { issues: [], stateRefs: [] };

  if (isBindStateBinding(value) || isBindItemBinding(value)) {
    return {
      issues: [issue(path, "$bindState and $bindItem are only allowed on Input.value")],
      stateRefs: [],
    };
  }

  const op = expressionOp(value);
  if (op) {
    const operands = (value as Record<string, unknown>)[op];
    const [min, max] = EXPRESSION_ARITY[op]!;
    if (!Array.isArray(operands) || operands.length < min || operands.length > max) {
      const count = min === max ? `${min}` : max === Infinity ? `at least ${min}` : `${min}-${max}`;
      return {
        issues: [issue(appendPath(path, op), `must be an array of ${count} operand(s)`)],
        stateRefs: [],
      };
    }
    const result: SchemaValidationResult = { issues: [], stateRefs: [] };
    for (const [index, operand] of operands.entries()) {
      const operandResult = validateSchema(
        operand,
        {},
        appendPath(appendPath(path, op), index),
        allowActionSentinels,
      );
      result.issues.push(...operandResult.issues);
      result.stateRefs.push(...operandResult.stateRefs);
    }
    return result;
  }

  if (isActionSentinel(value)) {
    return allowActionSentinels
      ? { issues: [], stateRefs: [] }
      : {
          issues: [
            issue(
              path,
              "$row, $rowIndex, $form, and $chain bindings are only allowed in action params",
            ),
          ],
          stateRefs: [],
        };
  }

  if (schema.anyOf) {
    for (const candidate of schema.anyOf) {
      const result = validateSchema(value, candidate, path, allowActionSentinels);
      if (result.issues.length === 0) return result;
    }
    return { issues: [issue(path, "must match one of the allowed schemas")], stateRefs: [] };
  }

  if (schema.const !== undefined && !equalJsonValue(value, schema.const)) {
    return { issues: [issue(path, `must equal ${JSON.stringify(schema.const)}`)], stateRefs: [] };
  }
  if (schema.enum && !schema.enum.some((candidate) => equalJsonValue(value, candidate))) {
    return {
      issues: [issue(path, `must be one of ${schema.enum.map(String).join(", ")}`)],
      stateRefs: [],
    };
  }

  const types = Array.isArray(schema.type) ? schema.type : schema.type ? [schema.type] : [];
  if (types.length > 0 && !types.some((type) => typeMatches(value, type))) {
    return { issues: [issue(path, `must be ${types.join(" or ")}`)], stateRefs: [] };
  }

  const result: SchemaValidationResult = { issues: [], stateRefs: templateStateRefs(value, path) };
  if (isPlainObject(value)) {
    const properties = schema.properties ?? {};
    for (const required of schema.required ?? []) {
      if (!Object.hasOwn(value, required)) {
        result.issues.push(issue(appendPath(path, required), "is required"));
      }
    }
    for (const [key, child] of Object.entries(value)) {
      const childPath = appendPath(path, key);
      if (skipPath?.(childPath)) continue;
      const propertySchema = properties[key];
      if (propertySchema) {
        const childAllowsActionSentinels =
          allowActionSentinels ||
          (key === "params" &&
            Object.hasOwn(properties, "action") &&
            (schema.required ?? []).includes("action"));
        const childResult = validateSchema(
          child,
          propertySchema,
          childPath,
          childAllowsActionSentinels,
          skipPath,
        );
        result.issues.push(...childResult.issues);
        result.stateRefs.push(...childResult.stateRefs);
      } else if (schema.additionalProperties === false) {
        result.issues.push(issue(childPath, "unknown property"));
      } else if (isPlainObject(schema.additionalProperties)) {
        const childResult = validateSchema(
          child,
          schema.additionalProperties,
          childPath,
          allowActionSentinels,
          skipPath,
        );
        result.issues.push(...childResult.issues);
        result.stateRefs.push(...childResult.stateRefs);
      } else {
        const childResult = validateSchema(child, {}, childPath, allowActionSentinels, skipPath);
        result.issues.push(...childResult.issues);
        result.stateRefs.push(...childResult.stateRefs);
      }
    }
  } else if (Array.isArray(value)) {
    for (const [index, child] of value.entries()) {
      const childResult = validateSchema(
        child,
        schema.items ?? {},
        appendPath(path, index),
        allowActionSentinels,
        skipPath,
      );
      result.issues.push(...childResult.issues);
      result.stateRefs.push(...childResult.stateRefs);
    }
  }
  return result;
}

function actionParams(
  step: Record<string, unknown>,
  path: string,
  definition: AppDefinition,
  catalog: AppCatalog,
  validateNavigation = false,
): SchemaValidationResult {
  const result: SchemaValidationResult = { issues: [], stateRefs: [] };
  if (typeof step.action !== "string") {
    result.issues.push(issue(appendPath(path, "action"), "must be a string"));
    return result;
  }

  if (validateNavigation) {
    if (step.action !== "app.navigate") return result;

    const paramsPath = appendPath(path, "params");
    const params = step.params ?? {};
    if (!isPlainObject(params)) return result;

    const targetPage = params.page;
    if (typeof targetPage !== "string") {
      if (isActionSentinel(targetPage) || isStateBinding(targetPage)) {
        result.issues.push(issue(appendPath(paramsPath, "page"), "must be a literal page name"));
      }
      return result;
    }

    const target = Object.hasOwn(definition.pages, targetPage)
      ? definition.pages[targetPage]
      : undefined;
    if (!target) {
      result.issues.push(issue(appendPath(paramsPath, "page"), `unknown page "${targetPage}"`));
      return result;
    }

    const suppliedParams =
      isPlainObject(params.params) &&
      !isActionSentinel(params.params) &&
      !isStateBinding(params.params)
        ? params.params
        : {};
    const declaredParams = target.params ?? {};
    for (const name of Object.keys(suppliedParams)) {
      if (!Object.hasOwn(declaredParams, name)) {
        result.issues.push(
          issue(
            appendPath(appendPath(paramsPath, "params"), name),
            `param "${name}" is not declared by target page "${targetPage}"`,
          ),
        );
      }
    }
    for (const [name, parameter] of Object.entries(declaredParams)) {
      if (parameter.required === true && !Object.hasOwn(suppliedParams, name)) {
        result.issues.push(
          issue(
            appendPath(appendPath(paramsPath, "params"), name),
            `required param "${name}" is missing for target page "${targetPage}"`,
          ),
        );
      }
    }
    return result;
  }

  const actionDefinition = catalog.actions[step.action];
  if (!catalog.actionTypes.includes(step.action) || !actionDefinition) {
    result.issues.push(issue(appendPath(path, "action"), `unknown action type "${step.action}"`));
    return result;
  }

  const paramsPath = appendPath(path, "params");
  const params = step.params ?? {};
  const schemaResult = validateSchema(params, actionDefinition.params, paramsPath, true);
  result.issues.push(...schemaResult.issues);
  result.stateRefs.push(...schemaResult.stateRefs);
  if (!isPlainObject(params)) return result;

  if (step.action === "app.mutate") {
    const model = params.model;
    if (typeof model !== "string" || !Object.hasOwn(definition.models, model)) {
      result.issues.push(
        issue(appendPath(paramsPath, "model"), `unknown model "${String(model)}"`),
      );
      return result;
    }

    const op = params.op;
    if (op !== "create" && op !== "update" && op !== "delete") {
      result.issues.push(issue(appendPath(paramsPath, "op"), "must be create, update, or delete"));
    }
    if (op === "update" || op === "delete") {
      const rowId = params.rowId;
      // A `$state` binding is the Drawer-footer shape: the open record's id
      // lives at `/route/params/<param>` (both chain runners resolve it).
      const validRowId =
        typeof rowId === "string" ||
        isStateBinding(rowId) ||
        (isPlainObject(rowId) && typeof rowId.$row === "string" && Object.keys(rowId).length === 1);
      if (!validRowId) {
        result.issues.push(
          issue(
            appendPath(paramsPath, "rowId"),
            "is required for update and delete and must be a string, $row, or $state binding",
          ),
        );
      }
    }

    if (
      isPlainObject(params.values) &&
      !isActionSentinel(params.values) &&
      !isStateBinding(params.values)
    ) {
      for (const column of Object.keys(params.values)) {
        const columnDefinition = definition.models[model]!.columns[column];
        if (!columnDefinition || columnDefinition.hidden === true) {
          result.issues.push(
            issue(
              appendPath(appendPath(paramsPath, "values"), column),
              `unknown or hidden column "${column}"`,
            ),
          );
        }
      }
    }
  } else if (step.action === "app.refresh") {
    if (
      typeof params.query === "string" &&
      !Object.hasOwn(definition.queries ?? {}, params.query)
    ) {
      result.issues.push(issue(appendPath(paramsPath, "query"), `unknown query "${params.query}"`));
    }
  } else if (step.action === "app.action") {
    if (typeof params.name !== "string" || !Object.hasOwn(definition.actions ?? {}, params.name)) {
      result.issues.push(
        issue(appendPath(paramsPath, "name"), `unknown app action "${String(params.name)}"`),
      );
    }
    // Same rules as `SessionThread.sessionKey` / `scope`: the key lands in a
    // server-built context key; a bound key is checked at send time.
    const session = params.session;
    if (isPlainObject(session)) {
      const sessionPath = appendPath(paramsPath, "session");
      if (typeof session.key === "string" && !SESSION_KEY.test(session.key)) {
        result.issues.push(
          issue(appendPath(sessionPath, "key"), "session key must match ^[A-Za-z0-9_-]{1,128}$"),
        );
      }
      if (session.scope === "shared") {
        result.issues.push(
          issue(appendPath(sessionPath, "scope"), 'scope "shared" is not supported yet'),
        );
      }
    }
  } else if (step.action === "ui.set") {
    // A literal path is checked against the page's declared state; a computed
    // one (an expression) is held to `/local/...` by the runtime handler.
    if (typeof params.path === "string") {
      result.stateRefs.push({
        path: appendPath(paramsPath, "path"),
        value: params.path,
        write: true,
      });
    } else if (!expressionOp(params.path)) {
      result.issues.push(
        issue(
          appendPath(paramsPath, "path"),
          "must be a /local/<name> or /app/<name> path, or an expression",
        ),
      );
    }
  } else if (step.action === "ui.toast") {
    // The Undo chain runs through the same handlers as any other chain, so
    // its steps get the same per-action checks (models, queries, actions).
    const undo = toastUndoChain(step);
    if (Array.isArray(undo)) {
      const undoResult = validateActionChain(
        undo,
        appendPath(appendPath(paramsPath, "undo"), "actions"),
        definition,
        catalog,
      );
      result.issues.push(...undoResult.issues);
      result.stateRefs.push(...undoResult.stateRefs);
    }
  }

  return result;
}

function validateActionChain(
  chain: unknown,
  path: string,
  definition: AppDefinition,
  catalog: AppCatalog,
): SchemaValidationResult {
  const result: SchemaValidationResult = { issues: [], stateRefs: [] };
  if (!Array.isArray(chain)) {
    result.issues.push(issue(path, "must be an action array"));
    return result;
  }
  for (const [index, step] of chain.entries()) {
    const stepPath = appendPath(path, index);
    if (!isPlainObject(step)) {
      result.issues.push(issue(stepPath, "must be an action object"));
      continue;
    }
    const stepResult = actionParams(step, stepPath, definition, catalog);
    result.issues.push(...stepResult.issues);
    result.stateRefs.push(...stepResult.stateRefs);
  }
  return result;
}

function validateActionMap(
  value: unknown,
  path: string,
  definition: AppDefinition,
  catalog: AppCatalog,
  allowSingle: boolean,
): SchemaValidationResult {
  const result: SchemaValidationResult = { issues: [], stateRefs: [] };
  if (!isPlainObject(value)) {
    result.issues.push(issue(path, "must be an object of action chains"));
    return result;
  }
  for (const [event, chain] of Object.entries(value)) {
    const eventPath = appendPath(path, event);
    const normalized = allowSingle && isPlainObject(chain) ? [chain] : chain;
    const chainResult = validateActionChain(normalized, eventPath, definition, catalog);
    result.issues.push(...chainResult.issues);
    result.stateRefs.push(...chainResult.stateRefs);
  }
  return result;
}

function validateStateRef(
  ref: StateRef,
  definition: AppDefinition,
  formIds: Set<string>,
  uiIds: Set<string>,
  pageParams: Record<string, unknown>,
  pageState: Record<string, unknown>,
): AppValidationIssue | null {
  const appMatch = /^\/app\/([^/]+)(?:\/.*)?$/.exec(ref.value);
  if (appMatch) {
    if (!Object.hasOwn(definition.state ?? {}, appMatch[1]!)) {
      return issue(
        ref.path,
        `state reference targets undeclared app state "${appMatch[1]}"; declare it in the definition's \`state\``,
      );
    }
    return ref.value.split("/").some((segment) => RESERVED_UI_IDS.has(segment))
      ? issue(ref.path, `invalid state reference "${ref.value}"`)
      : null;
  }
  const localMatch = /^\/local\/([^/]+)(?:\/.*)?$/.exec(ref.value);
  if (localMatch) {
    const name = localMatch[1]!;
    if (!Object.hasOwn(pageState, name)) {
      return issue(
        ref.path,
        `state reference targets undeclared page state "${name}"; declare it in the page's \`state\``,
      );
    }
    return ref.value.split("/").some((segment) => RESERVED_UI_IDS.has(segment))
      ? issue(ref.path, `invalid state reference "${ref.value}"`)
      : null;
  }
  if (ref.write) {
    return issue(
      ref.path,
      `only page-local /local/<name> or app-wide /app/<name> state is writable (got "${ref.value}")`,
    );
  }
  // The whole route (`{ page, params }`) or params object: `OnEnter.deps` re-runs on any change.
  if (ref.value === "/route/page" || ref.value === "/route" || ref.value === "/route/params") {
    return null;
  }
  // App realtime: the other viewers of this page (`[{ id, name, avatar? }]`), their names
  // (for `AvatarStack.users`) and their count.
  if (["/presence/peers", "/presence/names", "/presence/count"].includes(ref.value)) return null;
  const routeParam = /^\/route\/params\/([^/]+)$/.exec(ref.value);
  if (routeParam) {
    const name = routeParam[1]!;
    return Object.hasOwn(pageParams, name)
      ? null
      : issue(ref.path, `state reference targets unknown route param "${name}"`);
  }

  const userConfigMatch = /^\/user\/([^/]+)(\/.*)?$/.exec(ref.value);
  if (userConfigMatch) {
    const [, name, suffix] = userConfigMatch;
    if (suffix) {
      return issue(
        ref.path,
        `userConfig state reference "${ref.value}" must target exactly /user/<field>; nested paths are not supported`,
      );
    }
    if (Object.hasOwn(definition.userConfig ?? {}, name!)) return null;
    const declared = Object.keys(definition.userConfig ?? {}).sort();
    return issue(
      ref.path,
      `state reference targets unknown userConfig field "${name}"; declared fields: ${declared.length > 0 ? declared.join(", ") : "none"}`,
    );
  }

  const match = /^\/(queries|forms|actions|ui)\/([^/]+)(?:\/.*)?$/.exec(ref.value);
  if (!match) return issue(ref.path, `invalid state reference "${ref.value}"`);

  const [, namespace, name] = match;
  const exists =
    (namespace === "queries" && Object.hasOwn(definition.queries ?? {}, name!)) ||
    (namespace === "forms" && formIds.has(name!)) ||
    (namespace === "actions" && Object.hasOwn(definition.actions ?? {}, name!)) ||
    (namespace === "ui" && uiIds.has(name!));
  const targetKind =
    namespace === "queries"
      ? "query"
      : namespace === "forms"
        ? "form"
        : namespace === "actions"
          ? "action"
          : "UI control";
  if (!exists) return issue(ref.path, `state reference targets unknown ${targetKind} "${name}"`);

  if (namespace === "queries") {
    const dataMatch = /^\/queries\/[^/]+\/data(?:\/(.*))?$/.exec(ref.value);
    const segments = dataMatch?.[1]?.split("/").filter(Boolean) ?? [];
    if (/^\d+$/.test(segments[0] ?? "")) segments.shift();
    const columnName = segments[0];
    const query = definition.queries?.[name!];
    if (columnName && query && Object.hasOwn(definition.models, query.model)) {
      return fieldBindingIssue(query.model, definition.models[query.model]!, columnName, ref.path);
    }
  }

  return null;
}

const COMPARISON_KEYS = ["eq", "neq", "gt", "gte", "lt", "lte"] as const;

/**
 * Shape-check a `visible` value against what the renderer actually evaluates:
 * a boolean, a `{ $state }` binding, a `{ $state, <one comparison>, not?: true }`
 * condition, or `$and` / `$or` arrays of those. Anything else — notably the
 * plausible-looking wrapper `{"not": {"$state": …}}` — is silently ignored at
 * runtime (the element just stays visible), so the write must fail loudly
 * instead.
 */
function visibleConditionIssues(value: unknown, path: string): AppValidationIssue[] {
  if (typeof value === "boolean") return [];
  if (!isPlainObject(value)) {
    return [issue(path, "visible must be a boolean, a { $state } binding, or a condition object")];
  }
  for (const logical of ["$and", "$or"] as const) {
    if (!Object.hasOwn(value, logical)) continue;
    const children = value[logical];
    if (!Array.isArray(children)) {
      return [issue(appendPath(path, logical), "must be an array of conditions")];
    }
    return children.flatMap((child, index) =>
      visibleConditionIssues(child, appendPath(appendPath(path, logical), index)),
    );
  }
  if (typeof value.$state !== "string") {
    return [
      issue(
        path,
        'a visible condition must bind "$state" (or combine conditions with "$and"/"$or") — a wrapper like {"not": {…}} is not evaluated by the renderer',
      ),
    ];
  }
  const found: AppValidationIssue[] = [];
  const comparisons = COMPARISON_KEYS.filter((key) => value[key] !== undefined);
  if (comparisons.length > 1) {
    found.push(
      issue(
        path,
        `use exactly one comparison key per condition (found ${comparisons.join(", ")}); combine conditions with "$and"/"$or"`,
      ),
    );
  }
  if (Object.hasOwn(value, "not") && value.not !== true) {
    found.push(
      issue(
        appendPath(path, "not"),
        '"not" is a negation flag and must be exactly true (e.g. { "$state": "/queries/q/data/0/id", "not": true } shows the element when the value is absent/falsy)',
      ),
    );
  }
  return found;
}

function collectStateRefs(value: unknown, path: string, refs: StateRef[]): void {
  if (isStateBinding(value) || isStateCondition(value)) {
    refs.push({ path, value: value.$state });
  }
  refs.push(...templateStateRefs(value, path));
  if (Array.isArray(value)) {
    for (const [index, child] of value.entries()) {
      collectStateRefs(child, appendPath(path, index), refs);
    }
    return;
  }
  if (!isPlainObject(value)) return;
  for (const [key, child] of Object.entries(value)) {
    if (key !== "$state") collectStateRefs(child, appendPath(path, key), refs);
  }
}

function queryModelFromDataBinding(
  definition: AppDefinition,
  value: unknown,
): { modelName: string; model: AppDefinition["models"][string] } | null {
  if (!isStateBinding(value)) return null;
  const match = /^\/queries\/([^/]+)\/data(?:\/\d+)?$/.exec(value.$state);
  if (!match) return null;
  const queryName = match[1]!;
  const query = Object.hasOwn(definition.queries ?? {}, queryName)
    ? definition.queries?.[queryName]
    : undefined;
  if (!query || !Object.hasOwn(definition.models, query.model)) return null;
  return { modelName: query.model, model: definition.models[query.model]! };
}

function fieldBindingIssue(
  modelName: string,
  model: AppDefinition["models"][string],
  columnName: string,
  path: string,
  allowSystemField = true,
): AppValidationIssue | null {
  if (columnName === "") return null;
  const column = Object.hasOwn(model.columns, columnName) ? model.columns[columnName] : undefined;
  if (column && column.hidden !== true) return null;
  // System fields are queryable and renderable even though they are not declared columns.
  if (allowSystemField && Object.hasOwn(SYSTEM_COLUMN_KINDS, columnName)) return null;
  return issue(path, `unknown or hidden column "${columnName}" on model "${modelName}"`);
}

/** Most fields a Table cell popover lists. */
const POPOVER_MAX_FIELDS = 12;

/** Props of each component holding items whose `href` (and a column's popover fields) name row fields. */
const LINK_FIELD_PROPS: Record<string, string> = {
  Table: "columns",
  DetailList: "fields",
  CardGrid: "fields",
};

/**
 * `href` on Table columns, DetailList fields and CardGrid fields, and the
 * `key` / `href` of a Table column's popover fields, name row fields of the
 * bound query's model. A typo'd name would render a link with no target, so
 * cross-check them like the other row-field props.
 */
function collectLinkFieldIssues(
  definition: AppDefinition,
  type: unknown,
  props: Record<string, unknown>,
  elementPath: string,
  issues: AppValidationIssue[],
): void {
  const itemsProp = typeof type === "string" ? LINK_FIELD_PROPS[type] : undefined;
  const items = itemsProp ? props[itemsProp] : undefined;
  if (!itemsProp || !Array.isArray(items)) return;
  // The JSON-schema subset this validator evaluates has no `minItems` / `maxItems`.
  for (const [index, item] of items.entries()) {
    const fields = isPlainObject(item) && isPlainObject(item.popover) ? item.popover.fields : null;
    if (Array.isArray(fields) && (fields.length === 0 || fields.length > POPOVER_MAX_FIELDS)) {
      issues.push(
        issue(
          `${elementPath}.props.${itemsProp}.${index}.popover.fields`,
          `must list 1 to ${POPOVER_MAX_FIELDS} fields`,
        ),
      );
    }
  }
  const queryModel = queryModelFromDataBinding(definition, props.data);
  if (!queryModel) return;
  const check = (name: unknown, path: string) => {
    if (typeof name !== "string") return;
    const found = fieldBindingIssue(queryModel.modelName, queryModel.model, name, path);
    if (found) issues.push(found);
  };
  for (const [index, item] of items.entries()) {
    if (!isPlainObject(item)) continue;
    const itemPath = `${elementPath}.props.${itemsProp}.${index}`;
    check(item.href, `${itemPath}.href`);
    const popoverFields = isPlainObject(item.popover) ? item.popover.fields : undefined;
    if (!Array.isArray(popoverFields)) continue;
    for (const [fieldIndex, field] of popoverFields.entries()) {
      if (!isPlainObject(field)) continue;
      const fieldPath = `${itemPath}.popover.fields.${fieldIndex}`;
      check(field.key, `${fieldPath}.key`);
      check(field.href, `${fieldPath}.href`);
    }
  }
}

function collectRowFieldIssues(
  value: unknown,
  path: string,
  modelName: string,
  model: AppDefinition["models"][string],
  issues: AppValidationIssue[],
): void {
  if (isPlainObject(value) && typeof value.$row === "string") {
    const found = fieldBindingIssue(modelName, model, value.$row, appendPath(path, "$row"));
    if (found) issues.push(found);
    return;
  }
  if (Array.isArray(value)) {
    for (const [index, child] of value.entries()) {
      collectRowFieldIssues(child, appendPath(path, index), modelName, model, issues);
    }
    return;
  }
  if (!isPlainObject(value)) return;
  for (const [key, child] of Object.entries(value)) {
    collectRowFieldIssues(child, appendPath(path, key), modelName, model, issues);
  }
}

function literalMutateModel(
  definition: AppDefinition,
  chain: unknown,
): { modelName: string; model: AppDefinition["models"][string] } | null {
  if (!Array.isArray(chain)) return null;
  const names = new Set<string>();
  for (const step of chain) {
    if (
      isPlainObject(step) &&
      step.action === "app.mutate" &&
      isPlainObject(step.params) &&
      typeof step.params.model === "string"
    ) {
      names.add(step.params.model);
    }
  }
  if (names.size !== 1) return null;
  const modelName = [...names][0]!;
  return Object.hasOwn(definition.models, modelName)
    ? { modelName, model: definition.models[modelName]! }
    : null;
}

function visitActionChain(
  chain: unknown,
  path: string,
  visit: (step: Record<string, unknown>, path: string) => void,
  allowSingle: boolean,
): void {
  const normalized = allowSingle && isPlainObject(chain) ? [chain] : chain;
  if (!Array.isArray(normalized)) return;
  for (const [index, step] of normalized.entries()) {
    if (!isPlainObject(step)) continue;
    const stepPath = appendPath(path, index);
    visit(step, stepPath);
    // `ui.toast` nests a whole chain (the Undo button) inside its params.
    const undo = toastUndoChain(step);
    if (undo !== undefined) visitActionChain(undo, `${stepPath}.params.undo.actions`, visit, false);
  }
}

/** The `undo.actions` chain of a `ui.toast` step, when it has one. */
function toastUndoChain(step: Record<string, unknown>): unknown {
  if (step.action !== "ui.toast" || !isPlainObject(step.params)) return undefined;
  const undo = step.params.undo;
  return isPlainObject(undo) && Object.hasOwn(undo, "actions") ? undo.actions : undefined;
}

function visitPageActionSteps(
  page: ElementTree,
  pagePath: string,
  visit: (step: Record<string, unknown>, path: string) => void,
): void {
  if (!isPlainObject(page.elements)) return;
  for (const [elementId, rawElement] of Object.entries(page.elements)) {
    if (!isPlainObject(rawElement)) continue;
    const elementPath = `${pagePath}.elements.${elementId}`;

    for (const key of ["on", "watch"] as const) {
      const actionMap = rawElement[key];
      if (!isPlainObject(actionMap)) continue;
      for (const [event, chain] of Object.entries(actionMap)) {
        visitActionChain(chain, `${elementPath}.${key}.${event}`, visit, true);
      }
    }

    if (!isPlainObject(rawElement.props)) continue;
    for (const { path, chain } of itemActionChains(
      rawElement.type,
      rawElement.props,
      `${elementPath}.props`,
    )) {
      visitActionChain(chain, path, visit, false);
    }
    for (const prop of PROP_ACTION_CHAINS[String(rawElement.type)] ?? []) {
      visitActionChain(rawElement.props[prop], `${elementPath}.props.${prop}`, visit, false);
    }
  }
}

export function crossPageDefinitionIssues(
  definition: AppDefinition,
  catalog: AppCatalog,
): AppValidationIssue[] {
  const issues: AppValidationIssue[] = [];

  if (!Object.hasOwn(definition.pages, definition.defaultPage)) {
    issues.push(issue("defaultPage", `default page "${definition.defaultPage}" not found`));
  }

  for (const [pageName, page] of Object.entries(definition.pages)) {
    const pagePath = appendPath("pages", pageName);
    const declaredParams = page.params ?? {};

    visitPageActionSteps(page, pagePath, (step, path) => {
      const result = actionParams(step, path, definition, catalog, true);
      issues.push(...result.issues);
    });

    if (!isPlainObject(page.elements)) continue;
    const splitDrawers: string[] = [];
    for (const [elementId, rawElement] of Object.entries(page.elements)) {
      if (!isPlainObject(rawElement)) continue;
      const elementPath = `${pagePath}.elements.${elementId}`;
      const panelType = typeof rawElement.type === "string" ? rawElement.type : "";
      if (ROUTE_PANEL_TYPES.has(panelType) && isPlainObject(rawElement.props)) {
        if (panelType === "Drawer" && rawElement.props.presentation === "split") {
          splitDrawers.push(elementPath);
        }
        const paramPath = `${elementPath}.props.param`;
        if (
          Object.hasOwn(rawElement.props, "param") &&
          typeof rawElement.props.param !== "string"
        ) {
          issues.push(
            issue(
              paramPath,
              `${panelType} param must be a literal route param name (not a binding)`,
            ),
          );
        } else if (
          typeof rawElement.props.param === "string" &&
          !Object.hasOwn(declaredParams, rawElement.props.param)
        ) {
          issues.push(
            issue(
              paramPath,
              `param "${rawElement.props.param}" is not declared on page "${pageName}"`,
            ),
          );
        }
      }
    }
    // One detail region per surface: a second split Drawer would fight the
    // first for the same pane.
    for (const path of splitDrawers.slice(1)) {
      issues.push(
        issue(
          `${path}.props.presentation`,
          `only one presentation: "split" Drawer per page (first: ${splitDrawers[0]})`,
        ),
      );
    }

    const refs: StateRef[] = [];
    collectStateRefs(page, pagePath, refs);
    for (const ref of refs) {
      const queryMatch = /^\/queries\/([^/]+)(?:\/.*)?$/.exec(ref.value);
      if (!queryMatch) continue;
      const queryName = queryMatch[1]!;
      const query = definition.queries?.[queryName];
      if (!query) continue;
      for (const value of Object.values(query.filter ?? {})) {
        if (!isParamBinding(value) || Object.hasOwn(declaredParams, value.$param)) continue;
        issues.push(
          issue(ref.path, `query "${queryName}" requires undeclared page param "${value.$param}"`),
        );
      }
    }
  }

  return dedupeIssues(issues);
}

export interface ElementReferenceTarget {
  id: string;
  name?: string;
  definition: AppDefinition;
  definitionError?: AppValidationIssue[];
}

export interface ElementReferenceContext {
  currentAppId?: string;
  resolveApp?: (
    appId: string,
  ) => ElementReferenceTarget | null | Promise<ElementReferenceTarget | null>;
  /** Internal compatibility-scan mode: validate everything except unresolved external targets. */
  skipExternalTargetResolution?: boolean;
}

interface ElementRefNode {
  path: string;
  node: Record<string, unknown>;
}

interface ElementTree {
  root: string;
  elements: Record<string, unknown>;
}

const MAX_ELEMENT_REF_DEPTH = 5;
const MAX_ELEMENT_REF_EXPANSION_WORK = 100;
const MAX_ELEMENT_REF_EXPANSION_ISSUES = 100;

function collectElementRefs(
  elements: Record<string, unknown>,
  elementsPath: string,
): ElementRefNode[] {
  const refs: ElementRefNode[] = [];
  for (const [elementId, rawElement] of Object.entries(elements)) {
    if (!isPlainObject(rawElement) || rawElement.type !== "ElementRef") continue;
    refs.push({ path: appendPath(elementsPath, elementId), node: rawElement });
  }
  return refs;
}

function reusableElementHasSlot(element: NonNullable<AppDefinition["elements"]>[string]): boolean {
  return Object.values(element.elements).some(
    (node) => isPlainObject(node) && node.type === "ElementSlot",
  );
}

function isElementPropBinding(value: unknown): boolean {
  return isStateBinding(value) || isRepeatBinding(value);
}

function elementPropAccepts(
  prop: NonNullable<NonNullable<AppDefinition["elements"]>[string]["props"]>[string],
  value: unknown,
): boolean {
  if (isElementPropBinding(value)) return true;
  if (prop.kind === "string") return typeof value === "string";
  if (prop.kind === "enum") {
    return typeof value === "string" && Boolean(prop.enum?.includes(value));
  }
  if (prop.kind === "number") return typeof value === "number" && Number.isFinite(value);
  if (prop.kind === "boolean") return typeof value === "boolean";
  return typeof value === "string" && isIso8601Date(value);
}

async function elementReferenceIssues(
  definition: AppDefinition,
  context: ElementReferenceContext,
): Promise<AppValidationIssue[]> {
  const issues: AppValidationIssue[] = [];
  const rootAppId = context.currentAppId ?? "$self";
  const cleanTargetDepths = new Map<string, number>();
  let expansionWork = 0;
  let expansionIssueCount = 0;
  let expansionStopped = false;

  const stopExpansion = (path: string): void => {
    if (expansionStopped) return;
    expansionStopped = true;
    issues.push(
      issue(path, "element reference expansion exceeded budget — simplify the reference graph"),
    );
  };

  const pushExpansionIssue = (found: AppValidationIssue): void => {
    if (expansionStopped) return;
    if (expansionIssueCount >= MAX_ELEMENT_REF_EXPANSION_ISSUES) {
      stopExpansion(found.path);
      return;
    }
    expansionIssueCount += 1;
    issues.push(found);
  };

  const consumeExpansionWork = (path: string): boolean => {
    if (expansionStopped) return false;
    if (expansionWork >= MAX_ELEMENT_REF_EXPANSION_WORK) {
      stopExpansion(path);
      return false;
    }
    expansionWork += 1;
    return true;
  };

  type ResolvedTargetApp = {
    appId: string;
    name?: string;
    definition: AppDefinition;
    unparseable?: boolean;
  };
  const resolvedApps = new Map<string, ResolvedTargetApp | null>();

  const resolveTarget = async (appId: string): Promise<ResolvedTargetApp | null> => {
    if (appId === rootAppId) return { appId, definition };
    if (resolvedApps.has(appId)) return resolvedApps.get(appId)!;
    const resolved = await context.resolveApp?.(appId);
    const target = resolved
      ? {
          appId,
          name: resolved.name,
          definition: resolved.definition,
          unparseable: resolved.definitionError !== undefined,
        }
      : null;
    resolvedApps.set(appId, target);
    return target;
  };

  const describeTargetApp = (target: ResolvedTargetApp): string =>
    target.appId === rootAppId && !target.name
      ? "this app"
      : `app "${target.name ?? target.appId}"`;

  const validateReference = async (
    ref: ElementRefNode,
    ownerDefinition: AppDefinition,
    ownerAppId: string,
    depth: number,
    stack: Set<string>,
  ): Promise<boolean> => {
    if (expansionStopped) return false;
    if (!isPlainObject(ref.node.props)) return false;
    let referenceClean = true;
    const elementName = ref.node.props.element;
    if (typeof elementName !== "string") {
      pushExpansionIssue(
        issue(
          appendPath(ref.path, "props.element"),
          "element and app must be literal strings — dynamic references are not supported",
        ),
      );
      return false;
    }
    const explicitAppId = ref.node.props.app;
    if (explicitAppId !== undefined && typeof explicitAppId !== "string") {
      pushExpansionIssue(
        issue(
          appendPath(ref.path, "props.app"),
          "element and app must be literal strings — dynamic references are not supported",
        ),
      );
      return false;
    }
    const targetAppId = explicitAppId ?? ownerAppId;
    if (depth > MAX_ELEMENT_REF_DEPTH) {
      pushExpansionIssue(
        issue(
          appendPath(ref.path, "props.element"),
          `element reference expansion exceeds the maximum depth of ${MAX_ELEMENT_REF_DEPTH}`,
        ),
      );
      return false;
    }

    const targetApp =
      targetAppId === ownerAppId
        ? { appId: ownerAppId, definition: ownerDefinition }
        : await resolveTarget(targetAppId);
    if (!targetApp) {
      if (context.skipExternalTargetResolution && targetAppId !== ownerAppId) return true;
      pushExpansionIssue(
        issue(appendPath(ref.path, "props.app"), `referenced app "${targetAppId}" not found`),
      );
      return false;
    }
    if (targetApp.unparseable) {
      pushExpansionIssue(
        issue(
          appendPath(ref.path, "props.app"),
          `referenced app "${targetApp.name ?? targetAppId}" has an invalid definition and cannot supply elements`,
        ),
      );
      return false;
    }

    const target = targetApp.definition.elements?.[elementName];
    if (!target) {
      const targetLocation = targetAppId === rootAppId ? "" : ` in ${describeTargetApp(targetApp)}`;
      pushExpansionIssue(
        issue(
          appendPath(ref.path, "props.element"),
          `element "${elementName}" not found${targetLocation}`,
        ),
      );
      return false;
    }
    if (targetAppId !== ownerAppId && target.export !== true) {
      referenceClean = false;
      pushExpansionIssue(
        issue(
          appendPath(ref.path, "props.element"),
          `element "${elementName}" in ${describeTargetApp(targetApp)} is private; set export: true before referencing it from another app`,
        ),
      );
    }

    const suppliedProps = isPlainObject(ref.node.props.props) ? ref.node.props.props : {};
    const declaredProps = target.props ?? {};
    for (const propName of Object.keys(suppliedProps)) {
      const declared = declaredProps[propName];
      if (!declared) {
        referenceClean = false;
        pushExpansionIssue(
          issue(
            `${ref.path}.props.props.${propName}`,
            `prop "${propName}" is not declared by element "${elementName}"`,
          ),
        );
      } else if (!elementPropAccepts(declared, suppliedProps[propName])) {
        referenceClean = false;
        pushExpansionIssue(
          issue(
            `${ref.path}.props.props.${propName}`,
            `prop "${propName}" must be a ${declared.kind} value or a binding`,
          ),
        );
      }
    }
    for (const [propName, declared] of Object.entries(declaredProps)) {
      if (
        declared.required === true &&
        declared.default === undefined &&
        !Object.hasOwn(suppliedProps, propName)
      ) {
        referenceClean = false;
        pushExpansionIssue(
          issue(
            `${ref.path}.props.props.${propName}`,
            `required prop "${propName}" is missing for element "${elementName}"`,
          ),
        );
      }
    }

    if (
      Array.isArray(ref.node.children) &&
      ref.node.children.length > 0 &&
      !reusableElementHasSlot(target)
    ) {
      referenceClean = false;
      pushExpansionIssue(
        issue(
          appendPath(ref.path, "children"),
          `element "${elementName}" has no ElementSlot and cannot accept children`,
        ),
      );
    }

    const targetKey = `${targetAppId}\0${elementName}`;
    if (stack.has(targetKey)) {
      const targetLocation = targetAppId === rootAppId ? "" : ` in ${describeTargetApp(targetApp)}`;
      pushExpansionIssue(
        issue(
          appendPath(ref.path, "props.element"),
          `recursive element reference cycle reaches "${elementName}"${targetLocation}`,
        ),
      );
      return false;
    }
    const cleanAtDepth = cleanTargetDepths.get(targetKey);
    if (cleanAtDepth !== undefined && depth <= cleanAtDepth) return referenceClean;
    if (!consumeExpansionWork(appendPath(ref.path, "props.element"))) return false;

    const nextStack = new Set(stack).add(targetKey);
    let targetClean = true;
    for (const nested of collectElementRefs(
      target.elements,
      `${ref.path}.target.${elementName}.elements`,
    )) {
      if (
        !(await validateReference(nested, targetApp.definition, targetAppId, depth + 1, nextStack))
      ) {
        targetClean = false;
      }
      if (expansionStopped) break;
    }
    if (targetClean && !expansionStopped) {
      cleanTargetDepths.set(targetKey, Math.max(cleanAtDepth ?? 0, depth));
    }
    return referenceClean && targetClean;
  };

  for (const [pageName, page] of Object.entries(definition.pages)) {
    if (expansionStopped) break;
    for (const ref of collectElementRefs(page.elements, `pages.${pageName}.elements`)) {
      await validateReference(ref, definition, rootAppId, 1, new Set());
      if (expansionStopped) break;
    }
  }
  for (const [elementName, element] of Object.entries(definition.elements ?? {})) {
    if (expansionStopped) break;
    const stack = new Set([`${rootAppId}\0${elementName}`]);
    for (const ref of collectElementRefs(element.elements, `elements.${elementName}.elements`)) {
      await validateReference(ref, definition, rootAppId, 1, stack);
      if (expansionStopped) break;
    }
  }
  return issues;
}

export async function elementDefinitionIssues(
  definition: AppDefinition,
  catalog: AppCatalog,
  context: ElementReferenceContext = {},
): Promise<AppValidationIssue[]> {
  const issues: AppValidationIssue[] = [];
  for (const [elementName, element] of Object.entries(definition.elements ?? {})) {
    const elementPath = `elements.${elementName}`;
    issues.push(
      ...validatePage(definition, catalog, {
        tree: element,
        path: elementPath,
        elementMode: element.mode,
        elementProps: element.props,
      }),
    );

    const slots = Object.entries(element.elements).filter(
      ([, node]) => isPlainObject(node) && node.type === "ElementSlot",
    );
    if (element.mode === "pure" && slots.length > 1) {
      for (const [slotId] of slots.slice(1)) {
        issues.push(
          issue(
            `${elementPath}.elements.${slotId}`,
            "pure elements may contain at most one ElementSlot",
          ),
        );
      }
    }

    visitPageActionSteps(element, elementPath, (step, path) => {
      const navigation = actionParams(step, path, definition, catalog, true);
      issues.push(...navigation.issues);
      if (element.mode === "pure") {
        issues.push(
          issue(
            appendPath(path, "action"),
            "pure elements cannot invoke actions — use a bound element",
          ),
        );
      } else if (element.export === true && step.action === "app.navigate") {
        issues.push(
          issue(
            appendPath(path, "action"),
            "exported bound elements cannot use app.navigate; keep navigation in the consuming app or make the element private",
          ),
        );
      }
    });
  }
  for (const referenceIssue of await elementReferenceIssues(definition, context)) {
    issues.push(referenceIssue);
  }
  return dedupeIssues(issues);
}

interface ElementTreeValidationTarget {
  tree: ElementTree;
  path: string;
  elementMode: "pure" | "bound";
  elementProps?: Record<string, unknown>;
}

const CHART_MAX_SERIES = 8;

/** Chart bounds the generic JSON-schema walker does not evaluate (minItems, pattern, minimum). */
function chartPropIssues(
  props: Record<string, unknown>,
  elementPath: string,
): AppValidationIssue[] {
  const issues: AppValidationIssue[] = [];
  const propsPath = `${elementPath}.props`;
  if (Array.isArray(props.series)) {
    if (props.series.length === 0 || props.series.length > CHART_MAX_SERIES) {
      issues.push(issue(`${propsPath}.series`, `must list 1-${CHART_MAX_SERIES} series`));
    }
    const seen = new Set<string>();
    for (const [index, entry] of props.series.entries()) {
      if (!isPlainObject(entry) || typeof entry.key !== "string") continue;
      if (seen.has(entry.key)) {
        issues.push(issue(`${propsPath}.series.${index}.key`, `duplicate series "${entry.key}"`));
      }
      seen.add(entry.key);
    }
  }
  if (
    (props.kind === "pie" || props.kind === "donut") &&
    Array.isArray(props.series) &&
    props.series.length !== 1
  ) {
    issues.push(issue(`${propsPath}.series`, `kind "${props.kind}" takes exactly one series`));
  }
  if (
    typeof props.height === "number" &&
    (!Number.isInteger(props.height) || props.height < 120 || props.height > 640)
  ) {
    issues.push(issue(`${propsPath}.height`, "must be an integer from 120 to 640"));
  }
  return issues;
}

const CURRENCY_CODE = /^[A-Z]{3}$/;

/**
 * Accordion children are positional (`children[i]` is the body of
 * `items[i]`), so the counts must match; item keys are unique, and
 * `defaultOpen` names only declared keys.
 */
function accordionIssues(
  element: Record<string, unknown>,
  elementPath: string,
): AppValidationIssue[] {
  const issues: AppValidationIssue[] = [];
  const props = element.props as Record<string, unknown>;
  if (!Array.isArray(props.items)) return issues;
  const keys = props.items.map((item) => (isPlainObject(item) ? item.key : undefined));
  const childCount = Array.isArray(element.children) ? element.children.length : 0;
  if (childCount !== keys.length) {
    issues.push(
      issue(
        `${elementPath}.children`,
        `Accordion children are positional: ${keys.length} items need ${keys.length} children (got ${childCount})`,
      ),
    );
  }
  const seen = new Set<unknown>();
  for (const [index, key] of keys.entries()) {
    if (typeof key === "string" && seen.has(key)) {
      issues.push(issue(`${elementPath}.props.items.${index}.key`, `duplicate item key "${key}"`));
    }
    seen.add(key);
  }
  if (Array.isArray(props.defaultOpen)) {
    for (const [index, key] of props.defaultOpen.entries()) {
      if (typeof key === "string" && !seen.has(key)) {
        issues.push(
          issue(`${elementPath}.props.defaultOpen.${index}`, `unknown item key "${key}"`),
        );
      }
    }
  }
  return issues;
}

/**
 * `currency` must be an ISO 4217 code: on Chart and Metric props, on Table
 * columns (and their popover fields) and on DetailList fields. The catalog
 * carries it as a JSON-schema `pattern`, which the generic walker skips.
 */
function currencyIssues(
  type: unknown,
  props: Record<string, unknown>,
  elementPath: string,
): AppValidationIssue[] {
  const issues: AppValidationIssue[] = [];
  const check = (value: unknown, path: string) => {
    if (typeof value === "string" && !CURRENCY_CODE.test(value)) {
      issues.push(issue(path, `must be an ISO 4217 code like USD (got "${value}")`));
    }
  };
  const propsPath = `${elementPath}.props`;
  if (type === "Chart" || type === "Metric") check(props.currency, `${propsPath}.currency`);
  const listProp = type === "Table" ? "columns" : type === "DetailList" ? "fields" : null;
  if (!listProp || !Array.isArray(props[listProp])) return issues;
  for (const [index, entry] of (props[listProp] as unknown[]).entries()) {
    if (!isPlainObject(entry)) continue;
    const entryPath = `${propsPath}.${listProp}.${index}`;
    check(entry.currency, `${entryPath}.currency`);
    const popover = entry.popover;
    if (isPlainObject(popover) && Array.isArray(popover.fields)) {
      for (const [fieldIndex, field] of popover.fields.entries()) {
        if (isPlainObject(field)) {
          check(field.currency, `${entryPath}.popover.fields.${fieldIndex}.currency`);
        }
      }
    }
  }
  return issues;
}

/** The `$row` fields `Files.onSelect` publishes. */
const FILE_ROW_FIELDS = new Set(["path", "name", "type", "size", "modifiedAt"]);

function collectFileRowIssues(value: unknown, path: string, issues: AppValidationIssue[]): void {
  if (isPlainObject(value) && typeof value.$row === "string") {
    if (!FILE_ROW_FIELDS.has(value.$row)) {
      issues.push(
        issue(
          appendPath(path, "$row"),
          `unknown Files row field "${value.$row}" (one of ${[...FILE_ROW_FIELDS].join(", ")})`,
        ),
      );
    }
    return;
  }
  if (Array.isArray(value) || isPlainObject(value)) {
    for (const [key, child] of Object.entries(value)) {
      collectFileRowIssues(child, appendPath(path, key), issues);
    }
  }
}

/**
 * `File` / `Files`: a literal `path` must be absolute without `..` segments.
 * Hygiene only: agent-fs drive membership is the access boundary.
 */
function agentFsPropIssues(
  type: "File" | "Files",
  props: Record<string, unknown>,
  elementPath: string,
): AppValidationIssue[] {
  const issues: AppValidationIssue[] = [];
  const propsPath = `${elementPath}.props`;
  if (typeof props.path === "string" && !isAgentFsPath(props.path)) {
    issues.push(issue(`${propsPath}.path`, 'must be an absolute agent-fs path without ".."'));
  }
  if (type === "Files") collectFileRowIssues(props.onSelect, `${propsPath}.onSelect`, issues);
  return issues;
}

/**
 * The `appContext` allowlists on a PageFrame: `actions` must be declared script
 * actions (a task action would create tasks from page code), `on.message` needs
 * an `id` to root `/ui/<id>/message`. `expose` paths are checked as state reads
 * by the caller as state reads. Both lists must be literal string arrays: an
 * expression resolves at runtime past every check here. A pure element's frame
 * gets no `actions`, the same rule as its `on` steps.
 */
function pageFrameBridgeIssues(
  definition: AppDefinition,
  element: Record<string, unknown>,
  elementPath: string,
  elementMode?: "pure" | "bound",
): AppValidationIssue[] {
  const issues: AppValidationIssue[] = [];
  const props = isPlainObject(element.props) ? element.props : {};
  for (const key of ["actions", "expose"] as const) {
    const list = props[key];
    if (!isPlainObject(list)) continue;
    issues.push(
      issue(`${elementPath}.props.${key}`, "must be a literal array of strings, not an expression"),
    );
  }
  if (Array.isArray(props.expose)) {
    for (const [index, path] of props.expose.entries()) {
      if (typeof path !== "string") {
        issues.push(issue(`${elementPath}.props.expose.${index}`, "must be a literal state path"));
      }
    }
  }
  if (elementMode === "pure" && Array.isArray(props.actions) && props.actions.length > 0) {
    issues.push(
      issue(
        `${elementPath}.props.actions`,
        "pure elements cannot invoke actions — use a bound element",
      ),
    );
  } else if (Array.isArray(props.actions)) {
    for (const [index, name] of props.actions.entries()) {
      const action =
        typeof name === "string" && definition.actions && Object.hasOwn(definition.actions, name)
          ? definition.actions[name]
          : undefined;
      if (!action) {
        issues.push(
          issue(`${elementPath}.props.actions.${index}`, `unknown app action "${String(name)}"`),
        );
      } else if (action.kind !== "script") {
        issues.push(
          issue(
            `${elementPath}.props.actions.${index}`,
            `only script actions can be called from a page (${String(name)} is ${action.kind})`,
          ),
        );
      }
    }
  }
  if (
    isPlainObject(element.on) &&
    Object.hasOwn(element.on, "message") &&
    typeof props.id !== "string"
  ) {
    issues.push(
      issue(
        `${elementPath}.props.id`,
        "is required with on.message: the message is stored at /ui/<id>/message",
      ),
    );
  }
  return issues;
}

/** `PageFrame.pageId` literal: a page id as the `/pages/:id` route takes it (no slugs). */
const PAGE_FRAME_ID = /^[a-f0-9]{32}$/i;
/** `PageFrame.html`: every read of the app carries it. */
const PAGE_FRAME_HTML_MAX_BYTES = 512 * 1024;

/**
 * What a PageFrame shows: a page id or its own `html`, never both. `html` must
 * be a literal: a binding would run row or route data as page code, with the
 * viewer's actions. `files` is a literal list too, but an entry may be bound:
 * the viewer's own agent-fs access decides what a path gives, and the viewer
 * allows each path once per app (`file-consent.tsx` in the dashboard).
 */
function pageFrameSourceIssues(
  props: Record<string, unknown>,
  elementPath: string,
): AppValidationIssue[] {
  const issues: AppValidationIssue[] = [];
  const propsPath = `${elementPath}.props`;
  const { pageId, html, files } = props;
  if (typeof pageId === "string" && pageId !== "" && !PAGE_FRAME_ID.test(pageId)) {
    issues.push(issue(`${propsPath}.pageId`, "must be a page id (32 hex characters)"));
  }
  if ((pageId === undefined) === (html === undefined)) {
    issues.push(issue(propsPath, "set exactly one of pageId and html"));
  }
  if (html !== undefined) {
    if (typeof html !== "string" || html.trim() === "") {
      issues.push(issue(`${propsPath}.html`, "must be a literal, non-empty HTML string"));
    } else if (Buffer.byteLength(html) > PAGE_FRAME_HTML_MAX_BYTES) {
      issues.push(issue(`${propsPath}.html`, "must be at most 512 KiB"));
    }
  }
  if (isPlainObject(files)) {
    issues.push(issue(`${propsPath}.files`, "must be a literal array; an entry may be bound"));
  } else if (Array.isArray(files)) {
    for (const [index, path] of files.entries()) {
      if (typeof path === "string" && !isAgentFsPath(path)) {
        issues.push(
          issue(`${propsPath}.files.${index}`, 'must be an absolute agent-fs path without ".."'),
        );
      }
    }
  }
  return issues;
}

function isAgentFsPath(value: string): boolean {
  return value.startsWith("/") && !value.split("/").includes("..");
}

/**
 * Form `kind: "file"` fields: `dir` is required unless `source: "pick"`, and
 * a literal `dir` follows the `File` / `Files` path rules.
 */
function formFileFieldIssues(
  props: Record<string, unknown>,
  elementPath: string,
): AppValidationIssue[] {
  const issues: AppValidationIssue[] = [];
  if (!Array.isArray(props.fields)) return issues;
  for (const [index, field] of props.fields.entries()) {
    if (!isPlainObject(field) || field.kind !== "file") continue;
    const fieldPath = `${elementPath}.props.fields.${index}`;
    if (field.dir === undefined && field.source !== "pick") {
      issues.push(issue(`${fieldPath}.dir`, 'is required for kind "file" unless source is "pick"'));
    } else if (typeof field.dir === "string" && !isAgentFsPath(field.dir)) {
      issues.push(issue(`${fieldPath}.dir`, 'must be an absolute agent-fs path without ".."'));
    }
  }
  return issues;
}

/** `DateRange`: a plain-token id (it roots `/ui/<id>/from|to`) and a listed `defaultPreset`. */
function dateRangePropIssues(
  props: Record<string, unknown>,
  elementPath: string,
): AppValidationIssue[] {
  const issues: AppValidationIssue[] = [];
  const propsPath = `${elementPath}.props`;
  if (
    typeof props.id === "string" &&
    (!SCHEMA_FORM_ID.test(props.id) || RESERVED_UI_IDS.has(props.id))
  ) {
    issues.push(
      issue(
        `${propsPath}.id`,
        "DateRange id must match ^[A-Za-z0-9_-]+$ and not be __proto__, constructor, or prototype",
      ),
    );
  }
  if (
    Array.isArray(props.presets) &&
    typeof props.defaultPreset === "string" &&
    !props.presets.includes(props.defaultPreset)
  ) {
    issues.push(issue(`${propsPath}.defaultPreset`, "must be one of the listed presets"));
  }
  return issues;
}

/**
 * Sidebar-layout page metadata: `icon` from the catalog icon set, and
 * `headerActions` / `sidebarFooter` / `nav` only where the sidebar layout renders them.
 */
export function shellDefinitionIssues(
  definition: AppDefinition,
  catalog: AppCatalog,
): AppValidationIssue[] {
  const issues: AppValidationIssue[] = [];
  const iconNames = catalog.components.Icon?.props.properties?.name?.enum ?? [];
  const sidebar = definition.layout === "sidebar";
  for (const [pageName, page] of Object.entries(definition.pages)) {
    const pagePath = appendPath("pages", pageName);
    if (page.icon !== undefined && !iconNames.includes(page.icon)) {
      issues.push(issue(appendPath(pagePath, "icon"), `unknown icon "${page.icon}"`));
    }
    if (!sidebar) {
      for (const key of ["headerActions", "sidebarFooter", "nav"] as const) {
        if (page[key] !== undefined) {
          issues.push(
            issue(
              appendPath(pagePath, key),
              'only rendered with layout: "sidebar"; set it or drop this',
            ),
          );
        }
      }
    }
  }
  return issues;
}

export function validatePage(
  definition: AppDefinition,
  catalog: AppCatalog,
  target: string | ElementTreeValidationTarget,
): AppValidationIssue[] {
  const issues: AppValidationIssue[] = [];
  const stateRefs: StateRef[] = [];
  const formIds = new Set<string>();
  const uiIds = new Set<string>();
  const pageName = typeof target === "string" ? target : undefined;
  const options = typeof target === "string" ? undefined : target;
  const page = options?.tree ?? definition.pages[pageName!]!;
  const pagePath = options?.path ?? appendPath("pages", pageName!);
  const pageParams = pageName ? (definition.pages[pageName]?.params ?? {}) : {};
  const pageState = pageName ? (definition.pages[pageName]?.state ?? {}) : {};
  const inputIds = new Set<string>();
  /** Input elements whose `value` is a `$bindItem`: they need a repeat over `/local` state. */
  const bindItemPaths: { elementId: string; path: string }[] = [];
  const elementsPath = appendPath(pagePath, "elements");
  const root = page.root;
  const elements = page.elements;

  if (typeof root !== "string")
    issues.push(issue(appendPath(pagePath, "root"), "must be a string"));
  if (!isPlainObject(elements)) {
    issues.push(issue(elementsPath, "must be a non-empty object"));
    return issues;
  }
  const elementEntries = Object.entries(elements);
  if (elementEntries.length === 0) {
    issues.push(issue(elementsPath, "must be a non-empty object"));
    return issues;
  }
  if (typeof root === "string" && !Object.hasOwn(elements, root)) {
    issues.push(issue(appendPath(pagePath, "root"), `root element "${root}" not found`));
  }

  for (const [elementId, rawElement] of elementEntries) {
    const elementPath = appendPath(elementsPath, elementId);
    if (!isPlainObject(rawElement)) {
      issues.push(issue(elementPath, "must be an element object"));
      continue;
    }
    for (const key of Object.keys(rawElement)) {
      if (!ELEMENT_KEYS.has(key))
        issues.push(issue(appendPath(elementPath, key), "unknown element key"));
    }

    const type = rawElement.type;
    const component = typeof type === "string" ? catalog.components[type] : undefined;
    if (typeof type !== "string") {
      issues.push(issue(appendPath(elementPath, "type"), "must be a string"));
    } else if (!catalog.componentTypes.includes(type) || !component) {
      issues.push(issue(appendPath(elementPath, "type"), `unknown component type "${type}"`));
    }

    if (type === "ElementSlot") {
      if (options?.elementMode !== "pure") {
        issues.push(
          issue(
            appendPath(elementPath, "type"),
            "ElementSlot is only allowed inside a pure reusable element",
          ),
        );
      }
      if (
        Object.hasOwn(rawElement, "children") &&
        (!Array.isArray(rawElement.children) || rawElement.children.length > 0)
      ) {
        issues.push(issue(appendPath(elementPath, "children"), "ElementSlot must be a leaf"));
      }
    }

    if (component) {
      const propsPath = appendPath(elementPath, "props");
      const itemChainPaths = new Set(
        isPlainObject(rawElement.props)
          ? itemActionChains(type, rawElement.props, propsPath).map(({ path }) => path)
          : [],
      );
      const inputValue =
        type === "Input" && isPlainObject(rawElement.props) ? rawElement.props.value : undefined;
      const boundInputValue = isBindStateBinding(inputValue) || isBindItemBinding(inputValue);
      const actionChainPath = (path: string): boolean =>
        (PROP_ACTION_CHAINS[String(type)] ?? []).some((prop) => path === `${propsPath}.${prop}`) ||
        itemChainPaths.has(path) ||
        (boundInputValue && path === `${propsPath}.value`);
      if (isBindStateBinding(inputValue)) {
        stateRefs.push({ path: `${propsPath}.value`, value: inputValue.$bindState, write: true });
      } else if (isBindItemBinding(inputValue)) {
        bindItemPaths.push({ elementId, path: `${propsPath}.value` });
      }
      if (
        type === "Input" &&
        isPlainObject(rawElement.props) &&
        typeof rawElement.props.id === "string"
      ) {
        inputIds.add(rawElement.props.id);
      }
      const propsResult = validateSchema(
        Object.hasOwn(rawElement, "props") ? rawElement.props : {},
        component.props,
        propsPath,
        false,
        actionChainPath,
      );
      issues.push(...propsResult.issues);
      stateRefs.push(...propsResult.stateRefs);
      if (
        type === "Form" &&
        isPlainObject(rawElement.props) &&
        typeof rawElement.props.id === "string"
      ) {
        formIds.add(rawElement.props.id);
      }
      if (
        typeof type === "string" &&
        PLAIN_TOKEN_ID_COMPONENTS.has(type) &&
        isPlainObject(rawElement.props) &&
        typeof rawElement.props.id === "string" &&
        (!SCHEMA_FORM_ID.test(rawElement.props.id) || RESERVED_UI_IDS.has(rawElement.props.id))
      ) {
        issues.push(
          issue(
            `${propsPath}.id`,
            `${type} id must match ^[A-Za-z0-9_-]+$ and not be __proto__, constructor, or prototype`,
          ),
        );
      }
      if (type === "SessionThread" && isPlainObject(rawElement.props)) {
        issues.push(...sessionThreadIssues(rawElement.props, propsPath));
      }
      if (
        typeof type === "string" &&
        UI_STATE_COMPONENTS.has(type) &&
        isPlainObject(rawElement.props) &&
        typeof rawElement.props.id === "string"
      ) {
        uiIds.add(rawElement.props.id);
      }
    } else if (!Object.hasOwn(rawElement, "props")) {
      issues.push(issue(appendPath(elementPath, "props"), "is required"));
    }

    if (isPlainObject(rawElement.props)) {
      // `busyWith` names a custom action whose `/actions/<name>/status` slot
      // drives the busy affordance — a typo'd name silently watches a slot
      // nothing writes (button never disables, duplicate invocations), so
      // cross-check it like `app.action` names.
      if (
        typeof rawElement.props.busyWith === "string" &&
        !Object.hasOwn(definition.actions ?? {}, rawElement.props.busyWith)
      ) {
        issues.push(
          issue(
            `${elementPath}.props.busyWith`,
            `unknown app action "${rawElement.props.busyWith}"`,
          ),
        );
      }
      collectLinkFieldIssues(definition, type, rawElement.props, elementPath, issues);
      if (type === "Chart") issues.push(...chartPropIssues(rawElement.props, elementPath));
      issues.push(...currencyIssues(type, rawElement.props, elementPath));
      if (type === "Accordion") issues.push(...accordionIssues(rawElement, elementPath));
      if (type === "File" || type === "Files") {
        issues.push(...agentFsPropIssues(type, rawElement.props, elementPath));
      }
      if (type === "PageFrame") {
        issues.push(...pageFrameSourceIssues(rawElement.props, elementPath));
        issues.push(
          ...pageFrameBridgeIssues(definition, rawElement, elementPath, options?.elementMode),
        );
        const expose = isPlainObject(rawElement.props) ? rawElement.props.expose : undefined;
        if (Array.isArray(expose)) {
          for (const [index, statePath] of expose.entries()) {
            if (typeof statePath === "string") {
              stateRefs.push({ path: `${elementPath}.props.expose.${index}`, value: statePath });
            }
          }
        }
      }
      if (type === "Form") issues.push(...formFileFieldIssues(rawElement.props, elementPath));
      if (type === "DateRange") issues.push(...dateRangePropIssues(rawElement.props, elementPath));
      if (type === "Table") {
        // Row selection lives at `/ui/<id>/selected`, so it needs an id to root it.
        const tableProps = rawElement.props;
        const selectionProps = ["selectable", "bulkActions"].filter((prop) => {
          const value = tableProps[prop];
          return value === true || (Array.isArray(value) && value.length > 0);
        });
        if (
          selectionProps.length > 0 &&
          (typeof tableProps.id !== "string" || tableProps.id === "")
        ) {
          issues.push(
            issue(
              `${elementPath}.props.id`,
              `is required with ${selectionProps.join(" / ")}: the selection is stored at /ui/<id>/selected`,
            ),
          );
        }
        // Column filters live at `/ui/<id>/filters`: same id requirement.
        const filterProps: string[] = [];
        if (tableProps.filterable === true) filterProps.push("filterable");
        if (
          Array.isArray(tableProps.columns) &&
          tableProps.columns.some(
            (column) =>
              isPlainObject(column) && (column.filter === "values" || column.filter === "text"),
          )
        ) {
          filterProps.push("columns[].filter");
        }
        if (filterProps.length > 0 && (typeof tableProps.id !== "string" || tableProps.id === "")) {
          issues.push(
            issue(
              `${elementPath}.props.id`,
              `is required with ${filterProps.join(" / ")}: the filters are stored at /ui/<id>/filters`,
            ),
          );
        }
        // `clearState` entries are state paths "Clear filters" resets: only UI
        // control slots, and the control must exist on the page.
        if (Array.isArray(tableProps.clearState)) {
          for (const [index, entry] of tableProps.clearState.entries()) {
            if (typeof entry !== "string") continue;
            const entryPath = `${elementPath}.props.clearState.${index}`;
            if (!/^\/ui\/[^/]+\/.+/.test(entry)) {
              issues.push(issue(entryPath, `must be a /ui/<id>/... state path (got "${entry}")`));
            } else {
              stateRefs.push({ path: entryPath, value: entry });
            }
          }
        }
        const queryModel = queryModelFromDataBinding(definition, rawElement.props.data);
        if (queryModel) {
          if (Array.isArray(rawElement.props.columns)) {
            for (const [index, field] of rawElement.props.columns.entries()) {
              if (!isPlainObject(field) || typeof field.key !== "string") continue;
              const found = fieldBindingIssue(
                queryModel.modelName,
                queryModel.model,
                field.key,
                `${elementPath}.props.columns.${index}.key`,
              );
              if (found) issues.push(found);
            }
          }
          if (
            isPlainObject(rawElement.props.filters) &&
            !isStateBinding(rawElement.props.filters)
          ) {
            for (const columnName of Object.keys(rawElement.props.filters)) {
              const found = fieldBindingIssue(
                queryModel.modelName,
                queryModel.model,
                columnName,
                `${elementPath}.props.filters.${columnName}`,
              );
              if (found) issues.push(found);
            }
          }
          collectRowFieldIssues(
            rawElement.props.rowActions,
            `${elementPath}.props.rowActions`,
            queryModel.modelName,
            queryModel.model,
            issues,
          );
          for (const prop of ["onRowClick", "columns"] as const) {
            collectRowFieldIssues(
              rawElement.props[prop],
              `${elementPath}.props.${prop}`,
              queryModel.modelName,
              queryModel.model,
              issues,
            );
          }
        }
      } else if (type === "DetailList") {
        const queryModel = queryModelFromDataBinding(definition, rawElement.props.data);
        if (queryModel && Array.isArray(rawElement.props.fields)) {
          for (const [index, field] of rawElement.props.fields.entries()) {
            if (!isPlainObject(field) || typeof field.key !== "string") continue;
            const found = fieldBindingIssue(
              queryModel.modelName,
              queryModel.model,
              field.key,
              `${elementPath}.props.fields.${index}.key`,
            );
            if (found) issues.push(found);
          }
        }
      } else if (typeof type === "string" && Object.hasOwn(DATA_FIELD_PROPS, type)) {
        // Kanban / Calendar / ContributionGraph name row fields of the bound
        // query's model (`columnField`, `startField`, ...) — a typo'd name
        // would silently render an empty board/grid, so cross-check it.
        const queryModel = queryModelFromDataBinding(definition, rawElement.props.data);
        if (queryModel) {
          const props = rawElement.props;
          const fieldNames: [string, unknown][] = (DATA_FIELD_PROPS[type] ?? []).map((prop) => [
            `${elementPath}.props.${prop}`,
            props[prop],
          ]);
          if (type === "Kanban" && Array.isArray(props.cardFields)) {
            for (const [index, field] of props.cardFields.entries()) {
              if (isPlainObject(field)) {
                fieldNames.push([`${elementPath}.props.cardFields.${index}.key`, field.key]);
              }
            }
          }
          if (type === "Chart" && Array.isArray(props.series)) {
            for (const [index, entry] of props.series.entries()) {
              if (isPlainObject(entry)) {
                fieldNames.push([`${elementPath}.props.series.${index}.key`, entry.key]);
              }
            }
          }
          for (const [fieldPath, fieldName] of fieldNames) {
            if (typeof fieldName !== "string") continue;
            const found = fieldBindingIssue(
              queryModel.modelName,
              queryModel.model,
              fieldName,
              fieldPath,
            );
            if (found) issues.push(found);
          }
          for (const prop of PROP_ACTION_CHAINS[type] ?? []) {
            collectRowFieldIssues(
              props[prop],
              `${elementPath}.props.${prop}`,
              queryModel.modelName,
              queryModel.model,
              issues,
            );
          }
        }
      } else if (type === "Form") {
        // `$`-prefixed names are reserved runtime slots under `/forms/<id>/`
        // (`$error` carries the inline mutate failure) — a field stored there
        // would render as the failure state and be cleared on submit. The
        // catalog schema also carries this as a JSON-schema `pattern`, which
        // this validator does not evaluate — hence the explicit check.
        if (Array.isArray(rawElement.props.fields)) {
          for (const [index, field] of rawElement.props.fields.entries()) {
            if (!isPlainObject(field) || typeof field.name !== "string") continue;
            if (field.name.startsWith("$")) {
              issues.push(
                issue(
                  `${elementPath}.props.fields.${index}.name`,
                  "field names must not start with '$' (reserved form slots)",
                ),
              );
            }
          }
        }
        const mutateModel = literalMutateModel(definition, rawElement.props.onSubmit);
        if (mutateModel && Array.isArray(rawElement.props.fields)) {
          for (const [index, field] of rawElement.props.fields.entries()) {
            if (!isPlainObject(field) || typeof field.name !== "string") continue;
            const found = fieldBindingIssue(
              mutateModel.modelName,
              mutateModel.model,
              field.name,
              `${elementPath}.props.fields.${index}.name`,
              false,
            );
            if (found) issues.push(found);
          }
        }
      }
    }

    if (Object.hasOwn(rawElement, "children") && type !== "ElementSlot") {
      if (!Array.isArray(rawElement.children)) {
        issues.push(issue(appendPath(elementPath, "children"), "must be an array of element ids"));
      } else {
        for (const [index, child] of rawElement.children.entries()) {
          if (typeof child !== "string") {
            issues.push(
              issue(appendPath(appendPath(elementPath, "children"), index), "must be a string"),
            );
          }
        }
      }
      if (component && !component.slots) {
        issues.push(
          issue(
            appendPath(elementPath, "children"),
            `component "${type}" does not accept children`,
          ),
        );
      }
    }

    if (Object.hasOwn(rawElement, "on")) {
      const onResult = validateActionMap(
        rawElement.on,
        appendPath(elementPath, "on"),
        definition,
        catalog,
        true,
      );
      issues.push(...onResult.issues);
      stateRefs.push(...onResult.stateRefs);
    }
    if (type === "Approval") issues.push(...approvalIssues(rawElement, elementPath));
    if (Object.hasOwn(rawElement, "watch")) {
      const watchResult = validateActionMap(
        rawElement.watch,
        appendPath(elementPath, "watch"),
        definition,
        catalog,
        true,
      );
      issues.push(...watchResult.issues);
      stateRefs.push(...watchResult.stateRefs);
    }
    for (const key of ["visible", "repeat"] as const) {
      if (!Object.hasOwn(rawElement, key)) continue;
      const bindingPath = appendPath(elementPath, key);
      const bindingResult = validateSchema(rawElement[key], {}, bindingPath, false);
      issues.push(...bindingResult.issues);
      stateRefs.push(...bindingResult.stateRefs);
      if (key === "visible") {
        collectStateRefs(rawElement[key], bindingPath, stateRefs);
        issues.push(...visibleConditionIssues(rawElement[key], bindingPath));
      }
    }

    if (isPlainObject(rawElement.props)) {
      for (const { path, chain } of itemActionChains(
        type,
        rawElement.props,
        `${elementPath}.props`,
      )) {
        const chainResult = validateActionChain(chain, path, definition, catalog);
        issues.push(...chainResult.issues);
        stateRefs.push(...chainResult.stateRefs);
      }
      for (const prop of PROP_ACTION_CHAINS[String(type)] ?? []) {
        if (!Object.hasOwn(rawElement.props, prop)) continue;
        const chainResult = validateActionChain(
          rawElement.props[prop],
          `${elementPath}.props.${prop}`,
          definition,
          catalog,
        );
        issues.push(...chainResult.issues);
        stateRefs.push(...chainResult.stateRefs);
      }
    }
  }

  const parentByChild = new Map<string, string>();
  for (const [elementId, rawElement] of elementEntries) {
    if (!isPlainObject(rawElement) || !Array.isArray(rawElement.children)) continue;
    for (const [index, child] of rawElement.children.entries()) {
      if (typeof child !== "string") continue;
      const childPath = `${elementsPath}.${elementId}.children.${index}`;
      if (!Object.hasOwn(elements, child)) {
        issues.push(issue(childPath, `child element "${child}" not found`));
        continue;
      }
      const previousParent = parentByChild.get(child);
      if (previousParent && previousParent !== elementId) {
        issues.push(
          issue(childPath, `element "${child}" is already a child of "${previousParent}"`),
        );
      } else {
        parentByChild.set(child, elementId);
      }
    }
  }

  if (options?.elementMode) {
    for (const [elementId, rawElement] of elementEntries) {
      if (!isPlainObject(rawElement)) continue;
      const repeatBindingPaths: string[] = [];
      collectRepeatBindingPaths(rawElement, `${elementsPath}.${elementId}`, repeatBindingPaths);
      if (repeatBindingPaths.length === 0) continue;

      let repeatedScope = Object.hasOwn(rawElement, "repeat");
      let parentId = parentByChild.get(elementId);
      const visitedParents = new Set<string>();
      while (!repeatedScope && parentId && !visitedParents.has(parentId)) {
        visitedParents.add(parentId);
        const parent = elements[parentId];
        repeatedScope = isPlainObject(parent) && Object.hasOwn(parent, "repeat");
        parentId = parentByChild.get(parentId);
      }
      if (!repeatedScope) {
        for (const bindingPath of repeatBindingPaths) {
          issues.push(
            issue(
              bindingPath,
              "$item and $index bindings are only allowed inside a repeated element",
            ),
          );
        }
      }
    }
  }

  // `$bindItem` writes into the repeated list, so the nearest repeat must
  // iterate page-local state.
  for (const { elementId, path } of bindItemPaths) {
    let parentId = parentByChild.get(elementId);
    const seen = new Set<string>();
    let repeatPath: unknown;
    while (parentId && !seen.has(parentId)) {
      seen.add(parentId);
      const parent = elements[parentId];
      if (isPlainObject(parent) && isPlainObject(parent.repeat)) {
        repeatPath = parent.repeat.statePath;
        break;
      }
      parentId = parentByChild.get(parentId);
    }
    if (typeof repeatPath !== "string") {
      issues.push(issue(path, "$bindItem is only allowed inside a repeated element"));
    } else {
      stateRefs.push({ path, value: repeatPath, write: true });
    }
  }

  for (const [elementId, rawElement] of elementEntries) {
    if (!isPlainObject(rawElement)) continue;
    const elementPath = `${elementsPath}.${elementId}`;
    const parent = elements[parentByChild.get(elementId) ?? ""];
    const parentType = isPlainObject(parent) ? parent.type : undefined;
    if (typeof rawElement.type === "string" && SVG_SHAPES.has(rawElement.type)) {
      if (parentType !== "Svg") {
        issues.push(
          issue(appendPath(elementPath, "type"), `${rawElement.type} must be a child of an Svg`),
        );
      }
    }
    if (rawElement.type === "Svg" && parentType !== "Svg") {
      const props = isPlainObject(rawElement.props) ? rawElement.props : {};
      for (const key of ["width", "height"]) {
        if (props[key] === undefined) {
          issues.push(issue(`${elementPath}.props.${key}`, "is required on an outer Svg"));
        }
      }
    }
    if (rawElement.type === "Svg" && Array.isArray(rawElement.children)) {
      for (const [index, child] of rawElement.children.entries()) {
        const childType = isPlainObject(elements[String(child)])
          ? (elements[String(child)] as Record<string, unknown>).type
          : undefined;
        if (typeof childType === "string" && childType !== "Svg" && !SVG_SHAPES.has(childType)) {
          issues.push(
            issue(
              `${elementPath}.children.${index}`,
              `Svg children must be Rect, Line, Path, Circle, SvgText or Svg (got ${childType})`,
            ),
          );
        }
      }
    }
    if (
      rawElement.type === "Path" &&
      isPlainObject(rawElement.props) &&
      typeof rawElement.props.d === "string" &&
      !SVG_PATH_DATA.test(rawElement.props.d)
    ) {
      issues.push(issue(`${elementPath}.props.d`, "must hold SVG path commands and numbers only"));
    }
  }

  // `ui.focus` ids are literal Input ids of this tree.
  visitPageActionSteps(page, pagePath, (step, path) => {
    if (step.action !== "ui.focus" || !isPlainObject(step.params)) return;
    const id = step.params.id;
    if (typeof id === "string" && !inputIds.has(id)) {
      issues.push(issue(`${path}.params.id`, `no Input with id "${id}" on this page`));
    }
  });

  const visited = new Set<string>();
  const visiting = new Set<string>();
  const visit = (elementId: string): void => {
    if (visited.has(elementId)) return;
    visiting.add(elementId);
    const rawElement = elements[elementId];
    if (isPlainObject(rawElement) && Array.isArray(rawElement.children)) {
      for (const [index, child] of rawElement.children.entries()) {
        if (typeof child !== "string" || !Object.hasOwn(elements, child)) continue;
        if (visiting.has(child)) {
          issues.push(
            issue(
              `${elementsPath}.${elementId}.children.${index}`,
              `cycle references element "${child}"`,
            ),
          );
          continue;
        }
        visit(child);
      }
    }
    visiting.delete(elementId);
    visited.add(elementId);
  };
  for (const elementId of Object.keys(elements)) visit(elementId);

  // The sidebar layout renders `headerActions` (sticky page header) and
  // `sidebarFooter` (sidebar bottom) as extra roots. Each subtree must be
  // disjoint from every other root's, in either nesting order, or one element
  // renders twice.
  const extraRoots: Array<["headerActions" | "sidebarFooter", string]> = [];
  for (const key of ["headerActions", "sidebarFooter"] as const) {
    const extraRoot = pageName ? definition.pages[pageName]?.[key] : undefined;
    if (extraRoot === undefined) continue;
    if (!Object.hasOwn(elements, extraRoot)) {
      issues.push(issue(appendPath(pagePath, key), `element "${extraRoot}" not found`));
    } else {
      extraRoots.push([key, extraRoot]);
    }
  }
  const subtree = (elementId: string, into = new Set<string>()): Set<string> => {
    if (into.has(elementId) || !Object.hasOwn(elements, elementId)) return into;
    into.add(elementId);
    const rawElement = elements[elementId];
    if (isPlainObject(rawElement) && Array.isArray(rawElement.children)) {
      for (const child of rawElement.children) if (typeof child === "string") subtree(child, into);
    }
    return into;
  };
  const owners: Array<[string, Set<string>]> = [
    ["root", typeof root === "string" ? subtree(root) : new Set()],
    ...extraRoots.map(([key, id]): [string, Set<string>] => [key, subtree(id)]),
  ];
  for (const [index, [key, ids]] of owners.entries()) {
    if (index === 0) continue;
    const clash = owners
      .filter(
        ([, other], otherIndex) => otherIndex !== index && [...ids].some((id) => other.has(id)),
      )
      .map(([otherKey]) => otherKey);
    if (clash.length > 0) {
      issues.push(
        issue(
          appendPath(pagePath, key),
          `element "${extraRoots[index - 1]?.[1]}" overlaps ${clash.join(" and ")}: an element can render in only one of root, headerActions and sidebarFooter`,
        ),
      );
    }
  }
  const reachable = new Set(owners.flatMap(([, ids]) => [...ids]));
  for (const elementId of Object.keys(elements)) {
    if (!reachable.has(elementId)) {
      issues.push(issue(`${elementsPath}.${elementId}`, "element is not reachable from root"));
    }
  }

  // Elements that render inside a repeat (the repeated element or a descendant of one).
  const repeatScoped = new Set<string>();
  for (const [elementId] of elementEntries) {
    let current: string | undefined = elementId;
    const seen = new Set<string>();
    while (current && !seen.has(current)) {
      seen.add(current);
      const element = elements[current];
      if (isPlainObject(element) && Object.hasOwn(element, "repeat")) {
        repeatScoped.add(elementId);
        break;
      }
      current = parentByChild.get(current);
    }
  }
  const inRepeatScope = (refPath: string): boolean =>
    [...repeatScoped].some((elementId) => refPath.startsWith(`${elementsPath}.${elementId}.`));

  for (const ref of stateRefs) {
    const propMatch = /^\/props\/([^/]+)(?:\/.*)?$/.exec(ref.value);
    const userConfigRef = ref.value === "/user" || ref.value.startsWith("/user/");
    const appRef = ref.value === "/app" || ref.value.startsWith("/app/");
    let stateIssue: AppValidationIssue | null;
    if (ref.template && options?.elementMode && !userConfigRef && !appRef) {
      // shortcut: element-mode template reads get only the /user and /app bans, not the
      // /props/<declared> check. Widen if a typo'd element template prop shows up.
      stateIssue = null;
    } else if (ref.bare && !options?.elementMode && inRepeatScope(ref.path)) {
      // json-render reads a bare `${name}` from the repeat item first, and the item's fields are
      // not known statically, so it falls back to `/<name>` only at runtime. Element mode keeps
      // its /user and /app bans: an item without the field falls back to the consumer's state.
      stateIssue = null;
    } else if (options?.elementMode && ref.write) {
      stateIssue = issue(
        ref.path,
        `${options.elementMode} elements cannot write state; bind page-local state at page level`,
      );
    } else if (options?.elementMode && userConfigRef) {
      stateIssue = issue(
        ref.path,
        `${options.elementMode} elements cannot read /user state; read userConfig via a prop or bind it at page level`,
      );
    } else if (options?.elementMode && appRef) {
      stateIssue = issue(
        ref.path,
        `${options.elementMode} elements cannot read /app state; pass app-wide state via a declared prop from the consuming page`,
      );
    } else if (options?.elementMode && propMatch) {
      stateIssue = Object.hasOwn(options.elementProps ?? {}, propMatch[1]!)
        ? null
        : issue(ref.path, `state reference targets unknown element prop "${propMatch[1]}"`);
    } else if (options?.elementMode === "pure") {
      stateIssue = issue(
        ref.path,
        `pure element state reference "${ref.value}" escapes /props/<declared>; use a declared prop or switch the element to bound mode`,
      );
    } else {
      stateIssue = validateStateRef(ref, definition, formIds, uiIds, pageParams, pageState);
      if (stateIssue && ref.bare) {
        stateIssue = issue(
          ref.path,
          `${stateIssue.message} (a bare \${...} outside a repeat reads "${ref.value}")`,
        );
      }
    }
    if (stateIssue) issues.push(stateIssue);
  }
  return dedupeIssues(issues);
}
