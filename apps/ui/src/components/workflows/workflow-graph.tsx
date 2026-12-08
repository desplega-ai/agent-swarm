import { Background, Controls, ReactFlow, useReactFlow, useStore } from "@xyflow/react";
import { useReducedMotion } from "motion/react";
import { useEffect, useMemo, useRef } from "react";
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

function FitViewOnTrigger({ trigger }: { trigger: unknown }) {
  const { fitView } = useReactFlow();
  const rfWidth = useStore((s) => s.width);
  const reduceMotion = useReducedMotion();
  const prevTriggerRef = useRef(trigger);
  const lastWidthRef = useRef(rfWidth);
  const pendingRef = useRef(false);
  const sawResizeRef = useRef(false);

  useEffect(() => {
    if (prevTriggerRef.current !== trigger) {
      prevTriggerRef.current = trigger;
      pendingRef.current = true;
      sawResizeRef.current = false;
    }

    const widthChanged = rfWidth > 0 && rfWidth !== lastWidthRef.current;
    if (widthChanged) {
      lastWidthRef.current = rfWidth;
      if (pendingRef.current) {
        sawResizeRef.current = true;
      }
    }

    if (!pendingRef.current || !sawResizeRef.current) return;

    // Under reduced motion, refit immediately with duration 0 as soon as ReactFlow's
    // own store width updates (so `fitView` is guaranteed to read the new width, even
    // after AnimatedReveal's exit opacity fade unmounts under heavy CPU load). Keep
    // `pendingRef` armed briefly in case a secondary layout shift (e.g. scrollbar) lands.
    if (reduceMotion) {
      void fitView({ padding: 0.2, duration: 0 });
      const settle = setTimeout(() => {
        pendingRef.current = false;
        sawResizeRef.current = false;
      }, 80);
      return () => clearTimeout(settle);
    }

    // Under normal motion, AnimatedReveal animates width across frames (200ms open /
    // 150ms close). Wait until ReactFlow's store width settles, then refit smoothly.
    const timer = setTimeout(() => {
      pendingRef.current = false;
      sawResizeRef.current = false;
      void fitView({ padding: 0.2, duration: 200 });
    }, 120);
    return () => clearTimeout(timer);
  }, [fitView, reduceMotion, rfWidth, trigger]);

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
    <div className={cn("min-h-[400px] h-[500px] rounded-lg border bg-card", className)}>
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
        {fitViewTrigger !== undefined && <FitViewOnTrigger trigger={fitViewTrigger} />}
      </ReactFlow>
    </div>
  );
}
