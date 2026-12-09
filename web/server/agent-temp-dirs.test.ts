import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  cleanupAgentTempDirs,
  isAgentTempDirName,
  listProcesses,
  type ProcessRef,
  type SessionRef,
} from "./agent-temp-dirs.js";

// These tests use a private temp root so they never touch real agent dirs.
// Every directory is back-dated past the grace period unless a test is about
// the grace period itself.

const HOUR = 60 * 60 * 1000;
let root: string;

/** Create an agent temp dir under the test root, aged `ageMs` (default 2h). */
function makeDir(name: string, ageMs = 2 * HOUR): string {
  const dir = join(root, name);
  mkdirSync(dir);
  writeFileSync(join(dir, "work.txt"), "x");
  const t = (Date.now() - ageMs) / 1000;
  utimesSync(dir, t, t);
  return dir;
}

/** Run cleanup for agent "alpha" with no sessions/processes unless given. */
function run(opts: { sessions?: SessionRef[]; processes?: ProcessRef[] | null; agentId?: string } = {}) {
  return cleanupAgentTempDirs({
    agentId: opts.agentId ?? "alpha",
    sessions: opts.sessions ?? [],
    processes: opts.processes === undefined ? [] : opts.processes,
    tmpRoot: root,
    // ctime cannot be back-dated, so evaluate "now" just over 1h in the
    // future: every dir created by the test counts as past the grace period.
    now: Date.now() + HOUR + 60_000,
    minAgeMs: HOUR,
  });
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "agent-temp-dirs-test-"));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("isAgentTempDirName", () => {
  it("matches only this agent's exact mkdtemp pattern", () => {
    expect(isAgentTempDirName("companion-agent-alpha-Ab12Cd", "alpha")).toBe(true);
    // Another agent whose id starts with ours must not be matched.
    expect(isAgentTempDirName("companion-agent-alpha-beta-Ab12Cd", "alpha")).toBe(false);
    // Wrong suffix length / characters, or unrelated names.
    expect(isAgentTempDirName("companion-agent-alpha-Ab12C", "alpha")).toBe(false);
    expect(isAgentTempDirName("companion-agent-alpha-Ab12C/", "alpha")).toBe(false);
    expect(isAgentTempDirName("companion-agent-other-Ab12Cd", "alpha")).toBe(false);
  });
});

describe("cleanupAgentTempDirs", () => {
  it("removes unused old dirs of this agent only", async () => {
    const mine = makeDir("companion-agent-alpha-aaaaaa");
    const other = makeDir("companion-agent-alpha-beta-bbbbbb");
    const unrelated = makeDir("something-else");

    const result = run();
    // Removal runs in the background; the dir is only scheduled at first.
    expect(result.removed).toEqual([mine]);
    await result.done;
    expect(existsSync(mine)).toBe(false);
    expect(existsSync(other)).toBe(true);
    expect(existsSync(unrelated)).toBe(true);
  });

  it("keeps a dir used by a non-archived session, even if its process exited", () => {
    // Exited-but-not-archived sessions can still be resumed in their cwd.
    const dir = makeDir("companion-agent-alpha-aaaaaa");
    const result = run({ sessions: [{ cwd: dir, state: "exited", archived: false }] });
    expect(result.kept).toEqual([{ path: dir, reason: "session" }]);
    expect(existsSync(dir)).toBe(true);
  });

  it("keeps a dir whose session is archived but still running", () => {
    const dir = makeDir("companion-agent-alpha-aaaaaa");
    run({ sessions: [{ cwd: dir, state: "running", archived: true }] });
    expect(existsSync(dir)).toBe(true);
  });

  it("keeps a dir when another session works in a subfolder of it", () => {
    // e.g. a session spawned by the agent run with cwd inside its temp dir.
    const dir = makeDir("companion-agent-alpha-aaaaaa");
    run({ sessions: [{ cwd: join(dir, "repo", "pkg"), state: "connected" }] });
    expect(existsSync(dir)).toBe(true);
  });

  it("is not fooled by a session in a sibling dir sharing the name prefix", async () => {
    const dir = makeDir("companion-agent-alpha-aaaaaa");
    await run({ sessions: [{ cwd: dir + "x", state: "connected" }] }).done;
    expect(existsSync(dir)).toBe(false);
  });

  it("removes a dir whose only session is archived and exited", () => {
    const dir = makeDir("companion-agent-alpha-aaaaaa");
    const result = run({ sessions: [{ cwd: dir, state: "exited", archived: true }] });
    expect(result.removed).toEqual([dir]);
  });

  it("keeps a dir that a running process (e.g. a subagent or background shell) has as cwd", () => {
    // Processes spawned by the CLI can outlive it and are not Companion sessions.
    const dir = makeDir("companion-agent-alpha-aaaaaa");
    const result = run({ processes: [{ cwd: join(dir, "src"), args: ["node", "server.js"] }] });
    expect(result.kept).toEqual([{ path: dir, reason: "process" }]);
  });

  it("keeps a dir referenced on a running process's command line", () => {
    const dir = makeDir("companion-agent-alpha-aaaaaa");
    run({ processes: [{ cwd: "/", args: ["python3", join(dir, "job.py")] }] });
    expect(existsSync(dir)).toBe(true);
  });

  it("is not fooled by processes in a sibling dir sharing the name prefix", async () => {
    const dir = makeDir("companion-agent-alpha-aaaaaa");
    await run({ processes: [{ cwd: dir + "x", args: [dir + "x/run.sh"] }] }).done;
    expect(existsSync(dir)).toBe(false);
  });

  it("keeps recently touched dirs (grace period)", () => {
    const dir = makeDir("companion-agent-alpha-aaaaaa");
    const result = cleanupAgentTempDirs({
      agentId: "alpha",
      sessions: [],
      processes: [],
      tmpRoot: root,
      minAgeMs: HOUR,
    });
    expect(result.kept).toEqual([{ path: dir, reason: "recent" }]);
    expect(existsSync(dir)).toBe(true);
  });

  it("never follows symlinks matching the pattern", async () => {
    const target = makeDir("precious");
    symlinkSync(target, join(root, "companion-agent-alpha-llllll"));
    await run().done;
    expect(existsSync(join(target, "work.txt"))).toBe(true);
    expect(existsSync(join(root, "companion-agent-alpha-llllll"))).toBe(true);
  });

  it("returns an empty result when the tmp root does not exist", () => {
    const result = cleanupAgentTempDirs({
      agentId: "alpha",
      sessions: [],
      processes: [],
      tmpRoot: join(root, "missing"),
    });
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
      const result = cleanupAgentTempDirs({
        agentId: "alpha",
        sessions: [],
        tmpRoot: root,
        now: Date.now() + 2 * HOUR,
      });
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
