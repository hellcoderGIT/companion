/**
 * Background sweep for the throwaway working directories of agent runs.
 *
 * Agents whose cwd is "temp" (or unset) get a fresh
 * mkdtemp(`<tmpdir>/companion-agent-<agentId>-XXXXXX`) per run (see
 * agent-executor.ts). Nothing removed them, so scheduled agents leaked one
 * directory per run — 1,100+ on one agent box.
 *
 * This runs as a housekeeping job (nightly + once shortly after startup), never
 * on the agent-run / session-start path. It covers every agent, including
 * deleted ones.
 *
 * Safety model: a directory is only removed when nothing can still use it. It
 * is KEPT if any of these hold:
 *   - a Companion session that is not archived has its cwd in it (it can be
 *     resumed/relaunched there), or any session in it is still running;
 *   - any OS process has its cwd in it or references a path inside it on its
 *     command line (covers subagents, background shells, dev servers and other
 *     children the CLI spawned, which may outlive the CLI process itself);
 *   - it was modified recently (grace period).
 * Only directories matching the exact mkdtemp pattern, owned by the current
 * user and not symlinks are considered. Deletion is async and sequential so a
 * large backlog never blocks the event loop or floods the I/O thread pool.
 */
import { Cron } from "croner";
import { lstatSync, readdirSync, readFileSync, readlinkSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { log } from "./logger.js";

/** Directories touched more recently than this are never removed. */
export const DEFAULT_MIN_AGE_MS = 6 * 60 * 60 * 1000;

const NAME_PREFIX = "companion-agent-";
/** `companion-agent-<agentId>-XXXXXX` — mkdtemp appends exactly 6 chars. */
const NAME_PATTERN = /^companion-agent-.+-[A-Za-z0-9]{6}$/;

export function isAgentTempDirName(name: string): boolean {
  return NAME_PATTERN.test(name);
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
 * /proc is unavailable (macOS) — the sweep then relies on session checks only.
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

/**
 * Collect every agent temp dir under `root` that any of `strings` (session
 * cwds, process cwds, argv entries) points at or into. One pass over the
 * inputs, so the cost does not grow with the number of dirs to check.
 */
function collectDirRefs(root: string, strings: Iterable<string>): Set<string> {
  const used = new Set<string>();
  const prefix = join(root, NAME_PREFIX);
  for (const str of strings) {
    let idx = str.indexOf(prefix);
    while (idx !== -1) {
      const end = str.indexOf(sep, idx + prefix.length);
      used.add(end === -1 ? str.slice(idx) : str.slice(idx, end));
      idx = str.indexOf(prefix, idx + 1);
    }
  }
  return used;
}

export type KeepReason = "session" | "process" | "recent" | "not-owned" | "error";

export interface SweepResult {
  /** Dirs scheduled for removal (deletion runs in the background). */
  removed: string[];
  kept: { path: string; reason: KeepReason }[];
  /** Settles when the background deletions are done (never rejects). */
  done: Promise<void>;
}

export interface SweepOptions {
  sessions: SessionRef[];
  /** Defaults to listProcesses(). Pass null to skip the process check. */
  processes?: ProcessRef[] | null;
  tmpRoot?: string;
  minAgeMs?: number;
  now?: number;
}

/** Remove leftover agent temp dirs that nothing uses any more. */
export function sweepAgentTempDirs(opts: SweepOptions): SweepResult {
  const root = opts.tmpRoot ?? tmpdir();
  const minAge = opts.minAgeMs ?? DEFAULT_MIN_AGE_MS;
  const now = opts.now ?? Date.now();
  const result: SweepResult = { removed: [], kept: [], done: Promise.resolve() };

  let names: string[];
  try {
    names = readdirSync(root).filter(isAgentTempDirName);
  } catch {
    return result;
  }
  if (names.length === 0) return result;

  // Sessions that can still use their cwd: not archived (resumable) or alive.
  const sessionDirs = collectDirRefs(
    root,
    opts.sessions.filter((s) => !s.archived || s.state !== "exited").map((s) => s.cwd ?? ""),
  );
  // Read the process table lazily (only if some dir survives the cheaper
  // checks) and only once.
  let busy: Set<string> | null | undefined;
  const getBusy = (): Set<string> | null => {
    if (busy === undefined) {
      const processes = opts.processes === undefined ? listProcesses() : opts.processes;
      busy = processes
        ? collectDirRefs(root, processes.flatMap((p) => (p.cwd !== undefined ? [p.cwd, ...p.args] : p.args)))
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
    const dirs = [...result.removed];
    result.done = (async () => {
      for (const dir of dirs) {
        await rm(dir, { recursive: true, force: true }).catch((err) => {
          log.warn("agent-temp-dirs", "failed to remove dir", {
            dir,
            error: err instanceof Error ? err.message : String(err),
          });
        });
      }
    })();
  }
  return result;
}

// ── Scheduling ───────────────────────────────────────────────────────────────

/** Nightly by default; override with a cron expression. */
const SWEEP_CRON = process.env.COMPANION_AGENT_TEMP_SWEEP_CRON || "30 3 * * *";
/** One extra sweep shortly after startup (boxes that were off at night, first deploy). */
const STARTUP_DELAY_MS = Number(process.env.COMPANION_AGENT_TEMP_SWEEP_STARTUP_DELAY_MS) || 15 * 60_000;

let job: Cron | null = null;
let startupTimer: ReturnType<typeof setTimeout> | null = null;
let running = false;

/** Run one sweep now. Never throws; skips if a sweep is still deleting. */
export async function runAgentTempDirSweep(
  listSessions: () => SessionRef[],
  tmpRoot?: string,
): Promise<SweepResult | null> {
  if (running) return null;
  running = true;
  try {
    const result = sweepAgentTempDirs({ sessions: listSessions(), tmpRoot });
    await result.done;
    if (result.removed.length > 0) {
      log.info("agent-temp-dirs", "removed unused agent temp dirs", {
        removed: result.removed.length,
        kept: result.kept.length,
      });
    }
    return result;
  } catch (err) {
    log.warn("agent-temp-dirs", "sweep failed", { error: err instanceof Error ? err.message : String(err) });
    return null;
  } finally {
    running = false;
  }
}

/**
 * Schedule the sweep (nightly + once after startup). Returns a stop function.
 * Calling it twice replaces the existing schedule.
 */
export function startAgentTempDirSweeper(listSessions: () => SessionRef[], tmpRoot?: string): () => void {
  stopAgentTempDirSweeper();
  // Housekeeping must never hold the process open (unref on both timers).
  job = new Cron(SWEEP_CRON, { protect: true, unref: true }, () => {
    void runAgentTempDirSweep(listSessions, tmpRoot);
  });
  startupTimer = setTimeout(() => void runAgentTempDirSweep(listSessions, tmpRoot), STARTUP_DELAY_MS);
  (startupTimer as unknown as { unref?: () => void }).unref?.();
  return stopAgentTempDirSweeper;
}

export function stopAgentTempDirSweeper(): void {
  job?.stop();
  job = null;
  if (startupTimer) {
    clearTimeout(startupTimer);
    startupTimer = null;
  }
}
