import { describe, expect, mock, test } from "bun:test";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { TaskUiSpec } from "../../../../../src/utils/task-ui-spec";

// The root-level test run cannot resolve ui's `@/` alias. Plain lib modules
// map to their real files; the UI primitives are thin stubs that keep markup.
mock.module("@/lib/utils", () => require("../../lib/utils"));
mock.module("@/lib/json-render/card-grid-model", () =>
  require("../../lib/json-render/card-grid-model"),
);
mock.module("@/lib/json-render/chart-model", () => require("../../lib/json-render/chart-model"));
mock.module("@/lib/recharts-tooltip-style", () => require("../../lib/recharts-tooltip-style"));
const stub =
  (tag: string) =>
  ({ children }: { children?: ReactNode }) => {
    const Tag = tag as "div";
    return <Tag>{children}</Tag>;
  };
// The Button stub keeps the last click handler, so a test can click it without a DOM.
let lastButtonClick: (() => void) | undefined;
mock.module("@/components/ui/button", () => ({
  Button: ({
    children,
    disabled,
    onClick,
  }: {
    children?: ReactNode;
    disabled?: boolean;
    onClick?: () => void;
  }) => {
    if (onClick) lastButtonClick = onClick;
    return <span data-button={disabled ? "disabled" : "enabled"}>{children}</span>;
  },
}));
const runTaskUiAction = mock(
  async (): Promise<{ status: string; taskId?: string; uiSpec?: TaskUiSpec }> => ({
    status: "started",
    taskId: "child",
  }),
);
mock.module("@/api/client", () => ({ api: { runTaskUiAction } }));
const invalidateQueries = mock(async (_filters: { queryKey: unknown[] }) => {});
mock.module("@tanstack/react-query", () => ({ useQueryClient: () => ({ invalidateQueries }) }));
mock.module("lucide-react", () => ({ Loader2: () => <i /> }));
const navigate = mock(() => {});
mock.module("react-router-dom", () => ({ useNavigate: () => navigate }));
// A card inside a link preview scope with a context panel opens the spawned
// task in the split screen; otherwise Open navigates.
const inPreviewScope = false;
const openPreview = mock((_target: unknown) => {});
mock.module("@/components/link-preview/link-preview-scope", () => ({
  useLinkPreviewScope: () => (inPreviewScope ? { registerDock: () => () => {} } : null),
}));
mock.module("@/components/context-panel/context-panel-state", () => ({
  useOptionalContextPanel: () => ({ openPreview }),
}));
const toastSuccess = mock(
  (_message: string, _options?: { action: { label: string; onClick: () => void } }) => {},
);
mock.module("sonner", () => ({ toast: { success: toastSuccess, error: () => {} } }));
mock.module("@/components/ui/card", () => ({
  Card: stub("section"),
  CardHeader: stub("header"),
  CardTitle: stub("h3"),
  CardDescription: stub("p"),
  CardContent: stub("div"),
}));
mock.module("@/components/ui/separator", () => ({ Separator: () => <hr /> }));
mock.module("@/components/ui/table", () => ({
  Table: stub("table"),
  TableHeader: stub("thead"),
  TableBody: stub("tbody"),
  TableCaption: stub("caption"),
  TableRow: stub("tr"),
  TableHead: stub("th"),
  TableCell: stub("td"),
}));

const { TaskUiSpecView } = await import("./task-ui-spec-view");

const FALLBACK = "FALLBACK TEXT";

function specWith(type: string, props: Record<string, unknown>): TaskUiSpec {
  const elements: Record<string, unknown> =
    type === "Card"
      ? { c: { type, props, children: [] } }
      : {
          c: { type: "Card", props: {}, children: ["x"] },
          x: { type, props, children: [] },
        };
  return {
    spec: { root: "c", elements },
    actions: { rerun: { kind: "follow_up", prompt: "Run it again" } },
    fallbackText: FALLBACK,
  };
}

const render = (uiSpec: TaskUiSpec | null) =>
  renderToStaticMarkup(<TaskUiSpecView task={{ id: "task-1", uiSpec }} />);

describe("TaskUiSpecView", () => {
  test("an unsafe LinkButton URL renders no link", () => {
    const html = render(specWith("LinkButton", { label: "Bad", url: "javascript:alert(1)" }));
    expect(html).not.toContain("javascript:");
    expect(html).not.toContain("Bad");
  });

  test("a Button click posts the task ui-action route for its action", () => {
    lastButtonClick = undefined;
    render(specWith("Button", { id: "rerun", label: "Re-run" }));
    expect(lastButtonClick).toBeDefined();
    lastButtonClick?.();
    expect(runTaskUiAction).toHaveBeenCalledWith("task-1", "rerun");
  });
});
