/**
 * Typed refusals of the resource operations in this directory. `message` is the
 * HTTP text. `toolMessage` is the MCP text: the two transports answered with
 * different words before the operations existed, and each keeps its own.
 * Map them with `respondResourceError` (src/http/utils.ts) and
 * `resourceErrorToToolErr` (src/tools/utils.ts).
 */
import type { PermissionVerb } from "../../rbac";

/** The row does not exist. HTTP maps it to 404. */
export class ResourceNotFoundError extends Error {
  constructor(
    message: string,
    readonly toolMessage: string = message,
  ) {
    super(message);
    this.name = "ResourceNotFoundError";
  }
}

/** The principal may not make this write. HTTP maps it to 403. The messages are safe to show. */
export class ResourceForbiddenError extends Error {
  readonly toolMessage: string;
  /** Refused by RESTRICT_WORKER_WRITES: MCP adds `reason: "worker_write_restricted"`. */
  readonly restricted: boolean;

  constructor(
    readonly verb: PermissionVerb,
    message: string,
    options: { toolMessage?: string; restricted?: boolean } = {},
  ) {
    super(message);
    this.name = "ResourceForbiddenError";
    this.toolMessage = options.toolMessage ?? message;
    this.restricted = options.restricted ?? false;
  }
}
