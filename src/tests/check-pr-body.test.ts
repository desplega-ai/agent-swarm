import { describe, expect, test } from "bun:test";
import { checkPrBody } from "../../scripts/check-pr-body";

const TEMPLATE = `<!-- top comment -->

## Intent

<!-- guidance -->

## Repro <!-- fix -->

<!-- guidance -->

## Urgency <!-- pick one -->

<!-- guidance -->

- [ ] asap
- [ ] nice to have

## Evidence <!-- optional -->

<!-- guidance -->
`;

const URGENT = "## Urgency\n- [ ] asap\n- [x] nice to have\n";

describe("check-pr-body", () => {
  test("a filled feature body passes without fix sections", () => {
    const body = `## intent\nBecause.\n\n${URGENT}\n## Notes\nextra\n`;
    expect(checkPrBody(TEMPLATE, body, "feat: x")).toEqual([]);
  });

  test("an unedited template and an empty body fail", () => {
    expect(checkPrBody(TEMPLATE, TEMPLATE, "fix: x")).toEqual([
      "empty section: ## Intent",
      "empty section: ## Repro",
      "## Urgency: check exactly one of: asap, nice to have",
    ]);
    expect(checkPrBody(TEMPLATE, "")).toEqual([
      "missing section: ## Intent",
      "missing section: ## Urgency",
    ]);
  });
});
