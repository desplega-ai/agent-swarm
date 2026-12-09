import { describe, expect, test } from "bun:test";
import { ACP_TARGET_CATALOG as UI_ACP_TARGET_CATALOG } from "../../apps/ui/src/lib/acp-target-catalog";
import { ACP_TARGET_CATALOG } from "../providers/acp-target-catalog";

describe("ACP dashboard runtime metadata", () => {
  test("keeps the dashboard preset catalog in sync", () => {
    expect(UI_ACP_TARGET_CATALOG).toEqual(ACP_TARGET_CATALOG);
  });
});
