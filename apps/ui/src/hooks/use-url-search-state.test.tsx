import { afterAll, describe, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";

// No `act()` here on purpose: the bug only shows when React runs as in a
// browser, with sync key updates and router updates in a transition.
// The data router builds a `Request` with an `AbortSignal`. Keep the runtime's own pair: a
// happy-dom `Request` can refuse the signal when other test files share the process.
const { AbortController, AbortSignal, Request } = globalThis;
GlobalRegistrator.register();
Object.assign(globalThis, { AbortController, AbortSignal, Request });
afterAll(async () => {
  // Let React's scheduler finish its last tasks while the DOM still exists.
  await new Promise((resolve) => setTimeout(resolve, 50));
  await GlobalRegistrator.unregister();
});
const { createRoot } = await import("react-dom/client");
const { createMemoryRouter, MemoryRouter, RouterProvider, useLocation } = await import(
  "react-router-dom"
);
const { useUrlSearchInput, useUrlSearchState } = await import("./use-url-search-state");

const DELAY = 10;
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Retry `check` until it stops throwing. A fixed sleep after a timer or a
 * router transition fails when a loaded CI runner delays the render, so the
 * tests wait for the outcome, not for a guessed duration.
 */
async function waitFor(check: () => void, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      return check();
    } catch (err) {
      if (Date.now() >= deadline) throw err;
      await sleep(5);
    }
  }
}

function Probe() {
  const [search, setSearch] = useUrlSearchInput("search", { delayMs: DELAY });
  const { setParam } = useUrlSearchState();
  const location = useLocation();
  return (
    <div>
      <input aria-label="Search" value={search} onChange={(e) => setSearch(e.target.value)} />
      <span data-testid="url">{location.search}</span>
      <button type="button" onClick={() => setParam("search", null)}>
        Reset
      </button>
    </div>
  );
}

async function mount(node: React.ReactNode, initial = "/") {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  root.render(<MemoryRouter initialEntries={[initial]}>{node}</MemoryRouter>);
  await waitFor(() => expect(container.querySelector("input")).not.toBeNull());
  const input = container.querySelector("input") as HTMLInputElement;
  const url = () => container.querySelector('[data-testid="url"]')?.textContent ?? "";
  /** Keys faster than renders: each one appends to what the input shows now. */
  const typeFast = (text: string) => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    for (const ch of text) {
      setter?.call(input, input.value + ch);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    }
  };
  return { container, root, input, url, typeFast };
}

describe("useUrlSearchInput", () => {
  test("every key lands in the input, and the URL follows once typing pauses", async () => {
    const view = await mount(<Probe />);
    view.typeFast("telegram");
    expect(view.input.value).toBe("telegram");
    expect(view.url()).toBe("");
    await waitFor(() => expect(view.url()).toBe("?search=telegram"));
    expect(view.input.value).toBe("telegram");
    view.root.unmount();
  });
});

function TwoWrites() {
  const { setParam } = useUrlSearchState();
  return (
    <div>
      <button type="button" onClick={() => setParam("view", "grid")}>
        Grid
      </button>
      <button type="button" onClick={() => setParam("tab", null)}>
        All
      </button>
    </div>
  );
}

describe("useUrlSearchState", () => {
  test("a write before the last one has rendered keeps both", async () => {
    // The data router, as in the app: it holds the new URL before React renders it.
    const router = createMemoryRouter([{ path: "/", element: <TwoWrites /> }], {
      initialEntries: ["/?tab=installed"],
    });
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    root.render(<RouterProvider router={router} />);
    await waitFor(() => expect(container.querySelectorAll("button")).toHaveLength(2));
    const [grid, all] = container.querySelectorAll("button");

    grid?.click();
    // Microtasks only: React renders the new URL in a later task.
    for (let i = 0; i < 1000 && !router.state.location.search.includes("view=grid"); i++) {
      await null;
    }
    expect(router.state.location.search).toBe("?tab=installed&view=grid");
    all?.click();

    await waitFor(() => expect(router.state.location.search).toBe("?view=grid"));
    root.unmount();
  });
});
