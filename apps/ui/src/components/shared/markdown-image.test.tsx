import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act, type ReactNode } from "react";

GlobalRegistrator.register();
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const { createRoot } = await import("react-dom/client");

let agentFsState: { state: "ready" | "disconnected" } | null = null;
let driveMediaResult: { url: string | null; error: boolean; tooLarge: boolean } = {
  url: null,
  error: false,
  tooLarge: false,
};

mock.module("@/api/hooks/use-agent-fs", () => ({
  useAgentFsMediaUrl: () => driveMediaResult,
}));
mock.module("@/contexts/agent-fs-context", () => ({
  useOptionalAgentFs: () => agentFsState,
}));
mock.module("@/components/shared/markdown-link-chip", () => ({
  useSwarmLinkOrigins: () => ({
    dashboard: "https://swarm.test",
    configuredDashboard: null,
    agentFsLive: "https://live.agent-fs.test",
    agentFsApi: null,
  }),
  SwarmLinkChip: () => null,
  SwarmLinkView: ({ link }: { link: { href: string } }) => <a href={link.href}>chip</a>,
  useSwarmLinkPlugins: () => [],
}));
mock.module("@/components/ui/button", () => require("../ui/button"));
mock.module("@/components/ui/dialog", () => require("../ui/dialog"));
mock.module("@/components/ui/middle-truncation", () => ({
  MiddleTruncation: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
}));
mock.module("@/lib/link-preview", () => require("../../lib/link-preview"));
mock.module("@/lib/markdown-images", () => require("../../lib/markdown-images"));
mock.module("@/lib/utils", () => require("../../lib/utils"));

const { MarkdownImage } = await import("./markdown-image");

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  agentFsState = null;
  driveMediaResult = { url: null, error: false, tooLarge: false };
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

afterAll(() => {
  GlobalRegistrator.unregister();
});

describe("MarkdownImage", () => {
  test("clicking a direct image opens the preview dialog with full-size src and actions", async () => {
    const src = "https://cdn.example.com/renders/dashboard-shot.png";
    await act(async () => {
      root.render(<MarkdownImage src={src} alt="Dashboard screenshot" />);
    });

    const trigger = host.querySelector<HTMLButtonElement>('button[data-markdown-image="image"]');
    expect(trigger).not.toBeNull();
    expect(trigger?.type).toBe("button");
    expect(trigger?.className).toContain("cursor-zoom-in");
    expect(trigger?.getAttribute("aria-label")).toBe("Expand Dashboard screenshot preview");
    expect(host.querySelector('a[data-markdown-image="image"]')).toBeNull();
    expect(document.querySelector('[role="dialog"]')).toBeNull();

    await act(async () => trigger?.click());

    const dialog = document.querySelector<HTMLElement>('[role="dialog"]');
    expect(dialog).not.toBeNull();
    const modalImg = dialog?.querySelector<HTMLImageElement>("img");
    expect(modalImg?.getAttribute("src")).toBe(src);
    expect(modalImg?.getAttribute("alt")).toBe("Dashboard screenshot");

    const links = Array.from(dialog?.querySelectorAll<HTMLAnchorElement>("a") ?? []);
    const openNewTab = links.find((a) => a.textContent?.includes("Open in new tab"));
    const download = links.find((a) => a.textContent?.includes("Download"));
    expect(openNewTab?.getAttribute("href")).toBe(src);
    expect(openNewTab?.getAttribute("target")).toBe("_blank");
    expect(download?.getAttribute("href")).toBe(src);
    expect(download?.getAttribute("download")).toBe("dashboard-shot.png");

    await act(async () => {
      dialog?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  test("clicking an agent-fs DriveMedia image opens the dialog with resolved src and original href", async () => {
    agentFsState = { state: "ready" };
    driveMediaResult = {
      url: "blob:https://swarm.test/drive-img-1",
      error: false,
      tooLarge: false,
    };
    const href = "https://swarm.test/file/~/org-1/drive-1/reports/weekly-chart.png";

    await act(async () => {
      root.render(<MarkdownImage src={href} alt="Weekly chart" />);
    });

    const trigger = host.querySelector<HTMLButtonElement>('button[data-markdown-image="image"]');
    expect(trigger).not.toBeNull();
    expect(trigger?.querySelector("img")?.getAttribute("src")).toBe(
      "blob:https://swarm.test/drive-img-1",
    );

    await act(async () => trigger?.click());

    const dialog = document.querySelector<HTMLElement>('[role="dialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog?.querySelector("img")?.getAttribute("src")).toBe(
      "blob:https://swarm.test/drive-img-1",
    );

    const links = Array.from(dialog?.querySelectorAll<HTMLAnchorElement>("a") ?? []);
    const openNewTab = links.find((a) => a.textContent?.includes("Open in new tab"));
    const download = links.find((a) => a.textContent?.includes("Download"));
    expect(openNewTab?.getAttribute("href")).toBe(href);
    expect(download?.getAttribute("href")).toBe("blob:https://swarm.test/drive-img-1");
    expect(download?.getAttribute("download")).toBe("weekly-chart.png");
  });

  test("keeps videos inline without a preview modal button", async () => {
    const src = "https://cdn.example.com/clips/walkthrough.mp4";
    await act(async () => {
      root.render(<MarkdownImage src={src} alt="Walkthrough clip" />);
    });

    expect(host.querySelector('[data-markdown-image="video"] video')).not.toBeNull();
    expect(host.querySelector('button[data-markdown-image="image"]')).toBeNull();
  });

  test("falls back to an expired-link notice when the image fails to load", async () => {
    const src = "https://cdn.example.com/missing.png";
    await act(async () => {
      root.render(<MarkdownImage src={src} alt="Broken shot" />);
    });

    const img = host.querySelector<HTMLImageElement>('button[data-markdown-image="image"] img');
    expect(img).not.toBeNull();
    await act(async () => {
      img?.dispatchEvent(new Event("error"));
    });

    const fallback = host.querySelector<HTMLElement>('[data-markdown-image="fallback"]');
    expect(fallback).not.toBeNull();
    expect(fallback?.querySelector("a")?.getAttribute("href")).toBe(src);
  });
});
