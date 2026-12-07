import { describe, expect, test } from "bun:test";
import {
  checkPlaywrightPins,
  DOCKERFILE,
  UI_E2E_PACKAGE_JSON,
} from "../../scripts/check-playwright-version";

const dockerfile = (version: string) =>
  `RUN cat > package.json <<'EOF'\n{\n  "dependencies": {\n    "playwright": "${version}"\n  }\n}\nEOF\n`;
const uiE2e = (version: string) => ({ devDependencies: { "@playwright/test": version } });

describe("Playwright pin check", () => {
  test("a drifted Dockerfile pin fails", () => {
    expect(checkPlaywrightPins(dockerfile("1.58.0"), uiE2e("1.63.0"))).toEqual([
      `${DOCKERFILE}: global playwright is 1.58.0, ${UI_E2E_PACKAGE_JSON} @playwright/test is 1.63.0`,
    ]);
  });
});
