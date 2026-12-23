import { expect, test } from "bun:test";
import { packageItems } from "./package-content";

test("a workflow file gives the edges of its next nodes", () => {
  const items = packageItems({
    manifest: {
      name: "probe",
      description: "",
      version: "1.0.0",
      runtime: "api",
      assets: { workflows: [{ file: "review.yaml" }] },
    },
    files: {
      "review.yaml": `name: probe-review
definition:
  nodes:
    - { id: check, type: swarm-script, next: gate }
    - { id: gate, type: property-match, next: { "true": review } }
    - { id: review, type: agent-task, next: [save, tell] }
    - { id: save, type: swarm-script }
    - { id: tell, type: swarm-script }
`,
    },
  });
  const [workflow] = items;
  if (workflow?.kind !== "workflow") throw new Error("no workflow");
  const edges = workflow.definition.edges?.map(
    ({ source, sourcePort, target }) => `${source} ${sourcePort} ${target}`,
  );
  expect(edges).toEqual([
    "check default gate",
    "gate true review",
    "review default save",
    "review default tell",
  ]);
});
