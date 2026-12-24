import {
  BookOpen,
  Bot,
  Clock,
  FileClock,
  FileText,
  LayoutGrid,
  type LucideIcon,
  Users,
  Workflow,
} from "lucide-react";
import { CodeViewer } from "@/components/shared/code-viewer";
import { ErrorBoundary } from "@/components/shared/error-boundary";
import { MarkdownView } from "@/components/shared/markdown-view";
import {
  ResponsiveOverlay,
  ResponsiveOverlayContent,
  useOverlayKind,
} from "@/components/shared/responsive-overlay";
import { AlertCallout } from "@/components/ui/alert-callout";
import { Badge } from "@/components/ui/badge";
import { DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { WorkflowGraph } from "@/components/workflows/workflow-graph";
import { describeCron } from "@/lib/schedule-format";
import { cn } from "@/lib/utils";
import type { MarketplacePackage } from "./marketplace-data";
import type { PackageItem, PackageItemKind } from "./package-content";

const SMALL_CAPS =
  "font-mono text-[10px] font-bold uppercase tracking-[0.08em] text-muted-foreground";

/** Lucide icons matched to the sidebar entities in `app-sidebar.tsx`. */
const ITEM_KIND_ICONS: Record<PackageItemKind, LucideIcon> = {
  script: FileClock,
  schedule: Clock,
  workflow: Workflow,
  skill: BookOpen,
  app: LayoutGrid,
  page: FileText,
  "agent profile": Users,
};

const ITEM_KIND_LABELS: Record<PackageItemKind, string> = {
  script: "Script",
  schedule: "Schedule",
  workflow: "Workflow",
  skill: "Skill",
  app: "App",
  page: "Page",
  "agent profile": "Agent profile",
};

/** Quiet 32 px square icon tile for an item kind. */
export function ItemKindTile({ kind, className }: { kind: PackageItemKind; className?: string }) {
  const Icon = ITEM_KIND_ICONS[kind];
  return (
    <span
      aria-hidden="true"
      className={cn(
        "flex size-8 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground [&>svg]:size-4",
        className,
      )}
    >
      <Icon strokeWidth={1.75} />
    </span>
  );
}

type ItemOf<Kind extends PackageItemKind> = Extract<PackageItem, { kind: Kind }>;

const TARGETS = {
  script: { icon: FileClock, label: "Script" },
  workflow: { icon: Workflow, label: "Workflow" },
  task: { icon: Bot, label: "Agent task" },
};

function SchedulePreview({ item }: { item: ItemOf<"schedule"> }) {
  const target = TARGETS[item.target.kind];
  return (
    <div className="flex flex-col divide-y divide-border overflow-hidden rounded-lg border border-border bg-card">
      <div className="flex flex-col gap-1.5 p-4">
        <span className={SMALL_CAPS}>Schedule</span>
        <div className="flex flex-wrap items-center gap-2">
          <code className="rounded bg-muted px-2 py-0.5 font-mono text-base font-semibold">
            {item.cron ?? `every ${Math.round((item.intervalMs ?? 0) / 60_000)} min`}
          </code>
          {item.cron ? (
            <Badge variant="outline" size="tag">
              {item.timezone}
            </Badge>
          ) : null}
        </div>
        <p className="text-sm text-muted-foreground">
          {item.cron ? describeCron(item.cron) : item.description}
        </p>
      </div>
      <div className="flex flex-col gap-2 p-4">
        <span className={SMALL_CAPS}>Runs</span>
        <div className="flex items-center gap-2.5">
          <span
            aria-hidden="true"
            className="flex size-7 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground"
          >
            <target.icon className="size-3.5" />
          </span>
          <span className="min-w-0 break-all font-mono text-sm font-medium">
            {item.target.name}
          </span>
          <Badge variant="secondary" size="tag" className="shrink-0">
            {target.label}
          </Badge>
        </div>
        {item.args ? (
          <div className="mt-1 flex flex-wrap items-center gap-1.5">
            <span className="text-xs text-muted-foreground">Args:</span>
            {Object.entries(item.args).map(([key, value]) => (
              <code key={key} className="rounded bg-muted px-1.5 py-0.5 font-mono text-xs">
                {key}={JSON.stringify(value)}
              </code>
            ))}
          </div>
        ) : null}
      </div>
    </div>
  );
}

function ItemPreviewContent({ item, touch }: { item: PackageItem; touch: boolean }) {
  switch (item.kind) {
    case "schedule":
      return <SchedulePreview item={item} />;
    case "workflow":
      return (
        <WorkflowGraph
          definition={item.definition}
          fitViewTrigger={item.name}
          className="h-[340px] min-h-[260px]"
        />
      );
    case "skill":
      return (
        <div className="min-w-0 rounded-lg border border-border bg-card p-4 text-sm">
          {/* Without the frontmatter: Markdown shows its `---` lines as rules or headings. */}
          <MarkdownView
            text={item.markdown.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "")}
            normalizeSoftBreaks={false}
            html={false}
          />
        </div>
      );
    default: {
      const language =
        item.kind === "script" ? "typescript" : item.kind === "page" ? "html" : "json";
      return (
        <CodeViewer
          source={item.source}
          language={language}
          title={item.file}
          label={language}
          stickyTop="top-0"
          className={cn("w-full min-w-0", !touch && "max-h-[55dvh]")}
        />
      );
    }
  }
}

function ItemPreviewBody({
  item,
  pkg,
  error,
}: {
  item: PackageItem;
  pkg: MarketplacePackage;
  error?: string;
}) {
  const touch = useOverlayKind() === "drawer";
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <DialogHeader className={cn("min-w-0 gap-3 text-left", !touch && "px-6 pt-6")}>
        <div className={cn("flex items-start gap-3", !touch && "pr-8")}>
          <ItemKindTile kind={item.kind} className="mt-0.5" />
          <div className="min-w-0 flex-1">
            <DialogTitle className="break-all text-base leading-6">{item.name}</DialogTitle>
            <DialogDescription className="text-xs leading-5">
              {ITEM_KIND_LABELS[item.kind]} · {pkg.title}
            </DialogDescription>
          </div>
        </div>
      </DialogHeader>
      <div
        className={cn(
          "flex min-h-0 min-w-0 flex-1 flex-col gap-4 overflow-y-auto py-4",
          !touch && "px-6 pb-6",
        )}
      >
        {/* The manifest holds all of a schedule. Every other kind reads a file. */}
        {error && item.kind !== "schedule" ? (
          <AlertCallout tone="error">{error}</AlertCallout>
        ) : (
          // Nothing checked the files before an install: a broken workflow must not break the page.
          <ErrorBoundary
            fallback={<AlertCallout tone="error">The file of this item is not valid.</AlertCallout>}
          >
            <ItemPreviewContent item={item} touch={touch} />
          </ErrorBoundary>
        )}
      </div>
    </div>
  );
}

/** Preview dialog (bottom sheet on phones) for one extension item. */
export function ItemPreview({
  item,
  pkg,
  error,
  onClose,
}: {
  item: PackageItem | null;
  pkg: MarketplacePackage;
  /** Why the files are not here. */
  error?: string;
  onClose: () => void;
}) {
  return (
    <ResponsiveOverlay
      desktop="dialog"
      open={item !== null}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <ResponsiveOverlayContent className="max-h-[90dvh] gap-0 overflow-hidden p-0 sm:max-w-2xl">
        {item ? <ItemPreviewBody item={item} pkg={pkg} error={error} /> : null}
      </ResponsiveOverlayContent>
    </ResponsiveOverlay>
  );
}
