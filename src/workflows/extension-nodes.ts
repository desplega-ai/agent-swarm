import type { WorkflowDefinition, WorkflowNode } from "../types";

/** Managed workflows use these engine operations without additional SDK grants. */
export const EXTENSION_WORKFLOW_NODE_TYPES = [
  "agent-task",
  "code-match",
  "foreach",
  "property-match",
  "sub-workflow",
  "swarm-script",
  "validate",
  "wait",
] as const;

type ExecutionNode = Pick<WorkflowNode, "id" | "type" | "config" | "validation">;

/** Use one traversal for runtime policy and package dependency checks. */
export function workflowExecutionNodes(node: ExecutionNode): ExecutionNode[] {
  const nodes = [node];
  if (node.type === "foreach") {
    const body = node.config.body;
    if (body && typeof body === "object" && !Array.isArray(body)) {
      const spec = body as { type?: unknown; config?: unknown };
      nodes.push(
        ...workflowExecutionNodes({
          id: `${node.id}.body`,
          type: String(spec.type),
          config: (spec.config ?? {}) as Record<string, unknown>,
        }),
      );
    }
  }
  if (node.validation) {
    nodes.push(
      ...workflowExecutionNodes({
        id: `${node.id}.validation`,
        type: node.validation.executor || "validate",
        config: node.validation.config,
      }),
    );
  }
  return nodes;
}

export function extensionWorkflowNodeProblems(node: ExecutionNode): string[] {
  return workflowExecutionNodes(node).flatMap(executorProblems);
}

function executorProblems(node: ExecutionNode): string[] {
  const problems: string[] = [];
  if (!(EXTENSION_WORKFLOW_NODE_TYPES as readonly string[]).includes(node.type)) {
    problems.push(
      `Node "${node.id}" uses unsupported extension workflow type "${node.type}". Supported types: ${EXTENSION_WORKFLOW_NODE_TYPES.join(", ")}.`,
    );
  }
  if (node.type === "validate" && node.config.prompt && !node.config.schema) {
    problems.push(
      `Node "${node.id}" cannot use prompt-based validation in an extension workflow. Use schema validation.`,
    );
  }
  return problems;
}

export function extensionWorkflowDefinitionProblems(definition: WorkflowDefinition): string[] {
  return definition.nodes.flatMap(extensionWorkflowNodeProblems);
}
