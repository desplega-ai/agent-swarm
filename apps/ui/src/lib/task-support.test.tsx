import { describe, expect, test } from "bun:test";
import type { Agent } from "../api/types";
import { getLeadCredentialIssue } from "./task-support";

const baseLead: Agent = {
  id: "lead-1",
  name: "Lead",
  isLead: true,
  status: "waiting_for_credentials",
  createdAt: "2026-09-03T00:00:00.000Z",
  lastUpdatedAt: "2026-09-03T00:00:00.000Z",
};

describe("getLeadCredentialIssue", () => {
  test("returns the API-reported missing credentials and hint for an unready lead", () => {
    const issue = getLeadCredentialIssue(
      [
        {
          ...baseLead,
          harnessProvider: "claude",
          credStatus: {
            ready: false,
            missing: ["CLAUDE_CODE_OAUTH_TOKEN"],
            hint: "Run claude setup-token",
            reportedAt: 1,
          },
        },
      ],
      true,
    );

    expect(issue).toEqual({
      agentId: "lead-1",
      agentName: "Lead",
      provider: "claude",
      missing: ["CLAUDE_CODE_OAUTH_TOKEN"],
      hint: "Run claude setup-token",
    });
  });
});
