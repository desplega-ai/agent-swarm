import { type RefObject, useEffect } from "react";
import { useLocation } from "react-router-dom";

/** The browse page. Its search string holds the query, the source filter and the view. */
export const BROWSE_PATH = "/marketplace";

/** Router state of an extension link: the search string of the browse page the user came from. */
export interface PackageLinkState {
  marketplaceSearch?: string;
}

/** Router state of the Manage link: closing the sheet in Settings returns to the extension page. */
export const MANAGE_LINK_STATE = { fromMarketplace: true };

export function packageHref(name: string): string {
  return `${BROWSE_PATH}/${encodeURIComponent(name)}`;
}

/**
 * The search string of the browse page, on the browse page and on each extension page opened
 * from it. Extension links carry it as router state, so that "Back to the Marketplace" shows
 * the same query, filter and view.
 */
function useBrowseSearch(): string {
  const location = useLocation();
  if (location.pathname === BROWSE_PATH) return location.search;
  return (location.state as PackageLinkState | null)?.marketplaceSearch ?? "";
}

/** The `state` prop of a link to an extension page. */
export function usePackageLinkState(): PackageLinkState {
  return { marketplaceSearch: useBrowseSearch() };
}

/** The link back to the browse page, with the query, filter and view the user left. */
export function useBrowseHref(): string {
  return `${BROWSE_PATH}${useBrowseSearch()}`;
}

/** Scroll offsets per history entry: `page` scrolls from `lg` up, the shell below `lg`. */
const scrollByEntry = new Map<string, { page: number; shell: number }>();

/**
 * Keeps the scroll position of a page per history entry, so that Back returns to the same
 * place in the list. `ready` is false while the content loads: the offsets apply only once
 * the content has its height.
 */
export function useScrollMemory(page: RefObject<HTMLElement | null>, ready: boolean) {
  const { key } = useLocation();
  useEffect(() => {
    const element = page.current;
    const shell = document.getElementById("main-content");
    if (!ready || !element) return;
    const saved = scrollByEntry.get(key);
    if (saved) {
      element.scrollTop = saved.page;
      if (shell) shell.scrollTop = saved.shell;
    }
    const save = () => {
      scrollByEntry.set(key, { page: element.scrollTop, shell: shell?.scrollTop ?? 0 });
    };
    save();
    element.addEventListener("scroll", save, { passive: true });
    shell?.addEventListener("scroll", save, { passive: true });
    return () => {
      element.removeEventListener("scroll", save);
      shell?.removeEventListener("scroll", save);
    };
  }, [key, page, ready]);
}
