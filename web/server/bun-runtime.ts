/**
 * Bun runtime checks for the stdio transport.
 *
 * Bun 1.3.x can end a long-lived subprocess's stdout `ReadableStream` on its
 * own: `reader.read()` resolves `{ done: true }` while the child is alive, its
 * stdout socket is still open in the kernel and no EOF was ever read from it.
 * Kernel tracing (bpftrace on the server's recv/epoll/close calls) showed the
 * Claude CLI's 2.4 KB `mcp_status` reply read from the socket, `EAGAIN` on the
 * next recv, the fd left open and re-armed, and the JS reader handed `done`
 * in the same millisecond. It fires while other short-lived children
 * (`which claude`, `git rev-parse`) are being reaped, which is what every page
 * load triggers. So an idle session's transport died on roughly every second
 * to fourth page load, and the adapter killed and `--resume`d a healthy CLI.
 *
 * Measured on the same host, same server build, same session flow:
 *   - Bun 1.3.10: reproduced within 1-3 page loads, every attempt.
 *   - Bun 1.4.5:  0 spurious EOFs in 54 page loads.
 *
 * The server cannot repair a stream Bun has already closed, so the fix is the
 * runtime. This module names the affected versions so startup can warn and the
 * adapter's reader-side-EOF warning can say which runtime produced it.
 */
import { isNewerVersion } from "./update-checker.js";

/** First Bun release verified free of the spurious stdout EOF. */
export const STDOUT_EOF_FIXED_BUN_VERSION = "1.4.5";

/** The running Bun version, or undefined when not running under Bun. */
export function currentBunVersion(): string | undefined {
  return typeof Bun !== "undefined" ? Bun.version : undefined;
}

/**
 * True when `version` predates the first verified-good release.
 *
 * Anything older than 1.4.5 counts as affected: 1.3.10 was measured bad and
 * the 1.4.0-1.4.4 releases were not tested. Returns false for an unknown or
 * unparseable version rather than raising a warning nobody can act on.
 */
export function hasSpuriousStdoutEofBug(version: string | undefined): boolean {
  if (!version || !/^\d+\.\d+\.\d+/.test(version)) return false;
  return isNewerVersion(STDOUT_EOF_FIXED_BUN_VERSION, version);
}

/**
 * Startup warning text for an affected runtime, or null when the runtime is
 * fine (or unknown).
 */
export function stdoutEofRuntimeWarning(version: string | undefined = currentBunVersion()): string | null {
  if (!hasSpuriousStdoutEofBug(version)) return null;
  return (
    `Bun ${version} can end a running CLI's stdout stream on its own ` +
    `(sessions drop with "CLI disconnected" and relaunch, typically on page load). ` +
    `Upgrade Bun to ${STDOUT_EOF_FIXED_BUN_VERSION} or newer: bun upgrade`
  );
}
