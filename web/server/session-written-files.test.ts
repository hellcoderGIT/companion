import { vi, describe, it, expect, beforeEach, afterEach, afterAll } from "vitest";

// ─── Isolated roots ─────────────────────────────────────────────────────────
// SESSION_FILES_ROOT is read at import time, so point it at a temp dir before
// anything imports session-files.ts. No test touches ~/.companion.
const filesRoot = await vi.hoisted(async () => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "written-files-test-root-")));
  process.env.COMPANION_SESSION_FILES_ROOT = root;
  return root;
});

import { EventEmitter } from "node:events";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
  _resetWrittenFilesCaches,
  attachWrittenFilesToBus,
  classifyWrittenPath,
  displayLocation,
  extractWrittenPaths,
  findRepoRoot,
  fromWirePath,
  isCandidatePath,
  isGitIgnored,
  isWrittenFilesEnabled,
  listAllSessionFiles,
  resolveWrittenPath,
  toWirePath,
  WrittenFilesIndex,
} from "./session-written-files.js";

// ─── Helpers ────────────────────────────────────────────────────────────────

/** Scratch dirs created by a test, removed afterwards. */
const scratch: string[] = [];
function tempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  scratch.push(dir);
  return dir;
}

function writeAt(path: string, content = "x", mtimeMs?: number): string {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, content);
  if (mtimeMs !== undefined) utimesSync(path, new Date(mtimeMs), new Date(mtimeMs));
  return path;
}

/** A real git repo with a gitignored playground folder. */
function makeRepo(): string {
  const repo = tempDir("written-files-repo-");
  execFileSync("git", ["init", "-q", repo]);
  writeFileSync(join(repo, ".gitignore"), "playground/\n*.log\n");
  return repo;
}

/** Assistant message with tool_use blocks, as the bus delivers them. */
function assistant(...blocks: Array<{ name: string; input: Record<string, unknown> }>) {
  return {
    type: "assistant",
    message: { content: blocks.map((b, i) => ({ type: "tool_use", id: `t${i}`, ...b })) },
  };
}

/** Index over a temp store that accepts temp-dir paths (the default filter skips /tmp). */
function makeIndex(opts: { classify?: (abs: string) => Promise<"show" | "hide">; maxPerSession?: number } = {}) {
  const storeDir = tempDir("written-files-store-");
  const index = new WrittenFilesIndex({
    storeDir,
    classify: opts.classify ?? (async () => "show"),
    isCandidate: () => true,
    maxPerSession: opts.maxPerSession,
  });
  return { index, storeDir };
}

beforeEach(() => {
  _resetWrittenFilesCaches();
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

afterAll(() => {
  rmSync(filesRoot, { recursive: true, force: true });
  delete process.env.COMPANION_SESSION_FILES_ROOT;
});

// ─── Feature switch ─────────────────────────────────────────────────────────

describe("isWrittenFilesEnabled", () => {
  it("is on by default and follows both switches", () => {
    // Written files ride on session files: turning either off disables them.
    vi.stubEnv("COMPANION_SESSION_FILES", "");
    vi.stubEnv("COMPANION_SESSION_FILES_WRITTEN", "");
    expect(isWrittenFilesEnabled()).toBe(true);
    vi.stubEnv("COMPANION_SESSION_FILES_WRITTEN", "off");
    expect(isWrittenFilesEnabled()).toBe(false);
    vi.stubEnv("COMPANION_SESSION_FILES_WRITTEN", "1");
    vi.stubEnv("COMPANION_SESSION_FILES", "0");
    expect(isWrittenFilesEnabled()).toBe(false);
  });
});

// ─── extractWrittenPaths ────────────────────────────────────────────────────

describe("extractWrittenPaths", () => {
  it("collects Claude Write / Edit / MultiEdit / NotebookEdit targets, deduped", () => {
    const msg = assistant(
      { name: "Write", input: { file_path: "/w/report.md", content: "# hi" } },
      { name: "Edit", input: { file_path: "/w/report.md", old_string: "a", new_string: "b" } },
      { name: "MultiEdit", input: { file_path: "/w/data.csv", edits: [] } },
      { name: "NotebookEdit", input: { notebook_path: "/w/analysis.ipynb", new_source: "" } },
    );
    expect(extractWrittenPaths(msg)).toEqual(["/w/report.md", "/w/data.csv", "/w/analysis.ipynb"]);
  });

  it("ignores read-only and shell tools, text blocks and non-assistant messages", () => {
    // Shell-written files are deliberately not tracked (no reliable path).
    const msg = {
      type: "assistant",
      message: {
        content: [
          { type: "text", text: "Writing /w/x.md" },
          { type: "tool_use", name: "Read", input: { file_path: "/w/read.md" } },
          { type: "tool_use", name: "Bash", input: { command: "echo hi > /w/out.txt" } },
          { type: "tool_use", name: "Write", input: { file_path: "" } },
        ],
      },
    };
    expect(extractWrittenPaths(msg)).toEqual([]);
    expect(extractWrittenPaths({ type: "user", message: { content: msg.message.content } })).toEqual([]);
    expect(extractWrittenPaths(null)).toEqual([]);
    expect(extractWrittenPaths({ type: "assistant", message: { content: "plain" } })).toEqual([]);
  });

  it("reads every path of a Codex fileChange patch and skips deletions", () => {
    // The Codex adapter maps fileChange items to Write/Edit tool_use blocks
    // carrying a `changes` list; paths may be relative to the session cwd.
    const msg = assistant({
      name: "Edit",
      input: {
        file_path: "out/a.md",
        changes: [
          { path: "out/a.md", kind: "update" },
          { path: "out/b.csv", kind: "add" },
          { path: "out/old.txt", kind: "delete" },
          { path: "", kind: "add" },
          null,
        ],
      },
    });
    expect(extractWrittenPaths(msg)).toEqual(["out/a.md", "out/b.csv"]);
  });

  it("falls back to file_path when a Codex change list is empty", () => {
    const msg = assistant({ name: "Write", input: { file_path: "/w/new.txt", changes: [] } });
    expect(extractWrittenPaths(msg)).toEqual(["/w/new.txt"]);
  });
});

// ─── resolveWrittenPath ─────────────────────────────────────────────────────

describe("resolveWrittenPath", () => {
  it("keeps absolute paths and resolves relative ones against the cwd", () => {
    expect(resolveWrittenPath("/srv/out/../out/a.md", {})).toBe("/srv/out/a.md");
    expect(resolveWrittenPath("reports/a.md", { cwd: "/home/demo/shop" })).toBe("/home/demo/shop/reports/a.md");
    // Relative without a cwd can't be placed.
    expect(resolveWrittenPath("reports/a.md", {})).toBeNull();
    expect(resolveWrittenPath("", { cwd: "/x" })).toBeNull();
    expect(resolveWrittenPath("/x/a\0b", {})).toBeNull();
  });

  it("maps container paths inside the mounted workspace to the host", () => {
    const container = { containerCwd: "/workspace", hostCwd: "/home/demo/shop" };
    expect(resolveWrittenPath("/workspace/playground/a.csv", { container })).toBe("/home/demo/shop/playground/a.csv");
    expect(resolveWrittenPath("playground/b.csv", { container })).toBe("/home/demo/shop/playground/b.csv");
    expect(resolveWrittenPath("/workspace", { container })).toBe("/home/demo/shop");
  });

  it("drops container paths outside the mounted workspace", () => {
    // /root/notes.md only exists inside the container, not on the host.
    const container = { containerCwd: "/workspace/", hostCwd: "/home/demo/shop" };
    expect(resolveWrittenPath("/root/notes.md", { container })).toBeNull();
    expect(resolveWrittenPath("/workspace2/x.md", { container })).toBeNull();
    expect(resolveWrittenPath("../escape.md", { container })).toBeNull();
  });
});

// ─── isCandidatePath ────────────────────────────────────────────────────────

describe("isCandidatePath", () => {
  it("accepts ordinary absolute paths", () => {
    expect(isCandidatePath("/home/demo/shop/playground/report.md")).toBe(true);
    expect(isCandidatePath("/srv/out/data.csv")).toBe(true);
  });

  it("rejects relative, temp, dotfile, dependency and session-folder paths", () => {
    expect(isCandidatePath("relative/a.md")).toBe(false);
    expect(isCandidatePath("/tmp/scratch.py")).toBe(false);
    expect(isCandidatePath(join(tmpdir(), "x.txt"))).toBe(false);
    expect(isCandidatePath("/home/demo/.claude/memory/notes.md")).toBe(false);
    expect(isCandidatePath("/home/demo/shop/.env")).toBe(false);
    expect(isCandidatePath("/home/demo/shop/node_modules/pkg/index.js")).toBe(false);
    expect(isCandidatePath("/home/demo/shop/src/__pycache__/m.pyc")).toBe(false);
    // Each session's own folder is listed by the first group already.
    expect(isCandidatePath(join(filesRoot, "other-session", "a.md"))).toBe(false);
    expect(isCandidatePath("/")).toBe(false);
  });
});

// ─── Classification against real git repos ─────────────────────────────────

describe("findRepoRoot / isGitIgnored / classifyWrittenPath", () => {
  it("shows files outside any repo", async () => {
    const dir = tempDir("written-files-norepo-");
    const file = writeAt(join(dir, "report.md"));
    expect(findRepoRoot(dir)).toBeNull();
    expect(await classifyWrittenPath(file)).toBe("show");
  });

  it("shows gitignored files, including under folders that don't exist yet", async () => {
    // A playground folder the repo ignores is invisible to the Diffs tab, so
    // the Files panel picks it up.
    const repo = makeRepo();
    expect(findRepoRoot(join(repo, "playground", "q4", "deep"))).toBe(repo);
    expect(await isGitIgnored(repo, join(repo, "playground", "q4", "report.md"))).toBe(true);
    expect(await classifyWrittenPath(join(repo, "playground", "q4", "report.md"))).toBe("show");
    expect(await classifyWrittenPath(join(repo, "build.log"))).toBe("show");
  });

  it("hides source files the Diffs tab already shows", async () => {
    // A session that edits 100 source files must not flood the panel.
    const repo = makeRepo();
    const src = writeAt(join(repo, "src", "app.ts"));
    expect(await isGitIgnored(repo, src)).toBe(false);
    expect(await classifyWrittenPath(src)).toBe("hide");
    expect(await classifyWrittenPath(join(repo, "README.md"))).toBe("hide");
  });

  it("judges a nested clone inside an ignored folder by its own repo", async () => {
    // playground/tool is its own repo: its source shows in that repo's diffs.
    const repo = makeRepo();
    const nested = join(repo, "playground", "tool");
    mkdirSync(nested, { recursive: true });
    execFileSync("git", ["init", "-q", nested]);
    expect(findRepoRoot(join(nested, "src"))).toBe(nested);
    expect(await classifyWrittenPath(join(nested, "src", "main.py"))).toBe("hide");
  });

  it("caches decisions and repo roots until reset", async () => {
    const dir = tempDir("written-files-cache-");
    const file = join(dir, "a.md");
    expect(await classifyWrittenPath(file)).toBe("show");
    // Becoming a repo later doesn't change the cached answer...
    execFileSync("git", ["init", "-q", dir]);
    expect(await classifyWrittenPath(file)).toBe("show");
    // ...until the caches are dropped.
    _resetWrittenFilesCaches();
    expect(await classifyWrittenPath(file)).toBe("hide");
  });

  it("reports null when git itself fails", async () => {
    // Not a repo at all → git exits 128, which is neither ignored nor tracked.
    const dir = tempDir("written-files-nogit-");
    expect(await isGitIgnored(dir, join(dir, "a.md"))).toBeNull();
  });
});

// ─── displayLocation / wire paths ───────────────────────────────────────────

describe("displayLocation", () => {
  it("is relative inside the cwd, ~-based under home, absolute otherwise", () => {
    const home = "/home/demo";
    expect(displayLocation("/home/demo/shop/playground/q4/a.md", "/home/demo/shop", home)).toBe("playground/q4");
    expect(displayLocation("/home/demo/shop/a.md", "/home/demo/shop", home)).toBe(".");
    expect(displayLocation("/home/demo/notes/a.md", "/home/demo/shop", home)).toBe("~/notes");
    expect(displayLocation("/home/demo/a.md", undefined, home)).toBe("~");
    expect(displayLocation("/srv/out/a.md", "/home/demo/shop", home)).toBe("/srv/out");
    // Uses the real home directory by default.
    expect(displayLocation(join(homedir(), "x", "a.md"), undefined)).toBe("~/x");
  });
});

describe("toWirePath / fromWirePath", () => {
  it("leaves POSIX paths unchanged and normalizes on the way back", () => {
    expect(toWirePath("/srv/out/a.md", "linux")).toBe("/srv/out/a.md");
    expect(fromWirePath("/srv/out/../out/a.md", "linux")).toBe("/srv/out/a.md");
  });

  it("prefixes Windows drive paths with / so the browser can tell them apart", () => {
    expect(toWirePath("C:\\Users\\demo\\out\\a.csv", "win32")).toBe("/C:/Users/demo/out/a.csv");
    expect(fromWirePath("/C:/Users/demo/out/a.csv", "win32")).toBe("C:\\Users\\demo\\out\\a.csv");
    expect(fromWirePath("/not-a-drive/a.csv", "win32")).toBeNull();
  });

  it("rejects relative and NUL-containing input", () => {
    expect(fromWirePath("a.md", "linux")).toBeNull();
    expect(fromWirePath("", "linux")).toBeNull();
    expect(fromWirePath("/a\0b", "linux")).toBeNull();
  });
});

// ─── WrittenFilesIndex ──────────────────────────────────────────────────────

describe("WrittenFilesIndex", () => {
  it("records shown files and lists them as written entries, newest first", async () => {
    const { index } = makeIndex();
    const cwd = tempDir("written-files-cwd-");
    const now = Date.now();
    const older = writeAt(join(cwd, "playground", "reorder.csv"), "a,b\n", now - 60_000);
    const newer = writeAt(join(cwd, "summary.md"), "# hi", now - 1_000);

    expect(await index.record("s1", [older], now - 61_000, cwd)).toBe(true);
    expect(await index.record("s1", [newer], now - 2_000, cwd)).toBe(true);

    const entries = await index.entries("s1");
    expect(entries.map((e) => e.name)).toEqual(["summary.md", "reorder.csv"]);
    expect(entries[1]).toMatchObject({
      path: older,
      dir: "playground",
      size: 4,
      kind: "csv",
      mime: "text/csv",
      origin: "written",
    });
    expect(entries[0].dir).toBe(".");
  });

  it("only keeps paths the classifier shows and the filter accepts", async () => {
    const classify = vi.fn(async (abs: string) => (abs.includes("/src/") ? "hide" : "show") as "show" | "hide");
    const storeDir = tempDir("written-files-store-");
    const index = new WrittenFilesIndex({ storeDir, classify, isCandidate: (p) => !p.endsWith(".skip") });
    expect(await index.record("s1", ["/r/src/app.ts", "/r/a.skip"], 1)).toBe(false);
    expect(await index.record("s1", ["/r/out/a.md"], 1)).toBe(true);
    expect(await index.paths("s1")).toEqual(["/r/out/a.md"]);
    // The filtered path never reached the (git-calling) classifier.
    expect(classify).not.toHaveBeenCalledWith("/r/a.skip");
  });

  it("re-records an existing path without classifying it again", async () => {
    const classify = vi.fn(async () => "show" as const);
    const { index } = makeIndex({ classify });
    await index.record("s1", ["/r/out/a.md"], 10);
    expect(await index.record("s1", ["/r/out/a.md"], 20)).toBe(true);
    expect(classify).toHaveBeenCalledTimes(1);
  });

  it("ignores invalid session ids and empty batches", async () => {
    const { index } = makeIndex();
    expect(await index.record("../etc", ["/r/a.md"], 1)).toBe(false);
    expect(await index.record("s1", [], 1)).toBe(false);
    expect(await index.entries("../etc")).toEqual([]);
    expect(await index.paths("../etc")).toEqual([]);
    expect(await index.resolve("../etc", "/r/a.md")).toBeNull();
    expect(await index.remove("../etc", "/r/a.md")).toBe(false);
  });

  it("hides files the write never touched (older than the first seen write) and vanished ones", async () => {
    // A denied or failed Write leaves the old file with an old mtime: the
    // session didn't change it, so it isn't listed.
    const { index } = makeIndex();
    const dir = tempDir("written-files-mtime-");
    const now = Date.now();
    const untouched = writeAt(join(dir, "old.md"), "x", now - 3_600_000);
    const gone = join(dir, "gone.md");
    await index.record("s1", [untouched, gone], now);
    expect(await index.entries("s1")).toEqual([]);
    expect(await index.resolve("s1", untouched)).toBeNull();
    // Writing it now makes it visible.
    writeAt(untouched, "new");
    expect((await index.entries("s1")).map((e) => e.name)).toEqual(["old.md"]);
  });

  it("skips symlinks and directories", async () => {
    const { index } = makeIndex();
    const dir = tempDir("written-files-links-");
    const target = writeAt(join(dir, "real.md"));
    const link = join(dir, "link.md");
    symlinkSync(target, link);
    mkdirSync(join(dir, "folder.md"));
    await index.record("s1", [link, join(dir, "folder.md")], Date.now() - 5_000);
    expect(await index.entries("s1")).toEqual([]);
  });

  it("resolves only indexed paths, so the route can't serve arbitrary files", async () => {
    const { index } = makeIndex();
    const dir = tempDir("written-files-resolve-");
    const tracked = writeAt(join(dir, "a.md"), "hello");
    const other = writeAt(join(dir, "secret.txt"), "nope");
    await index.record("s1", [tracked], Date.now() - 5_000);

    expect(await index.resolve("s1", tracked)).toMatchObject({ abs: tracked, size: 5 });
    expect(await index.resolve("s1", join(dir, "sub", "..", "a.md"))).toMatchObject({ abs: tracked });
    expect(await index.resolve("s1", other)).toBeNull();
    expect(await index.resolve("s2", tracked)).toBeNull();
    expect(await index.resolve("s1", "a.md")).toBeNull();
  });

  it("removes an entry from the list without touching the file", async () => {
    const { index } = makeIndex();
    const dir = tempDir("written-files-remove-");
    const file = writeAt(join(dir, "a.md"));
    await index.record("s1", [file], Date.now() - 5_000);
    expect(await index.remove("s1", file)).toBe(true);
    expect(await index.paths("s1")).toEqual([]);
    expect(existsSync(file)).toBe(true);
    expect(await index.remove("s1", file)).toBe(false);
    expect(await index.remove("s1", "relative.md")).toBe(false);
  });

  it("caps each session's list, keeping the most recently written", async () => {
    const { index } = makeIndex({ maxPerSession: 2 });
    await index.record("s1", ["/r/a.md"], 1);
    await index.record("s1", ["/r/b.md"], 2);
    await index.record("s1", ["/r/c.md"], 3);
    expect((await index.paths("s1")).sort()).toEqual(["/r/b.md", "/r/c.md"]);
  });

  it("persists across instances and forgets deleted sessions", async () => {
    // The list survives server restarts; deleting the session removes it.
    const { index, storeDir } = makeIndex();
    await index.record("s1", ["/r/a.md"], 5, "/r");
    const stored = JSON.parse(readFileSync(join(storeDir, "s1.json"), "utf-8"));
    expect(stored).toEqual({ version: 1, cwd: "/r", files: [{ path: "/r/a.md", firstAt: 5, lastAt: 5 }] });

    const reloaded = new WrittenFilesIndex({ storeDir, classify: async () => "show", isCandidate: () => true });
    expect(await reloaded.paths("s1")).toEqual(["/r/a.md"]);

    await reloaded.forget("s1");
    expect(existsSync(join(storeDir, "s1.json"))).toBe(false);
    expect(await reloaded.paths("s1")).toEqual([]);
    // Forgetting an unknown or invalid session is a no-op.
    await expect(reloaded.forget("never")).resolves.toBeUndefined();
    await expect(reloaded.forget("../x")).resolves.toBeUndefined();
  });

  it("starts empty from a corrupt index and drops malformed entries", async () => {
    const storeDir = tempDir("written-files-store-");
    writeFileSync(join(storeDir, "bad.json"), "{not json");
    writeFileSync(
      join(storeDir, "mixed.json"),
      JSON.stringify({ version: 1, cwd: 3, files: [{ path: "/ok.md", firstAt: 1, lastAt: 1 }, { path: "rel.md", firstAt: 1, lastAt: 1 }, null] }),
    );
    const index = new WrittenFilesIndex({ storeDir, classify: async () => "show", isCandidate: () => true });
    expect(await index.paths("bad")).toEqual([]);
    expect(await index.paths("mixed")).toEqual(["/ok.md"]);
  });

  it("logs and carries on when the index can't be saved", async () => {
    // A store path under a regular file can't be created.
    const dir = tempDir("written-files-unwritable-");
    const blocker = writeAt(join(dir, "blocker"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const index = new WrittenFilesIndex({ storeDir: join(blocker, "store"), classify: async () => "show", isCandidate: () => true });
    expect(await index.record("s1", ["/r/a.md"], 1)).toBe(true);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("Could not save written-files index for s1"), expect.anything());
    expect(await index.paths("s1")).toEqual(["/r/a.md"]);
  });

  it("uses the default candidate filter and classifier when none are given", async () => {
    // Temp paths are never candidates, so nothing is recorded.
    const index = new WrittenFilesIndex({ storeDir: tempDir("written-files-store-") });
    expect(await index.record("s1", [join(tmpdir(), "x.md")], 1)).toBe(false);
  });
});

// ─── listAllSessionFiles ────────────────────────────────────────────────────

describe("listAllSessionFiles", () => {
  it("lists the session folder first, then files written elsewhere", async () => {
    const { index } = makeIndex();
    writeAt(join(filesRoot, "s-all", "own.md"));
    const dir = tempDir("written-files-all-");
    const elsewhere = writeAt(join(dir, "elsewhere.csv"));
    await index.record("s-all", [elsewhere], Date.now() - 5_000);

    const files = await listAllSessionFiles("s-all", index);
    expect(files.map((f) => [f.path, f.origin])).toEqual([
      ["own.md", undefined],
      [elsewhere, "written"],
    ]);

    // With the written-files switch off only the folder is listed.
    vi.stubEnv("COMPANION_SESSION_FILES_WRITTEN", "0");
    expect((await listAllSessionFiles("s-all", index)).map((f) => f.path)).toEqual(["own.md"]);
  });
});

// ─── Bus wiring ─────────────────────────────────────────────────────────────

describe("attachWrittenFilesToBus", () => {
  /** Minimal typed bus over an EventEmitter. */
  function makeBus() {
    const emitter = new EventEmitter();
    return {
      emitter,
      on: (event: string, handler: (payload: any) => void) => {
        emitter.on(event, handler);
        return () => emitter.off(event, handler);
      },
    };
  }

  it("records resolved write paths and notifies only when the list changed", async () => {
    const { index } = makeIndex();
    const bus = makeBus();
    const onChanged = vi.fn();
    const off = attachWrittenFilesToBus(bus as never, {
      index,
      context: () => ({ cwd: "/home/demo/shop" }),
      onChanged,
      now: () => 42,
    });

    bus.emitter.emit("message:assistant", {
      sessionId: "s1",
      message: assistant({ name: "Write", input: { file_path: "playground/report.md" } }),
    });
    await vi.waitFor(() => expect(onChanged).toHaveBeenCalledWith("s1"));
    expect(await index.paths("s1")).toEqual(["/home/demo/shop/playground/report.md"]);

    // Messages without write tools don't touch the index.
    onChanged.mockClear();
    bus.emitter.emit("message:assistant", { sessionId: "s1", message: assistant({ name: "Read", input: { file_path: "/a" } }) });
    await new Promise((r) => setTimeout(r, 10));
    expect(onChanged).not.toHaveBeenCalled();

    off();
    bus.emitter.emit("message:assistant", {
      sessionId: "s1",
      message: assistant({ name: "Write", input: { file_path: "/x/after-off.md" } }),
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(await index.paths("s1")).toEqual(["/home/demo/shop/playground/report.md"]);
  });

  it("skips paths it can't map and does nothing when the feature is off", async () => {
    const { index } = makeIndex();
    const bus = makeBus();
    const onChanged = vi.fn();
    const context = vi.fn(() => ({ container: { containerCwd: "/workspace", hostCwd: "/home/demo/shop" } }));
    attachWrittenFilesToBus(bus as never, { index, context, onChanged });

    // Outside the container mount → unmappable → nothing recorded.
    bus.emitter.emit("message:assistant", { sessionId: "s1", message: assistant({ name: "Write", input: { file_path: "/root/x.md" } }) });
    vi.stubEnv("COMPANION_SESSION_FILES_WRITTEN", "0");
    bus.emitter.emit("message:assistant", { sessionId: "s1", message: assistant({ name: "Write", input: { file_path: "/workspace/a.md" } }) });
    await new Promise((r) => setTimeout(r, 10));
    expect(onChanged).not.toHaveBeenCalled();
    expect(await index.paths("s1")).toEqual([]);
    // The disabled switch short-circuits before the context lookup.
    expect(context).toHaveBeenCalledTimes(1);
  });

  it("logs a failed record instead of throwing", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const index = new WrittenFilesIndex({
      storeDir: tempDir("written-files-store-"),
      classify: async () => {
        throw new Error("boom");
      },
      isCandidate: () => true,
    });
    const bus = makeBus();
    attachWrittenFilesToBus(bus as never, { index, context: () => ({}), onChanged: vi.fn() });
    bus.emitter.emit("message:assistant", { sessionId: "s1", message: assistant({ name: "Write", input: { file_path: "/x/a.md" } }) });
    await vi.waitFor(() => expect(warn).toHaveBeenCalledWith(expect.stringContaining("Could not record written files for s1"), expect.any(Error)));
  });

  it("forgets a session's list when the session is deleted", async () => {
    const { index, storeDir } = makeIndex();
    await index.record("s1", ["/r/a.md"], 1);
    const bus = makeBus();
    attachWrittenFilesToBus(bus as never, { index, context: () => ({}), onChanged: vi.fn() });
    bus.emitter.emit("session:deleted", { sessionId: "s1" });
    await vi.waitFor(() => expect(existsSync(join(storeDir, "s1.json"))).toBe(false));
  });
});
