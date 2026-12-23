/**
 * Page writes made for a caller: update and delete. The HTTP routes and the MCP tools check who
 * may write the page, then call the operation. It applies the managed lock: while an extension
 * manages the page (its `extension_assets` row is `managed`), only its operator settings
 * (`key`, `authMode` and the password) may change. Any other change and a delete get
 * ResourceManagedError (409 `managed_by_extension`) until someone detaches the page.
 *
 * A create makes a new page, which no extension manages yet, so callers create one directly. The
 * `ManagedPage` functions are the writes of the extension installer (src/be/extensions/assets.ts).
 */
import { claimsExtensionActor } from "@desplega/extensions/runtime-operations";
import type { PageSpec } from "@desplega/extensions/specs";
import { snapshotPage } from "../../pages/version";
import { pageContextKey } from "../../tasks/context-key";
import type { Page } from "../../types";
import { createPage, deletePage, getPage, getPageBySlug, updatePage } from "../db";
import { getStorage } from "../storage";
import { lockManagedAsset, lockPackageFields } from "./gates";

export type PageChanges = Parameters<typeof updatePage>[1];

/** A page as the managed lock and the asset adapters see it: its slug is its asset name. */
export function pageAsset<T extends { slug: string }>(page: T): T & { name: string } {
  return { ...page, name: page.slug };
}

/**
 * Update `page` and keep its state before the update as a version. Returns null when the page is
 * gone. Throws ResourceManagedError before any write.
 */
export async function updatePageFor(
  page: Page,
  changes: PageChanges,
  changedByAgentId: string | undefined,
): Promise<Page | null> {
  const allowed = await lockPackageFields("page", pageAsset(page), changes);
  // A failed snapshot must not block the update (as for workflows).
  try {
    await snapshotPage(page.id, changedByAgentId);
  } catch {
    // intentional empty
  }
  return await updatePage(page.id, allowed);
}

/** Delete `page` with its versions, favorites and key-value store. False when it is gone. */
export async function deletePageFor(page: Page): Promise<boolean> {
  await lockManagedAsset("page", pageAsset(page), "delete");
  return await deletePage(page.id);
}

// ─── The extension installer ────────────────────────────────────────────────

/**
 * The owner of each page that an extension installs, also of a legacy installation, which has an
 * `ext:` agent. No agent can have this ID (`claimsExtensionActor`). It tells that the page holds
 * package code: its session acts as no agent (src/http/auth.ts), and the page proxy limits its
 * calls (src/http/page-proxy.ts). It holds the extension name, not the installation ID, so it
 * still tells whose page this is after an uninstall.
 */
export function extensionPageOwner(extensionName: string): string {
  return `extension:name:${extensionName}`;
}

function pageColumns(spec: PageSpec) {
  return {
    title: spec.title,
    contentType: spec.contentType,
    body: spec.body,
    theme: spec.theme,
  };
}

/** Create a package page. It always starts with `authMode: authed`: an operator opens it further. */
export async function createManagedPage(spec: PageSpec, ownerId: string): Promise<string> {
  const page = await createPage({
    ...pageColumns(spec),
    description: spec.description ?? undefined,
    agentId: ownerId,
    slug: spec.name,
    authMode: "authed",
  });
  return page.id;
}

/** Write a new package version of a page. The operator settings stay as they are. */
export async function updateManagedPage(
  pageId: string,
  spec: PageSpec,
  agentId: string | null,
): Promise<void> {
  await snapshotPage(pageId, agentId ?? undefined);
  await updatePage(pageId, { ...pageColumns(spec), description: spec.description });
}

/** The page holds user data: an entry in its key-value store, or a favorite. A delete loses both. */
export async function managedPageHoldsUserData(pageId: string): Promise<boolean> {
  const { kv, pages } = getStorage().repos;
  if ((await kv.countLiveEntries(pageContextKey({ pageId }), Date.now(), {})) > 0) return true;
  return await pages.pageIsFavorite(pageId);
}

/** Delete a managed page that holds no user data (`managedPageHoldsUserData`). */
export async function deleteManagedPage(pageId: string): Promise<void> {
  await deletePage(pageId);
}

/**
 * Give a page that `agentId` detaches to that agent. It can then edit the page, and the page code
 * gets the normal access (src/http/page-proxy.ts). So only an explicit detach calls this, never an
 * upgrade or an uninstall that releases a page: its code is still the package's. A slug that the
 * agent already uses keeps the page where it is: slugs are unique for each owner. False when the
 * owner did not change.
 */
export async function takeOverPage(pageId: string, agentId: string): Promise<boolean> {
  const page = await getPage(pageId);
  if (!page || !claimsExtensionActor(page.agentId)) return false;
  if (await getPageBySlug(agentId, page.slug)) return false;
  await getStorage().repos.pages.setPageOwner(page.id, agentId);
  return true;
}
