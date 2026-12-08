import { Background, Controls, ReactFlow, useReactFlow } from "@xyflow/react";
import { useReducedMotion } from "motion/react";
import { type RefObject, useEffect, useMemo, useRef } from "react";
import "@xyflow/react/dist/style.css";
import type { WorkflowDefinition, WorkflowRunStep } from "@/api/types";
import { useTheme } from "@/hooks/use-theme";
import { foreachParentIds, parseSyntheticStepId } from "@/lib/synthetic-step-id";
import { cn } from "@/lib/utils";
import { ActionNode } from "./action-node";
import { ConditionNode } from "./condition-node";
import { applyDagreLayout, toReactFlowGraph } from "./graph-utils";
import { TriggerNode } from "./trigger-node";

const nodeTypes = {
  triggerNode: TriggerNode,
  conditionNode: ConditionNode,
  actionNode: ActionNode,
};

interface WorkflowGraphProps {
  definition: WorkflowDefinition;
  steps?: WorkflowRunStep[];
  onNodeClick?: (nodeId: string) => void;
  selectedNodeId?: string | null;
  /** Change this value (e.g. a sibling panel open flag) to refit the viewport after resize. */
  fitViewTrigger?: unknown;
  className?: string;
}

function FitViewOnTrigger({
  trigger,
  containerRef,
}: {
  trigger: unknown;
  containerRef: RefObject<HTMLDivElement | null>;
}) {
  const { fitView } = useReactFlow();
  const reduceMotion = useReducedMotion();
  const prevTriggerRef = useRef(trigger);
  const observedWidthRef = useRef<number | null>(null);

  // Keep the latest settled canvas width so a trigger change knows whether
  // layout already shifted synchronously (reduced-motion open) or is still
  // waiting for an exit fade/tween (reduced-motion close, normal motion).
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    observedWidthRef.current = el.clientWidth;
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      observedWidthRef.current = el.clientWidth;
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [containerRef]);

  useEffect(() => {
    if (prevTriggerRef.current === trigger) return;
    prevTriggerRef.current = trigger;

    const el = containerRef.current;
    if (!el) return;

    const duration = reduceMotion ? 0 : 200;
    const settleMs = reduceMotion ? 32 : 60;
    const baselineWidth = observedWidthRef.current ?? el.clientWidth;

    let settleTimer: ReturnType<typeof setTimeout> | null = null;
    let deadlineTimer: ReturnType<typeof setTimeout> | null = null;
    let resizeObserver: ResizeObserver | null = null;

    const stop = () => {
      if (settleTimer !== null) clearTimeout(settleTimer);
      if (deadlineTimer !== null) clearTimeout(deadlineTimer);
      settleTimer = null;
      deadlineTimer = null;
      resizeObserver?.disconnect();
      resizeObserver = null;
    };

    const scheduleFit = () => {
      if (settleTimer !== null) clearTimeout(settleTimer);
      settleTimer = setTimeout(() => {
        stop();
        observedWidthRef.current = el.clientWidth;
        void fitView({ padding: 0.2, duration });
      }, settleMs);
    };

    if (typeof ResizeObserver === "undefined") {
      // Fallback for environments without ResizeObserver: wait past AnimatedReveal's 200ms tween.
      settleTimer = setTimeout(() => {
        stop();
        void fitView({ padding: 0.2, duration });
      }, 220);
      return stop;
    }

    // If width already changed synchronously on commit (e.g. reduced-motion open),
    // schedule a short settle so ReactFlow's internal ResizeObserver syncs first.
    if (el.clientWidth !== baselineWidth) {
      scheduleFit();
    }

    resizeObserver = new ResizeObserver(() => {
      if (el.clientWidth !== baselineWidth) {
        scheduleFit();
      }
    });
    resizeObserver.observe(el);

    // Stop listening if the container width never changes.
    deadlineTimer = setTimeout(stop, 600);

    return stop;
  }, [containerRef, fitView, reduceMotion, trigger]);

  return null;
}

export function WorkflowGraph({
  definition,
  steps,
  onNodeClick,
  selectedNodeId,
  fitViewTrigger,
  className,
}: WorkflowGraphProps) {
  const { theme } = useTheme();
  const containerRef = useRef<HTMLDivElement>(null);
  const { nodes, edges } = useMemo(() => {
    const graph = toReactFlowGraph(definition, steps);
    // A selected synthetic `foreach` child step highlights the parent node it fanned out from.
    const selectedParentNodeId = selectedNodeId
      ? parseSyntheticStepId(selectedNodeId, foreachParentIds(definition.nodes)).parentNodeId
      : null;
    if (selectedParentNodeId) {
      for (const node of graph.nodes) {
        if (node.id === selectedParentNodeId) {
          node.data = { ...node.data, selected: true };
        }
      }
      // Highlight adjacent edges with animated marching-ants style
      for (const edge of graph.edges) {
        if (edge.source === selectedParentNodeId || edge.target === selectedParentNodeId) {
          edge.animated = true;
          edge.style = {
            ...edge.style,
            stroke: "var(--color-amber-500)",
            strokeWidth: 2,
          };
          if (edge.markerEnd && typeof edge.markerEnd === "object") {
            edge.markerEnd = { ...edge.markerEnd, color: "var(--color-amber-500)" };
          }
        }
      }
    }
    const layoutNodes = applyDagreLayout(graph.nodes, graph.edges);
    return { nodes: layoutNodes, edges: graph.edges };
  }, [definition, steps, selectedNodeId]);

  return (
    <div
      ref={containerRef}
      className={cn("min-h-[400px] h-[500px] rounded-lg border bg-card", className)}
    >
      <ReactFlow
        nodes={nodes}
        edges={edges}
        nodeTypes={nodeTypes}
        nodesDraggable={false}
        nodesConnectable={false}
        elementsSelectable={false}
        onNodeClick={(_event, node) => onNodeClick?.(node.id)}
        fitView
        fitViewOptions={{ padding: 0.2 }}
        proOptions={{ hideAttribution: true }}
        colorMode={theme === "dark" ? "dark" : "light"}
      >
        <Background gap={16} size={1} />
        <Controls showInteractive={false} />
        {fitViewTrigger !== undefined && (
          <FitViewOnTrigger trigger={fitViewTrigger} containerRef={containerRef} />
        )}
      </ReactFlow>
    </div>
  );
}
