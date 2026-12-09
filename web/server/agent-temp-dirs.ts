/**
 * Cleanup for the throwaway working directories created for agents whose cwd
 * is "temp" (or unset). AgentExecutor creates one per run via
 * mkdtempSync(`<tmpdir>/companion-agent-<agentId>-XXXXXX`) and nothing ever
 * removed them, so scheduled agents leaked one directory per run.
 *
 * Safety model: a directory is only removed when we can positively say nobody
 * is using it any more. It is KEPT if any of these hold:
 *   - a Companion session that is not archived has its cwd in it (it can be
 *     resumed/relaunched there), or any session in it is still running;
 *   - any OS process has its cwd in it or references a path inside it on its
 *     command line (covers subagents, background shells, dev servers and other
 *     children the CLI spawned, which may outlive the CLI process itself);
 *   - it was modified recently (grace period against races).
 * Only directories matching this agent's exact mkdtemp pattern, owned by the
 * current user and not symlinks are considered.
 *
 * Cost: deciding is synchronous and cheap (one readdir of tmpdir + one lstat
 * per matching dir; the /proc scan, ~4ms with ~400 processes, only happens if
 * some dir survives the cheaper checks). The deletion itself runs async in
 * the background so a large backlog never blocks the event loop or the run.
 */
import { lstatSync, readdirSync, readFileSync, readlinkSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";

/** Directories touched more recently than this are never removed. */
export const DEFAULT_MIN_AGE_MS = 60 * 60 * 1000;

/** mkdtemp appends exactly 6 random characters. */
const MKDTEMP_SUFFIX = /^[A-Za-z0-9]{6}$/;

export function agentTempDirPrefix(agentId: string): string {
  return `companion-agent-${agentId}-`;
}

/**
 * True if `name` is a temp dir of exactly this agent. The fixed-length suffix
 * check keeps agent "foo" from matching dirs of agent "foo-bar".
 */
export function isAgentTempDirName(name: string, agentId: string): boolean {
  const prefix = agentTempDirPrefix(agentId);
  return name.startsWith(prefix) && MKDTEMP_SUFFIX.test(name.slice(prefix.length));
}

export interface SessionRef {
  cwd: string;
  archived?: boolean;
  state?: string;
}

export interface ProcessRef {
  cwd?: string;
  args: string[];
}

/**
 * Snapshot of running processes (cwd + argv) from /proc. Returns null where
 * /proc is unavailable (macOS) — callers then rely on session checks only.
 * Processes we may not inspect (other users) are skipped: they cannot be
 * inside our 0700 mkdtemp directories anyway.
 */
export function listProcesses(procRoot = "/proc"): ProcessRef[] | null {
  let entries: string[];
  try {
    entries = readdirSync(procRoot);
  } catch {
    return null;
  }
  const out: ProcessRef[] = [];
  for (const pid of entries) {
    if (!/^\d+$/.test(pid)) continue;
    const ref: ProcessRef = { args: [] };
    try {
      ref.cwd = readlinkSync(join(procRoot, pid, "cwd"));
    } catch { /* gone or not ours */ }
    try {
      ref.args = readFileSync(join(procRoot, pid, "cmdline"), "utf-8").split("\0").filter(Boolean);
    } catch { /* gone or not ours */ }
    if (ref.cwd || ref.args.length) out.push(ref);
  }
  return out;
}

export type KeepReason = "session" | "process" | "recent" | "not-owned" | "error";

export interface CleanupResult {
  /** Dirs scheduled for removal (deletion runs in the background). */
  removed: string[];
  kept: { path: string; reason: KeepReason }[];
  /** Settles when the background deletions are done (never rejects). */
  done: Promise<void>;
}

export interface CleanupOptions {
  agentId: string;
  sessions: SessionRef[];
  /** Defaults to listProcesses(). Pass null to skip the process check. */
  processes?: ProcessRef[] | null;
  tmpRoot?: string;
  minAgeMs?: number;
  now?: number;
}

/**
 * Collect every agent temp dir (under `dirPrefix`, i.e.
 * "<root>/companion-agent-<id>-") that any of `strings` (session cwds, process
 * cwds, argv entries) points at or into. One pass over the inputs, so the cost
 * does not grow with the number of dirs waiting for cleanup.
 */
function collectDirRefs(dirPrefix: string, strings: Iterable<string>): Set<string> {
  const used = new Set<string>();
  const dirLen = dirPrefix.length + 6; // mkdtemp suffix
  for (const str of strings) {
    let idx = str.indexOf(dirPrefix);
    while (idx !== -1) {
      // Only count it if the path ends at the dir name or continues into it
      // ("<dir>x/..." is a different dir).
      const next = str.charAt(idx + dirLen);
      if (next === "" || next === sep) used.add(str.slice(idx, idx + dirLen));
      idx = str.indexOf(dirPrefix, idx + 1);
    }
  }
  return used;
}

/** Remove this agent's leftover temp dirs that nothing uses any more. */
export function cleanupAgentTempDirs(opts: CleanupOptions): CleanupResult {
  const root = opts.tmpRoot ?? tmpdir();
  const minAge = opts.minAgeMs ?? DEFAULT_MIN_AGE_MS;
  const now = opts.now ?? Date.now();
  const result: CleanupResult = { removed: [], kept: [], done: Promise.resolve() };

  let names: string[];
  try {
    names = readdirSync(root).filter((n) => isAgentTempDirName(n, opts.agentId));
  } catch {
    return result;
  }
  if (names.length === 0) return result;

  const dirPrefix = join(root, agentTempDirPrefix(opts.agentId));
  // Sessions that can still use their cwd: not archived (resumable) or alive.
  const sessionDirs = collectDirRefs(
    dirPrefix,
    opts.sessions.filter((s) => !s.archived || s.state !== "exited").map((s) => s.cwd ?? ""),
  );
  // Read the process table lazily (only if some dir survives the cheaper
  // checks) and only once.
  let busy: Set<string> | null | undefined;
  const getBusy = (): Set<string> | null => {
    if (busy === undefined) {
      const processes = opts.processes === undefined ? listProcesses() : opts.processes;
      busy = processes
        ? collectDirRefs(dirPrefix, processes.flatMap((p) => (p.cwd !== undefined ? [p.cwd, ...p.args] : p.args)))
        : null;
    }
    return busy;
  };
  const uid = typeof process.getuid === "function" ? process.getuid() : undefined;

  for (const name of names) {
    const dir = join(root, name);
    try {
      const st = lstatSync(dir);
      if (!st.isDirectory()) continue; // never follow symlinks or touch files
      if (uid !== undefined && st.uid !== uid) {
        result.kept.push({ path: dir, reason: "not-owned" });
        continue;
      }
      const lastTouched = Math.max(st.mtimeMs, st.ctimeMs, st.birthtimeMs || 0);
      if (now - lastTouched < minAge) {
        result.kept.push({ path: dir, reason: "recent" });
        continue;
      }
      if (sessionDirs.has(dir)) {
        result.kept.push({ path: dir, reason: "session" });
        continue;
      }
      if (getBusy()?.has(dir)) {
        result.kept.push({ path: dir, reason: "process" });
        continue;
      }
      result.removed.push(dir);
    } catch {
      result.kept.push({ path: dir, reason: "error" });
    }
  }
  if (result.removed.length > 0) {
    // One at a time: a backlog of hundreds of dirs must not flood the I/O
    // thread pool that live sessions also depend on.
    const dirs = [...result.removed];
    result.done = (async () => {
      for (const dir of dirs) {
        await rm(dir, { recursive: true, force: true }).catch((err) => {
          console.error(`[agent-temp-dirs] Failed to remove ${dir}:`, err);
        });
      }
    })();
  }
  return result;
}
