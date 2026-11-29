// Callers import this file by relative path: the root `bun test` run cannot
// resolve ui's `@/` alias, and a relative import needs no per-test mock.

/** True when the user asked the OS for reduced motion. */
export function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true
  );
}

/**
 * The `behavior` for a programmatic scroll: `"smooth"`, or `"auto"` under
 * reduced motion. CSS cannot override the behavior a script passes to
 * `scrollTo` / `scrollIntoView`, so every glide goes through this helper.
 */
export function scrollBehavior(): ScrollBehavior {
  return prefersReducedMotion() ? "auto" : "smooth";
}
