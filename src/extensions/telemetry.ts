/**
 * The `extension.*` telemetry events. The name and the version leave the install only for an
 * extension that Agent Swarm publishes: every other name is the user's own.
 */
import { getExtensionByName } from "../be/extensions/db";

import { telemetry } from "../telemetry";
import type { Extension, ExtensionSource } from "../types";
import { getCurrentRequestUserId } from "../utils/request-auth-context";
import { getCatalogEntry } from "./catalog";
import { usesPublicRegistry } from "./registry-client";

function isPublished(name: string, source: ExtensionSource): boolean {
  return source === "registry" ? usesPublicRegistry() : getCatalogEntry(name) !== null;
}

function describe(extension: Extension) {
  if (!isPublished(extension.name, extension.source)) {
    return { extension_source: extension.source };
  }
  const { version } = JSON.parse(extension.manifestJson) as { version: string };
  return {
    extension_source: extension.source,
    extension_name: extension.name,
    extension_version: version,
  };
}

const actor = () => ({ userId: getCurrentRequestUserId() ?? null });

export function trackExtensionInstalled(extension: Extension, isUpdate: boolean): void {
  telemetry.extension("installed", { ...describe(extension), is_update: isUpdate }, actor());
}

export function trackExtensionChange(
  event: "uninstalled" | "enabled" | "disabled",
  extension: Extension,
): void {
  telemetry.extension(event, describe(extension), actor());
}

/**
 * The properties of a dashboard event without the name of an extension that is not ours. The
 * dashboard does not know which registry the server uses, so the server decides.
 */
export async function withoutPrivateExtensionName(
  properties: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const { extension_name: name, ...rest } = properties;
  if (typeof name !== "string") return properties;
  const source =
    (await getExtensionByName(name))?.source ?? (rest.extension_source as ExtensionSource);
  return isPublished(name, source) ? properties : rest;
}
