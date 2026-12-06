import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkRouteImports } from "../../scripts/check-rbac-coverage";

test("the route audit rejects raw matchers and unimported factories", async () => {
  const dir = await mkdtemp(join(tmpdir(), "root-route-registration-"));
  try {
    await Bun.write(
      join(dir, "all-routes.ts"),
      "import './registered';\nimport './nested/typed.ts';",
    );
    await Bun.write(join(dir, "route-def.ts"), "matchRoute();");
    await Bun.write(join(dir, "utils.ts"), "export function matchRoute() {} ");
    await Bun.write(join(dir, "registered.ts"), "const handle = route\n({});");
    await Bun.write(join(dir, "nested/typed.ts"), "const handle = route({});");
    await Bun.write(
      join(dir, "notes.ts"),
      "// route({}); matchRoute();\nconst example = 'matchRoute()';",
    );
    expect(checkRouteImports(dir)).toEqual([]);

    await Bun.write(
      join(dir, "missing.ts"),
      "import { route as define } from './route-def';\nconst handle = define ({});",
    );
    expect(checkRouteImports(dir)).toEqual([
      expect.stringContaining("missing.ts registers routes but is not imported"),
    ]);
    await Bun.write(
      join(dir, "all-routes.ts"),
      "import './registered';\nimport './nested/typed';\nimport './missing';",
    );
    expect(checkRouteImports(dir)).toEqual([]);

    await Bun.write(
      join(dir, "raw.ts"),
      "import { matchRoute as raw } from './utils';\nraw('GET');",
    );
    expect(checkRouteImports(dir)).toEqual([
      "src/http/raw.ts:2: use route() instead of raw matchRoute().",
    ]);
    await Bun.write(
      join(dir, "raw.ts"),
      "import * as utils from './utils';\nutils.matchRoute('GET');",
    );
    expect(checkRouteImports(dir)).toEqual([
      "src/http/raw.ts:2: use route() instead of raw matchRoute().",
    ]);
    await Bun.write(join(dir, "raw.ts"), "matchRoute\n('GET');");
    expect(checkRouteImports(dir)).toEqual([
      "src/http/raw.ts:1: use route() instead of raw matchRoute().",
    ]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
