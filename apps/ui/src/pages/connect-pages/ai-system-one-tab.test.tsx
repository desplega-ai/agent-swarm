import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import {
  calls,
  configRow,
  installAiTabDom,
  json,
  mount,
  presenceRoute,
  press,
  routes,
  settle,
  text,
} from "./ai-tabs-test-dom";

await installAiTabDom({ mock, beforeEach, afterEach, afterAll });

const { SystemOneTab } = await import("./ai-system-one-tab");

function serve(rows: ReturnType<typeof configRow>[], present: string[] = []) {
  routes["GET /api/config"] = () => json({ configs: rows });
  routes["GET /api/config/env-presence"] = presenceRoute(present);
  routes["PUT /api/config"] = (_url, init) => json(JSON.parse(String(init?.body)));
}

describe("System One tab", () => {
  test("the decide selector writes SYSTEM_ONE_DEFAULT_PROVIDER", async () => {
    serve([configRow("SYSTEM_ONE_EXTRACT_DEFAULT_PROVIDER", "cloudflare")]);
    const view = await mount(<SystemOneTab search="" onSetUp={() => {}} />);
    await settle();

    const decide = document.body.querySelector('[role="combobox"]') as HTMLElement;
    expect(decide.textContent).toContain("Jev via TypeSafe");
    const extract = document.body.querySelectorAll('[role="combobox"]')[1] as HTMLElement;
    expect(extract.textContent).toContain("Clairic via Cloudflare");

    await press(decide, "Enter");
    await settle(2);
    const option = Array.from(document.body.querySelectorAll('[role="option"]')).find(
      (el) => el.textContent === "Clef via Cloudflare",
    ) as HTMLElement | undefined;
    if (!option) throw new Error(`no Clef option in: ${text()}`);
    await press(option, "Enter");
    await settle();

    const writes = calls.filter((c) => c.method === "PUT" && c.path === "/api/config");
    expect(writes.map((c) => c.body)).toEqual([
      expect.objectContaining({
        scope: "global",
        key: "SYSTEM_ONE_DEFAULT_PROVIDER",
        value: "cloudflare",
        isSecret: false,
      }),
    ]);
    await view.cleanup();
  });
});
