import type { AxeResults } from "axe-core";

// Augment vitest's matcher interface with the vitest-axe matcher.
// The vitest-axe/extend-expect types target the deprecated Vi namespace, so
// we declare it ourselves. Vitest 5 builds `Assertion<R, T>` from
// `Matchers<R, T>` inside the "vitest" module (it no longer re-exports
// @vitest/expect's Assertion), so that is the interface to extend; the type
// parameters mirror vitest's own declaration so the two merge.
declare module "vitest" {
  interface Matchers<R extends void | Promise<void> = void | Promise<void>, T = unknown> {
    toHaveNoViolations(): R;
  }
}
