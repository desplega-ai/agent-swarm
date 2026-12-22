import * as z from "zod";
import { proxySwarmApi } from "./script-common";
import { type RequestInfo, type SwarmToolResult, swarmToolOutputSchema, toolErr } from "./utils";

export const EXTENSION_TRANSPORT_ERROR =
  "extension_* tools require HTTP MCP transport because agent identity is unavailable over stdio. Use MCP_BASE_URL=http://... or invoke the HTTP API directly.";

const extensionListItemSchema = z.looseObject({
  id: z.string().optional(),
  name: z.string().optional(),
  description: z.string().optional(),
  link: z.string().optional().describe("The settings page of the extension in the dashboard."),
  source: z.string().optional(),
  version: z.number().optional(),
  activeVersion: z.number().optional(),
  createdByAgentId: z.string().nullable().optional(),
  enabled: z.boolean().optional(),
  status: z.string().optional(),
  priority: z.number().optional(),
  consecutiveFailures: z.number().optional(),
});

export const extensionToolOutputSchema = swarmToolOutputSchema({
  id: z.string().optional(),
  name: z.string().optional(),
  source: z.string().optional(),
  version: z.number().optional(),
  activeVersion: z.number().optional(),
  createdByAgentId: z.string().nullable().optional(),
  enabled: z.boolean().optional(),
  status: z.string().optional(),
  priority: z.number().optional(),
  consecutiveFailures: z.number().optional(),
  contentDeduped: z.boolean().optional(),
  installedVersion: z
    .number()
    .optional()
    .describe(
      "Install only: the stored version that holds the installed content and gets its grants. That is the newest one, or the active one when the install repeats its content after a rollback. `version` stays the newest stored version.",
    ),
  autoGranted: z
    .array(z.string())
    .optional()
    .describe("Runtime operations that this call granted to the installed or activated version."),
  carriedGrants: z
    .array(z.string())
    .optional()
    .describe(
      "Runtime operations that this upgrade kept without new consent, because the extension already had them.",
    ),
  autoGrantSkipped: z
    .string()
    .optional()
    .describe("Why this call did not add or keep grants that it could otherwise."),
  staged: z
    .boolean()
    .optional()
    .describe("True when the installed version is not active: the active version keeps running."),
  ungranted: z
    .array(z.string())
    .optional()
    .describe(
      "Operations that wait for an admin: the staged version uses them and the extension does not have them yet. Also calls in its code that the scan cannot match to a grant.",
    ),
  unsupported: z
    .array(z.string())
    .optional()
    .describe("Operations that the installed version uses and no grant allows."),
  deleted: z.boolean().optional(),
  extensions: z.array(extensionListItemSchema).optional(),
});

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item) => typeof item === "string") : [];
}

/**
 * What an install or an activation granted, and for an install (`install`) why the installed
 * version stays staged, from the HTTP response: tool data fields and sentences for the tool text.
 */
export function grantSummary(body: unknown, install: boolean) {
  const record = isRecord(body) ? body : {};
  const extension = isRecord(record.extension) ? record.extension : {};
  const operations = isRecord(record.runtimeOperations) ? record.runtimeOperations : {};
  const autoGranted = stringList(record.autoGranted);
  const carriedGrants = stringList(record.carriedGrants);
  const autoGrantSkipped =
    typeof record.autoGrantSkipped === "string" ? record.autoGrantSkipped : undefined;
  // An install names the version that holds its content (`runtimeOperations.version`). After a
  // rollback that is the active version, not the newest stored one.
  const version =
    install && typeof operations.version === "number"
      ? operations.version
      : typeof extension.version === "number"
        ? extension.version
        : undefined;
  const activeVersion =
    typeof extension.activeVersion === "number" ? extension.activeVersion : undefined;
  const staged =
    install && version !== undefined && activeVersion !== undefined
      ? activeVersion < version
      : undefined;
  // Only what waits for an admin: not the grants that the upgrade would keep.
  const waiting = stringList(record.waitingOperations);
  const unsupported = stringList(operations.unsupported);
  const ungranted = waiting.filter((operation) => !unsupported.includes(operation));
  const sentences: string[] = [];
  if (autoGranted.length > 0) sentences.push(`Granted: ${autoGranted.join(", ")}.`);
  if (carriedGrants.length > 0) {
    sentences.push(`Kept from the previous version: ${carriedGrants.join(", ")}.`);
  }
  if (autoGrantSkipped) sentences.push(autoGrantSkipped);
  const unmapped = stringList(operations.unmapped);
  if (!staged && unmapped.length > 0) {
    sentences.push(
      `No grant can be matched to these calls, so they may be denied: ${unmapped.join("; ")}.`,
    );
  }
  if (staged) {
    const reasons = [
      ...(ungranted.length > 0 ? [`no grant for ${ungranted.join(", ")}`] : []),
      ...(unsupported.length > 0 ? [`unsupported: ${unsupported.join(", ")}`] : []),
    ];
    sentences.push(
      `Version ${version} is staged and version ${activeVersion} stays active${reasons.length > 0 ? `: ${reasons.join("; ")}` : ""}. ${waiting.length > 0 ? "An admin" : "A lead, operator, or dashboard user"} activates it with extension-activate-version.`,
    );
  }
  return {
    data: {
      autoGranted,
      carriedGrants,
      ...(install && version !== undefined ? { installedVersion: version } : {}),
      ...(autoGrantSkipped ? { autoGrantSkipped } : {}),
      ...(staged === undefined ? {} : { staged }),
      ...(staged ? { ungranted, unsupported } : {}),
    },
    text: sentences.join(" "),
  };
}

export function coerceExtensionSummary(entry: unknown) {
  const extension = isRecord(entry) ? entry : {};
  return {
    id: typeof extension.id === "string" ? extension.id : undefined,
    createdByAgentId:
      typeof extension.createdByAgentId === "string" ? extension.createdByAgentId : null,
    name: typeof extension.name === "string" ? extension.name : undefined,
    ...(typeof extension.source === "string" ? { source: extension.source } : {}),
    version: typeof extension.version === "number" ? extension.version : undefined,
    activeVersion:
      typeof extension.activeVersion === "number" ? extension.activeVersion : undefined,
    enabled: typeof extension.enabled === "boolean" ? extension.enabled : undefined,
    status: typeof extension.status === "string" ? extension.status : undefined,
    priority: typeof extension.priority === "number" ? extension.priority : undefined,
    consecutiveFailures:
      typeof extension.consecutiveFailures === "number" ? extension.consecutiveFailures : undefined,
  };
}

function errorMessage(data: unknown, status: number): string {
  if (isRecord(data) && typeof data.error === "string" && data.error) {
    // Coded errors (inline_install_disabled, extension_template_not_found) carry the explanation in `message`.
    return typeof data.message === "string" && data.message
      ? `${data.error}: ${data.message}`
      : data.error;
  }
  return `Extensions API request failed with ${status}`;
}

function renderDiagnostics(data: unknown): string | undefined {
  if (!isRecord(data) || !Array.isArray(data.diagnostics)) return undefined;
  const diagnostics = data.diagnostics.map(String).filter(Boolean);
  return diagnostics.length > 0 ? diagnostics.join("\n") : undefined;
}

export async function proxyExtensionsApi<T>(args: {
  method: "GET" | "POST" | "DELETE";
  path: string;
  body?: unknown;
  requestInfo: RequestInfo;
  success: (data: unknown) => SwarmToolResult<T & Record<string, unknown>>;
}): Promise<SwarmToolResult<T & Record<string, unknown>>> {
  return proxySwarmApi({
    ...args,
    transportError: EXTENSION_TRANSPORT_ERROR,
    respond: (data, response) => {
      if (!response.ok) {
        const diagnostics = renderDiagnostics(data);
        if (response.status === 400 && diagnostics) {
          return toolErr("Extension rejected by typecheck.", { details: diagnostics });
        }
        return toolErr(errorMessage(data, response.status), { details: diagnostics });
      }
      return args.success(data);
    },
  });
}
