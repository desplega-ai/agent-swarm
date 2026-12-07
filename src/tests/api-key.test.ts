import { describe, expect, test } from "bun:test";
import { getApiKey } from "../utils/api-key";

describe("getApiKey", () => {
  test("returns API_KEY when only legacy var is set", () => {
    expect(getApiKey({ API_KEY: "legacy" })).toBe("legacy");
  });

  test("prefers AGENT_SWARM_API_KEY over API_KEY when both set", () => {
    expect(getApiKey({ AGENT_SWARM_API_KEY: "example-preferred", API_KEY: "legacy" })).toBe(
      "example-preferred",
    );
  });
});
