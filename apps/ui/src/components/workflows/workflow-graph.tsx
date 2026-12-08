import { Background, Controls, ReactFlow, useReactFlow } from "@xyflow/react";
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
  const reduceMotion = useReducedMotion();
  const prevRef = useRef(trigger);

  useEffect(() => {
    if (prevRef.current === trigger) return;
    prevRef.current = trigger;
    // Wait for sibling panel width transitions (200ms open / 150ms close) to settle
    // before measuring the canvas and refitting the graph.
    const delayMs = reduceMotion ? 0 : 220;
    const timer = setTimeout(() => {
      void fitView({ padding: 0.2, duration: reduceMotion ? 0 : 200 });
    }, delayMs);
    return () => clearTimeout(timer);
  }, [fitView, reduceMotion, trigger]);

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
