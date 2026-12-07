import { describe, expect, test } from "bun:test";
import { getUserCommsPrefs } from "../utils/requester-comms";

describe("getUserCommsPrefs", () => {
  test("picks trimmed string fields and drops the rest", () => {
    expect(
      getUserCommsPrefs({
        metadata: {
          comms: { tone: "  casual  ", language: "uk", verbosity: 3, extra: "ignored" },
        },
      }),
    ).toEqual({ tone: "casual", language: "uk", verbosity: undefined });
  });
});
