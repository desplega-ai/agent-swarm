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

// Embedded templates also use these native executors. External bundles and
// runs under an extension principal retain the narrower set above.
const BUILTIN_WORKFLOW_NODE_TYPES = [
  ...EXTENSION_WORKFLOW_NODE_TYPES,
  "script",
  "raw-llm",
  "notify",
];

type ExecutionNode = {
  id: string;
  type: string;
  config: Record<string, unknown>;
  validation?: { executor: string; config: Record<string, unknown> };
};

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
  return workflowExecutionNodes(node).flatMap((step) =>
    executorProblems(step, EXTENSION_WORKFLOW_NODE_TYPES),
  );
}

function executorProblems(node: ExecutionNode, supported: readonly string[]): string[] {
  const problems: string[] = [];
  if (!supported.includes(node.type)) {
    problems.push(
      `Node "${node.id}" uses unsupported extension workflow type "${node.type}". Supported types: ${supported.join(", ")}.`,
    );
  }
  if (node.type === "validate" && node.config.prompt && !node.config.schema) {
    problems.push(
      `Node "${node.id}" cannot use prompt-based validation in an extension workflow. Use schema validation.`,
    );
  }
  return problems;
}

export function extensionWorkflowDefinitionProblems(
  definition: { nodes: readonly ExecutionNode[] },
  builtin = false,
): string[] {
  const supported = builtin ? BUILTIN_WORKFLOW_NODE_TYPES : EXTENSION_WORKFLOW_NODE_TYPES;
  return definition.nodes
    .flatMap(workflowExecutionNodes)
    .flatMap((step) => executorProblems(step, supported));
}
