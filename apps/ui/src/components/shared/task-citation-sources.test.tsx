import { afterAll, afterEach, describe, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act, useLayoutEffect } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { TaskCitation } from "../../../../../src/utils/task-citations";

if (!GlobalRegistrator.isRegistered) GlobalRegistrator.register();
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// The root-level test run cannot resolve ui's `@/` alias (same pattern as client.test.tsx).
mock.module("@radix-ui/react-use-layout-effect", () => ({ useLayoutEffect }));
mock.module("@/lib/utils", () => require("../../lib/utils"));
mock.module("@/components/ui/tooltip", () => require("../ui/tooltip"));
mock.module("@/components/ui/popover", () => require("../ui/popover"));
mock.module("@/lib/json-render/tip", () => require("../../lib/json-render/tip"));

const { createRoot } = await import("react-dom/client");
const { rehypeVerifiedChecks, TaskCitationSources, TaskVerifiedChecks, verifiedCheckComponents } =
  await import("./task-citation-sources");
const { TooltipProvider } = await import("../ui/tooltip");
const { defaultRehypePlugins, Streamdown } = await import("streamdown");
const { renderTaskCitations } = await import("../../../../../src/utils/task-citations");

let unmountDom: (() => Promise<void>) | null = null;
afterEach(async () => {
  if (unmountDom) {
    await unmountDom();
    unmountDom = null;
  }
  document.body.innerHTML = "";
});
afterAll(async () => {
  await GlobalRegistrator.unregister();
});

const base: TaskCitation = {
  index: 1,
  kind: "url",
  ref: "https://example.com/release",
  label: "Release page",
  resolvedUrl: "https://example.com/release",
  verified: "unchecked",
};

function render(output: string, citations: TaskCitation[]): string {
  return renderToStaticMarkup(
    <TooltipProvider>
      <TaskCitationSources text={output} citations={citations} />
    </TooltipProvider>,
  );
}

function renderChecks(_output: string, citations: TaskCitation[]): string {
  return renderToStaticMarkup(
    <TooltipProvider>
      <TaskVerifiedChecks citations={citations} />
    </TooltipProvider>,
  );
}

describe("TaskCitationSources", () => {
  test("a verification shows its label in the sources line, with no check or claim", () => {
    const html = render("Merged and working.", [
      { ...base, verifies: "release page loads 200 at abc123" },
    ]);
    expect(html).toContain("General sources:");
    expect(html).toContain("Release page");
    expect(html).not.toContain("Verified");
    expect(html).not.toContain("release page loads 200");
    expect(html).not.toContain("✓");
  });

  test("a plain source has no check, and a dropped one does not render", () => {
    const html = render("Answer [citation:1].", [
      base,
      { ...base, index: 2, verified: "false", verifies: "page loads" },
    ]);
    expect(html).toContain("Sources:");
    expect(html).toContain('href="https://example.com/release"');
    expect(html).not.toContain("Verified");
    expect(html).not.toContain("[2]");
  });

  test("inlineVerified leaves verifications out, plain sources stay", () => {
    const html = renderToStaticMarkup(
      <TaskCitationSources
        text="Deployed [citation:1], see [citation:2]."
        citations={[
          { ...base, verifies: "release page loads 200" },
          { ...base, index: 2, label: "Changelog" },
        ]}
        inlineVerified
      />,
    );
    expect(html).toContain("Changelog");
    expect(html).not.toContain("Release page");
    expect(
      renderToStaticMarkup(
        <TaskCitationSources
          text="Deployed [citation:1]."
          citations={[{ ...base, verifies: "release page loads 200" }]}
          inlineVerified
        />,
      ),
    ).toBe("");
  });
});

const proofs: TaskCitation[] = [
  { ...base, verifies: "release page loads 200" },
  {
    ...base,
    index: 2,
    label: "CI run",
    ref: "https://ci.example.com/1",
    resolvedUrl: "https://ci.example.com/1",
    verifies: " release page  loads 200 ",
  },
];

const multiClaimProofs: TaskCitation[] = [
  ...proofs,
  {
    ...base,
    index: 3,
    label: "Test log",
    ref: "https://ci.example.com/tests",
    resolvedUrl: "https://ci.example.com/tests",
    verifies: "tests pass",
  },
];

describe("inline verified check", () => {
  test("the marker draws as one check through Streamdown's own plugins", () => {
    const html = renderToStaticMarkup(
      <TooltipProvider>
        <Streamdown
          components={verifiedCheckComponents(proofs)}
          rehypePlugins={[...Object.values(defaultRehypePlugins), rehypeVerifiedChecks]}
        >
          {renderTaskCitations(
            "Deployed [citation:1][citation:2].",
            proofs,
            "markdown",
            false,
            true,
          )}
        </Streamdown>
      </TooltipProvider>,
    );
    expect(html.match(/aria-label="Verified: release page loads 200"/g)).toHaveLength(1);
    // Two linked proofs: the check opens their list, so Tab can reach each one.
    expect(html).toMatch(/<button [^>]*aria-label="Verified[^>]*aria-haspopup="dialog"/);
    expect(html).not.toContain("[1]");
    expect(html).not.toContain("#verified");
  });

  test("with multiple claims, each inline check shows only the claim it names", () => {
    const html = renderToStaticMarkup(
      <TooltipProvider>
        <Streamdown
          components={verifiedCheckComponents(multiClaimProofs)}
          rehypePlugins={[...Object.values(defaultRehypePlugins), rehypeVerifiedChecks]}
        >
          {renderTaskCitations(
            "Deployed [citation:1][citation:2] and verified [citation:3].",
            multiClaimProofs,
            "markdown",
            false,
            true,
          )}
        </Streamdown>
      </TooltipProvider>,
    );
    expect(html.match(/aria-label="Verified: release page loads 200"/g)).toHaveLength(1);
    expect(html.match(/aria-label="Verified: tests pass"/g)).toHaveLength(1);
    expect(html.match(/aria-label="Verified: /g)).toHaveLength(2);
    expect(html).not.toContain("Verified: 2 claims");
    expect(html).toMatch(
      /<a [^>]*href="https:\/\/ci\.example\.com\/tests"[^>]*aria-label="Verified: tests pass"/,
    );
  });
});

describe("TaskVerifiedChecks", () => {
  test("multiple claims collapse into one popover button counting distinct claims", () => {
    const html = renderChecks("Deployed.", multiClaimProofs);
    expect(html.match(/aria-label="Verified: /g)).toHaveLength(1);
    expect(html).toMatch(/<button [^>]*aria-label="Verified: 2 claims"[^>]*aria-haspopup="dialog"/);
    expect(html).not.toMatch(/<a [^>]*aria-label="Verified/);
  });

  test("multiple claims without links still collapse into one popover button", () => {
    const html = renderChecks("Ran it.", [
      { ...base, kind: "memory", ref: "m1", resolvedUrl: null, verifies: "ran locally" },
      { ...base, index: 2, kind: "memory", ref: "m2", resolvedUrl: null, verifies: "logs clean" },
    ]);
    expect(html.match(/aria-label="Verified: /g)).toHaveLength(1);
    expect(html).toMatch(/<button [^>]*aria-label="Verified: 2 claims"[^>]*aria-haspopup="dialog"/);
  });

  test("opening the 2+ claims popover renders every claim and its source links", async () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    unmountDom = async () => {
      await act(async () => root.unmount());
      host.remove();
    };
    await act(async () => {
      root.render(
        <TooltipProvider>
          <TaskVerifiedChecks citations={multiClaimProofs} />
        </TooltipProvider>,
      );
    });
    const trigger = host.querySelector<HTMLButtonElement>(
      'button[aria-label="Verified: 2 claims"]',
    );
    expect(trigger).not.toBeNull();
    await act(async () => {
      trigger?.click();
    });
    const dialog = document.querySelector<HTMLElement>(
      '[role="dialog"][aria-label="Verified: 2 claims"]',
    );
    expect(dialog).not.toBeNull();
    expect(dialog?.textContent).toContain("Verified (2)");
    expect(dialog?.textContent).toContain("release page loads 200");
    expect(dialog?.textContent).toContain("tests pass");
    const hrefs = [...(dialog?.querySelectorAll("a") ?? [])].map((a) => a.getAttribute("href"));
    expect(hrefs).toEqual([
      "https://example.com/release",
      "https://ci.example.com/1",
      "https://ci.example.com/tests",
    ]);
  });

  test("touch tap opens the popover for grouped claims and multi-source claims, while single linked claim toggles tooltip", async () => {
    const mount = async (citations: TaskCitation[]) => {
      if (unmountDom) {
        await unmountDom();
        unmountDom = null;
      }
      document.body.innerHTML = "";
      const host = document.createElement("div");
      document.body.appendChild(host);
      const root = createRoot(host);
      unmountDom = async () => {
        await act(async () => root.unmount());
        host.remove();
      };
      await act(async () => {
        root.render(
          <TooltipProvider>
            <TaskVerifiedChecks citations={citations} />
          </TooltipProvider>,
        );
      });
      return host;
    };

    const touchTap = async (el: HTMLElement) => {
      let clickDefaultPrevented = false;
      await act(async () => {
        el.dispatchEvent(
          new PointerEvent("pointerdown", {
            bubbles: true,
            cancelable: true,
            pointerType: "touch",
          }),
        );
        const clickEvent = new MouseEvent("click", { bubbles: true, cancelable: true });
        el.dispatchEvent(clickEvent);
        clickDefaultPrevented = clickEvent.defaultPrevented;
      });
      return clickDefaultPrevented;
    };

    // Grouped multi-claim check: touch tap opens the dialog popover, not the tooltip.
    const multiHost = await mount(multiClaimProofs);
    const multiTrigger = multiHost.querySelector<HTMLButtonElement>(
      'button[aria-label="Verified: 2 claims"]',
    )!;
    expect(await touchTap(multiTrigger)).toBe(false);
    expect(
      document.querySelector('[role="dialog"][aria-label="Verified: 2 claims"]'),
    ).not.toBeNull();
    expect(document.querySelector('[role="tooltip"]')).toBeNull();

    // Single claim with multiple linked proofs: touch tap opens the dialog popover too.
    const multiSourceHost = await mount(proofs);
    const multiSourceTrigger = multiSourceHost.querySelector<HTMLButtonElement>(
      'button[aria-label="Verified: release page loads 200"]',
    )!;
    expect(await touchTap(multiSourceTrigger)).toBe(false);
    expect(
      document.querySelector('[role="dialog"][aria-label="Verified: release page loads 200"]'),
    ).not.toBeNull();
    expect(document.querySelector('[role="tooltip"]')).toBeNull();

    // Single claim with 35 linkless sources and one URL: touch tap opens the scrollable popover.
    const mixedSources: TaskCitation[] = [
      ...Array.from({ length: 35 }, (_, i) => ({
        ...base,
        index: i + 1,
        kind: "memory" as const,
        ref: `m${i + 1}`,
        label: `Note ${i + 1}`,
        resolvedUrl: null,
        verifies: "release page loads 200",
      })),
      { ...base, index: 36, label: "Final proof", verifies: "release page loads 200" },
    ];
    const mixedHost = await mount(mixedSources);
    const mixedTrigger = mixedHost.querySelector<HTMLButtonElement>(
      'button[aria-label="Verified: release page loads 200"]',
    );
    expect(mixedTrigger).not.toBeNull();
    expect(mixedHost.querySelector('a[aria-label="Verified: release page loads 200"]')).toBeNull();
    expect(await touchTap(mixedTrigger!)).toBe(false);
    const mixedDialog = document.querySelector<HTMLElement>(
      '[role="dialog"][aria-label="Verified: release page loads 200"]',
    );
    expect(mixedDialog).not.toBeNull();
    expect(document.querySelector('[role="tooltip"]')).toBeNull();
    expect(mixedDialog?.className).toContain("overflow-y-auto");
    expect(mixedDialog?.textContent).toContain("Note 1");
    expect(mixedDialog?.textContent).toContain("Note 35");
    const mixedLink = mixedDialog?.querySelector<HTMLAnchorElement>("a");
    expect(mixedLink?.getAttribute("href")).toBe("https://example.com/release");

    // Single claim with one linked proof: touch tap prevents link navigation and opens tooltip.
    const singleHost = await mount([{ ...base, verifies: "release page loads 200" }]);
    const singleTrigger = singleHost.querySelector<HTMLAnchorElement>(
      'a[aria-label="Verified: release page loads 200"]',
    )!;
    expect(await touchTap(singleTrigger)).toBe(true);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(document.querySelector('[role="tooltip"]')?.textContent).toContain(
      "release page loads 200",
    );
  });

  test("with evidence the check is a link, so Enter on it follows the evidence", () => {
    const html = renderChecks("Merged.", [{ ...base, verifies: "release page loads 200" }]);
    expect(html).toMatch(
      /<a [^>]*href="https:\/\/example\.com\/release"[^>]*aria-label="Verified: release page loads 200"/,
    );
    expect(html).toContain('target="_blank"');
  });

  test("with several linked proofs the check is a button that opens their list", () => {
    const html = renderChecks("Deployed.", proofs);
    expect(html).toMatch(
      /<button [^>]*aria-label="Verified: release page loads 200"[^>]*aria-haspopup="dialog"/,
    );
    expect(html).not.toMatch(/<a [^>]*aria-label="Verified/);
  });

  test("without evidence the check is a button", () => {
    const html = renderChecks("Ran it.", [
      { ...base, kind: "memory", ref: "m1", resolvedUrl: null, verifies: "ran locally" },
    ]);
    expect(html).toMatch(/<button[^>]*aria-label="Verified: ran locally"/);
  });

  test("one claim with multiple linkless sources opens a popover button", () => {
    const html = renderChecks("Ran it.", [
      { ...base, kind: "memory", ref: "m1", resolvedUrl: null, verifies: "ran locally" },
      { ...base, index: 2, kind: "memory", ref: "m2", resolvedUrl: null, verifies: "ran locally" },
    ]);
    expect(html).toMatch(
      /<button [^>]*aria-label="Verified: ran locally"[^>]*aria-haspopup="dialog"/,
    );
  });

  test("no verification, or only a dropped one, draws nothing", () => {
    expect(renderChecks("Answer [citation:1].", [base])).toBe("");
    expect(renderChecks("Answer.", [{ ...base, verified: "false", verifies: "page loads" }])).toBe(
      "",
    );
  });

  test.each(["", " \n\t "])("a blank ref (%j) draws no check", (ref) => {
    const blank = { ...base, kind: "slack" as const, ref, resolvedUrl: null };
    expect(renderChecks("Done.", [{ ...blank, verifies: "check passed" }])).toBe("");
  });
});
