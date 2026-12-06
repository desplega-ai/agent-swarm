import { describe, expect, test } from "bun:test";
import { canHaveOverview, resolveGroupPane } from "./use-case-overview";

describe("which groups get an Overview", () => {
  test("a user group can", () => {
    expect(canHaveOverview("shared/po-qa/")).toBe(true);
    expect(canHaveOverview("shared/acme/pricing/")).toBe(true);
    expect(canHaveOverview("personal/u1/notes/")).toBe(true);
  });

  test("the group pane: list on request, else the Overview when it qualifies", () => {
    expect(resolveGroupPane(null, true)).toBe("overview");
    expect(resolveGroupPane("overview", true)).toBe("overview");
    expect(resolveGroupPane("list", true)).toBe("list");
    expect(resolveGroupPane(null, false)).toBe("list");
    expect(resolveGroupPane("overview", false)).toBe("list");
    expect(resolveGroupPane(null, "pending")).toBe("pending");
    expect(resolveGroupPane("list", "pending")).toBe("list");
  });
});
