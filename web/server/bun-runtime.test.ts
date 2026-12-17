import { afterEach, describe, expect, it, vi } from "vitest";
import {
  STDOUT_EOF_FIXED_BUN_VERSION,
  currentBunVersion,
  hasSpuriousStdoutEofBug,
  stdoutEofRuntimeWarning,
} from "./bun-runtime.js";

/**
 * Bun < 1.4.5 can resolve a live subprocess's stdout reader with `done` while
 * the socket is still open (measured: 1.3.10 bad, 1.4.5 good). These tests pin
 * which runtimes the server warns about at startup and tags in the adapter's
 * reader-side-EOF warning.
 */
describe("hasSpuriousStdoutEofBug", () => {
  it("flags the runtime the bug was measured on", () => {
    expect(hasSpuriousStdoutEofBug("1.3.10")).toBe(true);
  });

  it("flags every release older than the first verified-good one", () => {
    // 1.4.0-1.4.4 were never measured, so they are treated as affected.
    expect(hasSpuriousStdoutEofBug("1.0.0")).toBe(true);
    expect(hasSpuriousStdoutEofBug("1.2.23")).toBe(true);
    expect(hasSpuriousStdoutEofBug("1.4.4")).toBe(true);
  });

  it("clears the first verified-good release and anything newer", () => {
    expect(hasSpuriousStdoutEofBug(STDOUT_EOF_FIXED_BUN_VERSION)).toBe(false);
    expect(hasSpuriousStdoutEofBug("1.4.10")).toBe(false);
    expect(hasSpuriousStdoutEofBug("2.0.0")).toBe(false);
  });

  it("treats a prerelease of the fixed version as not yet fixed", () => {
    // A canary build of 1.4.5 predates the 1.4.5 release.
    expect(hasSpuriousStdoutEofBug("1.4.5-canary.1")).toBe(true);
  });

  it("does not guess about unknown or malformed versions", () => {
    // Not running under Bun (e.g. vitest on Node) or an unparseable string:
    // a warning nobody can act on would only be noise.
    expect(hasSpuriousStdoutEofBug(undefined)).toBe(false);
    expect(hasSpuriousStdoutEofBug("")).toBe(false);
    expect(hasSpuriousStdoutEofBug("canary")).toBe(false);
  });
});

describe("stdoutEofRuntimeWarning", () => {
  it("names the running version and the upgrade target for an affected runtime", () => {
    const warning = stdoutEofRuntimeWarning("1.3.10");
    expect(warning).toContain("Bun 1.3.10");
    expect(warning).toContain(STDOUT_EOF_FIXED_BUN_VERSION);
    expect(warning).toContain("bun upgrade");
  });

  it("returns null for a fixed or unknown runtime", () => {
    expect(stdoutEofRuntimeWarning("1.4.5")).toBeNull();
    expect(stdoutEofRuntimeWarning(undefined)).toBeNull();
  });
});

describe("currentBunVersion", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("reads Bun.version when running under Bun", () => {
    vi.stubGlobal("Bun", { version: "1.3.10" });
    expect(currentBunVersion()).toBe("1.3.10");
    // The default argument picks it up, so startup warns without plumbing.
    expect(stdoutEofRuntimeWarning()).toContain("Bun 1.3.10");
  });

  it("returns undefined when there is no Bun global", () => {
    vi.stubGlobal("Bun", undefined);
    expect(currentBunVersion()).toBeUndefined();
    expect(stdoutEofRuntimeWarning()).toBeNull();
  });
});
