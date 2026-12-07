import { describe, expect, test } from "bun:test";
import { AgentFsError } from "./client";
import { type AgentFsStateInput, deriveAgentFsState } from "./state";
import type { MeResponse } from "./types";

const me: MeResponse = {
  userId: "user-1",
  email: "human@example.com",
  displayName: "Human",
  defaultOrgId: null,
  defaultDriveId: null,
};

const base: AgentFsStateInput = {
  statusLoading: false,
  endpoint: "http://fs.test",
  hasCredential: true,
  me: undefined,
  meError: null,
};

describe("deriveAgentFsState", () => {
  test("a 401 gives invalid-key and beats a cached me", () => {
    const unauthorized = new AgentFsError(401, "UNAUTHORIZED", "bad key");
    expect(deriveAgentFsState({ ...base, meError: unauthorized })).toEqual({
      state: "invalid-key",
      error: unauthorized,
    });
    expect(deriveAgentFsState({ ...base, me, meError: unauthorized }).state).toBe("invalid-key");
  });
});
