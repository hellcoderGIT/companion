import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  isAgentTempDirName,
  listProcesses,
  runAgentTempDirSweep,
  startAgentTempDirSweeper,
  stopAgentTempDirSweeper,
  sweepAgentTempDirs,
  type ProcessRef,
  type SessionRef,
} from "./agent-temp-dirs.js";

// These tests use a private tmp root so they never touch real agent dirs.
// ctime cannot be back-dated, so "now" is evaluated past the grace period
// unless a test is about the grace period itself.

const HOUR = 60 * 60 * 1000;
let root: string;

/** Create an agent-style temp dir (with some content) under the test root. */
function makeDir(name: string): string {
  const dir = join(root, name);
  mkdirSync(join(dir, "repo"), { recursive: true });
  writeFileSync(join(dir, "repo", "work.txt"), "x");
  return dir;
}

/** Sweep the test root with no sessions/processes unless given. */
function sweep(opts: { sessions?: SessionRef[]; processes?: ProcessRef[] | null } = {}) {
  return sweepAgentTempDirs({
    sessions: opts.sessions ?? [],
    processes: opts.processes === undefined ? [] : opts.processes,
    tmpRoot: root,
    minAgeMs: HOUR,
    now: Date.now() + HOUR + 60_000,
  });
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "agent-temp-dirs-test-"));
});

afterEach(() => {
  stopAgentTempDirSweeper();
  vi.useRealTimers();
  rmSync(root, { recursive: true, force: true });
});

describe("isAgentTempDirName", () => {
  it("matches only the executor's mkdtemp pattern", () => {
    expect(isAgentTempDirName("companion-agent-alpha-Ab12Cd")).toBe(true);
    expect(isAgentTempDirName("companion-agent-alpha-beta-Ab12Cd")).toBe(true);
    // Wrong suffix length / characters, or unrelated names.
    expect(isAgentTempDirName("companion-agent-alpha-Ab12C")).toBe(false);
    expect(isAgentTempDirName("companion-agent-Ab12Cd")).toBe(false);
    expect(isAgentTempDirName("companion-other-alpha-Ab12Cd")).toBe(false);
  });
});

describe("sweepAgentTempDirs", () => {
  it("removes unused old agent dirs of any agent (incl. deleted ones) and nothing else", async () => {
    const a = makeDir("companion-agent-alpha-aaaaaa");
    const b = makeDir("companion-agent-deleted-agent-bbbbbb");
    const unrelated = makeDir("something-else");

    const result = sweep();
    // Deletion runs in the background; dirs are only scheduled at first.
    expect(result.removed.sort()).toEqual([a, b].sort());
    await result.done;

    expect(existsSync(a)).toBe(false);
    expect(existsSync(b)).toBe(false);
    expect(existsSync(unrelated)).toBe(true);
  });

  it("keeps a dir used by a non-archived session, even if its process exited", () => {
    // Exited-but-not-archived sessions can still be resumed in their cwd.
    const dir = makeDir("companion-agent-alpha-aaaaaa");
    const result = sweep({ sessions: [{ cwd: dir, state: "exited", archived: false }] });
    expect(result.kept).toEqual([{ path: dir, reason: "session" }]);
    expect(result.removed).toEqual([]);
  });

  it("keeps a dir whose session is archived but still running", () => {
    const dir = makeDir("companion-agent-alpha-aaaaaa");
    expect(sweep({ sessions: [{ cwd: dir, state: "running", archived: true }] }).removed).toEqual([]);
  });

  it("keeps a dir when another session works in a subfolder of it", () => {
    // e.g. a session the agent run spawned with its cwd inside the temp dir.
    const dir = makeDir("companion-agent-alpha-aaaaaa");
    expect(sweep({ sessions: [{ cwd: join(dir, "repo", "pkg"), state: "connected" }] }).removed).toEqual([]);
  });

  it("removes a dir whose only session is archived and exited", () => {
    const dir = makeDir("companion-agent-alpha-aaaaaa");
    expect(sweep({ sessions: [{ cwd: dir, state: "exited", archived: true }] }).removed).toEqual([dir]);
  });

  it("is not fooled by a session or process in a sibling dir sharing the name prefix", () => {
    // "<dir>x" is a different directory and must not protect <dir>.
    const dir = makeDir("companion-agent-alpha-aaaaaa");
    const result = sweep({
      sessions: [{ cwd: dir + "x", state: "connected" }],
      processes: [{ cwd: dir + "x", args: [dir + "x/run.sh"] }],
    });
    expect(result.removed).toEqual([dir]);
  });

  it("keeps a dir that a running process (e.g. a subagent or background shell) has as cwd", () => {
    // Processes spawned by the CLI can outlive it and are not Companion sessions.
    const dir = makeDir("companion-agent-alpha-aaaaaa");
    const result = sweep({ processes: [{ cwd: join(dir, "repo"), args: ["node", "server.js"] }] });
    expect(result.kept).toEqual([{ path: dir, reason: "process" }]);
  });

  it("keeps a dir referenced on a running process's command line", () => {
    const dir = makeDir("companion-agent-alpha-aaaaaa");
    expect(sweep({ processes: [{ cwd: "/", args: ["python3", join(dir, "job.py")] }] }).removed).toEqual([]);
    expect(sweep({ processes: [{ cwd: "/", args: ["ls", dir] }] }).removed).toEqual([]);
  });

  it("keeps recently touched dirs (grace period)", () => {
    const dir = makeDir("companion-agent-alpha-aaaaaa");
    const result = sweepAgentTempDirs({ sessions: [], processes: [], tmpRoot: root });
    expect(result.kept).toEqual([{ path: dir, reason: "recent" }]);
  });

  it("never follows symlinks matching the pattern", async () => {
    const target = makeDir("precious");
    symlinkSync(target, join(root, "companion-agent-alpha-llllll"));
    const result = sweep();
    await result.done;
    expect(result.removed).toEqual([]);
    expect(existsSync(join(target, "repo", "work.txt"))).toBe(true);
  });

  it("returns an empty result when the tmp root does not exist", () => {
    const result = sweepAgentTempDirs({ sessions: [], processes: [], tmpRoot: join(root, "missing") });
    expect(result.removed).toEqual([]);
    expect(result.kept).toEqual([]);
  });

  it("reads the real process table by default and keeps a dir this test process sits in", () => {
    // Integration check of the default /proc path (Linux only).
    if (!existsSync("/proc/self/cwd")) return;
    const dir = makeDir("companion-agent-alpha-aaaaaa");
    const prev = process.cwd();
    process.chdir(dir);
    try {
      const result = sweepAgentTempDirs({ sessions: [], tmpRoot: root, minAgeMs: HOUR, now: Date.now() + 2 * HOUR });
      expect(result.kept).toEqual([{ path: dir, reason: "process" }]);
    } finally {
      process.chdir(prev);
    }
  });
});

describe("listProcesses", () => {
  it("returns null when /proc is unavailable", () => {
    expect(listProcesses(join(root, "no-proc"))).toBeNull();
  });
});

describe("runAgentTempDirSweep", () => {
  it("never throws, even if listing sessions fails", async () => {
    // Housekeeping must never take the server down.
    const result = await runAgentTempDirSweep(() => {
      throw new Error("boom");
    }, root);
    expect(result).toBeNull();
  });
});

describe("startAgentTempDirSweeper", () => {
  it("does not sweep at startup itself, only after the startup delay", async () => {
    // The sweep must stay off the startup / session-start path.
    vi.useFakeTimers();
    const listSessions = vi.fn(() => []);
    // Always point at the private root: a real sweep of /tmp must never run in tests.
    startAgentTempDirSweeper(listSessions, root);
    expect(listSessions).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(15 * 60_000);
    expect(listSessions).toHaveBeenCalledTimes(1);
  });

  it("stop cancels the pending startup sweep", async () => {
    vi.useFakeTimers();
    const listSessions = vi.fn(() => []);
    const stop = startAgentTempDirSweeper(listSessions, root);
    stop();
    await vi.advanceTimersByTimeAsync(20 * 60_000);
    expect(listSessions).not.toHaveBeenCalled();
  });
});
