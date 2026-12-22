/**
 * Typed refusals of the resource operations in this directory. `message` is the
 * HTTP text. `toolMessage` is the MCP text: the two transports answered with
 * different words before the operations existed, and each keeps its own.
 * Map them with `respondResourceError` (src/http/utils.ts) and
 * `resourceErrorToToolErr` (src/tools/utils.ts).
 */
import type { ExtensionAssetKind } from "@desplega/extensions/specs";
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

/** The request asks for something this kind of row does not support. HTTP maps it to 400. */
export class ResourceInvalidError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ResourceInvalidError";
  }
}

/** The resource state refuses the action (for example, a built-in extension guard). HTTP maps it to 409. */
export class ResourceConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ResourceConflictError";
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

/** The MCP tool that detaches an asset from its extension (src/tools/extension-asset-detach.ts). */
export const DETACH_TOOL = "extension-asset-detach";

/** The asset kind as a sentence starts it: "Schedule". */
export function assetLabel(kind: ExtensionAssetKind): string {
  return `${kind.charAt(0).toUpperCase()}${kind.slice(1)}`;
}

/**
 * A write to the package content of an asset that an extension manages (the managed lock in
 * `gates.ts`). The state of the asset refuses it, not the caller's permissions: HTTP maps it
 * to 409. The message names the detach action, which makes the asset editable.
 */
export class ResourceManagedError extends Error {
  readonly code = "managed_by_extension";

  constructor(
    readonly kind: ExtensionAssetKind,
    readonly asset: { id: string; name: string },
    readonly extension: { id: string; name: string },
    /** The extension fields that the write changes. Empty for a delete. */
    readonly fields: readonly string[],
  ) {
    const what =
      fields.length > 0
        ? `This write changes its extension fields (${fields.join(", ")}), which only the extension updates.${kind === "app" ? " Its rows stay editable." : " Its operator settings stay editable."}`
        : "Only the extension deletes it (uninstall, or a version that drops it).";
    super(
      `${assetLabel(kind)} "${asset.name}" is managed by extension "${extension.name}". ${what} To change it yourself, first detach it from the extension: POST /api/assets/${kind}/${asset.id}/detach, or the ${DETACH_TOOL} tool with { "kind": "${kind}", "id": "${asset.id}" }. Extension upgrades then skip it.`,
    );
    this.name = "ResourceManagedError";
  }
}
