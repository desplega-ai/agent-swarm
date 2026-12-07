import { describe, expect, mock, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import {
  type AgentFsLinkContext,
  AttachmentName,
  buildAgentFsLiveUrl,
} from "./task-attachment-link";

// The test runner cannot resolve ui's `@/` alias (see swarm-switcher.test.tsx),
// so each aliased module in the section's graph maps to its real file or a stub.
const agentFs: AgentFsLinkContext | null = null;
mock.module("@/api/fs", () => ({
  fetchTaskAttachmentBlob: async () => new Blob(),
  useDeleteAttachment: () => ({ mutate: () => {}, isPending: false, variables: undefined }),
  useTaskAttachments: () => ({ data: undefined }),
}));
mock.module("@/contexts/agent-fs-context", () => ({ useOptionalAgentFs: () => agentFs }));
// No link preview scope here: links keep their behavior.
mock.module("@/components/link-preview/link-preview-state", () => ({
  useLinkPreviewClick: () => undefined,
}));
mock.module("@/components/shared/markdown-link-chip", () => ({
  useSwarmLinkOrigins: () => ({
    dashboard: "https://swarm.test",
    configuredDashboard: null,
    agentFsLive: null,
    agentFsApi: null,
  }),
  SwarmLinkView: ({ link }: { link: { href: string } }) => (
    <a data-slot="swarm-link" href={link.href}>
      chip
    </a>
  ),
}));
mock.module("@/components/kibo-ui/spinner", () => require("../kibo-ui/spinner"));
mock.module("@/components/ui/spinner", () => require("../ui/spinner"));
mock.module("@/components/shared/animated-reveal", () => require("./animated-reveal"));
mock.module("@/components/shared/collapsible-section", () => require("./collapsible-section"));
mock.module("@/components/shared/copy-value-button", () => require("./copy-value-button"));
mock.module("@/hooks/use-copy-to-clipboard", () => require("../../hooks/use-copy-to-clipboard"));
mock.module("@/components/ui/alert-dialog", () => require("../ui/alert-dialog"));
mock.module("@/components/shared/in-app-or-external-link", () =>
  require("./in-app-or-external-link"),
);
mock.module("@/components/shared/task-attachment-link", () => require("./task-attachment-link"));
mock.module("@/components/ui/badge", () => require("../ui/badge"));
mock.module("@/components/ui/button", () => require("../ui/button"));
mock.module("@/components/ui/dialog", () => require("../ui/dialog"));
mock.module("@/components/ui/middle-truncation", () => require("../ui/middle-truncation"));
mock.module("@/lib/format-bytes", () => require("../../lib/format-bytes"));
mock.module("@/lib/scrub-secrets", () => require("../../lib/scrub-secrets"));
mock.module("@/lib/swarm-links", () => require("../../lib/swarm-links"));
mock.module("@/lib/utils", () => require("../../lib/utils"));

describe("task attachment links", () => {
  test.each([
    ["Unicode and URL syntax", "/reports/café #1?.md", "reports/caf%C3%A9%20%231%3F.md"],
    [
      "already encoded positive control",
      "/reports/final%20report%2f%2520.md",
      "reports/final%20report%2f%2520.md",
    ],
    [
      "mixed raw and encoded text",
      "/shared%20reports/final%20report 100%.md",
      "shared%20reports/final%20report%20100%25.md",
    ],
    ["malformed percent escapes", "/reports/100% %2 %GG.md", "reports/100%25%20%252%20%25GG.md"],
  ])("encodes attachment paths: %s", (_label, path, expectedPath) => {
    const href = buildAgentFsLiveUrl({ path, orgId: "org-1", driveId: "drive-1" });
    const html = renderToStaticMarkup(<AttachmentName href={href} name="Report" />);

    expect(href).toBe(`https://live.agent-fs.dev/file/~/org-1/drive-1/${expectedPath}`);
    expect(html).toContain(`href="${href}"`);
  });

  test("uses the server live URL and the swarm drive for rows without ids", () => {
    const drive = {
      liveUrl: "https://files.example.test/",
      defaultOrgId: "swarm-org",
      defaultDriveId: "swarm-drive",
    };
    expect(
      buildAgentFsLiveUrl({ path: "a b.md", orgId: "org-1", driveId: "drive-1", ...drive }),
    ).toBe("https://files.example.test/file/~/org-1/drive-1/a%20b.md");
    expect(buildAgentFsLiveUrl({ path: "a b.md", ...drive })).toBe(
      "https://files.example.test/file/~/swarm-org/swarm-drive/a%20b.md",
    );
    expect(buildAgentFsLiveUrl({ path: "a b.md", orgId: "org-1", ...drive })).toBeNull();
  });

  test("a path with a dot segment has no link", () => {
    for (const path of ["../../settings", "%2e%2e/%2e%2e/settings", "a/./b.md"]) {
      expect(buildAgentFsLiveUrl({ path, orgId: "org-1", driveId: "drive-1" })).toBeNull();
    }
  });
});
