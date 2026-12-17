import { describe, expect, test } from "bun:test";
import { validateConfigValue } from "../be/swarm-config-guard";
import { buildContext } from "../telemetry-context";
import { isFilledOrgLogoUrl, normalizeOrgWebsite, websiteSuggestion } from "../utils/org-website";

describe("normalizeOrgWebsite", () => {
  const rejected = [
    "",
    "   ",
    "localhost",
    "http://localhost:3000",
    "intranet",
    "10.0.0.1",
    "http://[::1]/",
    "printer.local",
    "api.internal",
    "ftp://acme.com",
    "https://user:pass@acme.com",
    "acme..com",
    "-acme.com",
    "acme.123",
    `${"a".repeat(250)}.com`,
  ];
  for (const input of rejected) {
    test(`rejects ${JSON.stringify(input.slice(0, 40))}`, () => {
      expect(normalizeOrgWebsite(input)).toBeNull();
    });
  }
});

describe("org logo URL", () => {
  test("a logo a person set is not a filled one", () => {
    expect(isFilledOrgLogoUrl("https://acme.com/logo.svg")).toBe(false);
    expect(isFilledOrgLogoUrl("")).toBe(false);
    expect(isFilledOrgLogoUrl("not a url")).toBe(false);
  });
});

describe("websiteSuggestion", () => {
  test("suggests a company email domain and never a free-mail one", () => {
    expect(websiteSuggestion("acme.com")).toBe("acme.com");
    expect(websiteSuggestion("gmail.com")).toBeNull();
    expect(websiteSuggestion(null)).toBeNull();
  });
});

describe("SWARM_ORG_WEBSITE config guard", () => {
  test("rejects anything that is not already a bare public hostname", () => {
    for (const value of ["https://acme.com", "www.acme.com", "localhost", "10.0.0.1"]) {
      expect(validateConfigValue("SWARM_ORG_WEBSITE", value)).toContain("SWARM_ORG_WEBSITE");
    }
  });

  test("SWARM_USED_BY_CONSENT is a boolean", () => {
    expect(validateConfigValue("SWARM_USED_BY_CONSENT", "true")).toBeNull();
    expect(validateConfigValue("SWARM_USED_BY_CONSENT", "maybe")).not.toBeNull();
  });
});

describe("SWARM_ORG_ACQUISITION_ASSISTANT config guard", () => {
  test("accepts the listed assistants, blank, and the legacy cursor and copilot", () => {
    for (const value of ["", "chatgpt", "grok", "other", "cursor", "copilot"]) {
      expect(validateConfigValue("SWARM_ORG_ACQUISITION_ASSISTANT", value)).toBeNull();
    }
  });

  test("rejects an assistant no build offered", () => {
    for (const value of ["bard", "Cursor", "github_copilot"]) {
      expect(validateConfigValue("SWARM_ORG_ACQUISITION_ASSISTANT", value)).toContain(
        "SWARM_ORG_ACQUISITION_ASSISTANT",
      );
    }
  });
});

describe("org_website in the telemetry context", () => {
  const input = {
    orgId: "org_0123456789abcdef",
    installationId: "install_0123456789abcdef",
    isCloud: false,
    isE2b: false,
    swarmVersion: "1.0.0",
  };

  test("is left out, not null, when unset or invalid", () => {
    expect(buildContext(input)).not.toHaveProperty("org_website");
    expect(buildContext({ ...input, orgWebsite: "not a host" })).not.toHaveProperty("org_website");
  });
});
