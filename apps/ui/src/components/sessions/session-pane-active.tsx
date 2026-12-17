import { createContext, type ReactNode, useContext } from "react";

/**
 * Whether the enclosing session pane is visible (`true` by default outside the
 * kept-alive LRU pool). Hidden panes stay mounted with `content-visibility:
 * hidden` so switching is instant, while their per-task queries pause polling.
 */
const SessionPaneActiveContext = createContext(true);

export function SessionPaneActiveProvider({
  active,
  children,
}: {
  active: boolean;
  children: ReactNode;
}) {
  return (
    <SessionPaneActiveContext.Provider value={active}>{children}</SessionPaneActiveContext.Provider>
  );
}

export function useSessionPaneActive(): boolean {
  return useContext(SessionPaneActiveContext);
}
