import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { safeGitPull } from "./git-pull.js";

// These are integration tests against real git repositories in a temp dir:
// what matters here is exactly how git behaves with a dirty working tree, so
// mocking execSync would test nothing. Each test builds an "upstream" repo and
// a clone (the "checkout" an agent server would have), then moves upstream on.

let root: string;
let up: string;
let clone: string;

function g(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf-8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com",
      GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com",
      GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1",
    },
  }).trim();
}

function write(dir: string, file: string, content: string) {
  writeFileSync(join(dir, file), content);
}

function read(dir: string, file: string) {
  return readFileSync(join(dir, file), "utf-8");
}

/** Commit a change upstream so the clone is one commit behind. */
function upstreamCommit(file: string, content: string, msg = "upstream change") {
  write(up, file, content);
  g(up, "add", "-A");
  g(up, "commit", "-qm", msg);
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "git-pull-test-"));
  up = join(root, "up");
  clone = join(root, "clone");
  execFileSync("git", ["init", "-q", "-b", "main", up]);
  write(up, "skill.md", "line1\nline2\nline3\nline4\nline5\n");
  write(up, "other.md", "other\n");
  g(up, "add", "-A");
  g(up, "commit", "-qm", "init");
  execFileSync("git", ["clone", "-q", up, clone]);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("safeGitPull", () => {
  it("reports up to date when nothing is incoming", () => {
    const r = safeGitPull(clone);
    expect(r.success).toBe(true);
    expect(r.output).toMatch(/up to date/i);
  });

  it("fast-forwards a clean checkout", () => {
    upstreamCommit("skill.md", "LINE1\nline2\nline3\nline4\nline5\n");
    const r = safeGitPull(clone);
    expect(r.success).toBe(true);
    expect(r.autostashed).toBeFalsy();
    expect(read(clone, "skill.md")).toContain("LINE1");
  });

  it("pulls past dirty files that the incoming commits don't touch", () => {
    // git itself allows this; no stash needed.
    upstreamCommit("skill.md", "LINE1\nline2\nline3\nline4\nline5\n");
    write(clone, "other.md", "locally edited\n");
    const r = safeGitPull(clone);
    expect(r.success).toBe(true);
    expect(read(clone, "skill.md")).toContain("LINE1");
    expect(read(clone, "other.md")).toBe("locally edited\n");
  });

  it("autostashes when the local edit and the incoming change merge cleanly (the agent-server case)", () => {
    // Same file edited on both sides, different lines: plain `git pull` refuses
    // with "Your local changes would be overwritten". We must pull AND keep the edit.
    upstreamCommit("skill.md", "LINE1\nline2\nline3\nline4\nline5\n");
    write(clone, "skill.md", "line1\nline2\nline3\nline4\nLINE5-local\n");
    const r = safeGitPull(clone);
    expect(r.success).toBe(true);
    expect(r.autostashed).toBe(true);
    expect(read(clone, "skill.md")).toBe("LINE1\nline2\nline3\nline4\nLINE5-local\n");
    // The local edit is still an uncommitted change, and no stash entry is left behind.
    expect(g(clone, "status", "--porcelain")).toBe("M skill.md");
    expect(g(clone, "stash", "list")).toBe("");
    expect(g(clone, "rev-parse", "HEAD")).toBe(g(clone, "rev-parse", "origin/main"));
  });

  it("refuses (and leaves the tree untouched) when the local edit would conflict", () => {
    // `git pull --autostash` would exit 0 here and leave <<<<<<< markers in
    // the file. That's what this guards against.
    upstreamCommit("skill.md", "line1\nline2\nUPSTREAM\nline4\nline5\n");
    write(clone, "skill.md", "line1\nline2\nLOCAL\nline4\nline5\n");
    const headBefore = g(clone, "rev-parse", "HEAD");
    const r = safeGitPull(clone);
    expect(r.success).toBe(false);
    expect(r.conflictingFiles).toEqual(["skill.md"]);
    expect(r.output).toMatch(/Not pulled/);
    expect(r.output).toContain("skill.md");
    expect(read(clone, "skill.md")).toBe("line1\nline2\nLOCAL\nline4\nline5\n");
    expect(g(clone, "rev-parse", "HEAD")).toBe(headBefore);
    expect(g(clone, "stash", "list")).toBe("");
  });

  it("lists only the conflicting files when some overlap merges cleanly", () => {
    write(up, "a.md", "1\n2\n3\n4\n5\n");
    upstreamCommit("b.md", "1\n2\n3\n4\n5\n", "add files");
    g(clone, "pull", "-q");
    write(up, "a.md", "1\n2\nUP\n4\n5\n");
    upstreamCommit("b.md", "UP\n2\n3\n4\n5\n");
    write(clone, "a.md", "1\n2\nLOCAL\n4\n5\n"); // conflicts
    write(clone, "b.md", "1\n2\n3\n4\nLOCAL\n"); // merges cleanly
    const r = safeGitPull(clone);
    expect(r.success).toBe(false);
    expect(r.conflictingFiles).toEqual(["a.md"]);
    expect(read(clone, "b.md")).toBe("1\n2\n3\n4\nLOCAL\n"); // untouched, not half-pulled
  });

  it("refuses to pull when a locally modified file was deleted upstream", () => {
    g(up, "rm", "-q", "other.md");
    g(up, "commit", "-qm", "delete other");
    write(clone, "other.md", "locally edited\n");
    const r = safeGitPull(clone);
    expect(r.success).toBe(false);
    expect(r.conflictingFiles).toEqual(["other.md"]);
    expect(read(clone, "other.md")).toBe("locally edited\n");
  });

  it("never creates a merge commit on a diverged branch", () => {
    upstreamCommit("skill.md", "LINE1\nline2\nline3\nline4\nline5\n");
    write(clone, "other.md", "local commit\n");
    g(clone, "commit", "-qam", "local");
    const headBefore = g(clone, "rev-parse", "HEAD");
    const r = safeGitPull(clone);
    expect(r.success).toBe(false);
    expect(r.output).toMatch(/diverged/);
    expect(g(clone, "rev-parse", "HEAD")).toBe(headBefore);
  });

  it("fails cleanly when the branch has no upstream", () => {
    g(clone, "checkout", "-qb", "no-upstream");
    const r = safeGitPull(clone);
    expect(r.success).toBe(false);
    expect(r.output.length).toBeGreaterThan(0);
  });

  it("fails cleanly outside a git repository", () => {
    const r = safeGitPull(root);
    expect(r.success).toBe(false);
  });
});
