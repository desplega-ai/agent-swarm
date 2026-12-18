import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act } from "react";
import type { SessionDetailResponse } from "../../../api/types";

GlobalRegistrator.register();
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
afterAll(async () => {
  await GlobalRegistrator.unregister();
});

const markReadCalls: Array<{ rootId: string; lastActivityAt: string }> = [];

mock.module("@/api/hooks/use-session-triage", () => ({
  useSessionTriage: () => ({
    canTriage: true,
    markRead: (arg: { rootId: string; lastActivityAt: string }) => {
      markReadCalls.push(arg);
    },
  }),
}));
mock.module("@/contexts/current-user-context", () => ({
  useCurrentUser: () => ({ userId: "user-1" }),
}));

const { createRoot } = await import("react-dom/client");
const { useMarkReadOnOpen } = await import("./use-mark-read-on-open");

function detail(readState: "unread" | "read", lastActivityAt = "2026-12-17T10:00:00.000Z") {
  return {
    root: { id: "sess-a" },
    chain: [],
    readState,
    lastActivityAt,
  } as unknown as SessionDetailResponse;
}

function Harness({
  session,
  active,
}: {
  session: SessionDetailResponse | undefined;
  active?: boolean;
}) {
  useMarkReadOnOpen(session, active);
  return null;
}

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  markReadCalls.length = 0;
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  host.remove();
});

describe("useMarkReadOnOpen", () => {
  test("stays unread while active, then marks read when deactivated and reopened without new activity", async () => {
    const at = "2026-12-17T10:00:00.000Z";
    await act(async () => {
      root.render(<Harness session={detail("unread", at)} active />);
    });
    expect(markReadCalls).toEqual([{ rootId: "sess-a", lastActivityAt: at }]);

    // Marking the open session unread while it stays active must not re-mark it read.
    await act(async () => {
      root.render(<Harness session={detail("read", at)} active />);
    });
    await act(async () => {
      root.render(<Harness session={detail("unread", at)} active />);
    });
    expect(markReadCalls).toHaveLength(1);

    // Switching away deactivates the kept-alive pane and clears its seen key.
    await act(async () => {
      root.render(<Harness session={detail("unread", at)} active={false} />);
    });
    expect(markReadCalls).toHaveLength(1);

    // Reopening the tab with the exact same lastActivityAt marks it read again.
    await act(async () => {
      root.render(<Harness session={detail("unread", at)} active />);
    });
    expect(markReadCalls).toEqual([
      { rootId: "sess-a", lastActivityAt: at },
      { rootId: "sess-a", lastActivityAt: at },
    ]);
  });

  test("passing undefined while inactive also resets the seen key on return", async () => {
    const at = "2026-12-17T10:00:00.000Z";
    await act(async () => {
      root.render(<Harness session={detail("unread", at)} />);
    });
    expect(markReadCalls).toHaveLength(1);

    await act(async () => {
      root.render(<Harness session={undefined} />);
    });
    await act(async () => {
      root.render(<Harness session={detail("unread", at)} />);
    });
    expect(markReadCalls).toHaveLength(2);
  });
});
