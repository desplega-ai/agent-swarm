import {
  Background,
  BackgroundVariant,
  Controls,
  type Edge,
  MarkerType,
  type Node,
  ReactFlow,
  ReactFlowProvider,
  useNodesInitialized,
  useNodesState,
  useReactFlow,
  useStore,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import dagre from "dagre";
import { Maximize2 } from "lucide-react";
import { useReducedMotion } from "motion/react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ResponsiveOverlay,
  ResponsiveOverlayContent,
  useOverlayKind,
} from "@/components/shared/responsive-overlay";
import { Button } from "@/components/ui/button";
import { DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useIsPhone } from "@/hooks/use-mobile";
import { useTheme } from "@/hooks/use-theme";
import { cn } from "@/lib/utils";
import type { EdgeTone, ExampleGraphData, ExampleNodeSpec } from "./example-data";
import {
  EventNode,
  ExampleEdge,
  type ExampleEdgeData,
  type LayoutDirection,
  PackageNode,
  ResultNode,
} from "./example-nodes";
import type { MarketplacePackage } from "./marketplace-data";
import { PackageIcon } from "./package-visuals";

const nodeTypes = {
  event: EventNode,
  package: PackageNode,
  result: ResultNode,
};

const edgeTypes = {
  example: ExampleEdge,
};

interface GraphBounds {
  width: number;
  height: number;
}

function edgeColor(tone: EdgeTone): string {
  switch (tone) {
    case "blocked":
      return "var(--color-status-error-strong)";
    case "allowed":
      return "var(--color-status-success-strong)";
    case "done":
      return "var(--color-status-info-strong)";
    case "incoming":
      return "var(--color-muted-foreground)";
  }
}

function estimateNodeSize(
  spec: ExampleNodeSpec,
  expanded: boolean,
): { width: number; height: number } {
  if (spec.type === "package") {
    return expanded ? { width: 152, height: 112 } : { width: 132, height: 92 };
  }
  if (spec.type === "event") {
    return expanded ? { width: 224, height: 98 } : { width: 196, height: 74 };
  }
  return expanded ? { width: 232, height: 102 } : { width: 204, height: 78 };
}

function layoutWithDagre(
  nodes: Node[],
  edges: Edge[],
  direction: LayoutDirection,
  expanded: boolean,
  sizes: Map<string, { width: number; height: number }>,
): { nodes: Node[]; bounds: GraphBounds } {
  const g = new dagre.graphlib.Graph();
  g.setDefaultEdgeLabel(() => ({}));
  g.setGraph({
    rankdir: direction,
    nodesep: expanded ? 24 : direction === "LR" ? 18 : 14,
    ranksep: expanded ? (direction === "LR" ? 72 : 52) : direction === "LR" ? 56 : 42,
    marginx: 8,
    marginy: 8,
  });

  for (const node of nodes) {
    const size = sizes.get(node.id) ?? { width: 180, height: 76 };
    g.setNode(node.id, { width: size.width, height: size.height });
  }
  for (const edge of edges) {
    g.setEdge(edge.source, edge.target);
  }

  dagre.layout(g);

  // Compute longest-path rank per node so single-node ranks center cleanly on the graph axis
  // instead of sticking to dagre's top/left edge when node heights or widths differ.
  const parents = new Map<string, string[]>();
  for (const node of nodes) parents.set(node.id, []);
  for (const edge of edges) parents.get(edge.target)?.push(edge.source);
  const rankCache = new Map<string, number>();
  const rankOf = (id: string): number => {
    const cached = rankCache.get(id);
    if (cached !== undefined) return cached;
    // A listed example can hold a loop: a node that is still open counts as a start.
    rankCache.set(id, 0);
    const ps = parents.get(id) ?? [];
    const r = ps.length === 0 ? 0 : Math.max(...ps.map(rankOf)) + 1;
    rankCache.set(id, r);
    return r;
  };

  const rankGroups = new Map<number, Node[]>();
  for (const node of nodes) {
    const r = rankOf(node.id);
    const list = rankGroups.get(r);
    if (list) list.push(node);
    else rankGroups.set(r, [node]);
  }

  const rawPos = new Map<string, { x: number; y: number; w: number; h: number }>();
  for (const node of nodes) {
    const pos = g.node(node.id);
    const size = sizes.get(node.id) ?? { width: 180, height: 76 };
    rawPos.set(node.id, {
      x: pos.x - size.width / 2,
      y: pos.y - size.height / 2,
      w: size.width,
      h: size.height,
    });
  }

  let crossMin = Number.POSITIVE_INFINITY;
  let crossMax = Number.NEGATIVE_INFINITY;
  for (const group of rankGroups.values()) {
    if (group.length < 2) continue;
    for (const node of group) {
      const rect = rawPos.get(node.id);
      if (!rect) continue;
      if (direction === "LR") {
        crossMin = Math.min(crossMin, rect.y);
        crossMax = Math.max(crossMax, rect.y + rect.h);
      } else {
        crossMin = Math.min(crossMin, rect.x);
        crossMax = Math.max(crossMax, rect.x + rect.w);
      }
    }
  }

  if (!Number.isFinite(crossMin)) {
    crossMin = 0;
    crossMax = 0;
    for (const rect of rawPos.values()) {
      crossMax = Math.max(crossMax, direction === "LR" ? rect.h : rect.w);
    }
  }
  const crossCenter = (crossMin + crossMax) / 2;

  for (const group of rankGroups.values()) {
    if (group.length !== 1) continue;
    const rect = rawPos.get(group[0].id);
    if (!rect) continue;
    if (direction === "LR") {
      rect.y = crossCenter - rect.h / 2;
    } else {
      rect.x = crossCenter - rect.w / 2;
    }
  }

  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;

  const laidOut = nodes.map((node) => {
    const rect = rawPos.get(node.id) ?? { x: 0, y: 0, w: 180, h: 76 };
    minX = Math.min(minX, rect.x);
    minY = Math.min(minY, rect.y);
    maxX = Math.max(maxX, rect.x + rect.w);
    maxY = Math.max(maxY, rect.y + rect.h);
    return { ...node, position: { x: rect.x, y: rect.y } };
  });

  const bounds: GraphBounds =
    Number.isFinite(minX) && Number.isFinite(maxX)
      ? { width: Math.max(1, maxX - minX), height: Math.max(1, maxY - minY) }
      : { width: 480, height: 120 };

  return { nodes: laidOut, bounds };
}

function buildFlowElements(
  graph: ExampleGraphData,
  pkg: MarketplacePackage,
  direction: LayoutDirection,
  expanded: boolean,
  reduceMotion: boolean,
): { nodes: Node[]; edges: Edge[]; bounds: GraphBounds } {
  const incomingIds = new Set(graph.edges.map((e) => e.target));
  const outgoingIds = new Set(graph.edges.map((e) => e.source));
  const sizes = new Map<string, { width: number; height: number }>();

  const rawNodes: Node[] = graph.nodes.map((spec) => {
    sizes.set(spec.id, estimateNodeSize(spec, expanded));
    const common = {
      direction,
      expanded,
      hasTarget: incomingIds.has(spec.id),
      hasSource: outgoingIds.has(spec.id),
    };
    if (spec.type === "package") {
      return {
        id: spec.id,
        type: "package",
        position: { x: 0, y: 0 },
        data: { spec, pkg, ...common },
      };
    }
    return {
      id: spec.id,
      type: spec.type,
      position: { x: 0, y: 0 },
      data: { spec, ...common },
    };
  });

  const edges: Edge<ExampleEdgeData>[] = graph.edges.map((edge) => {
    const color = edgeColor(edge.tone);
    const isBlocked = edge.tone === "blocked";
    return {
      id: edge.id,
      type: "example",
      source: edge.source,
      target: edge.target,
      // Honor prefers-reduced-motion; blocked paths stay static and dashed.
      animated: !reduceMotion && !isBlocked,
      data: { tone: edge.tone, label: edge.label },
      style: {
        stroke: color,
        strokeWidth: 1.5,
        opacity: edge.tone === "incoming" ? 0.6 : 0.85,
        strokeDasharray: isBlocked ? "4 4" : undefined,
      },
      markerEnd: {
        type: MarkerType.ArrowClosed,
        width: 14,
        height: 14,
        color,
      },
    };
  });

  const { nodes, bounds } = layoutWithDagre(rawNodes, edges, direction, expanded, sizes);
  return { nodes, edges, bounds };
}

interface ExampleGraphCanvasProps {
  graph: ExampleGraphData;
  pkg: MarketplacePackage;
  direction: LayoutDirection;
  expanded: boolean;
  interactive: boolean;
  /** Even space on each side, with no room for the Enlarge button. */
  centered?: boolean;
  onBoundsChange?: (bounds: GraphBounds) => void;
}

function ExampleGraphInner({
  graph,
  pkg,
  direction,
  expanded,
  interactive,
  centered = false,
  onBoundsChange,
}: ExampleGraphCanvasProps) {
  const { theme } = useTheme();
  const reduceMotion = Boolean(useReducedMotion());
  const { fitView, getNodes } = useReactFlow();
  const nodesInitialized = useNodesInitialized();
  const rfWidth = useStore((s) => s.width);
  const rfHeight = useStore((s) => s.height);

  const initial = useMemo(
    () => buildFlowElements(graph, pkg, direction, expanded, reduceMotion),
    [graph, pkg, direction, expanded, reduceMotion],
  );

  const [nodes, setNodes, onNodesChange] = useNodesState<Node>(initial.nodes);
  const [layoutTick, setLayoutTick] = useState(0);
  const lastSignatureRef = useRef<string | null>(null);
  const fittedInteractiveTickRef = useRef("");

  useEffect(() => {
    setNodes(initial.nodes);
    lastSignatureRef.current = null;
    fittedInteractiveTickRef.current = "";
    onBoundsChange?.(initial.bounds);
  }, [initial, onBoundsChange, setNodes]);

  // Re-run dagre once React Flow measures actual card widths and heights so compact nodes align cleanly.
  useEffect(() => {
    if (!nodesInitialized) return;
    const measuredNodes = getNodes();
    if (measuredNodes.length === 0) return;

    const sizes = new Map<string, { width: number; height: number }>();
    const signatureParts: string[] = [];
    for (const node of measuredNodes) {
      const w = node.measured?.width;
      const h = node.measured?.height;
      if (!w || !h) return;
      sizes.set(node.id, { width: w, height: h });
      signatureParts.push(`${node.id}:${Math.round(w)}x${Math.round(h)}`);
    }

    const signature = signatureParts.join("|");
    if (signature === lastSignatureRef.current) return;
    lastSignatureRef.current = signature;

    const { nodes: nextNodes, bounds } = layoutWithDagre(
      measuredNodes,
      initial.edges,
      direction,
      expanded,
      sizes,
    );
    setNodes(nextNodes);
    onBoundsChange?.(bounds);
    setLayoutTick((tick) => tick + 1);
  }, [nodesInitialized, getNodes, initial.edges, direction, expanded, onBoundsChange, setNodes]);

  const fitViewPadding = useMemo(() => {
    if (interactive) return 0.16;
    if (centered) return "20px" as const;
    // Reserve space for the corner Enlarge button without shrinking the dot background.
    return direction === "LR"
      ? {
          top: "24px" as const,
          right: "52px" as const,
          bottom: "24px" as const,
          left: "24px" as const,
        }
      : {
          top: "48px" as const,
          right: "16px" as const,
          bottom: "18px" as const,
          left: "16px" as const,
        };
  }, [interactive, centered, direction]);

  useEffect(() => {
    if (rfWidth <= 0 || rfHeight <= 0) return;
    // One fit per layout and per canvas size: a resize of the enlarged view fits again, a pan
    // or a zoom by the user does not.
    const fitKey = `${layoutTick}:${rfWidth}x${rfHeight}`;
    if (interactive && fittedInteractiveTickRef.current === fitKey) return;

    const frame = requestAnimationFrame(() => {
      // Marked here, so that a frame that was cancelled does not count as a fit.
      fittedInteractiveTickRef.current = fitKey;
      void fitView({
        padding: fitViewPadding,
        minZoom: interactive ? 0.35 : 0.45,
        maxZoom: interactive ? 1.6 : 1,
        duration: 0,
      });
    });
    return () => cancelAnimationFrame(frame);
  }, [fitView, fitViewPadding, interactive, layoutTick, rfWidth, rfHeight]);

  return (
    <div
      className={cn(
        "size-full",
        // Keep page scroll (wheel and touch) completely untouched over the inline preview.
        !interactive && "pointer-events-none select-none",
      )}
    >
      <ReactFlow
        nodes={nodes}
        edges={initial.edges}
        onNodesChange={onNodesChange}
        nodeTypes={nodeTypes}
        edgeTypes={edgeTypes}
        nodesDraggable={false}
        nodesConnectable={false}
        elementsSelectable={false}
        nodesFocusable={interactive}
        edgesFocusable={false}
        panOnDrag={interactive}
        panOnScroll={false}
        zoomOnScroll={interactive}
        zoomOnPinch={interactive}
        zoomOnDoubleClick={interactive}
        preventScrolling={interactive}
        disableKeyboardA11y={!interactive}
        minZoom={interactive ? 0.35 : 0.45}
        maxZoom={interactive ? 2 : 1}
        fitView
        fitViewOptions={{
          padding: fitViewPadding,
          minZoom: interactive ? 0.35 : 0.45,
          maxZoom: interactive ? 1.6 : 1,
        }}
        proOptions={{ hideAttribution: true }}
        colorMode={theme === "dark" ? "dark" : "light"}
        className="!bg-surface"
      >
        <Background
          variant={BackgroundVariant.Dots}
          gap={16}
          size={1.25}
          bgColor="var(--color-surface)"
          color="var(--color-border)"
        />
        {interactive ? <Controls showInteractive={false} /> : null}
      </ReactFlow>
    </div>
  );
}

function ExampleGraphCanvas(props: ExampleGraphCanvasProps) {
  // Remounting when extension, direction, or detail mode changes resets handle positions cleanly.
  const instanceKey = `${props.pkg.name}-${props.direction}-${props.expanded ? "lg" : "sm"}`;
  return (
    <ReactFlowProvider key={instanceKey}>
      <ExampleGraphInner {...props} />
    </ReactFlowProvider>
  );
}

function computeInlineHeight(
  bounds: GraphBounds,
  containerWidth: number,
  direction: LayoutDirection,
): number {
  if (direction === "LR") {
    const availableW = Math.max(240, containerWidth - 76);
    const scale = Math.min(1, Math.max(0.55, availableW / Math.max(1, bounds.width)));
    const fitted = Math.ceil(bounds.height * scale + 56);
    return Math.min(340, Math.max(176, fitted));
  }
  const availableW = Math.max(220, containerWidth - 32);
  const scale = Math.min(1, Math.max(0.48, availableW / Math.max(1, bounds.width)));
  const fitted = Math.ceil(bounds.height * scale + 74);
  return Math.min(420, Math.max(256, fitted));
}

function EnlargedDialogBody({
  pkg,
  graph,
  direction,
}: {
  pkg: MarketplacePackage;
  graph: ExampleGraphData;
  direction: LayoutDirection;
}) {
  const touch = useOverlayKind() === "drawer";

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <DialogHeader
        className={cn("min-w-0 gap-2 text-left", touch ? "px-4 pt-2 pb-3" : "px-6 pt-5 pb-4")}
      >
        <div className={cn("flex items-center gap-3", !touch && "pr-8")}>
          <PackageIcon pkg={pkg} size="sm" />
          <div className="min-w-0 flex-1">
            <DialogTitle className="truncate text-base leading-6">{pkg.title}</DialogTitle>
            <DialogDescription className="text-xs leading-5">
              Example flow · Drag to pan, scroll or use controls to zoom
            </DialogDescription>
          </div>
        </div>
      </DialogHeader>

      {/* A drag on the graph moves the graph: it must not close the drawer on a phone. */}
      <div
        data-vaul-no-drag
        className={cn(
          "relative min-w-0 border-t border-border bg-surface",
          touch ? "h-[65dvh] min-h-[320px]" : "min-h-0 flex-1",
        )}
      >
        <ExampleGraphCanvas graph={graph} pkg={pkg} direction={direction} expanded interactive />
      </div>
    </div>
  );
}

function useGraphBounds(direction: LayoutDirection) {
  const [bounds, setBounds] = useState<GraphBounds>(() =>
    direction === "LR" ? { width: 520, height: 100 } : { width: 220, height: 300 },
  );
  const onBoundsChange = useCallback((next: GraphBounds) => {
    setBounds((prev) =>
      Math.abs(prev.width - next.width) < 2 && Math.abs(prev.height - next.height) < 2
        ? prev
        : next,
    );
  }, []);
  return { bounds, onBoundsChange };
}

/** The same scene in a card of `width` pixels, to look at only. */
export function ExamplePreview({
  pkg,
  graph,
  width,
}: {
  pkg: MarketplacePackage;
  graph: ExampleGraphData;
  width: number;
}) {
  const { bounds, onBoundsChange } = useGraphBounds("LR");
  return (
    <figure
      aria-label={`Example flow for ${pkg.title}`}
      style={{ height: computeInlineHeight(bounds, width, "LR") }}
    >
      <ExampleGraphCanvas
        graph={graph}
        pkg={pkg}
        direction="LR"
        expanded={false}
        interactive={false}
        centered
        onBoundsChange={onBoundsChange}
      />
    </figure>
  );
}

/** One visual scene of the extension at work: the incoming event, the extension, and its effects. */
export function ExampleFlow({ pkg, graph }: { pkg: MarketplacePackage; graph: ExampleGraphData }) {
  const isPhone = useIsPhone();
  const direction: LayoutDirection = isPhone ? "TB" : "LR";
  const [enlarged, setEnlarged] = useState(false);

  const stageRef = useRef<HTMLElement>(null);
  const [containerWidth, setContainerWidth] = useState(isPhone ? 350 : 720);
  const { bounds, onBoundsChange } = useGraphBounds(direction);

  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    setContainerWidth(el.clientWidth || (isPhone ? 350 : 720));
    const observer = new ResizeObserver((entries) => {
      const width = entries[0]?.contentRect.width;
      if (width && width > 0) setContainerWidth(width);
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [isPhone]);

  const height = computeInlineHeight(bounds, containerWidth, direction);

  return (
    <>
      <figure
        ref={stageRef}
        aria-label={`Example flow for ${pkg.title}`}
        className="relative overflow-hidden rounded-xl border border-border bg-surface"
        style={{ height }}
      >
        <div className="absolute top-2.5 right-2.5 z-10">
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                type="button"
                variant="outline"
                size="icon-sm"
                aria-label={`Enlarge ${pkg.title} example`}
                className="hit-area bg-card/90 shadow-xs backdrop-blur-xs"
                onClick={() => setEnlarged(true)}
              >
                <Maximize2 className="size-3.5" />
              </Button>
            </TooltipTrigger>
            <TooltipContent side="left">Enlarge</TooltipContent>
          </Tooltip>
        </div>

        <ExampleGraphCanvas
          graph={graph}
          pkg={pkg}
          direction={direction}
          expanded={false}
          interactive={false}
          onBoundsChange={onBoundsChange}
        />
      </figure>

      <ResponsiveOverlay desktop="dialog" open={enlarged} onOpenChange={setEnlarged}>
        <ResponsiveOverlayContent
          className="flex h-[min(78dvh,640px)] max-h-[90dvh] flex-col gap-0 overflow-hidden p-0 sm:max-w-4xl"
          drawerClassName="overflow-hidden p-0"
        >
          {enlarged ? <EnlargedDialogBody pkg={pkg} graph={graph} direction={direction} /> : null}
        </ResponsiveOverlayContent>
      </ResponsiveOverlay>
    </>
  );
}
