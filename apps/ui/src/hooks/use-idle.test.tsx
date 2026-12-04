import { afterAll, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act } from "react";

GlobalRegistrator.register();
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// React DOM must detect the browser after the DOM exists.
const { createRoot } = await import("react-dom/client");
const { useIdle } = await import("./use-idle");

let idle: boolean | null = null;
function Probe({ ms }: { ms: number }) {
  idle = useIdle(ms);
  return null;
}

const wait = (ms: number) => act(() => new Promise((resolve) => setTimeout(resolve, ms)));

afterAll(async () => {
  await GlobalRegistrator.unregister();
});

test("goes idle after the quiet period and wakes on input, restarting the timer", async () => {
  const root = createRoot(document.createElement("div"));
  await act(async () => root.render(<Probe ms={200} />));
  expect(idle).toBe(false);

  await wait(300);
  expect(idle).toBe(true);

  await act(async () => window.dispatchEvent(new Event("pointermove")));
  expect(idle).toBe(false);

  // Input before the period ends pushes the deadline out.
  await wait(120);
  await act(async () => window.dispatchEvent(new Event("keydown")));
  await wait(100);
  expect(idle).toBe(false);
  await wait(200);
  expect(idle).toBe(true);

  await act(async () => root.unmount());
});
