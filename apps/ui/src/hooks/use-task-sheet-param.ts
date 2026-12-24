import {
  createContext,
  createElement,
  type ReactNode,
  useCallback,
  useContext,
  useMemo,
} from "react";
import { useSearchParams } from "react-router-dom";

interface TaskSheetParamContextValue {
  taskId: string | null;
  setTaskOpen: (taskId: string, open: boolean) => void;
}

const TaskSheetParamContext = createContext<TaskSheetParamContextValue | null>(null);

/**
 * Reads `?task=` once at the layout root and publishes only the extracted
 * `taskId` string so unrelated URL changes (`?tabs=`, pathname switches) do
 * not re-render every `WorkerStep` and `TaskCard` in mounted session panes.
 */
export function TaskSheetParamProvider({ children }: { children: ReactNode }) {
  const [searchParams, setSearchParams] = useSearchParams();
  const taskId = searchParams.get("task");
  const setTaskOpen = useCallback(
    (id: string, next: boolean) => {
      setSearchParams(
        (prev) => {
          const sp = new URLSearchParams(prev);
          if (next) sp.set("task", id);
          else if (sp.get("task") === id) sp.delete("task");
          return sp;
        },
        { replace: true },
      );
    },
    [setSearchParams],
  );
  const value = useMemo(() => ({ taskId, setTaskOpen }), [taskId, setTaskOpen]);
  return createElement(TaskSheetParamContext.Provider, { value }, children);
}

/** The task a link opens in this session (`?task=<id>`), or null. */
export function useTaskSheetTarget(): string | null {
  return useContext(TaskSheetParamContext)?.taskId ?? null;
}

/**
 * Open state of a task's detail sheet, kept in the URL (`?task=<id>`), so a
 * link to a session with one task open can be shared. `replace` keeps Back
 * useful: opening and closing sheets does not add history entries.
 */
export function useTaskSheetParam(taskId: string): [boolean, (open: boolean) => void] {
  const ctx = useContext(TaskSheetParamContext);
  const open = ctx?.taskId === taskId;
  const setTaskOpen = ctx?.setTaskOpen;
  const setOpen = useCallback(
    (next: boolean) => {
      setTaskOpen?.(taskId, next);
    },
    [setTaskOpen, taskId],
  );
  return [open, setOpen];
}
