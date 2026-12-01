/**
 * The router's route table for components inside the routes. `App` provides
 * it through `CommandMenuRoutesProvider`: a component under the router cannot
 * import the table without an import cycle.
 *
 * Only relative imports here: root-run tests import this module directly and
 * cannot resolve the `@/` alias.
 */
import { createContext, useContext } from "react";
import type { RouteObject } from "react-router-dom";
import { canSeeSomeWithGrants, useGrantsState } from "../use-can";
import { sectionsOfHref } from "./route-meta";

export const RoutesContext = createContext<readonly RouteObject[]>([]);

/**
 * Whether an in-app link opens a page that the caller's role lists: the guard
 * of the matched route decides, as it does on navigation. A link to a page
 * without a guard is visible. Without the route table (a test, a screen
 * outside the app) every link is visible.
 */
export function useCanSeeHref(): (href: string) => boolean {
  const routes = useContext(RoutesContext);
  const state = useGrantsState();
  return (href) => canSeeSomeWithGrants(state.grants, sectionsOfHref(routes, href), state);
}
