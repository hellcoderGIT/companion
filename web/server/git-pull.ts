import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * A pull that tolerates a dirty working tree without ever leaving it in a
 * conflicted state.
 *
 * Agent servers almost always have uncommitted edits in the main checkout
 * (agents edit shared files like `.claude/skills/<name>/SKILL.md`), and a plain
 * `git pull` refuses as soon as one of those files also changed upstream.
 * Plain `git pull --autostash` is no fix: when the stash re-applies with
 * conflicts, git still exits 0 and leaves conflict markers in the
 * working tree. Every agent reading that SKILL.md then sees `<<<<<<<`.
 *
 * So this:
 *  1. fetches, and only fast-forwards (never creates merge commits);
 *  2. tries a plain `merge --ff-only` first, which already succeeds when the
 *     dirty files don't overlap the incoming changes;
 *  3. otherwise does a dry 3-way merge of every overlapping dirty file
 *     (local edits vs incoming changes, via `git merge-file` on temp copies),
 *     and only runs `merge --ff-only --autostash` when all of them merge
 *     cleanly;
 *  4. if any would conflict, does NOT pull and leaves the tree untouched,
 *     reporting which files block it.
 */

export interface GitPullResult {
  success: boolean;
  output: string;
  /** Local uncommitted changes were stashed around the fast-forward and re-applied. */
  autostashed?: boolean;
  /** Files whose local edits conflict with incoming commits (pull not done). */
  conflictingFiles?: string[];
}

interface Run {
  status: number | null;
  stdout: string;
  stderr: string;
}

function run(args: string[], cwd: string, timeout = 30_000): Run {
  const r = spawnSync("git", args, {
    cwd,
    encoding: "utf-8",
    timeout,
    // Never block on a credential prompt in a headless server.
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  });
  return {
    status: r.error ? null : r.status,
    stdout: (r.stdout ?? "").trim(),
    stderr: (r.stderr ?? (r.error ? String(r.error) : "")).trim(),
  };
}

function runBuffer(args: string[], cwd: string): Buffer | null {
  const r = spawnSync("git", args, { cwd, timeout: 10_000 });
  return r.status === 0 && r.stdout ? (r.stdout as Buffer) : null;
}

function combined(r: Run): string {
  return [r.stdout, r.stderr].filter(Boolean).join("\n");
}

function nameList(out: string): string[] {
  return out.split("\n").map((l) => l.trim()).filter(Boolean);
}

/**
 * Would re-applying the local edit of `path` on top of `upstream` merge cleanly?
 * Returns false for anything it cannot prove clean (deletions, binaries, errors).
 */
function mergesCleanly(cwd: string, repoRoot: string, path: string, upstream: string): boolean {
  const abs = join(repoRoot, path);
  if (!existsSync(abs)) return false; // deleted locally
  const base = runBuffer(["show", `HEAD:${path}`], repoRoot);
  const theirs = runBuffer(["show", `${upstream}:${path}`], repoRoot);
  if (!base || !theirs) {
    // Added or deleted on one side. Only an empty-vs-empty case would be safe; refuse.
    return false;
  }
  const dir = mkdtempSync(join(tmpdir(), "companion-pull-"));
  try {
    const oursPath = join(dir, "ours");
    const basePath = join(dir, "base");
    const theirsPath = join(dir, "theirs");
    writeFileSync(oursPath, readFileSync(abs));
    writeFileSync(basePath, base);
    writeFileSync(theirsPath, theirs);
    // Exit status: 0 = clean, >0 = number of conflicts, <0 (255) = error/binary.
    const r = run(["merge-file", "-p", "-q", oursPath, basePath, theirsPath], cwd);
    return r.status === 0;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function safeGitPull(cwd: string): GitPullResult {
  const top = run(["rev-parse", "--show-toplevel"], cwd);
  if (top.status !== 0) return { success: false, output: combined(top) || "Not a git repository" };
  const repoRoot = top.stdout;

  const upstreamRef = run(["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"], cwd);
  if (upstreamRef.status !== 0) {
    return { success: false, output: combined(upstreamRef) || "Current branch has no upstream branch" };
  }
  const upstream = upstreamRef.stdout;
  const remote = upstream.split("/")[0];

  const fetch = run(["fetch", remote], cwd, 60_000);
  if (fetch.status !== 0) return { success: false, output: combined(fetch) || "git fetch failed" };

  if (run(["merge-base", "--is-ancestor", upstream, "HEAD"], cwd).status === 0) {
    return { success: true, output: "Already up to date." };
  }
  if (run(["merge-base", "--is-ancestor", "HEAD", upstream], cwd).status !== 0) {
    return {
      success: false,
      output: `Not pulled: the local branch has diverged from ${upstream}. Merge or rebase it manually.`,
    };
  }

  // Fast path: git itself allows the fast-forward when dirty files don't overlap.
  const ff = run(["merge", "--ff-only", upstream], cwd);
  if (ff.status === 0) return { success: true, output: combined(ff) };

  // Something blocked the fast-forward. If it is local changes to tracked
  // files, check whether they can be carried over without conflicts.
  const dirty = new Set(nameList(run(["diff", "--name-only", "HEAD"], cwd).stdout));
  const incoming = nameList(run(["diff", "--name-only", "HEAD", upstream], cwd).stdout);
  const overlapping = incoming.filter((f) => dirty.has(f));
  if (overlapping.length === 0) {
    // Not about tracked local edits (e.g. untracked files in the way). Report git's reason.
    return { success: false, output: combined(ff) || "git merge --ff-only failed" };
  }

  const conflicting = overlapping.filter((f) => !mergesCleanly(cwd, repoRoot, f, upstream));
  if (conflicting.length > 0) {
    return {
      success: false,
      conflictingFiles: conflicting,
      output:
        `Not pulled: local uncommitted changes conflict with incoming commits in:\n` +
        conflicting.map((f) => `    ${f}`).join("\n") +
        `\nYour working tree was left untouched. Commit, stash or discard those changes to pull.`,
    };
  }

  const auto = run(["merge", "--ff-only", "--autostash", upstream], cwd);
  const autoOut = combined(auto);
  if (auto.status !== 0) return { success: false, output: autoOut || "git merge --autostash failed" };
  if (/autostash resulted in conflicts/i.test(autoOut)) {
    // Only reachable if a file changed between the check and the merge.
    return {
      success: false,
      output: `${autoOut}\nPulled, but re-applying local changes conflicted (they were edited during the pull). Resolve the conflict markers, then drop the stash entry.`,
    };
  }
  return { success: true, autostashed: true, output: autoOut };
}
