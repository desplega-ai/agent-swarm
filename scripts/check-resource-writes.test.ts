import { describe, expect, test } from "bun:test";
import { checkResourceWrites, type ResourceWrites } from "./check-resource-writes";

const table: ResourceWrites[] = [
  {
    resource: "widget",
    operations: "src/be/resources/widgets.ts",
    mutations: ["insertWidget", "deleteWidget"],
    repository: "widgets",
    allowedCallers: { "src/tools/legacy.ts": "books a widget inside its own transaction" },
  },
];

const check = (files: Record<string, string>) => checkResourceWrites(files, table);

describe("check-resource-writes", () => {
  test("accepts operations, type-only imports, look-alike names and listed callers", () => {
    expect(
      check({
        "src/http/widgets.ts": `
          import { deleteWidget as removeWidget, insertWidget } from "../be/resources/widgets";
          import type { deleteWidget } from "../be/db";
          import { type insertWidget as Row } from "@/be/db";
          import * as ops from "@/be/resources/widgets";
          // insertWidget is the raw insert; the operation wraps it.
          const message = "deleteWidget";
          function local(insertWidget: () => void) { insertWidget(); }
          const other = { deleteWidget() {} };
          other.deleteWidget();
          await ops.insertWidget(input);
        `,
        "src/tools/legacy.ts": `import { insertWidget } from "@/be/db"; await insertWidget(row);`,
      }),
    ).toEqual([]);
  });

  test("rejects each way to reach a raw mutation", () => {
    const failures = check({
      "src/http/a.ts": `import { deleteWidget } from "../be/db";`,
      "src/http/b.ts": `import { insertWidget as add } from "../be/db";`,
      "src/http/c.ts": `import * as db from "../be/db";\nawait db.deleteWidget(id);`,
      "src/tools/d.ts": `await getStorage().repos.widgets.insertWidget(row);`,
      "src/tools/e.ts": `await storage.repos["widgets"].deleteWidget(id);`,
      "src/tools/f.ts": `await anything["insertWidget"](row);`,
      "src/tools/g.ts": `const { deleteWidget } = await import("../be/db");`,
      "src/tools/h.ts": `async function f() { await (await import("@/be/db")).insertWidget(row); }`,
      "src/tools/i.ts": `const db = await import("../be/db");\nawait db.deleteWidget(id);`,
      "src/tools/j.ts": `const { insertWidget: add } = getStorage().repos.widgets;`,
    });
    expect(failures.map((failure) => failure.split(":").slice(0, 2).join(":"))).toEqual([
      "src/http/a.ts:1 imports deleteWidget",
      "src/http/b.ts:1 imports insertWidget",
      "src/http/c.ts:2 uses deleteWidget",
      "src/tools/d.ts:1 uses insertWidget",
      "src/tools/e.ts:1 uses deleteWidget",
      "src/tools/f.ts:1 reads insertWidget",
      "src/tools/g.ts:1 destructures deleteWidget",
      "src/tools/h.ts:1 uses insertWidget",
      "src/tools/i.ts:2 uses deleteWidget",
      "src/tools/j.ts:1 destructures insertWidget",
      "allowedCallers of widget lists src/tools/legacy.ts, which no longer reaches a widget mutation: remove the stale entry.",
    ]);
  });
});
