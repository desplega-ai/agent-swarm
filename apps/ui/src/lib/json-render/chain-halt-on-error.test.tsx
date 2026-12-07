import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { join } from "node:path";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act } from "react";

// Every `@/` specifier maps to its real file (bun does not resolve vite's alias).
const SRC = join(import.meta.dir, "../..");
for (const file of new Bun.Glob("**/*.{ts,tsx}").scanSync(SRC)) {
  if (/\.test\.tsx?$/.test(file)) continue;
  const specifier = `@/${file.replace(/\.tsx?$/, "").replace(/\/index$/, "")}`;
  mock.module(specifier, async () => await import(join(SRC, file)));
}

// `ui.toast` goes through sonner.
const shown: string[] = [];
const record = (tone: string) => (message: string) => {
  shown.push(`${tone}: ${message}`);
};
mock.module("sonner", () => ({
  toast: Object.assign(record("info"), {
    success: record("success"),
    error: record("error"),
    warning: record("warning"),
    info: record("info"),
  }),
  Toaster: () => null,
}));

GlobalRegistrator.register();
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const { createRoot } = await import("react-dom/client");
const {
  ActionProvider,
  createStateStore,
  Renderer,
  StateProvider,
  useActions,
  VisibilityProvider,
} = await import("@json-render/react");
const { createSwarmActionHandlers } = await import("./swarm-actions");
const { createToastActionHandler } = await import("./toast-action");
const { CHAIN_ON_ERROR_PARAM, withChainOnError, withChainOnErrorHandlers, isChainHalt } =
  await import("./chain-halt");

afterAll(() => {
  GlobalRegistrator.unregister();
});

let container: HTMLElement;
let root: ReturnType<typeof createRoot>;
let calls: string[];
let pressError: unknown;
let marks: string[];
let bodies: unknown[];

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  shown.length = 0;
  calls = [];
  pressError = undefined;
  marks = [];
  bodies = [];
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  container.remove();
});

function fetchReturning(status: number): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push(String(input));
    if (typeof init?.body === "string") bodies.push(JSON.parse(init.body));
    return new Response(JSON.stringify({ ok: status < 400 }), { status });
  }) as never;
}

/**
 * A button that runs `on.press` through json-render's own `emit` loop. It
 * catches the rejection itself: bun fails a test on any unhandled rejection,
 * where the browser's `installChainHaltGuard` marks a reported halt handled.
 */
const registry = {
  Btn: ({ emit }: { emit: (event: string) => unknown }) => (
    <button
      type="button"
      onClick={() => {
        Promise.resolve(emit("press")).catch((error: unknown) => {
          pressError = error;
        });
      }}
    >
      Save
    </button>
  ),
  Drawer: (arg: { element: { props: FooterProps } }) => <FooterStub {...arg} />,
  Dialog: (arg: { element: { props: FooterProps } }) => <FooterStub {...arg} />,
  Txt: ({ element }: { element: { props: { text?: unknown } } }) => (
    <p data-testid="err">{String(element.props.text ?? "")}</p>
  ),
};

type FooterProps = { actions?: { label: string; actions: Record<string, unknown>[] }[] };

/**
 * A Drawer / Dialog footer button, run the way `DrawerActionsFooter` runs it:
 * `useRowActionRunner` awaits `execute` over the button's chain, the binding
 * spread as is (so an `onError` left on it would reach json-render).
 */
function FooterStub({ element }: { element: { props: FooterProps } }) {
  const { execute } = useActions();
  const button = element.props.actions?.[0];
  return (
    <button
      type="button"
      onClick={() => {
        void (async () => {
          for (const binding of button?.actions ?? []) await execute(binding as never);
        })().catch((error: unknown) => {
          pressError = error;
        });
      }}
    >
      {button?.label}
    </button>
  );
}

const failingCall = { action: "swarm.call", params: { method: "POST", endpoint: "/api/x" } };
const savedToast = { action: "ui.toast", params: { message: "Saved", tone: "success" } };

/** The production wiring of both surfaces (app-surface, json-page-renderer). */
async function renderAndPress(
  chain: unknown[],
  fetchImpl: typeof fetch,
  save: Record<string, unknown> = { type: "Btn", props: {}, on: { press: chain } },
) {
  const store = createStateStore({});
  const handlers = withChainOnErrorHandlers(
    {
      ...createSwarmActionHandlers({ fetchImpl, onResponse: () => {}, onError: () => {} }),
      ...createToastActionHandler({ getHandlers: () => null, onError: () => {} }),
      // A step that always succeeds: an `onError.action` target.
      mark: async () => {
        marks.push("onError ran");
      },
    } as Record<string, (params: Record<string, unknown>) => Promise<void>>,
    { set: (path, value) => store.set(path, value) },
  );
  const spec = withChainOnError({
    root: "stack",
    elements: {
      stack: { type: "Txt", props: { text: { $state: "/err" } }, children: [] },
      save,
    },
  });
  await act(async () => {
    root.render(
      <StateProvider store={store}>
        <VisibilityProvider>
          <ActionProvider handlers={handlers}>
            <Renderer spec={spec as never} registry={registry as never} />
            <Renderer spec={{ ...spec, root: "save" } as never} registry={registry as never} />
          </ActionProvider>
        </VisibilityProvider>
      </StateProvider>,
    );
  });
  await act(async () => {
    container.querySelector("button")?.click();
    await new Promise((resolve) => setTimeout(resolve, 30));
  });
}

const errText = () => container.querySelector('[data-testid="err"]')?.textContent ?? "";

describe("onError does not suppress the chain halt (real Renderer)", () => {
  test("a failed swarm.call with onError.set skips the next Saved toast", async () => {
    await renderAndPress(
      [{ ...failingCall, onError: { set: { "/err": "$error.message" } } }, savedToast],
      fetchReturning(500),
    );
    expect(shown).not.toContain("success: Saved");
    expect(isChainHalt(pressError)).toBe(true);
    // onError still ran: `$error.message` landed in state.
    expect(errText()).toBe("swarm.call POST /api/x: 500");
  });

  test("a swarm.call body with its own action/onError is POSTed unchanged", async () => {
    const body = { action: "deploy", onError: { action: "rollback" } };
    await renderAndPress(
      [{ ...failingCall, params: { ...failingCall.params, body } }, savedToast],
      fetchReturning(200),
    );
    expect(bodies).toEqual([{ action: "deploy", onError: { action: "rollback" } }]);
    expect(shown).toContain("success: Saved");
  });
});

describe("withChainOnError", () => {
  test("Drawer and Dialog footer chains have their onError moved", () => {
    const onError = { action: "mark" };
    const footer = [{ label: "Save", actions: [{ action: "swarm.call", onError }, savedToast] }];
    const spec = {
      root: "d",
      elements: {
        d: { type: "Drawer", props: { param: "id", actions: footer } },
        g: { type: "Dialog", props: { param: "id", actions: footer } },
      },
    };
    const out = withChainOnError(spec);
    for (const id of ["d", "g"] as const) {
      const props = out.elements[id].props as unknown as FooterProps;
      expect(props.actions?.[0]?.actions).toEqual([
        { action: "swarm.call", params: { [CHAIN_ON_ERROR_PARAM]: onError } },
        savedToast,
      ]);
      expect(props.actions?.[0]?.label).toBe("Save");
    }
  });

  test("Table row data shaped like a chain is not rewritten; rowActions are", () => {
    const rows = [
      { id: 1, actions: [{ action: "deploy", onError: { action: "rollback" } }] },
      { id: 2, onSubmit: [{ action: "deploy", onError: { set: { "/x": 1 } } }] },
    ];
    const onError = { set: { "/err": "$error.message" } };
    const spec = {
      root: "t",
      elements: {
        t: {
          type: "Table",
          props: {
            data: rows,
            rowActions: [{ label: "Go", actions: [{ action: "app.action", onError }] }],
          },
        },
        // A type the catalog does not define: its props are never walked.
        x: { type: "Custom", props: { actions: [{ action: "deploy", onError }] } },
      },
    };
    const out = withChainOnError(spec);
    const t = out.elements.t.props as unknown as {
      data: unknown;
      rowActions: { actions: unknown[] }[];
    };
    expect(t.data).toBe(rows);
    expect(rows[0]?.actions?.[0]).toEqual({ action: "deploy", onError: { action: "rollback" } });
    expect(t.rowActions[0]?.actions[0]).toEqual({
      action: "app.action",
      params: { [CHAIN_ON_ERROR_PARAM]: onError },
    });
    expect(out.elements.x).toBe(spec.elements.x);
  });
});
