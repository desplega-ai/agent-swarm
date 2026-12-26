/**
 * Shared `@json-render` catalog for every JSON-rendered surface in the SPA.
 *
 * Extracted from `pages/pages/[id]/json-page-renderer.tsx` (where catalog +
 * component impls + action impls used to live in a single file) so that both
 * the DB-backed **pages** renderer and the **swarm-apps** runtime
 * (`/apps/:id`) share one catalog definition.
 *
 * Split:
 *   - `catalog.ts`     — prop/param zod schemas + `swarmCatalog` (this file)
 *   - `components.tsx` — the React implementations (`swarmComponents`)
 *   - `swarm-actions.ts` — the `swarm.sdk` / `swarm.call` handler factory
 *   - `action-params.ts` — row/form scoped param resolution
 *
 * Component set: Container, Card, Heading, Text, Button, Metric, Alert
 * (original pages set — unchanged), Table, Form, Badge (swarm-apps), the
 * layout + interactivity tier: Stack, Grid, Split, Divider, Tabs, SearchInput,
 * Select, Markdown, plus the router tier: Drawer, DetailList, and the Kibo-based
 * data blocks: Kanban, Calendar, ContributionGraph, plus the status /
 * feedback set: Icon, Progress, EmptyState, CopyButton, Kbd, Skeleton,
 * Spinner, AvatarStack, Section, Chips.
 * Action set: `swarm.sdk`, `swarm.call` (original), `ui.toast` (both
 * surfaces) plus `app.mutate`, `app.refresh`, `app.action`, `app.navigate`
 * (swarm-apps; the pages renderer registers inert stubs).
 *
 * State roots the catalog owns: `/queries/<name>` (runtime), `/forms/<id>`
 * (Form), `/actions/<name>` (runtime), `/ui/<id>` — the interactivity root
 * written by `SearchInput` / `Select` / `Chips` (`/ui/<id>/value`) and `Tabs`
 * (`/ui/<id>/tab`), which Table's `search` / `filters` bind back to — and
 * `/route` (runtime): the current router state `{ page, params }`.
 */

import { defineCatalog } from "@json-render/core";
import { schema } from "@json-render/react";
import { z } from "zod";
// Relative (not `@/`) so `scripts/generate-catalog-schema.ts` can run under plain
// `bun run` — bun does not resolve the vite alias from tsconfig.app.json.
import { SWARM_SDK_METHODS, type SwarmSdkMethod } from "../swarm-sdk";
import { CURRENCY_CODE } from "./format-number";
import { ICON_NAMES } from "./icon-names";

// ─── Action schemas (also exported for the discovery endpoint mirror) ───────

export const swarmSdkActionSchema = z.object({
  sdk: z.enum(SWARM_SDK_METHODS as unknown as [SwarmSdkMethod, ...SwarmSdkMethod[]]),
  args: z.record(z.string(), z.unknown()).optional(),
});

export const swarmCallActionSchema = z.object({
  method: z.enum(["GET", "POST", "PUT", "DELETE", "PATCH"]),
  endpoint: z.string(),
  body: z.record(z.string(), z.unknown()).optional(),
});

/**
 * `app.mutate` — server-native row CRUD against `/api/apps/:id/models/:model/rows`.
 * `formId` is optional in JSON: the `Form` component injects its own `id` into
 * every `app.mutate` of its submit chain, so the originating form clears itself
 * on a successful `create` and receives mutate failures inline (the handler
 * writes them to `/forms/<id>/$error` instead of the page-level banner).
 */
export const appMutateActionSchema = z.object({
  model: z.string(),
  op: z.enum(["create", "update", "delete"]),
  rowId: z.string().optional(),
  values: z.record(z.string(), z.unknown()).optional(),
  formId: z.string().optional(),
});

/** `app.refresh` — refetch one named query (`query`) or all of them. */
export const appRefreshActionSchema = z.object({
  query: z.string().optional(),
});

/**
 * `app.action` — invoke a named custom action declared in the app definition's
 * `actions` map (script- or task-backed) via `POST /api/apps/:id/actions/:name`.
 * The invocation result lands in json-render state at `/actions/<name>` as
 * `{ status: "running"|"ok"|"error", result?, error?, taskId?, taskStatus? }`.
 */
export const appActionActionSchema = z.object({
  name: z.string(),
  input: z.record(z.string(), z.unknown()).optional(),
  /** Task-kind actions only — chains the new task off an existing one. Usually bound from chain scope (`{ "$chain": "leafTaskId" }`) by a component that runs a task chain; a literal or `$state` task id works too. Forwarded to the server unchanged; the server rejects it (400) for script and sync actions. */
  parentTaskId: z.string().optional(),
  session: z
    .object({
      key: z.string(),
      scope: z.enum(["user", "shared"]).optional(),
    })
    .optional()
    .describe(
      'Task-kind actions only — start or join the viewer\'s SessionThread session from any chain, e.g. a create form that sends the idea as the chat\'s first message. `key` is the SessionThread `sessionKey` to file the task under: a plain token (^[A-Za-z0-9_-]{1,128}$) or a binding such as { "$chain": "createdRowId" } (in a Form chain, the row an earlier create step just made). The server keys the task as task:app:<appId>:<key>:user:<viewer>, the exact key a SessionThread with that `sessionKey` reads, so the thread shows it as its first message. `scope` "user" (default); "shared" is rejected today. A session step defaults to `followUp: false`. Inside a SessionThread `onDispatch` the thread\'s own session replaces this param.',
    ),
});

/**
 * One step of an action chain. Mirrors `@json-render/core`'s `ActionBinding`
 * but stays loose on `params` because Table/Form resolve the scoped `$row` /
 * `$form` expressions themselves before handing the binding to
 * `ActionProvider.execute` (see `action-params.ts` for why json-render's own
 * `$item` cannot be used here). Declared up here because `ui.toast`'s
 * `undo.actions` nests a chain.
 */
const actionChainSchema = z.array(
  z.object({
    action: z.string(),
    params: z.record(z.string(), z.unknown()).optional(),
  }),
);

/**
 * `ui.toast` — show a sonner toast. `undo.actions` is a chain run when the
 * viewer presses the toast's Undo button, through the same handlers as any
 * other chain (so `app.mutate` / `app.action` work there).
 */
export const uiToastActionSchema = z.object({
  message: z.string(),
  description: z.string().optional(),
  tone: z.enum(["success", "error", "info", "warning"]).optional(),
  undo: z
    .object({
      label: z.string().optional(),
      actions: actionChainSchema,
    })
    .optional(),
});

/**
 * `app.navigate` — client-side router navigation to another page of the same
 * app (`/apps/:id/p/<page>?<params>`). `params` REPLACE the current route
 * params wholesale (no merging); values may be `$row` / `$form` sentinels when
 * dispatched from a Table rowAction / Form onSubmit chain. Pushes a history
 * entry, so the browser Back button returns to the previous view.
 */
export const appNavigateActionSchema = z.object({
  page: z.string(),
  params: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
});

// ─── Component prop schemas ─────────────────────────────────────────────────

/**
 * The one spacing scale every layout primitive shares (gap + padding).
 * `Container`'s narrower legacy scale is deliberately left alone — it predates
 * this token and app JSON in the wild binds to it.
 */
const spacing = z.enum(["none", "xs", "sm", "md", "lg", "xl"]);

/** The curated lucide set (`./icon-names`). Every `icon` prop takes one of these. */
const iconName = z.enum(ICON_NAMES);

/**
 * A single-key shortcut ("/", "n", "?"). Pressing it anywhere on the page
 * (outside text fields, without Ctrl/Cmd/Alt) triggers the control.
 */
const shortcutKey = z.string().min(1).max(12);

export type SpacingToken = z.infer<typeof spacing>;

const containerProps = z.object({
  direction: z.enum(["row", "column"]).optional(),
  gap: z.enum(["none", "sm", "md", "lg"]).optional(),
});

const stackProps = z.object({
  direction: z.enum(["column", "row"]).optional(),
  gap: spacing.optional(),
  align: z.enum(["start", "center", "end", "stretch"]).optional(),
  justify: z.enum(["start", "center", "end", "between"]).optional(),
  wrap: z.boolean().optional(),
  padding: spacing.optional(),
  /**
   * For `direction: "row"` only: below this breakpoint the row stacks
   * vertically (same semantics as Split.collapseBelow). Filter bars and
   * button rows should set it so they don't crush on phones.
   */
  collapseBelow: z.enum(["sm", "md", "lg"]).optional(),
  /**
   * Entrance motion for the direct children, first mount only. `rise`
   * (default) fades them in and lifts them 4px, staggered; `fade` is opacity
   * only; `none` turns it off.
   */
  motion: z.enum(["rise", "fade", "none"]).optional(),
  /**
   * Grow to fill the remaining space of a `fill`-aware parent (another
   * `fill` Stack/Split) instead of sizing to content, and let its own
   * children do the same. Chain `fill` from the page root down to every
   * container on the path to a scrolling leaf (Tree/SchemaForm/SessionThread)
   * to build a viewport-height layout with no page scroll.
   */
  fill: z.boolean().optional(),
  /**
   * Caps the width (px, or a token: sm 384, md 448, lg 512, xl 576, 2xl 672)
   * and centers the Stack horizontally, e.g. a centered composer column.
   */
  maxWidth: z.union([z.number().int().min(1), z.enum(["sm", "md", "lg", "xl", "2xl"])]).optional(),
});

/** Grid tracks are capped at 6 — beyond that a page is a table, not a layout. */
const gridColumnCount = z.number().int().min(1).max(6);

/** Responsive column shorthand shared by `Grid.columns` and `CardGrid.columns`. */
const gridColumnsSchema = z.union([
  gridColumnCount,
  z.object({
    base: gridColumnCount.optional(),
    sm: gridColumnCount.optional(),
    md: gridColumnCount.optional(),
    lg: gridColumnCount.optional(),
  }),
]);

const gridProps = z.object({
  /**
   * A bare count is responsive shorthand: 1 column on phones, 2 from `sm`,
   * the declared count from `md` up. The object form pins breakpoints
   * explicitly.
   */
  columns: gridColumnsSchema.optional(),
  gap: spacing.optional(),
  padding: spacing.optional(),
});

const splitProps = z.object({
  ratio: z.enum(["1-1", "1-2", "2-1", "1-3", "3-1"]).optional(),
  gap: spacing.optional(),
  collapseBelow: z.enum(["sm", "md", "lg"]).optional(),
  reverse: z.boolean().optional(),
  padding: spacing.optional(),
  /** Same `fill` contract as `Stack.fill` — grow to fill a `fill`-aware
   * parent's remaining space; both panes stretch to the full row height. */
  fill: z.boolean().optional(),
});

const dividerProps = z.object({
  label: z.string().optional(),
  /** `vertical` is a rule between the items of a row Stack, as tall as the row. */
  orientation: z.enum(["horizontal", "vertical"]).optional(),
});

const tabsTabSchema = z.object({
  key: z.string(),
  label: z.string().optional(),
  icon: iconName.optional(),
  /** Small count pill after the label; a literal or a bound number. */
  count: z.number().optional(),
});

const tabsProps = z.object({
  /** State id — the active tab key is mirrored to `/ui/<id>/tab`. */
  id: z.string(),
  tabs: z.array(tabsTabSchema).min(1),
  defaultTab: z.string().optional(),
  /** `line` (default) is the tab strip; `segmented` is a compact segmented control. */
  variant: z.enum(["line", "segmented"]).optional(),
  /** Same `fill` contract as `Stack.fill`: the active panel grows to the remaining height. */
  fill: z.boolean().optional(),
});

const accordionItemSchema = z.object({
  key: z.string(),
  title: z.string(),
  /** A muted line under the title. */
  description: z.string().optional(),
  icon: iconName.optional(),
});

const accordionProps = z.object({
  /** State id: the open item keys are mirrored to `/ui/<id>/open` (an array). */
  id: z.string(),
  /** `single` (default) keeps at most one item open; `multiple` lets several open. */
  type: z.enum(["single", "multiple"]).optional(),
  items: z.array(accordionItemSchema).min(1),
  /** Item keys open on first render. `single` uses the first one only. */
  defaultOpen: z.array(z.string()).optional(),
});

const searchInputProps = z.object({
  /** State id — the debounced query lands at `/ui/<id>/value`. */
  id: z.string(),
  placeholder: z.string().optional(),
  label: z.string().optional(),
  /** Key that focuses the field (usually "/"); shown as a keycap hint. */
  shortcut: shortcutKey.optional(),
});

const chipOptionSchema = z.union([
  z.string(),
  z.object({ value: z.string(), label: z.string().optional(), icon: iconName.optional() }),
]);

const chipsProps = z.object({
  /** State id — the selection lands at `/ui/<id>/value`. */
  id: z.string(),
  options: z.array(chipOptionSchema).min(1),
  /** Several chips at once: the value is a string array instead of one string. */
  multiple: z.boolean().optional(),
  /** Accessible name of the chip group. */
  label: z.string().optional(),
});

const numberInputProps = z.object({
  /** State id — the parsed number lands at `/ui/<id>/value`: `null` when empty; non-numeric text leaves it untouched. */
  id: z.string(),
  label: z.string().optional(),
  placeholder: z.string().optional(),
  min: z.number().optional(),
  max: z.number().optional(),
});

const selectOptionSchema = z.union([
  z.string(),
  z.object({
    value: z.string(),
    label: z.string().optional(),
    icon: iconName.optional(),
    /** Secondary text, right-aligned in the option row (e.g. a role). */
    hint: z.string().optional(),
  }),
]);

const selectProps = z.object({
  /** State id — the selected value lands at `/ui/<id>/value`. */
  id: z.string(),
  options: z.array(selectOptionSchema).min(1),
  placeholder: z.string().optional(),
  label: z.string().optional(),
  clearable: z.boolean().optional(),
  /** Type-to-filter list with fuzzy matching. On by default; `false` gives a plain dropdown. */
  searchable: z.boolean().optional(),
  /** Pick several: the value is a string array instead of one string. */
  multiple: z.boolean().optional(),
  /** Placeholder of the filter field when the list is searchable. */
  searchPlaceholder: z.string().optional(),
  /** Seeds `/ui/<id>/value` the first time it's read (before any user
   * interaction). Ignored once the path has any other value, including `null`.
   * With `multiple` the seed is a one-entry array. */
  defaultValue: z.string().optional(),
});

const treeProps = z.object({
  /** State id — the selected node key lands at `/ui/<id>/value`. */
  id: z.string(),
  nodes: z
    .unknown()
    .describe(
      "json-render flat element map: { root: string | string[], elements: Record<key,{type,children?}> } — usually a {$state} binding to a query row's json column",
    ),
  label: z.string().optional(),
  maxHeight: z
    .string()
    .optional()
    .describe("CSS max-height for the scrollable row list, e.g. '480px' (default '480px')"),
  /** Grow to fill a `fill`-aware parent instead of the fixed `maxHeight` box —
   * the row list scrolls inside whatever height the parent gives it. */
  fill: z.boolean().optional(),
});

const filesProps = z.object({
  /** Absolute agent-fs folder in the swarm drive, e.g. "/apps/launch-tracker/docs". */
  path: z.string(),
  /** `list` shows one folder; `browser` lets the viewer open subfolders, with crumbs. */
  mode: z.enum(["list", "browser"]).optional(),
  /** The file path to highlight, usually `{ "$state": "/route/params/<param>" }`. */
  selectedPath: z.string().optional(),
  emptyMessage: z.string().optional(),
  maxHeight: z
    .string()
    .optional()
    .describe("CSS max-height for the scrollable list, e.g. '480px' (default '480px')"),
  fill: z.boolean().optional(),
  /** Chain run when a row is clicked; `$row` = `{ path, name, type, size, modifiedAt }`. */
  onSelect: actionChainSchema.optional(),
  /** Adds an Upload button and a drop zone that upload into the open folder, then refetch. */
  upload: z.boolean().optional(),
});

const fileProps = z.object({
  /** Absolute agent-fs file path in the swarm drive. Empty renders a "No file selected" state. */
  path: z.string(),
  /** CSS height of the scrolling view, e.g. '480px'. Without it the view sizes to content. */
  height: z.string().optional(),
  fill: z.boolean().optional(),
});

const objectEmbedProps = z.object({
  /** The object id (`swarm.id` in the file) of a board or sheet on the swarm's shared drive. */
  objectId: z.string().uuid(),
  /** Height in CSS pixels (default 480). */
  height: z.number().int().min(160).max(1200).optional(),
  /** Grow to the remaining height of a `fill`-aware parent (same contract as `Stack.fill`); `height` is then the minimum. */
  fill: z.boolean().optional(),
  /** View only: no cell edits, the board opens in view mode. */
  readOnly: z.boolean().optional(),
  /** Sheet tab to open first. */
  tab: z.string().optional(),
  /** Sheet window to show, e.g. "B2:F20" or "Tasks!B2:F20" (a tab here hides the tab strip). */
  range: z.string().optional(),
});

const schemaFormProps = z.object({
  /** State id — the current draft values object lands at `/ui/<id>/value`. */
  id: z.string(),
  schema: z
    .unknown()
    .describe(
      "JSON Schema (object with `properties`) held in state — usually a {$state} binding to a prop schema held in state",
    ),
  value: z
    .unknown()
    .optional()
    .describe(
      "Current values object (bound) — seeds the draft; each key falls back to its default. Ignored in nested document editing (baseDoc + nodeKey), where the draft seeds from baseDoc.elements[nodeKey].props",
    ),
  baseDoc: z
    .unknown()
    .optional()
    .describe(
      "Nested document editing: the full json-render doc ({ root, elements }) the edited props belong to — usually a {$state} binding to a query row's json column. When present with nodeKey, `/ui/<id>/value` receives the FULL doc with the draft merged into elements[nodeKey].props (a synchronous, parent-side merge), instead of the bare draft.",
    ),
  nodeKey: z
    .string()
    .optional()
    .describe(
      "Nested document editing: the element key inside baseDoc whose props this form edits — usually a {$state} binding to the selected node (e.g. a Tree's /ui/<id>/value).",
    ),
  /** Accepted for compatibility; fields commit on change or blur, so no submit button renders. */
  submitLabel: z.string().optional(),
  onChange: actionChainSchema
    .optional()
    .describe(
      "Action chain dispatched on every field commit. $form = the current draft values; with `baseDoc` + `nodeKey` read the merged doc from /ui/<id>/value.",
    ),
  /** Grow to fill a `fill`-aware parent instead of sizing to content — the
   * field list scrolls inside whatever height the parent gives it. When a
   * sibling (e.g. a `fill` Tree) also sets `fill`, both split the parent's
   * height evenly and scroll independently. */
  fill: z.boolean().optional(),
});

const sessionThreadProps = z.object({
  /** State id — the composer draft lands at `/ui/<id>/value`. */
  id: z.string(),
  sessionKey: z
    .string()
    .describe(
      'App-chosen session key, a plain token (^[A-Za-z0-9_-]{1,128}$), e.g. "main", or a $state binding to a token such as { "$state": "/route/params/itemId" }. The server keys the session as task:app:<appId>:<sessionKey>:user:<viewer>, so each viewer has their own session per key and app.',
    ),
  scope: z
    .enum(["user", "shared"])
    .optional()
    .describe(
      '"user" (default): one session per viewer. "shared" is reserved for a follow-up PR (one session everyone on the page writes to) and is rejected today.',
    ),
  /** Composer placeholder (default "Send a message…"). */
  placeholder: z.string().optional(),
  onDispatch: actionChainSchema
    .optional()
    .describe(
      'Action chain run with $form={message} to send a message. $chain={leafTaskId} is the session\'s newest task, or null when the viewer has no session yet — a null $chain key drops the param, so `"parentTaskId": {"$chain": "leafTaskId"}` starts a new session on the first message and chains a new task off the leaf on every later one. Each app.action step is sent with the session (key and scope) and followUp: false. The chain should app.action a task.',
    ),
  /** Grow to fill a `fill`-aware parent instead of the fixed 420 px height —
   * the timeline scrolls inside whatever height the parent gives it, with the
   * composer pinned to the bottom. */
  fill: z.boolean().optional(),
  attachments: z
    .object({
      dir: z
        .string()
        .describe(
          'agent-fs folder the files upload to, with the viewer\'s own key: an absolute path without "..", literal or bound, e.g. { "$join": [["/projects/", { "$state": "/route/params/projectId" }, "/attachments"], ""] }.',
        ),
      accept: z
        .array(z.string())
        .optional()
        .describe(
          'Allowed types: extensions (".png") or MIME types ("application/pdf", "image/*"). Default: the dashboard composer\'s list.',
        ),
      maxFiles: z.number().int().positive().optional().describe("Files per message (default 10)."),
      maxBytes: z
        .number()
        .int()
        .positive()
        .optional()
        .describe("Largest file in bytes (default 52428800, 50 MB)."),
    })
    .optional()
    .describe(
      "Lets a message carry files. Without it a message is text only. Uploaded before the send; onDispatch then gets $form.attachments = [{ path, name, mimeType, size }].",
    ),
});

const pageFrameProps = z.object({
  /** Swarm Page id (32 hex characters), literal or bound. Empty renders a "No page selected" state. Set `pageId` or `html`. */
  pageId: z.string().optional(),
  /** The page's HTML source, a literal (at most 512 KiB): it ships and updates with the app. Instead of `pageId`. */
  html: z.string().optional(),
  /** `desktop` (default) fills the width; `mobile` is a 390 px wide frame, centered. */
  device: z.enum(["desktop", "mobile"]).optional(),
  /** CSS height of the frame, e.g. '640px' (default '640px'). */
  height: z.string().optional(),
  fill: z.boolean().optional(),
  /** State id: a page message (`appContext.emit`) lands at `/ui/<id>/message` before `on.message` runs. */
  id: z.string().optional(),
  /** Query params for the page (`location.search` and `appContext.params`). A change reloads the page. */
  params: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
  /** App actions the page may run through `appContext.action` (script actions only). Default: none. */
  actions: z.array(z.string()).optional(),
  /** App state paths the page may read (`appContext.state`), e.g. `/app/window`. `/route` is always shared. */
  expose: z.array(z.string()).optional(),
  /** agent-fs paths the page may get a URL for through `appContext.fileUrl(path)`, e.g. `[{ "$state": "/route/params/file" }]`. Read with the viewer's own agent-fs access: without it the frame shows how to connect, and the viewer allows each file once per app. */
  files: z.array(z.string()).optional(),
});

const markdownProps = z.object({
  content: z.string(),
});

const cardProps = z.object({
  title: z.string().optional(),
  description: z.string().optional(),
  /**
   * Desktop: the card stays in view while its page scrolls, and scrolls its own
   * content past the viewport height (a side panel beside a long table).
   */
  sticky: z.boolean().optional(),
});

const headingProps = z.object({
  text: z.string(),
  level: z.enum(["h1", "h2", "h3"]).optional(),
});

const textProps = z.object({
  content: z.string(),
  tone: z.enum(["default", "muted"]).optional(),
});

const buttonProps = z.object({
  label: z.string(),
  variant: z
    .enum(["default", "secondary", "outline", "ghost", "destructive", "destructive-outline"])
    .optional(),
  /** Constant or bound (e.g. `{ "$state": "/queries/<name>/loading" }`). */
  disabled: z.boolean().optional(),
  /**
   * Name of a custom action from the app definition's `actions` map. While
   * `/actions/<name>/status` is `"running"` the button disables and shows a
   * spinner — pair it with an `on.press` chain dispatching `app.action` for
   * the same name.
   */
  busyWith: z.string().optional(),
  icon: iconName.optional(),
  /** Which side of the label the icon sits on. Defaults to `start`. */
  iconPosition: z.enum(["start", "end"]).optional(),
  /** Shown next to the check for ~1.5s after the `busyWith` action finishes ok. */
  successLabel: z.string().optional(),
  size: z.enum(["sm", "default", "lg"]).optional(),
  /** Single key that presses the button; rendered as a keycap inside it. */
  shortcut: shortcutKey.optional(),
  /** Tooltip shown on hover and focus. */
  hint: z.string().optional(),
});

/** Metric trend: an arrow plus toned text (up = success, down = error, flat = muted). */
const metricTrendSchema = z.object({
  direction: z.enum(["up", "down", "flat"]),
  label: z.string(),
});

const alertProps = z.object({
  message: z.string(),
  tone: z.enum(["info", "success", "warning", "error"]).optional(),
  title: z.string().optional(),
  /** Overrides the tone's default icon. */
  icon: iconName.optional(),
  /** Renders a button inside the callout that emits the element's `press` event. */
  actionLabel: z.string().optional(),
});

const iconProps = z.object({
  name: iconName,
  size: z.enum(["sm", "md", "lg"]).optional(),
  tone: z.enum(["default", "muted", "success", "warning", "error", "info"]).optional(),
  /** Accessible name. Without it the icon is decorative (hidden from screen readers). */
  label: z.string().optional(),
});

/** Status-pill tones map onto the dashboard's semantic status tokens. */
export const BADGE_TONES = [
  "neutral",
  "success",
  "active",
  "error",
  "info",
  "pending",
  "warning",
  "paused",
] as const;

export type BadgeTone = (typeof BADGE_TONES)[number];

const dateRangePresetSchema = z.enum(["7d", "30d", "90d", "mtd", "custom"]);

const dateRangeProps = z.object({
  /** State id: the range lands at `/ui/<id>/from` and `/ui/<id>/to` as `YYYY-MM-DD`. */
  id: z.string(),
  /** Buttons shown, in order. Defaults to all five. */
  presets: z.array(dateRangePresetSchema).min(1).optional(),
  /** Selected on first load. Defaults to the first preset. */
  defaultPreset: dateRangePresetSchema.optional(),
  label: z.string().optional(),
});

const timelineProps = z.object({
  /** Usually `{ "$state": "/queries/<name>/data" }` — one event per row. */
  data: z.array(z.record(z.string(), z.unknown())).optional(),
  /** Usually `{ "$state": "/queries/<name>/loading" }`. */
  loading: z.boolean().optional(),
  /** Row field with the event time (ISO date or epoch ms). Rows without one are left out. */
  timeField: z.string(),
  titleField: z.string(),
  descriptionField: z.string().optional(),
  /** Row field shown as a status pill (lifecycle values get the dashboard status chip). */
  statusField: z.string().optional(),
  /** For `statusField` — value → pill tone and dot color. Falls back to `neutral`. */
  tones: z.record(z.string(), z.enum(BADGE_TONES)).optional(),
  /** Icon on every event marker, instead of a dot. */
  icon: iconName.optional(),
  emptyMessage: z.string().optional(),
  /** Chain run when an event is clicked; `$row` = the row, `$rowIndex` its index in `data`. */
  onSelect: actionChainSchema.optional(),
});

const logStreamProps = z.object({
  /** Usually `{ "$state": "/queries/<name>/data" }` or an action result: one entry per row, newest first. */
  data: z.array(z.record(z.string(), z.unknown())).optional(),
  loading: z.boolean().optional(),
  /** Row field with the entry time (ISO date, or epoch s/ms/ns). Shown as HH:mm:ss.SSS. */
  timeField: z.string(),
  /** Row field with the log body (a string, or an object shown as JSON). */
  bodyField: z.string(),
  /** Row field with the severity text or OTel number; it colours the bar. */
  severityField: z.string().optional(),
  serviceField: z.string().optional(),
  /** Row fields with attribute objects (or JSON strings of one), shown when a line is expanded. */
  attributesField: z.string().optional(),
  resourceField: z.string().optional(),
  /** Row field with a trace id: an expanded line links to it through `onTrace`. */
  traceField: z.string().optional(),
  /** Row field with a unique id; keeps expanded lines open across refreshes. */
  keyField: z.string().optional(),
  /** Keep the newest entry in view; when the viewer scrolls away, show "N new". */
  follow: z.boolean().optional(),
  /** Newest entries kept (default 10,000, at most 100,000); older ones are dropped with a notice. */
  maxRows: z.number().int().positive().max(100_000).optional(),
  height: z.string().optional(),
  fill: z.boolean().optional(),
  emptyMessage: z.string().optional(),
  /** Chain run from an expanded line's trace link; `$row` = the entry, `$rowIndex` its index. */
  onTrace: actionChainSchema.optional(),
});

const badgeProps = z.object({
  text: z.union([z.string(), z.number()]),
  tone: z.enum(BADGE_TONES).optional(),
  icon: iconName.optional(),
  /**
   * A lifecycle value (pending, in_progress, completed, failed, ...) renders
   * the dashboard status chip with its icon; any other value falls back to
   * the toned pill.
   */
  status: z.string().optional(),
  /** `tag` (default) uppercase chip, `status` sentence-case pill, `count` numeric pill, `beta` BETA tag. */
  variant: z.enum(["tag", "status", "count", "beta"]).optional(),
  /** Tooltip shown on hover. */
  hint: z.string().optional(),
});

/** ISO 4217 currency code (`USD`, `EUR`). */
const currencyCode = z.string().regex(CURRENCY_CODE);

const metricProps = z.object({
  label: z.string(),
  value: z.union([z.string(), z.number()]),
  /** Usually `{ "$state": "/queries/<name>/loading" }` — skeleton while true. */
  loading: z.boolean().optional(),
  icon: iconName.optional(),
  /** Tints the icon tile. */
  tone: z.enum(BADGE_TONES).optional(),
  /** A short line under the value. */
  detail: z.string().optional(),
  /** One-sentence explanation in an info tooltip next to the label. */
  info: z.string().optional(),
  trend: metricTrendSchema.optional(),
  /**
   * Sparkline under the value: numbers (`null` = gap), or rows read through
   * `sparklineKey` — usually `{ "$state": "/queries/<name>/data" }`.
   */
  sparkline: z
    .array(z.union([z.number(), z.null(), z.record(z.string(), z.unknown())]))
    .max(500)
    .optional(),
  /** Numeric row field the sparkline reads when `sparkline` holds rows. */
  sparklineKey: z.string().optional(),
  /** Formats a numeric `value`; `percent` reads ratios (0.42 = 42%). Strings show as is. */
  format: z.enum(["number", "currency", "percent"]).optional(),
  /** ISO 4217 code for `format: "currency"`. Defaults to USD. */
  currency: currencyCode.optional(),
});

/** Series colors: the dashboard chart palette plus the semantic status tokens. */
export const CHART_COLORS = [
  "chart-1",
  "chart-2",
  "chart-3",
  "chart-4",
  "chart-5",
  "primary",
  "success",
  "warning",
  "error",
  "info",
  "muted",
] as const;

const chartSeriesSchema = z.object({
  /** Numeric row field plotted by this series. */
  key: z.string(),
  /** Legend and tooltip name. Defaults to `key`. */
  label: z.string().optional(),
  /** Defaults to the palette in order: primary, then chart-2 … chart-5. */
  color: z.enum(CHART_COLORS).optional(),
});

const chartProps = z.object({
  kind: z.enum(["line", "area", "bar", "pie", "donut"]),
  /** Usually `{ "$state": "/queries/<name>/data" }`. */
  data: z.array(z.record(z.string(), z.unknown())).optional(),
  /** Usually `{ "$state": "/queries/<name>/loading" }`. */
  loading: z.boolean().optional(),
  /** Usually `{ "$state": "/queries/<name>/error" }`. */
  error: z.string().nullish(),
  /** Row field on the x axis. */
  x: z.string(),
  /** `category` (default) keeps row order; `time` parses ISO dates or epoch ms and sorts. */
  xType: z.enum(["category", "time"]).optional(),
  series: z.array(chartSeriesSchema).min(1).max(8),
  /** Stack area and bar series on one another (lines never stack). */
  stacked: z.boolean().optional(),
  /** Axis and tooltip value format. `percent` reads values as ratios (0.42 = 42%). */
  format: z.enum(["number", "currency", "percent"]).optional(),
  /** ISO 4217 code for `format: "currency"`. Defaults to USD. */
  currency: currencyCode.optional(),
  /** Plot height in px. Defaults to 240. */
  height: z.number().int().min(120).max(640).optional(),
  /** Defaults to on with two or more series. */
  legend: z.boolean().optional(),
  emptyMessage: z.string().optional(),
});

const progressProps = z.object({
  value: z.number(),
  /** The value that means 100%. Defaults to 100. */
  max: z.number().positive().optional(),
  /** Bar color. Ignored by `ring`, which always draws the done arc. */
  tone: z.enum(BADGE_TONES).optional(),
  label: z.string().optional(),
  variant: z.enum(["bar", "ring"]).optional(),
  /** Show the percent (bar) or `value / max` (ring). Defaults to true. */
  showValue: z.boolean().optional(),
});

const emptyStateProps = z.object({
  icon: iconName.optional(),
  title: z.string(),
  body: z.string().optional(),
  /** Renders a button that emits the element's `press` event. */
  actionLabel: z.string().optional(),
});

const copyButtonProps = z.object({
  value: z.union([z.string(), z.number()]),
  /** Visible text. Without it the button is icon-only. */
  label: z.string().optional(),
});

const kbdProps = z.object({
  keys: z.array(z.string()).min(1),
});

const skeletonProps = z.object({
  shape: z.enum(["line", "block", "rows", "metric", "card"]),
  /** How many lines, rows or tiles. */
  count: z.number().int().min(1).max(20).optional(),
  /** Block height in pixels (`block` only). */
  height: z.number().int().min(8).max(800).optional(),
});

const spinnerProps = z.object({
  variant: z.enum(["ring", "ellipsis", "bars"]).optional(),
  size: z.enum(["sm", "md"]).optional(),
  /** Visible text next to the spinner, also its accessible name. */
  label: z.string().optional(),
});

const onEnterProps = z.object({
  /** Re-runs `on.enter` whenever this resolved value changes (for example `{ "$state": "/route" }`). */
  deps: z.unknown().optional(),
  /** Also re-runs `on.enter` every `everyMs` (>= 1000) while the tab is visible. Bind it to a toggle for a live tail. */
  everyMs: z.number().int().min(1000).optional(),
});

const avatarStackProps = z.object({
  /** Display names; each becomes an initials avatar. */
  users: z.array(z.string()),
  /** Avatars shown before the `+N` overflow count. Defaults to 4. */
  max: z.number().int().min(1).max(20).optional(),
});

const sectionProps = z.object({
  title: z.string(),
  description: z.string().optional(),
  /** Fold the body under a toggle header. */
  collapsible: z.boolean().optional(),
  /** Initial open state for a collapsible section. Defaults to true. */
  defaultOpen: z.boolean().optional(),
});

/** Link cell options shared by Table columns, DetailList fields and CardGrid fields. */
const linkOptions = {
  /**
   * Row field holding the URL the cell links to, so the cell can show one
   * field and link with another (a `repo#number` cell over the PR `url`).
   * Without it a `link` cell's own value is the URL.
   */
  href: z.string().optional(),
  /**
   * `{{field}}` template for the text a link shows instead of its derived
   * label (`"{{repo}}#{{number}}"`, `"Lead review"`). Same placeholder rules
   * as Table `format`.
   */
  linkLabel: z.string().optional(),
};

const detailListFieldSchema = z.object({
  /** Property key in the bound `data` object (usually a model column name). */
  key: z.string(),
  /** Display label; defaults to the key. */
  label: z.string().optional(),
  /**
   * Same rendering kinds as Table columns (`badge` → status pill, `date` →
   * smart relative time; `string`/`enum` are aliases of `text`), plus `code`
   * for a monospace block (raw JSON / provenance values), and `link`: a
   * smart link chip (GitHub PR / issue / commit / repo, dashboard, agent-fs)
   * from the value or from `href`.
   */
  kind: z
    .enum([
      "text",
      "string",
      "number",
      "boolean",
      "date",
      "badge",
      "enum",
      "code",
      "status",
      "user",
      "relative",
      "copy",
      "link",
      "json",
      "currency",
      "percent",
    ])
    .optional(),
  /** For `kind: "badge"` / `"status"` — value → badge tone. Falls back to `neutral`. */
  tones: z.record(z.string(), z.enum(BADGE_TONES)).optional(),
  /** ISO 4217 code for `kind: "currency"`. Defaults to USD. */
  currency: currencyCode.optional(),
  ...linkOptions,
});

/**
 * A popover on a Table cell. Opens on hover (and focus) by default, or on
 * click; it lists several fields of the cell's row with the DetailList field
 * shape.
 */
const cellPopoverSchema = z.object({
  /** `{{field}}` template for the popover heading. */
  title: z.string().optional(),
  /** Row fields to list, same shape as `DetailList.fields`. */
  fields: z.array(detailListFieldSchema).min(1).max(12),
  /** `hover` (default, also opens on keyboard focus) or `click`, which keeps it open until dismissed. */
  trigger: z.enum(["hover", "click"]).optional(),
});

const tableColumnSchema = z.object({
  key: z.string(),
  label: z.string().optional(),
  /**
   * `badge` renders a status pill; `date` renders a smart relative time.
   * `string` / `enum` are accepted aliases of `text` — agents naturally mirror
   * the MODEL column kinds here, and a mirrored kind must never reject a page.
   * `json` renders a compact single-line `JSON.stringify` preview (truncated).
   */
  kind: z
    .enum([
      "text",
      "string",
      "number",
      "boolean",
      "date",
      "badge",
      "enum",
      "status",
      "user",
      "agent",
      "relative",
      "duration",
      "progress",
      "copy",
      "switch",
      "checkbox",
      "link",
      "json",
      "currency",
      "percent",
    ])
    .optional(),
  /** For `kind: "badge"` / `"status"` — cell value → tone. Falls back to `neutral`. */
  tones: z.record(z.string(), z.enum(BADGE_TONES)).optional(),
  /** ISO 4217 code for `kind: "currency"`. Defaults to USD. */
  currency: currencyCode.optional(),
  width: z.number().optional(),
  /** Pin the column to an edge so it survives horizontal scroll (id, actions). */
  pinned: z.enum(["left", "right"]).optional(),
  /**
   * Combine several row fields into one cell via `{{field}}` placeholders
   * (e.g. `"{{name}} · v{{version}}"`; names match `[\w.]+`, no hyphens or
   * spaces). Overrides `key`-based rendering when set: `key` still anchors
   * the column identity (header fallback, `search`, `filters`), but the
   * displayed text — on desktop and in the phone list — comes from the
   * template, with missing fields substituted as empty strings. `kind` is
   * ignored on a templated column.
   */
  format: z.string().optional(),
  /** Cell alignment. Numbers, durations and progress default to `end`. */
  align: z.enum(["start", "end"]).optional(),
  /** `middle` keeps both ends of long ids and paths visible. Defaults to `end`. */
  truncate: z.enum(["end", "middle"]).optional(),
  /** Icon in the column header. */
  icon: iconName.optional(),
  /** Row field shown as a hover tooltip on the cell. */
  tooltip: z.string().optional(),
  /** Explanation shown in a tooltip on the column header (which also shows a truncated label in full). */
  hint: z.string().optional(),
  /** Hover or click popover listing several fields of the row. */
  popover: cellPopoverSchema.optional(),
  ...linkOptions,
  /** For `kind: "progress"` — the value that means 100%. Defaults to 100. */
  max: z.number().positive().optional(),
  /**
   * For `kind: "switch"` / `"checkbox"` — chain run when the control is
   * toggled. `$row` is the row with this column already set to the new value.
   * Omit it and the control is read-only. For picking rows to act on, prefer
   * the Table's `selectable` row selection: it is client state, not a write.
   */
  onChange: actionChainSchema.optional(),
  /**
   * The header filter menu this column gets (needs the Table's `id`): `values`
   * is a checkbox list of the distinct values with row counts, `text` a
   * contains-text field, `false` opts the column out. Omitted → the Table's
   * `filterable` picks by `kind` (badge / status / enum / boolean / user /
   * agent → `values`; text → `text`; numbers, dates and the rest → none). A
   * `format` column only filters when this is set.
   */
  filter: z.union([z.enum(["values", "text"]), z.literal(false)]).optional(),
  /**
   * Cell values rendered as a muted dash instead of a pill or text (matched
   * case-insensitively), e.g. `["none", "no"]` for an all-NONE column. The
   * value stays in the data, the filter list and the hover title.
   */
  muted: z.array(z.string()).optional(),
});

/** Copy overrides for a row action's `AlertDialog` confirmation step. */
const tableRowActionConfirmSchema = z.object({
  title: z.string().optional(),
  description: z.string().optional(),
  confirmLabel: z.string().optional(),
});

const tableRowActionSchema = z.object({
  label: z.string(),
  variant: z
    .enum(["default", "secondary", "outline", "ghost", "destructive", "destructive-outline"])
    .optional(),
  /** Destructive variants request confirmation by default. A row deletion always requires confirmation.
   */
  confirm: z
    .union([
      z.boolean(),
      tableRowActionConfirmSchema,
      // Shorthand: a bare string is the dialog description.
      z.string(),
    ])
    .optional(),
  /** Action chain run per row; params may reference `$row` / `$rowIndex`. */
  actions: actionChainSchema,
  icon: iconName.optional(),
  /** `menu` moves the action into the row's "More" menu. Defaults to `inline`. */
  placement: z.enum(["inline", "menu"]).optional(),
});

/** A `bulkActions` button: the `rowActions` contract, minus the per-row `placement`. */
const tableBulkActionSchema = tableRowActionSchema.omit({ placement: true });

const tableProps = z.object({
  /**
   * Interaction id. Row selection lives at `/ui/<id>/selected` (an array of row
   * ids), so `selectable` / `bulkActions` require it. Unique per page; a literal,
   * like `SearchInput.id`.
   */
  id: z.string().optional(),
  /** Usually `{ "$state": "/queries/<name>/data" }`. */
  data: z.array(z.record(z.string(), z.unknown())).optional(),
  columns: z.array(tableColumnSchema),
  rowActions: z.array(tableRowActionSchema).optional(),
  /**
   * Leading pinned checkbox column with a select-all header (tri-state, acts on
   * the rows left after `search` / `filters`) and shift-click range select.
   * The selection is client state at `/ui/<id>/selected` (row ids, per `rowId`),
   * never a model write. Needs `id`. Implied by a non-empty `bulkActions`.
   */
  selectable: z.boolean().optional(),
  /**
   * Buttons in a bar that shows while the selection is non-empty ("N selected",
   * the actions, Clear). Same shape and confirm rules as `rowActions`, minus
   * `placement`. Chains have no `$row`; read the ids with
   * `{ "$state": "/ui/<id>/selected" }`. The selection is locked while the chain
   * runs and clears (only the rows it acted on) once every step succeeded: a
   * failed `app.mutate`, or an `app.action` whose task fails, keeps it. Needs `id`.
   */
  bulkActions: z.array(tableBulkActionSchema).optional(),
  /**
   * Built-in column filters: a header menu on every column `kind` that has one
   * (see `columns[].filter`), active filters as removable pills above the
   * table. State is client state at `/ui/<id>/filters`, one entry per column:
   * a string array for a `values` filter, a string for a `text` filter (bind
   * `{ "$state": "/ui/<id>/filters/<column>" }`). Composes with `search` and
   * `filters`: a row must pass all three. Needs `id`.
   */
  filterable: z.boolean().optional(),
  /**
   * State paths "Clear filters" and "Clear all" also reset, e.g. the
   * `SearchInput` / `Select` that feed `search` / `filters`:
   * `["/ui/prSearch/value"]`. Without it those controls keep their value.
   */
  clearState: z.array(z.string()).optional(),
  /** Usually `{ "$state": "/queries/<name>/loading" }`. First load only: a skeleton while no rows have arrived. */
  loading: z.boolean().optional(),
  /**
   * Usually `{ "$state": "/queries/<name>/fetching" }`. True while ANY fetch is
   * in flight, including a poll or `app.refresh` over rows already showing:
   * a slim progress bar runs on the table and the rows stay put.
   */
  refreshing: z.boolean().optional(),
  /** Usually `{ "$state": "/queries/<name>/error" }`. */
  error: z.string().nullish(),
  /**
   * Chain run by the error callout's Retry button. Defaults to
   * `[{ "action": "app.refresh" }]`, which re-runs every query on the page.
   */
  onRetry: actionChainSchema.optional(),
  emptyMessage: z.string().optional(),
  /**
   * Client-side free-text filter, applied to `data` before render.
   * Usually `{ "$state": "/ui/<searchInputId>/value" }`.
   */
  search: z.string().optional(),
  /**
   * Client-side per-column equality filter, applied to `data` before render.
   * Usually `{ "<column>": { "$state": "/ui/<selectId>/value" } }`.
   */
  filters: z
    .record(
      z.string(),
      z
        .union([
          z.string(),
          z.number(),
          z.boolean(),
          // "Cell is one of" — what a multiple `Chips` writes. Empty = filter off.
          z.array(z.union([z.string(), z.number(), z.boolean()])),
        ])
        .nullable(),
    )
    .optional(),
  /**
   * Page the grid instead of one endless scroll region. Defaults to
   * auto-enabling past 200 rows; set `false` to force the scroll region.
   */
  pagination: z.boolean().optional(),
  /** Row height: 38px by default, `compact` 32px, `comfortable` the dashboard's 42px. */
  density: z.enum(["comfortable", "compact"]).optional(),
  /** Row field holding the stable row id. Defaults to `id`. */
  rowId: z.string().optional(),
  /** Chain run when a row is clicked; params may reference `$row` / `$rowIndex`. */
  onRowClick: actionChainSchema.optional(),
  /**
   * Id of the row to highlight, usually the open Drawer's route param
   * (`{ "$state": "/route/params/<param>" }`).
   */
  selectedId: z.union([z.string(), z.number()]).nullish(),
  /**
   * Phone layout (below 768px). `list` renders one card row per record;
   * `scroll` keeps the grid with horizontal scroll. Defaults to `list`, or to
   * `scroll` when the table has row actions but no `onRowClick`.
   */
  mobile: z.enum(["list", "scroll"]).optional(),
  /** Which columns fill the phone row. Defaults to the first text and status columns. */
  mobileFields: z
    .object({
      title: z.string(),
      subtitle: z.string().optional(),
      meta: z.union([z.string(), z.array(z.string())]).optional(),
      status: z.string().optional(),
    })
    .optional(),
  /** Shown instead of the grid when there are no rows. Overrides `emptyMessage`. */
  emptyState: z
    .object({
      icon: iconName.optional(),
      title: z.string(),
      body: z.string().optional(),
    })
    .optional(),
});

const formFieldSchema = z.object({
  /** `$`-prefixed names are reserved runtime slots under `/forms/<id>/` —
   * `$error` holds the inline mutate failure, and a field stored there would
   * render as (and be clobbered by) the failure state. */
  name: z.string().regex(/^[^$]/, "field names must not start with '$' (reserved)"),
  label: z.string().optional(),
  /** `text` is a multi-line variant of `string` (textarea). `file` attaches agent-fs files. */
  kind: z.enum(["string", "text", "number", "boolean", "date", "enum", "file"]).optional(),
  /** Required for `kind: "enum"`. */
  options: z.array(z.string()).optional(),
  placeholder: z.string().optional(),
  required: z.boolean().optional(),
  /** `kind: "file"` — absolute agent-fs folder uploads land in. Required unless `source: "pick"`. */
  dir: z.string().optional(),
  /** `kind: "file"` — file-input accept list, e.g. `[".pdf", "image/*"]`. */
  accept: z.array(z.string()).optional(),
  /** `kind: "file"` — several files; `$form.<name>` is then an array of paths. */
  multiple: z.boolean().optional(),
  /** `kind: "file"` — `upload` (default) a new file, `pick` an existing one, or `both`. */
  source: z.enum(["upload", "pick", "both"]).optional(),
  /**
   * Desktop layout: the form is two columns. `text` and `file` fields span the
   * row by default, every other kind takes one column. `span` overrides that.
   */
  span: z.enum(["half", "full"]).optional(),
  /** `kind: "text"` — minimum height in lines; the box still grows with longer text. */
  rows: z.number().int().min(1).max(20).optional(),
  /**
   * `kind: "text"` — height cap in lines: the box grows with its text up to it,
   * then scrolls inside. `rows` equal to `maxRows` gives a fixed height.
   */
  maxRows: z.number().int().min(1).max(20).optional(),
});

const formProps = z.object({
  /** Field values live in json-render state under `/forms/<id>/<field>`. */
  id: z.string(),
  title: z.string().optional(),
  fields: z.array(formFieldSchema),
  submitLabel: z.string().optional(),
  /**
   * Submit button placement: `start` (default) left on its own row, `end`
   * right-aligned on its own row, `inline` inside the bottom-right corner of
   * the last field's box when that field is `kind: "text"` (a chat-style send
   * button; any other last field falls back to `end`).
   */
  submitAlign: z.enum(["start", "end", "inline"]).optional(),
  /**
   * Chat-box keys: Enter in a `text` field submits, Shift+Enter adds a new line.
   * Off by default (Enter adds a new line).
   */
  submitOnEnter: z.boolean().optional(),
  /**
   * Prefill: `{ <field>: value }`, usually bound to a row (`{ "$state": "/queries/q/data/0" }`).
   * Written into the fields on mount; a later change re-seeds only fields the user has not
   * edited. Set `resetKey` so an edit dialog opened for another row shows that row.
   */
  initialValues: z.record(z.string(), z.unknown()).optional(),
  /**
   * Row identity for `initialValues`, usually the row id. When it changes, every field
   * re-seeds and unsaved edits from the previous row are dropped.
   */
  resetKey: z.union([z.string(), z.number()]).optional(),
  /** Action chain run on submit; params may reference `$form`. */
  onSubmit: actionChainSchema,
});

const drawerProps = z.object({
  /**
   * Route param driving the open state: the drawer is open exactly when
   * `/route/params/<param>` is set. Opening = an `app.navigate` that sets the
   * param; the built-in close button navigates with the param removed
   * (history REPLACE, so Back never returns to a dismissed drawer).
   */
  param: z.string(),
  title: z.string().optional(),
  description: z.string().optional(),
  side: z.enum(["right", "left"]).optional(),
  size: z.enum(["sm", "md", "lg", "xl"]).optional(),
  /**
   * `sheet` (default) slides over the page. `split` renders an inline right
   * pane beside the page canvas, with a draggable edge whose width is kept
   * per viewer; below md it is the sheet. At most one per page.
   */
  presentation: z.enum(["sheet", "split"]).optional(),
  /**
   * Buttons in a sticky footer. Same shape and confirm rules as Table
   * `rowActions` (destructive variants confirm; an `app.mutate` delete always
   * confirms), minus `placement`. Chains have no `$row`; read the open record
   * with `$state` (e.g. `/route/params/<param>`).
   */
  actions: z.array(tableRowActionSchema.omit({ placement: true })).optional(),
});

const dialogProps = z.object({
  /**
   * Route param driving the open state, the same contract as `Drawer.param`:
   * open exactly while `/route/params/<param>` is set; closing removes it.
   */
  param: z.string(),
  title: z.string().optional(),
  description: z.string().optional(),
  size: z.enum(["sm", "md", "lg"]).optional(),
  /** Footer buttons, the same shape and confirm rules as Drawer `actions`. */
  actions: z.array(tableRowActionSchema.omit({ placement: true })).optional(),
});

const detailListProps = z.object({
  /** Usually `{ "$state": "/queries/<name>/data/0" }` — one record object. */
  data: z.record(z.string(), z.unknown()).nullish(),
  fields: z.array(detailListFieldSchema).min(1),
  /** Shown while `data` is null/undefined (query loading or no match). */
  emptyMessage: z.string().optional(),
  /** Label/value pairs flow into 1 (default) or 2 columns. */
  columns: z.union([z.literal(1), z.literal(2)]).optional(),
  /**
   * Usually `{ "$state": "/queries/<name>/loading" }` — skeleton fields while
   * true and `data` is still missing, instead of a premature `emptyMessage`.
   */
  loading: z.boolean().optional(),
});

const kanbanColumnSchema = z.union([
  z.string(),
  z.object({
    /** Value stored in `columnField` for cards in this column. */
    id: z.string(),
    /** Header label; defaults to `id`. */
    label: z.string().optional(),
  }),
]);

const kanbanProps = z.object({
  /** Usually `{ "$state": "/queries/<name>/data" }` — one card per row. */
  data: z.array(z.record(z.string(), z.unknown())).optional(),
  /** Usually `{ "$state": "/queries/<name>/loading" }`. */
  loading: z.boolean().optional(),
  /** Row field holding the card's column (usually an enum column). */
  columnField: z.string(),
  /** Columns in display order. Rows whose value matches none are not shown. */
  columns: z.array(kanbanColumnSchema).min(1),
  /** Row field rendered as the card title. */
  titleField: z.string(),
  /** Extra fields shown under the title, with Table column kinds. */
  cardFields: z.array(detailListFieldSchema).optional(),
  /** Row field holding the stable card id. Defaults to `id`. */
  idField: z.string().optional(),
  /**
   * Chain run when a card is dropped in another column. `$row` is the moved
   * row with `columnField` already set to the destination column. Omit it and
   * the board is read-only (no drag).
   */
  onMove: actionChainSchema.optional(),
  /** Chain run when a card is clicked; params may reference `$row`. */
  onCardClick: actionChainSchema.optional(),
});

const calendarProps = z.object({
  /** Usually `{ "$state": "/queries/<name>/data" }` — one event per row. */
  data: z.array(z.record(z.string(), z.unknown())).optional(),
  /** Usually `{ "$state": "/queries/<name>/loading" }`. */
  loading: z.boolean().optional(),
  /** Row field with the event start (ISO date/datetime or epoch ms). */
  startField: z.string(),
  /** Row field with the event end. Omitted → single-day events on `startField`. */
  endField: z.string().optional(),
  /** Row field rendered as the event label. */
  titleField: z.string(),
  /** Row field holding the stable event id. Defaults to `id`. */
  idField: z.string().optional(),
  /** Chain run when an event is clicked; params may reference `$row`. */
  onSelect: actionChainSchema.optional(),
});

const contributionGraphProps = z.object({
  /** Usually `{ "$state": "/queries/<name>/data" }`. */
  data: z.array(z.record(z.string(), z.unknown())).optional(),
  /** Usually `{ "$state": "/queries/<name>/loading" }`. */
  loading: z.boolean().optional(),
  /** Row field with the date (ISO date/datetime or epoch ms). Defaults to `date`. */
  dateField: z.string().optional(),
  /** Numeric row field summed per day. Omitted → each row counts as 1. */
  countField: z.string().optional(),
  /** Trailing window in days, ending today. Defaults to 365. */
  days: z.number().int().min(7).max(730).optional(),
});

const cardGridFieldSchema = z.object({
  /** Property key in the bound row object. Meta fields render unlabeled, so there is no `label` prop. */
  key: z.string(),
  /**
   * One of `text`, `string`, `enum`, `number`, `boolean`, `date` (smart
   * relative time), `badge` (status pill), `link` (smart link chip) or `json`
   * (truncated single-line preview). Without a kind, an object/array value renders like `json`.
   */
  kind: z
    .enum(["text", "string", "number", "boolean", "date", "badge", "enum", "link", "json"])
    .optional(),
  /** For `kind: "badge"` — value → badge tone. Falls back to `neutral`. */
  tones: z.record(z.string(), z.enum(BADGE_TONES)).optional(),
  ...linkOptions,
});

const cardGridProps = z.object({
  /** Usually `{ "$state": "/queries/<name>/data" }`. */
  data: z.array(z.record(z.string(), z.unknown())).optional(),
  /** Row field rendered as the card title. */
  titleKey: z.string(),
  /**
   * Row field holding an absolute http(s) image URL. Omit it for cards with
   * no image tile; when set, any other per-row value or a failed load
   * renders a placeholder tile.
   */
  imageKey: z.string().optional(),
  /** Secondary metadata rendered under the title (e.g. created date, author), side by side on one line. */
  fields: z.array(cardGridFieldSchema).optional(),
  /** Same responsive shorthand as `Grid.columns` (default `{ base: 1, sm: 2, md: 3 }`). */
  columns: gridColumnsSchema.optional(),
  /** Action chain run when a card is clicked. Params may reference `$row` / `$rowIndex`. */
  onClick: actionChainSchema.optional(),
  /** Usually `{ "$state": "/queries/<name>/loading" }`. */
  loading: z.boolean().optional(),
  /** Usually `{ "$state": "/queries/<name>/error" }`. */
  error: z.string().nullish(),
  emptyMessage: z.string().optional(),
});

const approvalProps = z.object({
  /** The approval request id, usually `{ "$state": "/actions/<name>/result/requestId" }`. Empty renders nothing. */
  requestId: z.string(),
  /** After resolution, show the answers (default true). False shows only the outcome line. */
  showResolved: z.boolean().optional(),
  /** Questions only, without the card chrome. */
  compact: z.boolean().optional(),
  /** Chain run once when this page sees the request leave `pending`. Params may use `$chain`: `status`, `responses`, `resolvedBy`. */
  onResolved: actionChainSchema.optional(),
});

const elementRefProps = z.object({
  app: z.string().optional(),
  element: z.string(),
  props: z.record(z.string(), z.unknown()).optional(),
  instanceKey: z.string().optional(),
});

const elementSlotProps = z.object({});

/** Keys an `Input` can bind a chain to, as `onKeyDown:<Key>` props. */
export const INPUT_KEYS = [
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
] as const;
export type InputKey = (typeof INPUT_KEYS)[number];
const optionalChain = actionChainSchema.optional();
const inputKeyChains = Object.fromEntries(
  INPUT_KEYS.map((key) => [`onKeyDown:${key}`, optionalChain]),
) as Record<`onKeyDown:${InputKey}`, typeof optionalChain>;

const inputProps = z.object({
  /** Page-local id `ui.focus` targets; inside a `repeat`, `ui.focus` adds the item index. */
  id: z.string().optional(),
  /** The text. Bind it two-way with `{ "$bindState": "/local/..." }` or `{ "$bindItem": "" }`. */
  value: z.string().optional(),
  label: z.string().optional(),
  placeholder: z.string().optional(),
  type: z.enum(["text", "password"]).optional(),
  inputMode: z.enum(["text", "numeric", "tel", "email", "url", "search"]).optional(),
  autoComplete: z.enum(["off", "one-time-code"]).optional(),
  maxLength: z.number().int().min(1).max(10000).optional(),
  /** `cell`: a square, centered, single-character box (OTP digits). */
  size: z.enum(["default", "cell"]).optional(),
  /** Select the whole value on focus, so typing replaces it. */
  selectOnFocus: z.boolean().optional(),
  disabled: z.boolean().optional(),
  /** Runs after every edit; `{ "$chain": "value" }` is the new text. */
  onInput: optionalChain,
  /** Runs instead of the browser paste; `{ "$chain": "text" }` is the pasted text. */
  onPaste: optionalChain,
  /** `onKeyDown:<Key>` runs instead of that key's browser default. */
  ...inputKeyChains,
});

/** SVG paint: the chart palette plus surface tokens. No raw colors, so no `url(...)`. */
const svgPaint = z.enum([...CHART_COLORS, "foreground", "background", "border", "none"]);
const svgStroke = {
  stroke: svgPaint.optional(),
  strokeWidth: z.number().min(0).max(100).optional(),
  opacity: z.number().min(0).max(1).optional(),
};

const svgProps = z.object({
  /** Drawing width in user units (the viewBox), required on the outer Svg; it scales to its container. */
  width: z.number().positive().max(10000).optional(),
  height: z.number().positive().max(10000).optional(),
  /** Offset of a nested Svg inside its parent Svg. */
  x: z.number().optional(),
  y: z.number().optional(),
  /** Accessible name; without it the drawing is decorative. */
  label: z.string().optional(),
});

const rectProps = z.object({
  x: z.number(),
  y: z.number(),
  width: z.number(),
  height: z.number(),
  rx: z.number().min(0).optional(),
  fill: svgPaint.optional(),
  ...svgStroke,
  /** Hover tooltip. */
  title: z.string().optional(),
});

const lineProps = z.object({
  x1: z.number(),
  y1: z.number(),
  x2: z.number(),
  y2: z.number(),
  dashed: z.boolean().optional(),
  ...svgStroke,
});

/** SVG path data: commands and numbers only (checked again by the validator and renderer). */
export const SVG_PATH_DATA = /^[MmLlHhVvCcSsQqTtAaZz0-9eE.,\s+-]*$/;
const pathProps = z.object({
  d: z.string().max(10000),
  fill: svgPaint.optional(),
  ...svgStroke,
});

const circleProps = z.object({
  cx: z.number(),
  cy: z.number(),
  r: z.number().min(0),
  fill: svgPaint.optional(),
  ...svgStroke,
  title: z.string().optional(),
});

const svgTextProps = z.object({
  x: z.number(),
  y: z.number(),
  text: z.string(),
  anchor: z.enum(["start", "middle", "end"]).optional(),
  size: z.number().min(6).max(96).optional(),
  weight: z.enum(["normal", "bold"]).optional(),
  fill: svgPaint.optional(),
});

/** `ui.set` — write a value to page-local state (`/local/<name>/...`). */
export const uiSetActionSchema = z.object({
  path: z.string(),
  value: z.unknown(),
});

/** `ui.focus` — focus the `Input` with this `id` (plus the repeat `index` inside a `repeat`). */
export const uiFocusActionSchema = z.object({
  id: z.string(),
  index: z.number().int().optional(),
});

/** `ui.when` — continue the chain only when `value` equals `eq` (or is truthy without `eq`). */
export const uiWhenActionSchema = z.object({
  value: z.unknown(),
  eq: z.union([z.string(), z.number(), z.boolean(), z.null()]).optional(),
});

export type TableColumn = z.infer<typeof tableColumnSchema>;
export type TableRowAction = z.infer<typeof tableRowActionSchema>;
export type TableBulkAction = z.infer<typeof tableBulkActionSchema>;
export type TableRowActionConfirm = z.infer<typeof tableRowActionConfirmSchema>;
export type FormField = z.infer<typeof formFieldSchema>;
export type ActionChain = z.infer<typeof actionChainSchema>;
export type TableFilters = z.infer<typeof tableProps>["filters"];
export type GridColumns = z.infer<typeof gridProps>["columns"];
export type TabsTab = z.infer<typeof tabsTabSchema>;
export type AccordionItem = z.infer<typeof accordionItemSchema>;
export type SelectOption = z.infer<typeof selectOptionSchema>;
export type DetailListField = z.infer<typeof detailListFieldSchema>;
export type CardGridField = z.infer<typeof cardGridFieldSchema>;
export type DrawerProps = z.infer<typeof drawerProps>;
export type KanbanColumn = z.infer<typeof kanbanColumnSchema>;
export type ChipOption = z.infer<typeof chipOptionSchema>;
export type DrawerAction = NonNullable<z.infer<typeof drawerProps>["actions"]>[number];
export type MetricTrend = z.infer<typeof metricTrendSchema>;
export type ChartProps = z.infer<typeof chartProps>;
export type DateRangeProps = z.infer<typeof dateRangeProps>;
export type TimelineProps = z.infer<typeof timelineProps>;
export type LogStreamProps = z.infer<typeof logStreamProps>;
export type ChartColor = (typeof CHART_COLORS)[number];
export type UiToastParams = z.infer<typeof uiToastActionSchema>;

// ─── Catalog ────────────────────────────────────────────────────────────────

/**
 * The plain catalog spec (zod prop/param schemas + slots + descriptions),
 * exported separately from `swarmCatalog` so `scripts/generate-catalog-schema.ts`
 * can serialize it (via `z.toJSONSchema`) into `src/apps/catalog.generated.json`
 * — the artifact the API server's page validator consumes. Root `src/` must not
 * import this module directly (React peer dep via `@json-render/react`).
 * If you change any schema here, re-run `bun run generate:catalog-schema`.
 */
export const swarmCatalogSpec = {
  components: {
    Stack: {
      props: stackProps,
      slots: ["default"],
      description:
        "THE primary layout primitive \u2014 a flex column (default) or row of its children. `gap`/`padding` use the shared spacing scale (none|xs|sm|md|lg|xl, default gap md); `align` is the cross axis, `justify` the main axis, `wrap` lets a row reflow. For rows, set `collapseBelow` (sm|md|lg) so the row stacks vertically on narrow viewports \u2014 filter bars should always set it. `motion` (rise|fade|none, default rise) is the entrance of the direct children on first paint: a 200ms fade plus a 4px rise, staggered 30ms; it never replays on data polls, nested Stacks inherit the parent's entrance, and reduced-motion viewers get a short fade. Use this as the page root and for every section; `Container` is the legacy 2-prop alias kept for older pages. `fill: true` makes this Stack grow to fill the remaining height of a `fill`-aware parent instead of sizing to content — chain it from the page root down to a scrolling leaf to build a viewport-height layout with no page scroll; a non-`fill` sibling keeps its natural height and the `fill` sibling absorbs whatever is left. `maxWidth` (px, or sm|md|lg|xl|2xl) caps the width and centers the Stack, e.g. a centered prompt column.",
    },
    Grid: {
      props: gridProps,
      slots: ["default"],
      description:
        "Responsive grid of equal-width cells, one per child. `columns` is either a single count (1-6) — responsive shorthand: 1 column on phones, 2 from `sm`, the count from `md` up — or a per-breakpoint object `{ base, sm, md, lg }` (default `{ base: 1, md: 2, lg: 3 }`). Prefer this over a wrapping Stack for card strips and metric tiles.",
    },
    Split: {
      props: splitProps,
      slots: ["default"],
      description:
        "Two-pane layout. POSITIONAL children: the FIRST child is the left pane, the SECOND is the right pane, and any further children stack inside the right pane. `ratio` sizes them (1-1|1-2|2-1|1-3|3-1, default 2-1 = wide left). Below `collapseBelow` (sm|md|lg, default md) the panes stack vertically; `reverse` only flips that stacked order (right pane first on narrow screens). `fill: true` makes this Split grow to fill the remaining height of a `fill`-aware parent (same contract as `Stack.fill`) — both panes stretch to the full row height, so nesting a `fill` Split inside one pane of another `fill` Split is the standard way to build a 3+ column viewport-height layout (ratio is only ever 2 panes).",
    },
    Divider: {
      props: dividerProps,
      description:
        'Rule between sections, optionally with a centered `label` (e.g. `"Filters"`). `orientation: "vertical"` draws it between the items of a row `Stack`, as tall as the row.',
    },
    Accordion: {
      props: accordionProps,
      slots: ["default"],
      description:
        'Grouped collapsible sections. POSITIONAL children like Tabs: children[i] is the body of items[i], so declare exactly as many children as items, in the same order. `items: [{ key, title, description?, icon? }]`. `type: "single"` (default) keeps at most one item open (opening one closes the others, and the open one can be closed); `"multiple"` lets several open. The open keys are client state at `{ "$state": "/ui/<id>/open" }` (an array); `defaultOpen` lists the keys open on first render. Bodies mount only while open. For one collapsible block use `Section collapsible`.',
    },
    Tabs: {
      props: tabsProps,
      slots: ["default"],
      description:
        'Tabbed sections. POSITIONAL children: children[i] is the body of tabs[i], so declare exactly as many children as tabs, in the same order. Only the active tab is visible but every child stays mounted, so polled Tables in background tabs keep their data warm. The active key is mirrored into state at `/ui/<id>/tab`, so other components can bind `{ "$state": "/ui/<id>/tab" }`. `defaultTab` picks the initial key (defaults to the first tab). Tab entries take an optional `icon` and `count` (a small count pill; a literal or a bound number). `variant: "segmented"` renders a compact segmented control instead of the tab strip (same state and warm panels). `fill: true` makes Tabs grow to the remaining height of a `fill`-aware parent and passes that height to the active panel, so a `fill` child (e.g. an ObjectEmbed) fills it.',
    },
    Container: {
      props: containerProps,
      slots: ["default"],
      description:
        "Legacy flex container (row/column + gap). Prefer `Stack`, which supports the full spacing scale plus alignment, wrapping and padding.",
    },
    Card: {
      props: cardProps,
      slots: ["default"],
      description:
        "Bordered card with optional title and description. `sticky: true` keeps it in view while the page scrolls (desktop only; it scrolls its own content past the viewport height): use it for a side panel next to a long table or list, in a `Grid` or row `Stack` column.",
    },
    Heading: {
      props: headingProps,
      description: "Text heading (h1/h2/h3).",
    },
    Text: {
      props: textProps,
      description: "Paragraph text.",
    },
    Markdown: {
      props: markdownProps,
      description:
        "Rendered markdown block — headings, lists, links, tables, fenced code. A link to a GitHub PR, issue, commit or repo, a dashboard task, agent, session or app, or an agent-fs file renders as a chip with an icon and a short label (`[text](url)` keeps its text). Use it for prose (about/help sections, instructions); use `Text` for a single plain paragraph.",
    },
    SearchInput: {
      props: searchInputProps,
      description:
        'Free-text search box. Writes the debounced (~200ms) query into state at `/ui/<id>/value`; bind it into a Table with `"search": { "$state": "/ui/<id>/value" }`. Purely client-side \u2014 it filters rows the page already polled, it does not re-run the query. `shortcut` (usually `"/"`) shows a keycap hint and focuses the field when pressed outside a text field.',
    },
    Select: {
      props: selectProps,
      description:
        'Dropdown filter/picker. `options` are plain strings or `{ value, label?, icon?, hint? }` objects. Writes the chosen value into state at `/ui/<id>/value` (clearing writes `null`); bind it into a Table with `"filters": { "<column>": { "$state": "/ui/<id>/value" } }`. `clearable` (default true) shows a clear button. `searchable` (default true) shows a type-to-filter field with fuzzy matching; `false` gives a plain dropdown; `searchPlaceholder` sets its hint. `multiple` picks several: the value is a string array (empty = nothing picked), which a Table filter reads as "cell is one of". `defaultValue` seeds `/ui/<id>/value` the first time it is read, before any interaction (a one-entry array with `multiple`).',
    },
    NumberInput: {
      props: numberInputProps,
      description:
        "Labelled numeric text field (decimal keyboard on touch devices, no debounce). Writes the parsed number into state at `/ui/<id>/value` on every change, or `null` when the field is empty; non-numeric text (a bare '-' mid-edit, letters) leaves the stored value untouched until it parses. `min`/`max` clamp the stored value, and the visible text snaps to that clamped value when the field loses focus.",
    },
    Input: {
      props: inputProps,
      description:
        'Low-level text field. `value` binds two-way to page-local state: `{ "$bindState": "/local/<name>/..." }`, or `{ "$bindItem": "" }` inside a `repeat` over a `/local` list. `onInput` runs after every edit (`{ "$chain": "value" }` is the new text); `onPaste` replaces the browser paste (`{ "$chain": "text" }` is the clipboard text); `onKeyDown:<Key>` (Backspace, Delete, Enter, Escape, Tab, ArrowLeft, ArrowRight, ArrowUp, ArrowDown, Home, End) replaces that key\'s default. `id` is what `ui.focus` targets. `size: "cell"` is a square one-character box; `selectOnFocus` selects the value so typing replaces it.',
    },
    Button: {
      props: buttonProps,
      description:
        'Interactive button. Wire to actions via `on.press`. `variant: "destructive-outline"` is the canonical red-outlined destructive look (standalone deletes should use it, not solid red). `disabled` accepts a constant or a bound boolean; `busyWith: "<actionName>"` swaps the label for a spinner (presses ignored) while that custom action is running, then shows a check plus `successLabel` for ~1.5s when it finishes ok. `icon` + `iconPosition` (start|end) add an icon from the curated set; `size` sm|default|lg. `shortcut` (one key, e.g. `"n"`) shows a keycap inside the button and presses it from anywhere on the page (not while typing in a field, not with Ctrl/Cmd/Alt). `hint` is a hover tooltip.',
    },
    Metric: {
      props: metricProps,
      description:
        'Stat tile (the dashboard `StatPanel`): label, value, optional `detail` line and `trend: { direction: "up"|"down"|"flat", label }` (arrow plus success/error/muted text). Both stay on one line: with a `trend`, `detail` shows in the trend\'s tooltip; alone it ellipsizes, so keep it short. `icon` adds a tile tinted by `tone` (neutral|success|active|error|info|pending|warning|paused); `info` is a one-sentence explanation in a tooltip next to the label. Bind `loading` to the backing query (`{ "$state": "/queries/<name>/loading" }`) to show a skeleton instead of a blank value while it loads; an empty value renders an em dash. `sparkline` draws a small trend line under the value, in the `tone` color: an array of numbers (`null` is a gap), or rows (bind `{ "$state": "/queries/<name>/data" }`) read through `sparklineKey`. Fewer than two points draws nothing. `format` number | currency (`currency`, ISO code, default USD) | percent (values are ratios, 0.42 = 42%) formats a numeric `value`, the same contract as Chart; a string value shows as is.',
    },
    Chart: {
      props: chartProps,
      description:
        'Line, area or bar chart over rows. Bind `data`/`loading`/`error` to a named query like Table. `x` is the row field on the x axis: `xType: "category"` (default) keeps row order, `"time"` parses ISO dates or epoch ms, sorts the rows and labels ticks as dates (rows whose `x` does not parse are dropped). `series: [{ key, label?, color? }]` (1-8) plots numeric row fields; `color` is chart-1..chart-5, primary, success, warning, error, info or muted (default palette, in order: primary, chart-2..chart-5). `stacked` stacks area and bar series (lines never stack). `format` number (default) | currency (`currency`, ISO code, default USD) | percent (values are ratios, 0.42 = 42%) shapes axis ticks and the tooltip. Hover shows a tooltip with every series; the legend shows with two or more series (`legend` forces it on or off). `kind: "pie"` or `"donut"` takes exactly one series: `x` is the slice label, each row with a positive value is a slice labelled with its share, the tooltip shows the value in `format` plus the share, and the legend defaults on (`xType` and `stacked` do not apply). `height` px (120-640, default 240). No rows renders `emptyMessage` (default "No data yet"). Wrap it in a `Card` for a title.',
    },
    Alert: {
      props: alertProps,
      description:
        "Status-toned inline alert. `icon` overrides the tone's default icon. `actionLabel` adds a button inside the callout that emits the element's `press` event (wire it with `on.press`).",
    },
    Badge: {
      props: badgeProps,
      description:
        "Small chip. `variant`: `tag` (default, the uppercase status chip with a tone dot), `status` (11px sentence-case pill with a dot or icon), `count` (compact rounded numeric pill), `beta` (the BETA tag; `hint` is its tooltip). `tone` is neutral|success|active|error|info|pending|warning|paused; `icon` replaces the dot. `status` takes a lifecycle value (pending, in_progress, completed, failed, cancelled, paused, ...) and renders the dashboard status chip with its icon and label \u2014 any other value falls back to a toned pill showing `text`. `hint` adds a hover tooltip.",
    },
    Icon: {
      props: iconProps,
      description:
        "One icon from the curated lucide set (`plus`, `refresh-cw`, `search`, `filter`, `download`, `upload`, `external-link`, `copy`, `check`, `x`, `trash-2`, `pencil`, `eye`, `calendar`, `clock`, `user`, `users`, `bot`, `git-pull-request`, `git-branch`, `github`, `slack`, `mail`, `link`, `file-text`, `folder`, `database`, `zap`, `sparkles`, `flag`, `star`, `tag`, `alert-triangle`, `info`, `circle-check`, `trending-up`, `trending-down`, `dollar-sign`, `activity`, `rocket`). The same names work on every `icon` prop (Button, Badge, Metric, Alert, Tabs entries, Chips options, EmptyState, Table columns, row actions and Drawer actions). Decorative unless `label` is set. `size` sm|md|lg, `tone` default|muted|success|warning|error|info.",
    },
    Progress: {
      props: progressProps,
      description:
        'Progress readout. `value` against `max` (default 100), usually bound to state. `variant: "bar"` (default) is a toned bar (`tone` neutral|success|active|error|info|pending|warning|paused) with an optional `label` above it; `"ring"` is the dashboard progress ring (done arc). `showValue` (default true) prints the percent (bar) or `value / max` (ring).',
    },
    EmptyState: {
      props: emptyStateProps,
      description:
        "Centered empty state: `icon` (curated set, default inbox), `title`, optional `body`. `actionLabel` adds a button that emits the element's `press` event — wire it with `on.press` like a Button.",
    },
    CopyButton: {
      props: copyButtonProps,
      description:
        "Copies `value` to the clipboard; the icon swaps to a check on copy. `label` is the visible text; without it the button is icon-only.",
    },
    Kbd: {
      props: kbdProps,
      description:
        'Keycaps for a keyboard shortcut, one per entry in `keys` (e.g. `["⌘", "K"]`). Display only.',
    },
    Skeleton: {
      props: skeletonProps,
      description:
        "Loading placeholder. `shape`: `line` (text lines), `block` (one box, `height` in px, default 128), `rows` (table-like rows), `metric` (stat tiles), `card` (a card sketch). `count` repeats lines, rows or tiles. Pair with `visible` on a query's `loading` state.",
    },
    Spinner: {
      props: spinnerProps,
      description:
        'Inline busy indicator with `role=status`. `variant` ring|ellipsis|bars (default: the dashboard spinner), `size` sm|md, `label` shown next to it (and its accessible name; defaults to an sr-only "Loading").',
    },
    OnEnter: {
      props: onEnterProps,
      description:
        'Renders nothing. Runs its `on.enter` chain once when mounted, and again each time the resolved `deps` value changes (`{ "$state": "/route" }` re-runs it on every page or route-param change). `everyMs` also re-runs it on an interval while the tab is visible, skipping a tick while the previous run is still going. Unlike `watch`, a state write by a step does not cancel the remaining steps.',
    },
    AvatarStack: {
      props: avatarStackProps,
      description:
        "Overlapping initials avatars for `users` (display names), up to `max` (default 4) then a `+N` count; hover lists every name.",
    },
    Section: {
      props: sectionProps,
      slots: ["default"],
      description:
        "Titled section around its children: `title`, optional `description`. `collapsible` folds the body under a toggle header (`defaultOpen`, default true).",
    },
    Chips: {
      props: chipsProps,
      description:
        'Toggle chips for quick filters. `options` are strings or `{ value, label?, icon? }`. Writes the selection to `/ui/<id>/value`: one string or `null` (pressing the selected chip clears it), or with `multiple` a string array (empty = nothing picked). Bind it into a Table with `"filters": { "<column>": { "$state": "/ui/<id>/value" } }` — an array filter matches rows whose cell is one of the values. `label` names the group for screen readers.',
    },
    Table: {
      props: tableProps,
      description:
        'Data table. Bind `data`/`loading`/`error` to a named query (`/queries/<name>/...`); also bind `refreshing` to `/queries/<name>/fetching` so a poll or `app.refresh` over loaded rows shows a slim progress bar (`loading` alone is the first-load skeleton). `rowActions` chains receive `{ "$row": "<col>" }` (or `{ "$row": "" }` for the whole row) and `{ "$rowIndex": true }`. Destructive row actions always confirm via a dialog; override the copy with `confirm: { title, description, confirmLabel }`. `search` (case-insensitive substring across every listed column) and `filters` (per-column equality, `null`/`""` disables one; an array means "one of", which is what a multiple `Chips` writes, and an empty array disables it) narrow the polled rows client-side — bind them to a `SearchInput` / `Select` via `/ui/<id>/value`, or pin a constant (e.g. `"filters": { "pinned": true }`). Columns take `pinned: "left"|"right"` to survive horizontal scroll; `pagination` pages large row sets (auto past 200 rows); rows are 38px by default; `density: "compact"` makes them 32px and `"comfortable"` 42px. Column kinds: `status` (lifecycle values like pending/in_progress/completed/failed get the dashboard status icon, anything else a `tones` pill), `user` / `agent` (avatar + name), `relative` (smart time with the exact time on hover), `duration` (ms → 1m 23s), `progress` (bar, `max` default 100), `copy` (value + copy button), `switch` / `checkbox` (run the column\'s `onChange` chain with `$row` set to the new value; read-only without it), `link` (a smart link: a GitHub PR, issue, commit or repo URL or `owner/repo#N`, a dashboard task / agent / session / app URL or an agent-fs file renders as a chip with an icon and a short label; any other http(s) URL opens in a new tab as plain text), `json` (compact single-line `JSON.stringify` preview, truncated), `currency` (a number as money, ISO 4217 `currency`, default USD: `$1,234.50`) and `percent` (a ratio as a percent, 0.42 = 42%). Columns also take `align`, `truncate: "middle"` (ids, paths), a header `icon`, a header `hint` (a tooltip on the header; a label cut by the column width also shows in full on hover) and `tooltip` (a row field shown in a tooltip on the cell), and `format` — a `{{field}}` template (e.g. `"{{name}} · v{{version}}"`) that combines several row fields into one cell and overrides `key`/`kind` rendering on desktop and in the phone list (placeholder names match `[w.]+`, no hyphens or spaces; sorting uses the composed text; `search` and `filters` still read the column\'s `key`). `href` (a row field holding a URL) makes the cell a link to that URL while it shows its own text or `format` (`{ key: "number", format: "{{repo}}#{{number}}", href: "url" }`), and `linkLabel` (a `{{field}}` template) replaces the derived label of a link. `popover: { title?, fields, trigger? }` opens a popover from the cell on hover or focus (`trigger: "click"` for a click) that lists several fields of the row with the DetailList field shape (up to 12); on a cell with its own controls (link, copy, switch) a click popover opens from a separate Details button beside the content. In the phone list a link column renders as a chip under the row and a popover column gets a Details button (tap to open, whatever its `trigger`). `onRowClick` runs a chain with `$row` when a row is clicked — pair it with `app.navigate` + a Drawer and bind `selectedId` to the drawer param to highlight the open row. `rowId` names the id field (default `id`). Below 768px the table renders as a phone list (`mobile: "list"`, fields picked by `mobileFields: { title, subtitle?, meta?, status? }`); `mobile: "scroll"` keeps the grid. `emptyState: { icon?, title, body? }` replaces the empty message. Row actions take `icon` and `placement: "menu"` (collected into a More menu). `selectable: true` + `id` adds a leading checkbox column (select-all header over the rows left after `search`/`filters`, shift-click for a range); the selection is client state at `{ "$state": "/ui/<id>/selected" }` (an array of row ids by `rowId`), never a model write. `bulkActions` (same shape as `rowActions`, no `placement`, implies `selectable`) show a bar with the count, the buttons and Clear while rows are selected; chains have no `$row`, read the ids from that `$state` path, and the selection clears after the chain succeeds.',
    },
    Form: {
      props: formProps,
      description:
        'Field form. Two columns on desktop: short fields (string, number, date, enum, boolean) pair up, `text` and `file` fields span the row, and `span: "half" | "full"` on a field overrides that; order fields so related pairs sit side by side. `enum` fields are searchable. Values live in state under `/forms/<id>/<field>`; `onSubmit` chains receive `$form` (all collected values) and `$form: "<field>"` for one. `app.mutate` failures in the chain surface inline under the fields (not the page banner), and the submit button shows a pending spinner while the chain runs. `kind: "file"` attaches agent-fs files with the VIEWER\'s own agent-fs key (swarm default drive): `source: "upload"` (default) picks local files and uploads them on submit, before the chain, to `<dir>/<timestamp>-<id>-<n>-<name>` (unique per file, across fields and submits); `"pick"` opens a browser of `dir` (or `/`) to attach a file that already exists; `"both"` offers both. `$form.<name>` is the path, or an array of paths with `multiple: true`. `accept` filters the file picker. An upload failure stops the chain and keeps the values. After an `app.mutate` create step, later steps read the new row\'s id as `{ "$chain": "createdRowId" }` (to open it, or as an `app.action` session key); before one runs the key is null and its param is dropped. Use it, not `$state`: the renderer resolves a chain\'s `$state` reads when the form renders. Without an agent-fs connection the field shows a "Connect agent-fs" card, and a required file field disables submit. `submitAlign`: `start` (default), `end` (right on its own row) or `inline` (inside the bottom-right corner of a last `text` field, chat-style). `rows` on a `text` field sets its minimum height in lines and `maxRows` its cap (it grows with its text up to it, then scrolls; equal values fix the height). `submitOnEnter: true` makes Enter in a `text` field submit and Shift+Enter add a new line.',
    },
    Dialog: {
      props: dialogProps,
      slots: ["default"],
      description:
        'Route-driven modal, centered over the page, for short forms ("New item"). The same contract as Drawer: open exactly while the page route param named by `param` is set (open it with `app.navigate`, e.g. from a `headerActions` Button), a deep link opens it, and closing (the X, Escape, a click outside) clears the param. `size` sm|md (default)|lg. `actions` render in its footer with the Drawer confirm rules; read the record id with `{ "$state": "/route/params/<param>" }`. Children mount only while open. A Form inside closes nothing by itself: add an `app.navigate` step without the param after the write.',
    },
    Drawer: {
      props: drawerProps,
      slots: ["default"],
      description:
        'Route-driven slide-in side panel (sheet). Open exactly when the route param named by `param` is set \u2014 open it with `app.navigate` (e.g. a rowAction setting `{ "panel": { "$row": "id" } }`), and the URL stays shareable: a deep link with the param renders the drawer open, and closing it clears the param. Children mount only while open (a Table inside does NOT stay warm when closed \u2014 unlike Tabs). `side` right (default) or left; `size` sm|md|lg|xl: about 480/660/900/1010px at a 1440px viewport (md default), growing with the viewport up to 640/960/1280/1600px; full width on phones. `actions: [{ label, icon?, variant?, confirm?, actions }]` render in a sticky footer with the Table rowActions confirm rules (destructive variants confirm, an `app.mutate` delete always confirms); chains have no `$row`, so read the open record id with `{ "$state": "/route/params/<param>" }`. `presentation: "split"` renders it inline as a right pane beside the page instead of a sheet: the page canvas shrinks, the pane has a draggable edge (arrow keys too, double-click resets) and its width is kept per viewer; below 768px it is the sheet. At most one split Drawer per page; `side` does not apply to it.',
    },
    DetailList: {
      props: detailListProps,
      description:
        'Read-only label/value detail view for ONE record. Bind `data` to a single row \u2014 usually `{ "$state": "/queries/<name>/data/0" }` with a `$param`-filtered query. `fields` pick and format properties with the same kinds as Table columns (badge tones, relative dates) plus `status` (lifecycle chip), `user` (avatar + name), `relative` (smart time, exact on hover), `copy` (value + copy button), `link` (a smart link from the value, or from the row field named by `href`; `linkLabel` is a `{{field}}` template for its text), `code` (monospace block), `json` (collapsible JSON tree), and `currency` / `percent` (as Table columns, with `currency` the ISO 4217 code). Bind `loading` to the query (`/queries/<name>/loading`) for skeleton fields while it loads; `emptyMessage` shows when the record is genuinely missing.',
    },
    CardGrid: {
      props: cardGridProps,
      description:
        "Responsive grid of data-bound cards, one per row \u2014 the visual counterpart to `Table` for record browsers (projects, documents, media). Bind `data`/`loading`/`error` to a named query like Table. `titleKey` picks the row field shown as the card title. `imageKey` picks a row field holding an absolute http(s) image URL and adds an image tile to every card (a non-URL value or a failed load shows a placeholder); omit it for text-only cards. `fields` render as an unlabeled `\u00b7`-joined meta line under the title; each field's `kind` is one of `text`, `string`, `enum`, `number`, `boolean`, `date`, `badge` (with `tones`), `link` (a smart link chip, with `href` / `linkLabel` like a Table column) or `json`. `onClick` is an action chain (params may use `$row` / `$rowIndex`) dispatched on card click or Enter/Space, commonly `app.navigate` into a detail page. `columns` is the same responsive shorthand as `Grid.columns` (default `{ base: 1, sm: 2, md: 3 }`). Renders 200 cards at a time with a Show more button.",
    },
    Kanban: {
      props: kanbanProps,
      description:
        'Kanban board: one card per row, grouped into `columns` by the row\'s `columnField`. Bind `data`/`loading` to a named query. `titleField` is the card title; `cardFields` add label/value lines with the DetailList field kinds (badge tones, status, user, relative, copy, ...). Dragging a card to another column runs `onMove` with `$row` = the moved row, `columnField` already set to the new column — typically `[{ "action": "app.mutate", "params": { "model": "<m>", "op": "update", "rowId": { "$row": "id" }, "values": { "<columnField>": { "$row": "<columnField>" } } } }]`. Without `onMove` the board is read-only. `onCardClick` runs with `$row` (e.g. an `app.navigate` that opens a Drawer).',
    },
    Approval: {
      props: approvalProps,
      description:
        'One approval request (human-in-the-loop), answered in place as the viewer. Bind `requestId` to the id an `app.action` script returned (`{ "$state": "/actions/<name>/result/requestId" }`); an empty id renders nothing. It polls every 5s while the request is pending and stops once it resolves. A viewer whose role cannot answer, or whose answer the server refuses, gets a read-only card with an "Open in dashboard" link. `showResolved` (default true) shows the answers after resolution; `compact` drops the card chrome. `onResolved` runs once when the page sees the request leave `pending`, with `$chain` = `{ status, responses, resolvedBy }`; a request that was already resolved when the page loaded does not run it.',
    },
    Calendar: {
      props: calendarProps,
      description:
        "Read-only month calendar of rows. `startField` (and optional `endField`) hold dates; an event shows on every day it spans. `titleField` labels it. Has its own prev/next month controls; each Calendar keeps its own month. `onSelect` runs when an event is clicked, with `$row` (e.g. `app.navigate` to open a Drawer).",
    },
    ContributionGraph: {
      props: contributionGraphProps,
      description:
        "GitHub-style activity heatmap over the trailing `days` (default 365). Buckets rows by the calendar day of `dateField` (default `date`); each row counts 1, or sums `countField` when set. Read-only.",
    },
    Tree: {
      props: treeProps,
      description:
        'Collapsible tree view of a json-render flat element map. Bind `nodes` to a doc-shaped value (`{ root: string | string[], elements: Record<key,{type,children?}> }`) — usually `{ "$state": "/queries/<name>/data/0/<jsonColumn>" }`. Each row shows `key — type`; clicking one writes the node key to `/ui/<id>/value`, and the row bound to that path renders selected. A malformed or absent `nodes` value renders an empty state. Rows scroll inside a fixed-height viewport — `maxHeight` overrides the default `480px` — or set `fill: true` to grow inside a `fill`-aware parent and scroll within whatever height that gives it instead (ignores `maxHeight`). Outlines are cut at 2,000 rows with a notice; branches deeper than 32 levels keep a disabled chevron.',
    },
    Files: {
      props: filesProps,
      description:
        'agent-fs folder listing, read as the VIEWER with their own agent-fs key (Comb\'s connection), from the swarm\'s default drive. `path` is an absolute folder. `mode: "list"` (default) shows that folder; `"browser"` also opens subfolders, with crumbs that never go above `path`. Folders sort first. Clicking a file (or, in list mode, a folder) runs `onSelect` with `$row` = `{ path, name, type, size, modifiedAt }` (`type` is `file` or `directory`), usually an `app.navigate` that puts `$row.path` in a route param a `File` reads. `selectedPath` highlights that row. `upload: true` adds an Upload button and a drop zone that upload into the open folder with the viewer\'s key and refresh the list; a taken name asks Keep both or Skip. A viewer who has not connected agent-fs sees a "Connect agent-fs" card instead; access is whatever their drive membership allows. Rows scroll inside `maxHeight` (default 480px), or set `fill: true` to grow inside a `fill`-aware parent.',
    },
    File: {
      props: fileProps,
      description:
        'One agent-fs file, read as the VIEWER with their own agent-fs key, from the swarm\'s default drive. `path` is absolute, usually bound to a route param. Markdown renders (raw HTML shown as text), images show as `<img>` (SVG too, so scripts never run), PDFs open in the browser\'s viewer, video and audio play, CSV shows as a table, and text files (HTML included, as source) show their lines. Anything else shows Download and "Open in agent-fs". An empty `path` shows a "No file selected" state. Sizes to content; `height` fixes a scrolling box, `fill: true` grows inside a `fill`-aware parent. Not connected: a "Connect agent-fs" card.',
    },
    ObjectEmbed: {
      props: objectEmbedProps,
      description:
        "One board (Excalidraw) or sheet (formula grid) by `objectId`, editable in place by the viewer. Create the object with `ctx.boards.create` / `ctx.sheets.create` (or the board-* / sheet-* tools) on the swarm's shared drive and put its id here. Sheet edits and TSV pastes go to the server, which recalculates formulas; a formula cell shows its result and edits as its formula. A board autosaves 1.5 s after the last edit, and when someone else saved first it offers Keep mine / Take theirs. Both views poll every 4 s, so agent writes show up. A board opens zoomed to fit its whole content (never above 100%). `height` 160-1200 px (default 480); `fill: true` grows the embed to the remaining height of a `fill`-aware parent, with `height` as the minimum; `readOnly` disables edits; `tab` opens a sheet tab; `range` (e.g. `Tasks!B2:F20`) shows only that window. A missing object, or one off the shared drive, shows an error with a copy-id button.",
    },
    DateRange: {
      props: dateRangeProps,
      description:
        'Date range filter: preset buttons (`7d`, `30d`, `90d`, `mtd` month to date, `custom`) that write `/ui/<id>/from` and `/ui/<id>/to` as inclusive `YYYY-MM-DD` dates ending today. Bind query params to them with `{ "$state": "/ui/<id>/from" }`, so the query refetches when the range changes. `presets` picks and orders the buttons (default all five); `defaultPreset` is written on first load (default the first preset). `custom` opens two date inputs in a popover and applies when from is not after to.',
    },
    Timeline: {
      props: timelineProps,
      description:
        "Vertical event list over rows, newest first, grouped under day headings (Today, Yesterday, then dates). Bind `data`/`loading` to a named query like Table. `timeField` (ISO date or epoch ms; rows that do not parse are left out), `titleField`, optional `descriptionField`, and `statusField` with `tones` (value → pill tone, lifecycle values get the status chip) shape each event; `icon` replaces the marker dot. `onSelect` runs with `$row` and `$rowIndex` when an event is clicked. No rows renders `emptyMessage`.",
    },
    LogStream: {
      props: logStreamProps,
      description:
        'A log tail, not a table: one dense monospace line per entry, newest first, with the time (HH:mm:ss.SSS), a severity colour bar (OTel text or number), the service and the one-line body. Click a line to expand the full body, `attributesField` and `resourceField` as key/value lists, and a trace link that runs `onTrace` with `$row`. Virtualized and memoized, so tens of thousands of rows scroll smoothly; past `maxRows` (default 10,000) the oldest entries are dropped with a notice. `follow: true` keeps the newest entry in view; once the viewer scrolls down, a refresh that adds entries on top shows an "N new" pill. 480 px tall by default; `height` sets it, `fill: true` grows inside a `fill`-aware parent. Feed it from a query or an action result, and refresh with `OnEnter.everyMs` for a live tail.',
    },
    SchemaForm: {
      props: schemaFormProps,
      description:
        'Schema-driven props panel. Walks `schema.properties` and renders one control per property — text input (or a select when `enum` is present), number input, or switch — labelled by key with the property `description` as tooltip. Each field seeds from `value?.[key] ?? property.default`. On every field commit the draft object is written to `/ui/<id>/value` and the `onChange` chain is dispatched with `$form` = the current values and `{ "$value": true }` = the value just written (the whole merged doc when `baseDoc` is set; never read `/ui/<id>/value` with `$state` in `onChange`, the renderer resolves it before the commit and it is one edit stale). The draft rebuilds whenever the bound `schema` identity changes. With `baseDoc` (a `{ root, elements }` doc) and `nodeKey`, it edits `baseDoc.elements[nodeKey].props` and `/ui/<id>/value` holds the whole doc with the edit merged in, ready for one `app.mutate` (pass it as `{ "$value": true }`). At most 100 fields and 200 enum options render, and a `baseDoc` over 5,000 elements is refused. `fill: true` grows the field list to fill a `fill`-aware parent and scrolls internally instead of sizing to content — pair it with a `fill` sibling (e.g. Tree) in the same column Stack to split the available height evenly between them.',
    },
    SessionThread: {
      props: sessionThreadProps,
      description:
        'A chat on an app page, rendered as the dashboard\'s session conversation (the same turn timeline and composer as the "Session about this page" panel). The session is found by key, not stored in a row: the server keys each task an `app.action` step creates as `task:app:<appId>:<sessionKey>:user:<viewer>`, and the thread shows the viewer\'s newest session with that key. The viewer must have an identity: with none picked the composer is disabled. `scope: "shared"` (one session for everyone) comes in a follow-up PR and is rejected today. A person bubble shows the `message` of an app-action input (cut at 4,000 characters), not the whole agent prompt. Sending routes three ways: no session yet → run `onDispatch`, whose `app.action` creates the session\'s root task; a task in the session not finished → the shared composer steers the newest unfinished task on any agent (steering source `app-page`; Queue, or Interrupt where the harness supports it); every task finished → run `onDispatch` again, chaining off the newest task via `"parentTaskId": { "$chain": "leafTaskId" }`. `$chain.leafTaskId` is `null` when there is no session, and a null `$chain` key drops the param, so one `onDispatch` covers the first message and follow-ups. Each `app.action` step is sent with the session and `followUp: false` (unless it sets `followUp` itself), so the Lead adds no review task. A chain elsewhere can start the session for the viewer before the thread mounts: an `app.action` step with `session: { key: <this sessionKey> }` (e.g. a create form that sends the idea, then navigates here) creates the root, and the thread shows it as its first message with no second send. Messages are text only (no mic) unless `attachments` is set: then the composer takes files (attach button, drag and drop, paste) within its `accept`, `maxFiles` and `maxBytes`; a refused file gets an error line for its type, size or the count. On send the files upload create-only with the viewer\'s agent-fs key to `<dir>/<timestamp>-<id>-<n>-<name>`, then `onDispatch` runs with `$form = { message, attachments: [{ path, name, mimeType, size }] }`; a failed upload sends nothing and keeps the text and files. While the viewer\'s browser has no agent-fs key, a box above the composer gives the steps to connect, with a Connect Files button. A message with files always goes as a follow-up, never a steer. A person bubble shows the `attachments` of its app-action input as chips (images with a thumbnail) that open the file. After each send the composer stays busy until the new task shows up (at most 30 s). "New session" starts over: the next message creates a new root, and the older session is no longer shown. The composer draft is mirrored to `/ui/<id>/value` (namespaced per instance inside an element). The thread is 420 px tall; `fill: true` fills a `fill`-aware parent instead, with the timeline scrolling inside it and the composer pinned to the bottom.',
    },
    PageFrame: {
      props: pageFrameProps,
      description:
        'A live swarm Page: the same body `/pages/<pageId>` shows, clickable. An HTML page runs in a sandboxed iframe (scripts, forms and popups, never top navigation); a JSON page renders inline. It checks the page every 3 s and reloads by itself when the page changes (a new version, a restore, a theme switch), with no viewer action; a reload resets scroll and any state inside the page. Bind `pageId` to a row or route param (`{ "$state": "/queries/<name>/data/0/pageId" }`). The viewer needs read access to the page: an authed page launches a page session for them, a password page asks for the password. `device: "mobile"` narrows the frame to 390 px, so the page\'s own media queries see a phone (a JSON page follows the dashboard viewport instead). 640 px tall by default; `height` sets it, `fill: true` grows inside a `fill`-aware parent. An empty `pageId` shows "No page selected". Inside an app, an HTML page gets `window.appContext` (see the apps skill, "Pages inside an app"): it reads the route, theme, `params` and the `expose`d state, runs the `actions` listed here as the viewer, navigates the app, gets a short-lived URL for the `files` listed here with the viewer\'s own agent-fs access (the viewer allows each file once per app), and sends messages that run `on.message` with the message at `/ui/<id>/message`. `html` instead of `pageId` keeps the page source in the app definition: no page to create, share or keep in step, and an extension can ship it. It gets the same design system and `appContext`, in a frame with no storage, no `swarmSdk` and no `fetch`: everything goes through `appContext`.',
    },
    ElementRef: {
      props: elementRefProps,
      slots: ["default"],
      description:
        "Reference a reusable element from this app or an exported element from another app. Consumer children are inserted at the target's ElementSlot.",
    },
    Svg: {
      props: svgProps,
      slots: ["default"],
      description:
        'Vector drawing, `width` x `height` user units, scaled to its container width. Children are Rect, Line, Path, Circle, SvgText or a nested Svg (a group: put `repeat` on it to draw one set of shapes per item, offset by `x`/`y`). Every numeric attribute accepts an expression, e.g. a Gantt bar `x: { "$mul": [{ "$item": "start" }, 20] }`. Colors are palette tokens only.',
    },
    Rect: {
      props: rectProps,
      description: "Rectangle inside an Svg. `rx` rounds corners; `title` is a hover tooltip.",
    },
    Line: {
      props: lineProps,
      description: "Line inside an Svg, from (x1, y1) to (x2, y2). `dashed` draws it dashed.",
    },
    Path: {
      props: pathProps,
      description: "SVG path inside an Svg. `d` holds path commands and numbers only.",
    },
    Circle: {
      props: circleProps,
      description: "Circle inside an Svg, centered at (cx, cy) with radius `r`.",
    },
    SvgText: {
      props: svgTextProps,
      description:
        "Text label inside an Svg at (x, y). `anchor` start|middle|end aligns it horizontally; `size` is the font size in user units.",
    },
    ElementSlot: {
      props: elementSlotProps,
      description: "Leaf insertion point for children supplied by an ElementRef consumer.",
    },
  },
  actions: {
    "swarm.sdk": {
      params: swarmSdkActionSchema,
      description: "Invoke a method on the in-SPA Swarm SDK with the viewer's bearer.",
    },
    "swarm.call": {
      params: swarmCallActionSchema,
      description: "Raw HTTP call to a swarm `/api/*` endpoint with the viewer's bearer.",
    },
    "ui.toast": {
      params: uiToastActionSchema,
      description:
        'Show a toast: `message`, optional `description`, `tone` success|error|info|warning (default info). `undo: { label?, actions }` adds an Undo button (label defaults to "Undo") that runs `actions` as a chain — e.g. an `app.mutate` that restores the row a delete just removed.',
    },
    "ui.set": {
      params: uiSetActionSchema,
      description:
        'Write `value` to a page-local state path (`/local/<name>/...`, declared in the page `state`). `path` may be an expression, e.g. `{ "$join": [["/local/otp", { "$index": true }], "/"] }`.',
    },
    "ui.focus": {
      params: uiFocusActionSchema,
      description:
        'Focus the Input whose `id` matches. Inside a `repeat`, pass the item `index` (an expression such as `{ "$add": [{ "$index": true }, 1] }` moves to the next cell); a missing target is a no-op.',
    },
    "ui.when": {
      params: uiWhenActionSchema,
      description:
        "Guard: the chain continues only when `value` equals `eq` (or is truthy when `eq` is omitted); otherwise the rest of the chain is skipped quietly.",
    },
    "app.mutate": {
      params: appMutateActionSchema,
      description:
        "Create / update / delete a swarm-app row, then refetch every named query on the same model.",
    },
    "app.refresh": {
      params: appRefreshActionSchema,
      description: "Refetch one named swarm-app query, or all of them when `query` is omitted.",
    },
    "app.action": {
      params: appActionActionSchema,
      description:
        "Invoke a named custom action from the app definition's `actions` map (script- or task-backed). Result lands in state at `/actions/<name>`. `session: { key, scope? }` files a task-kind action's task under a SessionThread session for the viewer (see that param), so a Form chain like create row → `app.action` with `session: { key: { $chain: \"createdRowId\" } }` → `app.navigate` to the page whose SessionThread uses that id starts the chat in one click.",
    },
    "app.navigate": {
      params: appNavigateActionSchema,
      description:
        "Navigate to another page of this app (`/apps/:id/p/<page>?<params>`). `params` replace the current route params wholesale and may use `$row` / `$form` sentinels. Pushes a history entry (browser Back returns). The current route is mirrored into state at `/route` as `{ page, params }`.",
    },
  },
};

const {
  ElementRef: _elementRef,
  ElementSlot: _elementSlot,
  ...runtimeComponents
} = swarmCatalogSpec.components;

// ElementRef/ElementSlot are server-valid definition nodes (they belong in the
// GENERATED catalog the API validates against) that the runtime registry must
// never resolve. Since Phase 6 they are expanded away before `<Renderer>` sees
// a spec (`./assemble`), so in principle nothing would reach a registered
// component — the strip stays as belt-and-braces: if an expansion path is ever
// missed, the renderer's unknown-type fallback is a visible no-op instead of a
// silently mounted, propless container pretending the reference worked.
export const swarmCatalog = defineCatalog(schema, {
  components: runtimeComponents,
  actions: swarmCatalogSpec.actions,
});
