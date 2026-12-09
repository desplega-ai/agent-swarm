/**
 * Integration `*_DISABLE` flags parse identically via the shared env-flag
 * parser (issue #1939).
 *
 * GITHUB_DISABLE, JIRA_DISABLE, LINEAR_DISABLE, AGENTMAIL_DISABLE and
 * SLACK_DISABLE used to hand-roll `value === "true" || value === "1"`,
 * silently ignoring "TRUE", "True" or " 1 " — while the config validator
 * and `isEnvFlagEnabled` (already used by GITLAB_DISABLE /
 * AZURE_DEVOPS_DISABLE) accept any case. Every read now goes through
 * `isEnvFlagEnabled`, so these tests pin the shared-parser behavior at
 * each integration's entry point.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { isAgentMailEnabled, resetAgentMail } from "../agentmail/app";
import { isBitbucketEnabled, resetBitbucket } from "../bitbucket/auth";
import { isGitHubEnabled, resetGitHub } from "../github/app";
import { isJiraEnabled, resetJira } from "../jira/app";
import { isLinearEnabled, resetLinear } from "../linear/app";
import { getSlackConfiguration } from "../slack/config";

const ENV_KEYS = [
  "GITHUB_DISABLE",
  "GITHUB_WEBHOOK_SECRET",
  "JIRA_DISABLE",
  "JIRA_CLIENT_ID",
  "LINEAR_DISABLE",
  "LINEAR_CLIENT_ID",
  "JIRA_ENABLED",
  "LINEAR_ENABLED",
  "AGENTMAIL_DISABLE",
  "AGENTMAIL_WEBHOOK_SECRET",
  "BITBUCKET_DISABLE",
  "BITBUCKET_WEBHOOK_SECRET",
] as const;
const originalEnv = new Map(ENV_KEYS.map((key) => [key, process.env[key]]));

// Spellings the hand-rolled `=== "true" || === "1"` checks used to ignore.
const TRUTHY_SPELLINGS = ["true", "TRUE", "True", "1", " 1 ", " True "];
// Everything that must NOT disable the integration.
const NON_DISABLING = ["false", "FALSE", "0", " 0 ", "", undefined];

beforeEach(() => {
  for (const key of ENV_KEYS) delete process.env[key];
});

afterEach(() => {
  resetGitHub();
  resetAgentMail();
  resetJira();
  resetLinear();
  resetBitbucket();
  for (const key of ENV_KEYS) {
    const value = originalEnv.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

describe("GitHub GITHUB_DISABLE", () => {
  test("every truthy spelling disables the integration", () => {
    process.env.GITHUB_WEBHOOK_SECRET = "secret";
    for (const spelling of TRUTHY_SPELLINGS) {
      process.env.GITHUB_DISABLE = spelling;
      expect(isGitHubEnabled()).toBe(false);
    }
  });

  test("non-disabling values keep the integration enabled", () => {
    process.env.GITHUB_WEBHOOK_SECRET = "secret";
    for (const value of NON_DISABLING) {
      if (value === undefined) delete process.env.GITHUB_DISABLE;
      else process.env.GITHUB_DISABLE = value;
      expect(isGitHubEnabled()).toBe(true);
    }
  });
});

describe("Jira JIRA_DISABLE", () => {
  test("every truthy spelling disables the integration", () => {
    process.env.JIRA_CLIENT_ID = "client-id";
    for (const spelling of TRUTHY_SPELLINGS) {
      process.env.JIRA_DISABLE = spelling;
      expect(isJiraEnabled()).toBe(false);
    }
  });
});

describe("Linear LINEAR_DISABLE", () => {
  test("every truthy spelling disables the integration", () => {
    process.env.LINEAR_CLIENT_ID = "client-id";
    for (const spelling of TRUTHY_SPELLINGS) {
      process.env.LINEAR_DISABLE = spelling;
      expect(isLinearEnabled()).toBe(false);
    }
  });
});

// `*_ENABLED` is the inverse twin: only falsy spellings switch it off, and
// unset or unrecognized values keep the default (enabled).
const FALSY_SPELLINGS = ["false", "FALSE", "False", "0", " 0 ", " False "];
const KEEP_ENABLED = ["true", "TRUE", "1", "", "treu", undefined];

describe("Jira JIRA_ENABLED", () => {
  test("every falsy spelling disables the integration", () => {
    process.env.JIRA_CLIENT_ID = "client-id";
    for (const spelling of FALSY_SPELLINGS) {
      process.env.JIRA_ENABLED = spelling;
      expect(isJiraEnabled()).toBe(false);
    }
  });

  test("truthy, unset and unrecognized values keep the integration enabled", () => {
    process.env.JIRA_CLIENT_ID = "client-id";
    for (const value of KEEP_ENABLED) {
      if (value === undefined) delete process.env.JIRA_ENABLED;
      else process.env.JIRA_ENABLED = value;
      expect(isJiraEnabled()).toBe(true);
    }
  });
});

describe("AgentMail AGENTMAIL_DISABLE", () => {
  test("every truthy spelling disables the integration", () => {
    process.env.AGENTMAIL_WEBHOOK_SECRET = "secret";
    for (const spelling of TRUTHY_SPELLINGS) {
      process.env.AGENTMAIL_DISABLE = spelling;
      expect(isAgentMailEnabled()).toBe(false);
    }
  });
});

describe("Bitbucket BITBUCKET_DISABLE", () => {
  test("every truthy spelling disables the integration", () => {
    process.env.BITBUCKET_WEBHOOK_SECRET = "secret";
    for (const spelling of TRUTHY_SPELLINGS) {
      process.env.BITBUCKET_DISABLE = spelling;
      expect(isBitbucketEnabled()).toBe(false);
    }
  });

  test("stays disabled without a webhook secret", () => {
    expect(isBitbucketEnabled()).toBe(false);
  });
});

describe("Slack SLACK_DISABLE", () => {
  test("every truthy spelling reports disabled", () => {
    for (const spelling of TRUTHY_SPELLINGS) {
      expect(getSlackConfiguration({ SLACK_DISABLE: spelling }).disabled).toBe(true);
    }
  });
});
