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
 */
import { lstatSync, readdirSync, readFileSync, readlinkSync, rmSync } from "node:fs";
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

/** True if `path` equals `dir` or lies inside it. */
export function isPathWithin(path: string, dir: string): boolean {
  if (!path) return false;
  const base = dir.endsWith(sep) ? dir.slice(0, -1) : dir;
  return path === base || path.startsWith(base + sep);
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
  removed: string[];
  kept: { path: string; reason: KeepReason }[];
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

function sessionUses(dir: string, sessions: SessionRef[]): boolean {
  return sessions.some(
    (s) => isPathWithin(s.cwd, dir) && (!s.archived || s.state !== "exited"),
  );
}

function processUses(dir: string, processes: ProcessRef[]): boolean {
  return processes.some(
    (p) =>
      (p.cwd !== undefined && isPathWithin(p.cwd, dir)) ||
      p.args.some((a) => a === dir || a.includes(dir + sep)),
  );
}

/** Remove this agent's leftover temp dirs that nothing uses any more. */
export function cleanupAgentTempDirs(opts: CleanupOptions): CleanupResult {
  const root = opts.tmpRoot ?? tmpdir();
  const minAge = opts.minAgeMs ?? DEFAULT_MIN_AGE_MS;
  const now = opts.now ?? Date.now();
  const result: CleanupResult = { removed: [], kept: [] };

  let names: string[];
  try {
    names = readdirSync(root).filter((n) => isAgentTempDirName(n, opts.agentId));
  } catch {
    return result;
  }
  if (names.length === 0) return result;

  // Read the process table lazily and only once.
  let processes = opts.processes === undefined ? undefined : opts.processes;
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
      if (sessionUses(dir, opts.sessions)) {
        result.kept.push({ path: dir, reason: "session" });
        continue;
      }
      if (processes === undefined) processes = listProcesses();
      if (processes && processUses(dir, processes)) {
        result.kept.push({ path: dir, reason: "process" });
        continue;
      }
      rmSync(dir, { recursive: true, force: true });
      result.removed.push(dir);
    } catch {
      result.kept.push({ path: dir, reason: "error" });
    }
  }
  return result;
}
