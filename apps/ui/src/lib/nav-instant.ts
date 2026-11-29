// Callers import this file by relative path: the root `bun test` run cannot
// resolve ui's `@/` alias, and a relative import needs no per-test mock.

/**
 * Run `toggle` with the global nav's width transition off. `.nav-instant`
 * (globals.css) turns the sidebar transitions off. React commits the new
 * width after the state setter returns, so the class stays for two frames:
 * the first paints the new width, then the class comes off.
 */
export function withNavInstant(toggle: () => void) {
  const root = document.documentElement;
  root.classList.add("nav-instant");
  toggle();
  requestAnimationFrame(() =>
    requestAnimationFrame(() => {
      void window.getComputedStyle(root).width;
      root.classList.remove("nav-instant");
    }),
  );
}
