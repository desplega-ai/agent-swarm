import { describe, expect, mock, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";

mock.module("@/lib/utils", () => require("../../lib/utils"));
mock.module("@/components/ui/badge", () => require("../ui/badge"));

const { ScriptRunKindBadge, scriptRunOriginLabel } = await import("./script-run-kind-badge");

describe("script run origin label", () => {
  test("the phone row label matches the desktop badge for every origin", () => {
    const runs = [
      { kind: "inline" as const },
      { kind: "inline" as const, workflowRunId: "wr1" },
      { kind: "inline" as const, objectId: "o1" },
      { kind: "workflow" as const },
    ];
    expect(runs.map(scriptRunOriginLabel)).toEqual([
      "inline",
      "workflow step",
      "object",
      "workflow",
    ]);
    for (const run of runs) {
      const badge = renderToStaticMarkup(
        <ScriptRunKindBadge
          kind={run.kind}
          object={"objectId" in run}
          step={"workflowRunId" in run}
        />,
      );
      expect(badge.toLowerCase()).toContain(`>${scriptRunOriginLabel(run)}<`);
    }
  });
});
