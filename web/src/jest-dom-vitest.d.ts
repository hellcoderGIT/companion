// Type the jest-dom matchers (toBeInTheDocument, toHaveAttribute, ...) on
// vitest's `expect`. Since jest-dom 8 the bare "@testing-library/jest-dom"
// entry that test files import only augments the jest globals; the vitest
// augmentation lives in the "/vitest" entry. Pulling it in once here keeps
// every test file (and new ones on other branches) typed without touching
// their imports. Runtime is unaffected: the bare entry still calls
// expect.extend() on vitest's global expect.
import "@testing-library/jest-dom/vitest";
