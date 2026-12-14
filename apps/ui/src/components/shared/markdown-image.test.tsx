import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act, type ReactNode } from "react";

GlobalRegistrator.register();
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const { createRoot } = await import("react-dom/client");

let agentFsState: { state: "ready" | "disconnected"; client?: unknown } | null = null;
let driveMediaResult: { url: string | null; error: boolean; tooLarge: boolean } = {
  url: null,
  error: false,
  tooLarge: false,
};
const downloadDriveFileMock = mock(async (_client: unknown, _file: unknown) => {});
const toastErrorMock = mock((_message: string) => {});

mock.module("@/api/hooks/use-agent-fs", () => ({
  useAgentFsMediaUrl: () => driveMediaResult,
}));
mock.module("@/components/comb/file-actions", () => ({
  downloadDriveFile: (...args: [unknown, unknown]) => downloadDriveFileMock(...args),
}));
mock.module("@/contexts/agent-fs-context", () => ({
  useOptionalAgentFs: () => agentFsState,
}));
mock.module("sonner", () => ({
  toast: { error: (message: string) => toastErrorMock(message) },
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

function setPageUrl(url: string) {
  (window as unknown as { happyDOM: { setURL: (next: string) => void } }).happyDOM.setURL(url);
}

beforeEach(() => {
  setPageUrl("https://swarm.test/sessions/1");
  agentFsState = null;
  driveMediaResult = { url: null, error: false, tooLarge: false };
  downloadDriveFileMock.mockReset();
  downloadDriveFileMock.mockResolvedValue(undefined);
  toastErrorMock.mockReset();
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
  test("hides Download for a remote cross-origin direct image while keeping Open in new tab", async () => {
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

    const actions = Array.from(dialog?.querySelectorAll<HTMLElement>("a, button") ?? []);
    const openNewTab = actions.find((el) => el.textContent?.includes("Open in new tab"));
    const download = actions.find((el) => el.textContent?.includes("Download"));
    expect(openNewTab?.tagName).toBe("A");
    expect(openNewTab?.getAttribute("href")).toBe(src);
    expect(openNewTab?.getAttribute("target")).toBe("_blank");
    expect(download?.tagName).toBeUndefined();

    await act(async () => {
      dialog?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  test("hides Download for a different-port local image (cross-origin) and cross-origin blob URLs", async () => {
    setPageUrl("http://127.0.0.1:5173/sessions/1");
    for (const src of ["http://127.0.0.1:41234/inline.png", "blob:https://other.example/img-1"]) {
      await act(async () => {
        root.render(<MarkdownImage src={src} alt="Cross-origin shot" />);
      });
      const trigger = host.querySelector<HTMLButtonElement>('button[data-markdown-image="image"]');
      await act(async () => trigger?.click());

      const dialog = document.querySelector<HTMLElement>('[role="dialog"]');
      const actions = Array.from(dialog?.querySelectorAll<HTMLElement>("a, button") ?? []);
      expect(actions.find((el) => el.textContent?.includes("Download"))?.tagName).toBeUndefined();
      const openNewTab = actions.find((el) => el.textContent?.includes("Open in new tab"));
      expect(openNewTab?.getAttribute("href")).toBe(src);
      expect(openNewTab?.getAttribute("target")).toBe("_blank");

      await act(async () => {
        dialog?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      });
    }
  });

  test("shows direct Download without target=_blank for same-origin and data URL images", async () => {
    const cases = [
      {
        src: "https://swarm.test/renders/dashboard-shot.png",
        expectedDownload: "dashboard-shot.png",
      },
      {
        src: "/renders/relative-shot.png",
        expectedDownload: "relative-shot.png",
      },
      {
        src: "data:image/png;base64,iVBORw0KGgo=",
        expectedDownload: "Inline data image",
      },
    ];

    for (const { src, expectedDownload } of cases) {
      await act(async () => {
        root.render(<MarkdownImage src={src} alt="Inline data image" />);
      });
      const trigger = host.querySelector<HTMLButtonElement>('button[data-markdown-image="image"]');
      await act(async () => trigger?.click());

      const dialog = document.querySelector<HTMLElement>('[role="dialog"]');
      const links = Array.from(dialog?.querySelectorAll<HTMLAnchorElement>("a") ?? []);
      const openNewTab = links.find((a) => a.textContent?.includes("Open in new tab"));
      const download = links.find((a) => a.textContent?.includes("Download"));
      expect(openNewTab?.getAttribute("href")).toBe(src);
      expect(openNewTab?.getAttribute("target")).toBe("_blank");
      expect(download?.getAttribute("href")).toBe(src);
      expect(download?.getAttribute("download")).toBe(expectedDownload);
      expect(download?.getAttribute("target")).toBeNull();

      await act(async () => {
        dialog?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      });
    }
  });

  test("clicking an agent-fs DriveMedia image opens the dialog with resolved src and original href", async () => {
    agentFsState = { state: "ready", client: null };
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
    expect(download?.getAttribute("target")).toBeNull();
  });

  test("downloads presigned cross-origin agent-fs DriveMedia through downloadDriveFile", async () => {
    const fakeClient = { kind: "mock-client" };
    agentFsState = { state: "ready", client: fakeClient };
    driveMediaResult = {
      url: "https://s3.example.com/bucket/weekly-chart.png?response-content-disposition=inline",
      error: false,
      tooLarge: false,
    };
    const href = "https://swarm.test/file/~/org-1/drive-1/reports/weekly-chart.png";

    await act(async () => {
      root.render(<MarkdownImage src={href} alt="Weekly chart" />);
    });

    const trigger = host.querySelector<HTMLButtonElement>('button[data-markdown-image="image"]');
    await act(async () => trigger?.click());

    const dialog = document.querySelector<HTMLElement>('[role="dialog"]');
    expect(dialog).not.toBeNull();

    const links = Array.from(dialog?.querySelectorAll<HTMLAnchorElement>("a") ?? []);
    expect(links.find((a) => a.textContent?.includes("Download"))?.tagName).toBeUndefined();
    const openNewTab = links.find((a) => a.textContent?.includes("Open in new tab"));
    expect(openNewTab?.getAttribute("href")).toBe(href);

    const buttons = Array.from(dialog?.querySelectorAll<HTMLButtonElement>("button") ?? []);
    const downloadBtn = buttons.find((b) => b.textContent?.includes("Download"));
    expect(downloadBtn?.tagName).toBe("BUTTON");

    await act(async () => downloadBtn?.click());
    expect(downloadDriveFileMock).toHaveBeenCalledTimes(1);
    expect(downloadDriveFileMock).toHaveBeenCalledWith(fakeClient, {
      orgId: "org-1",
      driveId: "drive-1",
      path: "/reports/weekly-chart.png",
    });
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
