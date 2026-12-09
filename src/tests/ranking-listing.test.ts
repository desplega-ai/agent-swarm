import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isInternalConfigKey, validateConfigValue } from "../be/swarm-config-guard";
import { buildListing, parseTelemetryRanking } from "../ranking/telemetry-ranking";
import { orgIdentityStatus } from "../utils/org-identity";

const FIXTURES = join(import.meta.dir, "..", "telemetry-contract", "ranking", "fixtures");
const read = (kind: string, file: string) => readFileSync(join(FIXTURES, kind, file), "utf8");

describe("telemetry_ranking contract fixtures", () => {
  for (const file of readdirSync(join(FIXTURES, "valid"))) {
    test(`valid/${file} parses`, () => {
      expect(() => parseTelemetryRanking(read("valid", file))).not.toThrow();
    });
  }
});

describe("buildListing", () => {
  const identity = orgIdentityStatus({ SWARM_ORG_NAME: "Acme", SWARM_ORG_WEBSITE: "acme.dev" });

  test("copies the name and domain from the org identity and blanks to null", () => {
    const listing = buildListing(
      identity,
      {
        category: "engineering",
        subcategory: "qa-testing",
        description: "  ",
        sourceCodeUrl: null,
      },
      new Date("2026-10-18T10:00:00Z"),
    );
    expect(listing).toEqual({
      v: 1,
      name: "Acme",
      domain: "acme.dev",
      category: "engineering",
      subcategory: "qa-testing",
      description: null,
      sourceCodeUrl: null,
      updatedAt: "2026-10-18T10:00:00.000Z",
    });
  });

  test("refuses a missing identity and an http source URL", () => {
    expect(() =>
      buildListing(orgIdentityStatus({ SWARM_ORG_NAME: "Swarm", SWARM_ORG_WEBSITE: "acme.dev" }), {
        category: "other",
      }),
    ).toThrow("SWARM_ORG_NAME");
    expect(() =>
      buildListing(identity, { category: "other", sourceCodeUrl: "http://github.com/acme" }),
    ).toThrow();
  });
});

describe("config guard", () => {
  test("telemetry_ranking is internal and validated", () => {
    expect(isInternalConfigKey("telemetry_ranking")).toBe(true);
    expect(validateConfigValue("telemetry_ranking", "{}")).toContain("telemetry_ranking");
    expect(validateConfigValue("telemetry_ranking", read("valid", "full.json"))).toBeNull();
  });
});
