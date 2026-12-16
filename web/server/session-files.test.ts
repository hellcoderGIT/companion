import { vi, describe, it, expect, beforeEach, afterEach, afterAll } from "vitest";

// ─── Isolated files root ────────────────────────────────────────────────────
// SESSION_FILES_ROOT is read from COMPANION_SESSION_FILES_ROOT at module load,
// so the env var must point at a temp dir BEFORE session-files.ts is imported.
// vi.hoisted runs ahead of the (hoisted) imports below. This guarantees no
// test ever touches the real ~/.companion/session-files.
const filesRoot = await vi.hoisted(async () => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "session-files-test-")));
  process.env.COMPANION_SESSION_FILES_ROOT = root;
  return root;
});

import { EventEmitter } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { watch } from "node:fs";
import { EventBus } from "./event-bus.js";
import type { CompanionEventMap } from "./event-bus-types.js";
import {
  CONTAINER_SESSION_FILES_DIR,
  SESSION_FILES_ENV_VAR,
  SESSION_FILES_ROOT,
  SessionFilesWatcher,
  attachSessionFilesToBus,
  buildSessionFilesPrompt,
  deleteSessionFile,
  ensureSessionFilesDir,
  filesSignature,
  isSessionFilesEnabled,
  isValidSessionId,
  listSessionFiles,
  removeSessionFiles,
  resolveSessionFile,
  securityHeadersFor,
  sessionFilesDir,
  typeInfoForPath,
  type SessionFileEntry,
} from "./session-files.js";

// ─── Helpers ────────────────────────────────────────────────────────────────

/** Write a file inside a session folder (creating parent dirs). */
function put(sessionId: string, rel: string, content: string | Buffer = "x"): string {
  const abs = join(filesRoot, sessionId, rel);
  mkdirSync(join(abs, ".."), { recursive: true });
  writeFileSync(abs, content);
  return abs;
}

/** Set a file's mtime to an exact epoch-ms value. */
function setMtime(abs: string, ms: number): void {
  const d = new Date(ms);
  utimesSync(abs, d, d);
}

function entry(path: string, mtime: number, size = 1): SessionFileEntry {
  const name = path.split("/").pop()!;
  const dir = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
  return { path, name, dir, size, mtime, kind: "text", mime: "text/plain" };
}

/** A fake fs.watch: records calls and returns EventEmitter-based watchers. */
function createFakeWatch() {
  type FakeWatcher = EventEmitter & { close: ReturnType<typeof vi.fn>; dir: string; cb: () => void };
  const watchers: FakeWatcher[] = [];
  const mock = vi.fn((dir: string, _opts: unknown, cb: () => void) => {
    const w = Object.assign(new EventEmitter(), { close: vi.fn(), dir, cb }) as FakeWatcher;
    watchers.push(w);
    return w;
  });
  return { watchFn: mock as unknown as typeof watch, mock, watchers };
}

let outsideDir: string | null = null;

beforeEach(() => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  // Empty the shared root between tests (the root itself stays for the file).
  for (const name of readdirSync(filesRoot)) {
    rmSync(join(filesRoot, name), { recursive: true, force: true });
  }
  if (outsideDir) {
    rmSync(outsideDir, { recursive: true, force: true });
    outsideDir = null;
  }
});

afterAll(() => {
  rmSync(filesRoot, { recursive: true, force: true });
  delete process.env.COMPANION_SESSION_FILES_ROOT;
});

// ─── Config & ids ───────────────────────────────────────────────────────────

describe("SESSION_FILES_ROOT and constants", () => {
  it("honours COMPANION_SESSION_FILES_ROOT and exposes the container/env constants", () => {
    // The override is what keeps tests (and managed deployments) off ~/.companion.
    expect(SESSION_FILES_ROOT).toBe(filesRoot);
    expect(CONTAINER_SESSION_FILES_DIR).toBe("/companion-files");
    expect(SESSION_FILES_ENV_VAR).toBe("COMPANION_FILES_DIR");
  });
});

describe("isSessionFilesEnabled", () => {
  it("is on by default when the env var is unset or empty", () => {
    // The feature ships enabled; only an explicit off value disables it.
    vi.stubEnv("COMPANION_SESSION_FILES", "");
    expect(isSessionFilesEnabled()).toBe(true);
    vi.stubEnv("COMPANION_SESSION_FILES", "1");
    expect(isSessionFilesEnabled()).toBe(true);
  });

  it.each(["0", "false", "off", " OFF ", "False"])("is off for %j (trimmed, case-insensitive)", (value) => {
    // Accepts the common "falsy" spellings, ignoring surrounding whitespace and case.
    vi.stubEnv("COMPANION_SESSION_FILES", value);
    expect(isSessionFilesEnabled()).toBe(false);
  });
});

describe("isValidSessionId", () => {
  it("accepts UUIDs and simple [A-Za-z0-9_-] ids up to 128 chars", () => {
    expect(isValidSessionId("6f1e2d3c-1111-4abc-9def-0123456789ab")).toBe(true);
    expect(isValidSessionId("abc_DEF-1")).toBe(true);
    expect(isValidSessionId("a".repeat(128))).toBe(true);
  });

  it("rejects empty, overlong, and path-like ids", () => {
    // The id becomes a folder name, so anything that could traverse or
    // collide with hidden/relative paths must be refused.
    for (const bad of ["", "a".repeat(129), "../etc", "a/b", "a.b", ".", "..", "a b", "a\0b", "a\\b"]) {
      expect(isValidSessionId(bad)).toBe(false);
    }
  });
});

describe("sessionFilesDir", () => {
  it("returns <root>/<sessionId> without creating it", () => {
    const dir = sessionFilesDir("sess-dir");
    expect(dir).toBe(join(filesRoot, "sess-dir"));
    expect(existsSync(dir)).toBe(false);
  });

  it("throws for an invalid session id", () => {
    // A traversal-shaped id must never be turned into a path.
    expect(() => sessionFilesDir("../escape")).toThrow(/Invalid session id/);
  });
});

describe("ensureSessionFilesDir", () => {
  it("creates the folder and returns its path", () => {
    const dir = ensureSessionFilesDir("sess-ensure");
    expect(dir).toBe(join(filesRoot, "sess-ensure"));
    expect(existsSync(dir!)).toBe(true);
    // Idempotent: a second call succeeds on the existing folder.
    expect(ensureSessionFilesDir("sess-ensure")).toBe(dir);
  });

  it("returns null and creates nothing when the feature is disabled", () => {
    vi.stubEnv("COMPANION_SESSION_FILES", "0");
    expect(ensureSessionFilesDir("sess-disabled")).toBeNull();
    expect(existsSync(join(filesRoot, "sess-disabled"))).toBe(false);
  });

  it("never throws: an invalid id yields null with a warning", () => {
    // Runs on the spawn path, so failures must degrade to "no files folder".
    expect(ensureSessionFilesDir("../bad")).toBeNull();
    expect(console.warn).toHaveBeenCalled();
  });

  it("never throws: a regular file squatting on the folder path yields null", () => {
    // mkdirSync(recursive) fails with EEXIST when the path is a file.
    writeFileSync(join(filesRoot, "sess-squat"), "not a dir");
    expect(ensureSessionFilesDir("sess-squat")).toBeNull();
  });
});

// ─── Types & security headers ───────────────────────────────────────────────

describe("typeInfoForPath", () => {
  it.each([
    ["chart.png", "image/png", "image"],
    ["photo.JPEG", "image/jpeg", "image"],
    ["icon.svg", "image/svg+xml", "image"],
    ["REPORT.PDF", "application/pdf", "pdf"],
    ["page.html", "text/html", "html"],
    ["page.htm", "text/html", "html"],
    ["README.md", "text/markdown", "markdown"],
    ["notes.txt", "text/plain", "text"],
    ["data.csv", "text/csv", "csv"],
    ["data.tsv", "text/tab-separated-values", "csv"],
    ["data.json", "application/json", "json"],
    ["events.jsonl", "application/x-ndjson", "code"],
    ["map.geojson", "application/geo+json", "json"],
    ["query.sql", "text/plain", "code"],
    ["script.py", "text/plain", "code"],
    ["sub/dir/Dockerfile", "text/plain", "code"],
    ["Makefile", "text/plain", "code"],
    ["song.mp3", "audio/mpeg", "audio"],
    ["clip.mp4", "video/mp4", "video"],
    ["sheet.xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "spreadsheet"],
    ["letter.docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document", "document"],
    ["deck.pptx", "application/vnd.openxmlformats-officedocument.presentationml.presentation", "presentation"],
    ["bundle.tar.gz", "application/gzip", "archive"],
    ["bundle.7z", "application/x-7z-compressed", "archive"],
  ])("maps %s → %s (%s)", (path, mime, kind) => {
    // Extension lookup is case-insensitive and uses the LAST extension.
    expect(typeInfoForPath(path)).toEqual({ mime, kind });
  });

  it("falls back to octet-stream/binary for unknown, missing, or dotfile-only extensions", () => {
    // ".env" has its dot at index 0, so it has no extension (not the "env" type).
    for (const path of ["blob.xyz", "noext", ".env", "dir.d/file"]) {
      expect(typeInfoForPath(path)).toEqual({ mime: "application/octet-stream", kind: "binary" });
    }
  });
});

describe("securityHeadersFor", () => {
  it("always sets nosniff", () => {
    for (const p of ["a.html", "a.svg", "a.pdf", "a.png", "a.txt", "a.bin"]) {
      expect(securityHeadersFor(p)["X-Content-Type-Options"]).toBe("nosniff");
    }
  });

  it("sandboxes HTML with scripts allowed but WITHOUT allow-same-origin", () => {
    // Interactive reports may run JS, but in an opaque origin so they can't
    // read the auth token or call the Companion API.
    const csp = securityHeadersFor("report.html")["Content-Security-Policy"];
    expect(csp).toMatch(/^sandbox /);
    expect(csp).toContain("allow-scripts");
    expect(csp).toContain("allow-downloads");
    expect(csp).not.toContain("allow-same-origin");
  });

  it("gives SVG a strict default-src 'none' policy", () => {
    // SVG can embed script; it gets the tightest policy (inline styles + data: images only).
    expect(securityHeadersFor("logo.svg")["Content-Security-Policy"]).toBe(
      "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:",
    );
  });

  it("omits CSP for PDFs (Chrome's viewer refuses to load sandboxed)", () => {
    expect(securityHeadersFor("doc.pdf")["Content-Security-Policy"]).toBeUndefined();
  });

  it("uses a plain sandbox for every other type", () => {
    for (const p of ["a.png", "a.txt", "a.json", "a.zip", "a.unknown"]) {
      expect(securityHeadersFor(p)["Content-Security-Policy"]).toBe("sandbox");
    }
  });
});

// ─── Listing ────────────────────────────────────────────────────────────────

describe("listSessionFiles", () => {
  it("returns [] for an invalid id or a missing folder", async () => {
    expect(await listSessionFiles("../x")).toEqual([]);
    expect(await listSessionFiles("never-created")).toEqual([]);
  });

  it("lists nested files with metadata, newest first", async () => {
    // Each entry carries a "/"-separated path, its parent dir and type info.
    const a = put("s-list", "old.csv", "a,b\n");
    const b = put("s-list", "charts/q1/new.png", Buffer.from([1, 2, 3]));
    const c = put("s-list", "charts/mid.md", "# hi");
    setMtime(a, 1_000_000);
    setMtime(b, 3_000_000);
    setMtime(c, 2_000_000);

    const files = await listSessionFiles("s-list");
    expect(files.map((f) => f.path)).toEqual(["charts/q1/new.png", "charts/mid.md", "old.csv"]);
    expect(files[0]).toEqual({
      path: "charts/q1/new.png",
      name: "new.png",
      dir: "charts/q1",
      size: 3,
      mtime: 3_000_000,
      kind: "image",
      mime: "image/png",
    });
    expect(files[2]).toMatchObject({ dir: "", name: "old.csv", kind: "csv", size: 4 });
  });

  it("breaks mtime ties by path", async () => {
    // Deterministic order for files written in the same millisecond.
    setMtime(put("s-tie", "b.txt"), 5_000_000);
    setMtime(put("s-tie", "a.txt"), 5_000_000);
    const files = await listSessionFiles("s-tie");
    expect(files.map((f) => f.path)).toEqual(["a.txt", "b.txt"]);
  });

  it("skips dotfiles and hidden folders", async () => {
    put("s-hidden", "visible.txt");
    put("s-hidden", ".secret");
    put("s-hidden", ".git/config");
    put("s-hidden", "sub/.cache/blob.txt");
    const files = await listSessionFiles("s-hidden");
    expect(files.map((f) => f.path)).toEqual(["visible.txt"]);
  });

  it("skips symlinks to files and to folders outside the session", async () => {
    // A model could symlink ~/.ssh into the folder; it must never be listed.
    outsideDir = realpathSync(mkdtempSync(join(tmpdir(), "session-files-outside-")));
    writeFileSync(join(outsideDir, "secret.txt"), "top secret");
    put("s-link", "real.txt");
    symlinkSync(join(outsideDir, "secret.txt"), join(filesRoot, "s-link", "link.txt"));
    symlinkSync(outsideDir, join(filesRoot, "s-link", "linkdir"));
    const files = await listSessionFiles("s-link");
    expect(files.map((f) => f.path)).toEqual(["real.txt"]);
  });

  it.skipIf(process.platform === "win32")("skips non-regular files such as FIFOs", async () => {
    put("s-fifo", "regular.txt");
    execFileSync("mkfifo", [join(filesRoot, "s-fifo", "pipe")]);
    const files = await listSessionFiles("s-fifo");
    expect(files.map((f) => f.path)).toEqual(["regular.txt"]);
  });

  it("stops descending below the depth cap (6 levels)", async () => {
    // Folders at depth 1..5 are walked; a 6th-level folder is not.
    put("s-deep", "1/2/3/4/5/at-depth-5.txt");
    put("s-deep", "1/2/3/4/5/6/too-deep.txt");
    const files = await listSessionFiles("s-deep");
    expect(files.map((f) => f.path)).toEqual(["1/2/3/4/5/at-depth-5.txt"]);
  });

  it("caps the listing at 1000 entries", async () => {
    // A runaway model writing thousands of files can't make listing unbounded.
    const dir = join(filesRoot, "s-many");
    mkdirSync(join(dir, "sub"), { recursive: true });
    for (let i = 0; i < 1003; i++) writeFileSync(join(dir, `f${i}.txt`), "");
    writeFileSync(join(dir, "sub", "never.txt"), "");
    const files = await listSessionFiles("s-many");
    expect(files).toHaveLength(1000);
    // The cap also stops the walk before queued subfolders are visited.
    expect(files.some((f) => f.path === "sub/never.txt")).toBe(false);
  });
});

describe("filesSignature", () => {
  it("is stable for equal listings and changes with path, mtime or size", () => {
    const base = [entry("a.txt", 1, 10), entry("b/c.txt", 2, 20)];
    expect(filesSignature(base)).toBe(filesSignature([...base.map((e) => ({ ...e }))]));
    expect(filesSignature([])).toBe("");
    expect(filesSignature([entry("a.txt", 9, 10), base[1]])).not.toBe(filesSignature(base));
    expect(filesSignature([entry("a.txt", 1, 11), base[1]])).not.toBe(filesSignature(base));
    expect(filesSignature([entry("z.txt", 1, 10), base[1]])).not.toBe(filesSignature(base));
  });
});

// ─── Path resolution ────────────────────────────────────────────────────────

describe("resolveSessionFile", () => {
  it("resolves an existing nested file to its absolute path, size and mtime", async () => {
    const abs = put("s-res", "out/report.txt", "hello");
    setMtime(abs, 7_000_000);
    expect(await resolveSessionFile("s-res", "out/report.txt")).toEqual({ abs, size: 5, mtime: 7_000_000 });
  });

  it("rejects an invalid session id", async () => {
    expect(await resolveSessionFile("../x", "a.txt")).toBeNull();
  });

  it.each([
    ["empty path", ""],
    ["NUL byte", "a\0.txt"],
    ["backslash", "sub\\a.txt"],
    ["absolute path", "/etc/passwd"],
    ["parent traversal", "../other/a.txt"],
    ["embedded traversal", "sub/../a.txt"],
    ["dot segment", "./a.txt"],
    ["empty segment", "sub//a.txt"],
    ["trailing slash", "sub/"],
    ["hidden file", ".env"],
    ["hidden folder", ".git/config"],
  ])("rejects %s", async (_label, rel) => {
    // Every suspicious shape is refused before touching the filesystem —
    // even when a matching file actually exists.
    put("s-rej", "a.txt");
    put("s-rej", "sub/a.txt");
    put("s-rej", ".env");
    put("s-rej", ".git/config");
    expect(await resolveSessionFile("s-rej", rel)).toBeNull();
  });

  it("rejects missing files and directories", async () => {
    put("s-dir", "folder/inner.txt");
    expect(await resolveSessionFile("s-dir", "nope.txt")).toBeNull();
    expect(await resolveSessionFile("s-dir", "folder")).toBeNull();
  });

  it("rejects a symlinked file even when it points inside the folder", async () => {
    put("s-sym", "target.txt");
    symlinkSync(join(filesRoot, "s-sym", "target.txt"), join(filesRoot, "s-sym", "alias.txt"));
    expect(await resolveSessionFile("s-sym", "alias.txt")).toBeNull();
  });

  it("rejects a file reached through a symlinked parent folder that escapes the root", async () => {
    // lstat() on the leaf sees a regular file; only the realpath check catches
    // that the parent folder is a symlink to somewhere else.
    outsideDir = realpathSync(mkdtempSync(join(tmpdir(), "session-files-outside-")));
    writeFileSync(join(outsideDir, "secret.txt"), "top secret");
    mkdirSync(join(filesRoot, "s-esc"), { recursive: true });
    symlinkSync(outsideDir, join(filesRoot, "s-esc", "linked"));
    expect(await resolveSessionFile("s-esc", "linked/secret.txt")).toBeNull();
  });
});

describe("deleteSessionFile", () => {
  it("deletes a top-level file but keeps the session folder", async () => {
    const abs = put("s-del", "a.txt");
    expect(await deleteSessionFile("s-del", "a.txt")).toBe(true);
    expect(existsSync(abs)).toBe(false);
    expect(existsSync(join(filesRoot, "s-del"))).toBe(true);
  });

  it("prunes parent folders left empty, but never the session root", async () => {
    put("s-prune", "a/b/c.txt");
    expect(await deleteSessionFile("s-prune", "a/b/c.txt")).toBe(true);
    expect(existsSync(join(filesRoot, "s-prune", "a"))).toBe(false);
    expect(existsSync(join(filesRoot, "s-prune"))).toBe(true);
  });

  it("stops pruning at the first non-empty folder", async () => {
    // a/b becomes empty and goes; a still holds keep.txt and stays.
    put("s-prune2", "a/b/c.txt");
    put("s-prune2", "a/keep.txt");
    expect(await deleteSessionFile("s-prune2", "a/b/c.txt")).toBe(true);
    expect(existsSync(join(filesRoot, "s-prune2", "a", "b"))).toBe(false);
    expect(existsSync(join(filesRoot, "s-prune2", "a", "keep.txt"))).toBe(true);
  });

  it("returns false for paths that don't resolve (missing, traversal, hidden)", async () => {
    put("s-del2", ".hidden");
    expect(await deleteSessionFile("s-del2", "missing.txt")).toBe(false);
    expect(await deleteSessionFile("s-del2", "../s-del2/x")).toBe(false);
    expect(await deleteSessionFile("s-del2", ".hidden")).toBe(false);
    expect(existsSync(join(filesRoot, "s-del2", ".hidden"))).toBe(true);
  });
});

describe("removeSessionFiles", () => {
  it("removes the whole session folder recursively", async () => {
    put("s-rm", "a/b/c.txt");
    put("s-keep", "other.txt");
    await removeSessionFiles("s-rm");
    expect(existsSync(join(filesRoot, "s-rm"))).toBe(false);
    // Other sessions' folders are untouched.
    expect(existsSync(join(filesRoot, "s-keep", "other.txt"))).toBe(true);
  });

  it("is a no-op for invalid ids and missing folders (never throws)", async () => {
    await expect(removeSessionFiles("../../etc")).resolves.toBeUndefined();
    await expect(removeSessionFiles("not-there")).resolves.toBeUndefined();
  });
});

describe("buildSessionFilesPrompt", () => {
  it("names the folder and the env var and explains what belongs there", () => {
    const prompt = buildSessionFilesPrompt("/companion-files");
    expect(prompt).toMatch(/^# Sharing files with the user/);
    expect(prompt).toContain("This session has a files folder that the user can see: /companion-files");
    expect(prompt).toContain("$COMPANION_FILES_DIR");
    expect(prompt).toContain("Don't put project source changes there");
  });
});

// ─── Watcher ────────────────────────────────────────────────────────────────

describe("SessionFilesWatcher", () => {
  it("watch() creates the folder and starts one recursive fs watcher (idempotent)", () => {
    const fake = createFakeWatch();
    const w = new SessionFilesWatcher({ broadcast: vi.fn(), list: vi.fn(async () => []), watchFn: fake.watchFn });
    w.watch("s-w1");
    w.watch("s-w1"); // second call is a no-op
    expect(fake.mock).toHaveBeenCalledTimes(1);
    expect(fake.mock.mock.calls[0][0]).toBe(join(filesRoot, "s-w1"));
    expect(fake.mock.mock.calls[0][1]).toEqual({ recursive: true });
    expect(existsSync(join(filesRoot, "s-w1"))).toBe(true);
    expect(w.watchCount).toBe(1);
    w.dispose();
  });

  it("watch() is a no-op for invalid ids, when disabled, or when the folder can't be created", () => {
    const fake = createFakeWatch();
    const w = new SessionFilesWatcher({ broadcast: vi.fn(), list: vi.fn(async () => []), watchFn: fake.watchFn });
    w.watch("../bad");
    writeFileSync(join(filesRoot, "s-squat"), "file, not folder");
    w.watch("s-squat"); // ensureSessionFilesDir → null
    vi.stubEnv("COMPANION_SESSION_FILES", "0");
    w.watch("s-off");
    expect(fake.mock).not.toHaveBeenCalled();
    expect(w.watchCount).toBe(0);
    expect(existsSync(join(filesRoot, "s-off"))).toBe(false);
  });

  it("survives fs.watch throwing (e.g. ENOSPC) without registering a watcher", () => {
    // Turn-based rescans still work, so a watch failure only logs.
    const watchFn = vi.fn(() => {
      throw new Error("ENOSPC");
    }) as unknown as typeof watch;
    const w = new SessionFilesWatcher({ broadcast: vi.fn(), list: vi.fn(async () => []), watchFn });
    expect(() => w.watch("s-enospc")).not.toThrow();
    expect(w.watchCount).toBe(0);
    expect(console.warn).toHaveBeenCalled();
  });

  it("fs events trigger a debounced refresh that broadcasts the listing", async () => {
    vi.useFakeTimers();
    const fake = createFakeWatch();
    const files = [entry("a.txt", 1)];
    const list = vi.fn(async () => files);
    const broadcast = vi.fn();
    const w = new SessionFilesWatcher({ broadcast, list, watchFn: fake.watchFn, debounceMs: 50 });
    w.watch("s-ev");

    // A burst of fs events collapses into a single rescan.
    fake.watchers[0].cb();
    fake.watchers[0].cb();
    await vi.advanceTimersByTimeAsync(49);
    expect(list).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(list).toHaveBeenCalledTimes(1);
    expect(list).toHaveBeenCalledWith("s-ev");
    expect(broadcast).toHaveBeenCalledWith("s-ev", files);
    w.dispose();
  });

  it("a watcher 'error' event unwatches the session", () => {
    const fake = createFakeWatch();
    const w = new SessionFilesWatcher({ broadcast: vi.fn(), list: vi.fn(async () => []), watchFn: fake.watchFn });
    w.watch("s-err");
    fake.watchers[0].emit("error", new Error("EPERM"));
    expect(fake.watchers[0].close).toHaveBeenCalled();
    expect(w.watchCount).toBe(0);
  });

  it("unwatch() closes the watcher, cancels a pending refresh, and tolerates close() throwing", async () => {
    vi.useFakeTimers();
    const fake = createFakeWatch();
    const list = vi.fn(async () => []);
    const w = new SessionFilesWatcher({ broadcast: vi.fn(), list, watchFn: fake.watchFn, debounceMs: 10 });
    w.watch("s-unw");
    fake.watchers[0].close.mockImplementation(() => {
      throw new Error("already closed");
    });
    w.scheduleRefresh("s-unw");
    expect(() => w.unwatch("s-unw")).not.toThrow();
    expect(w.watchCount).toBe(0);
    await vi.advanceTimersByTimeAsync(100);
    expect(list).not.toHaveBeenCalled();
    // Unwatching an unknown session is harmless.
    expect(() => w.unwatch("never-watched")).not.toThrow();
  });

  it("scheduleRefresh() ignores invalid ids and the disabled feature", async () => {
    vi.useFakeTimers();
    const list = vi.fn(async () => []);
    const w = new SessionFilesWatcher({ broadcast: vi.fn(), list, debounceMs: 10 });
    w.scheduleRefresh("../bad");
    vi.stubEnv("COMPANION_SESSION_FILES", "off");
    w.scheduleRefresh("s-off");
    await vi.advanceTimersByTimeAsync(100);
    expect(list).not.toHaveBeenCalled();
  });

  it("scheduleRefresh() defaults to a 300 ms debounce", async () => {
    vi.useFakeTimers();
    const list = vi.fn(async () => []);
    const w = new SessionFilesWatcher({ broadcast: vi.fn(), list });
    w.scheduleRefresh("s-default");
    await vi.advanceTimersByTimeAsync(299);
    expect(list).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(list).toHaveBeenCalledTimes(1);
  });

  it("refresh() broadcasts only when the listing signature changes, unless forced", async () => {
    let files = [entry("a.txt", 1)];
    const list = vi.fn(async () => files);
    const broadcast = vi.fn();
    const w = new SessionFilesWatcher({ broadcast, list });

    // First refresh always broadcasts (no previous signature).
    expect(await w.refresh("s-sig")).toBe(files);
    expect(broadcast).toHaveBeenCalledTimes(1);

    // Same listing → no broadcast.
    await w.refresh("s-sig");
    expect(broadcast).toHaveBeenCalledTimes(1);

    // force → broadcast even though nothing changed.
    await w.refresh("s-sig", { force: true });
    expect(broadcast).toHaveBeenCalledTimes(2);

    // Changed mtime → broadcast the new listing.
    files = [entry("a.txt", 2)];
    await w.refresh("s-sig");
    expect(broadcast).toHaveBeenCalledTimes(3);
    expect(broadcast).toHaveBeenLastCalledWith("s-sig", files);
  });

  it("forget() drops the remembered signature so the next refresh broadcasts again", async () => {
    const broadcast = vi.fn();
    const w = new SessionFilesWatcher({ broadcast, list: vi.fn(async () => [entry("a.txt", 1)]) });
    await w.refresh("s-forget");
    await w.refresh("s-forget");
    expect(broadcast).toHaveBeenCalledTimes(1);
    w.forget("s-forget");
    await w.refresh("s-forget");
    expect(broadcast).toHaveBeenCalledTimes(2);
  });

  it("dispose() closes every watcher and clears every pending timer", async () => {
    vi.useFakeTimers();
    const fake = createFakeWatch();
    const list = vi.fn(async () => []);
    const w = new SessionFilesWatcher({ broadcast: vi.fn(), list, watchFn: fake.watchFn, debounceMs: 10 });
    w.watch("s-d1");
    w.watch("s-d2");
    // A timer for a session that isn't watched survives unwatch() but not dispose().
    w.scheduleRefresh("s-unwatched");
    w.dispose();
    expect(fake.watchers.every((x) => x.close.mock.calls.length === 1)).toBe(true);
    expect(w.watchCount).toBe(0);
    await vi.advanceTimersByTimeAsync(100);
    expect(list).not.toHaveBeenCalled();
  });

  it("defaults to the real lister and fs.watch", async () => {
    // Integration check of the default deps against the temp root.
    put("s-real", "real.txt", "abc");
    const broadcast = vi.fn();
    const w = new SessionFilesWatcher({ broadcast });
    w.watch("s-real");
    expect(w.watchCount).toBe(1);
    const files = await w.refresh("s-real");
    expect(files.map((f) => f.path)).toEqual(["real.txt"]);
    expect(broadcast).toHaveBeenCalledWith("s-real", files);
    w.dispose();
    expect(w.watchCount).toBe(0);
  });
});

// ─── Bus wiring ─────────────────────────────────────────────────────────────

describe("attachSessionFilesToBus", () => {
  function setup() {
    const bus = new EventBus<CompanionEventMap>();
    const watcher = new SessionFilesWatcher({ broadcast: vi.fn(), list: vi.fn(async () => []) });
    const watchSpy = vi.spyOn(watcher, "watch").mockImplementation(() => {});
    const unwatchSpy = vi.spyOn(watcher, "unwatch");
    const scheduleSpy = vi.spyOn(watcher, "scheduleRefresh").mockImplementation(() => {});
    const forgetSpy = vi.spyOn(watcher, "forget");
    const removeFiles = vi.fn(async () => {});
    const off = attachSessionFilesToBus(bus, watcher, { removeFiles });
    return { bus, watcher, watchSpy, unwatchSpy, scheduleSpy, forgetSpy, removeFiles, off };
  }

  it("starts watching when a Claude or Codex adapter is created", () => {
    const { bus, watchSpy } = setup();
    bus.emit("backend:claude-adapter-created", { sessionId: "s-claude", adapter: {} as never });
    bus.emit("backend:codex-adapter-created", { sessionId: "s-codex", adapter: {} as never });
    expect(watchSpy.mock.calls).toEqual([["s-claude"], ["s-codex"]]);
  });

  it("schedules a rescan on assistant messages and turn results", () => {
    // Catches files in folders created after fs.watch started (Linux gap).
    const { bus, scheduleSpy } = setup();
    bus.emit("message:assistant", { sessionId: "s-msg", message: {} as never });
    bus.emit("message:result", { sessionId: "s-msg", message: {} as never });
    expect(scheduleSpy.mock.calls).toEqual([["s-msg"], ["s-msg"]]);
  });

  it("on exit: stops watching and does a final rescan", () => {
    const { bus, unwatchSpy, scheduleSpy } = setup();
    bus.emit("session:exited", { sessionId: "s-exit", exitCode: 0 });
    expect(unwatchSpy).toHaveBeenCalledWith("s-exit");
    expect(scheduleSpy).toHaveBeenCalledWith("s-exit");
  });

  it("on delete: forgets the session and removes its files", () => {
    const { bus, forgetSpy, removeFiles } = setup();
    bus.emit("session:deleted", { sessionId: "s-gone" });
    expect(forgetSpy).toHaveBeenCalledWith("s-gone");
    expect(removeFiles).toHaveBeenCalledWith("s-gone");
  });

  it("the returned function unsubscribes every handler", () => {
    const { bus, off, watchSpy, scheduleSpy, removeFiles } = setup();
    off();
    bus.emit("backend:claude-adapter-created", { sessionId: "s", adapter: {} as never });
    bus.emit("message:result", { sessionId: "s", message: {} as never });
    bus.emit("session:deleted", { sessionId: "s" });
    expect(watchSpy).not.toHaveBeenCalled();
    expect(scheduleSpy).not.toHaveBeenCalled();
    expect(removeFiles).not.toHaveBeenCalled();
  });

  it("defaults removeFiles to removeSessionFiles (deletes the real folder)", async () => {
    put("s-default-rm", "a.txt");
    const bus = new EventBus<CompanionEventMap>();
    const watcher = new SessionFilesWatcher({ broadcast: vi.fn(), list: vi.fn(async () => []) });
    attachSessionFilesToBus(bus, watcher);
    bus.emit("session:deleted", { sessionId: "s-default-rm" });
    await vi.waitFor(() => expect(existsSync(join(filesRoot, "s-default-rm"))).toBe(false));
  });
});
