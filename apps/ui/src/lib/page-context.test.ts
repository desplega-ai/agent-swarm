import { describe, expect, test } from "bun:test";
import { getPageContext } from "./page-context";

function ctx(pathname: string) {
  const c = getPageContext({ pathname });
  if (!c) throw new Error(`expected a context for ${pathname}`);
  return c;
}

describe("getPageContext — entity routes", () => {
  const cases: Array<[string, string, string]> = [
    ["/agents/a1", "agent", "a1"],
    ["/tasks/t1", "task", "t1"],
    ["/workflows/w1", "workflow", "w1"],
    ["/workflow-runs/r1", "workflow-run", "r1"],
    ["/schedules/s1", "schedule", "s1"],
    ["/scripts/sc1", "script", "sc1"],
    ["/script-runs/sr1", "script-run", "sr1"],
    ["/pages/p1", "page", "p1"],
    ["/apps/ap1", "app", "ap1"],
    ["/apps/ap1/p/settings", "app", "ap1"],
    ["/skills/sk1", "skill", "sk1"],
    ["/templates/tp1", "template", "tp1"],
    ["/templates/tp1/history/3", "template", "tp1"],
    ["/integrations/tools/mcp-servers/m1", "mcp-server", "m1"],
    ["/repos/rp1", "repo", "rp1"],
    ["/people/u1", "person", "u1"],
    ["/integrations/tools/connections/c1", "connection", "c1"],
    ["/approval-requests/ar1", "approval-request", "ar1"],
  ];
  for (const [pathname, kind, ref] of cases) {
    test(`${pathname} → ${kind}:${ref}`, () => {
      const c = ctx(pathname);
      expect(c.kind).toBe(kind);
      expect(c.ref).toBe(ref);
      expect(c.pageKey).toBe(`task:ui:${kind}:${ref}`);
    });
  }
});

describe("getPageContext — key safety", () => {
  test("`:` inside an id is percent-encoded so it never adds a key part", () => {
    const c = ctx("/agents/a%3Ab");
    expect(c.ref).toBe("a:b");
    expect(c.pageKey).toBe("task:ui:agent:a%3Ab");
    expect(c.pageKey.split(":")).toHaveLength(4);
  });
});
