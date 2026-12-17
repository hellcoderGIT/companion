import { execFile } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { lstat, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, posix, relative, resolve, sep, win32 } from "node:path";
import {
  isSessionFilesEnabled,
  isValidSessionId,
  listSessionFiles,
  SESSION_FILES_ROOT,
  typeInfoForPath,
  type SessionFileEntry,
} from "./session-files.js";

// ─── Files a session wrote outside its files folder ─────────────────────────
// The Files panel lists the session's own folder (session-files.ts). Agents
// also write deliverables elsewhere, e.g. a playground folder their
// instructions point at. This module tracks the paths a session's file tools
// wrote and adds them to the panel as a second group, "Written elsewhere".
//
// Source of truth: the tool calls themselves. Claude's Write / Edit /
// MultiEdit / NotebookEdit carry the target path, and the Codex adapter maps
// its `fileChange` items onto the same Write / Edit tool_use shape (plus a
// `changes` list for multi-file patches). Files produced by shell commands
// (`python x.py > out.csv`) are NOT tracked: nothing in the protocol says
// which files a command wrote, and watching shared working directories would
// misattribute writes between sessions.
//
// What counts: "if the Diffs tab can show it, the Files panel doesn't".
//   - a path outside any git repo → shown
//   - inside a repo but gitignored (e.g. a playground or out/ folder) → shown
//   - inside a repo and not ignored (tracked or new source) → hidden; code
//     edits stay in Diffs, so 100 edited source files add nothing here
// Scratch and config locations are always skipped: temp dirs, dotfile paths
// (~/.claude memory, .config, .git), node_modules, __pycache__, and every
// session's own files folder (already listed in the first group).

/** Tool names whose input names a file the tool writes. */
const WRITE_TOOLS = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);

/** Path segments that mark generated or dependency trees, never deliverables. */
const SKIPPED_SEGMENTS = new Set(["node_modules", "__pycache__"]);

/** Clock slack between "tool call seen" and the file's mtime after the write. */
const MTIME_SLACK_MS = 2_000;

/** Cap per session so a runaway agent can't make listing expensive. */
const MAX_TRACKED_PER_SESSION = 200;

/** Feature switch: on with session files; COMPANION_SESSION_FILES_WRITTEN=0 turns just this off. */
export function isWrittenFilesEnabled(): boolean {
  if (!isSessionFilesEnabled()) return false;
  const raw = (process.env.COMPANION_SESSION_FILES_WRITTEN ?? "").trim().toLowerCase();
  return raw !== "0" && raw !== "false" && raw !== "off";
}

// ─── Extracting paths from tool calls ───────────────────────────────────────

/**
 * Raw target paths of the file-writing tool calls in an assistant message.
 * Returned as written by the model (may be relative for Codex); deletions in a
 * Codex patch are dropped.
 */
export function extractWrittenPaths(message: unknown): string[] {
  const msg = message as { type?: string; message?: { content?: unknown } } | null;
  if (!msg || msg.type !== "assistant") return [];
  const content = msg.message?.content;
  if (!Array.isArray(content)) return [];
  const out: string[] = [];
  for (const block of content) {
    const b = block as { type?: string; name?: string; input?: Record<string, unknown> } | null;
    if (!b || b.type !== "tool_use" || !b.name || !WRITE_TOOLS.has(b.name)) continue;
    const input = b.input ?? {};
    const changes = input.changes;
    if (Array.isArray(changes) && changes.length > 0) {
      // Codex patch: one entry per file, with its kind (add/update/delete).
      for (const change of changes) {
        const c = change as { path?: unknown; kind?: unknown } | null;
        if (!c || typeof c.path !== "string" || !c.path) continue;
        if (String(c.kind ?? "").toLowerCase() === "delete") continue;
        out.push(c.path);
      }
      continue;
    }
    for (const key of ["file_path", "notebook_path"]) {
      const value = input[key];
      if (typeof value === "string" && value) out.push(value);
    }
  }
  return [...new Set(out)];
}

/** Where a session runs, for resolving the paths its tools report. */
export interface WrittenPathContext {
  /** Host working directory of the session. */
  cwd?: string;
  /** Docker sessions: the container's working dir and the host dir mounted there. */
  container?: { containerCwd: string; hostCwd: string };
}

/**
 * Turn a tool-reported path into an absolute host path, or null when it can't
 * be mapped (relative without a cwd, or a container path outside the mounted
 * workspace, which doesn't exist on the host).
 */
export function resolveWrittenPath(raw: string, ctx: WrittenPathContext): string | null {
  if (!raw || raw.includes("\0")) return null;
  if (ctx.container) {
    const { containerCwd, hostCwd } = ctx.container;
    const inContainer = posix.isAbsolute(raw) ? posix.normalize(raw) : posix.join(containerCwd, raw);
    const base = containerCwd.replace(/\/+$/, "") || "/";
    if (inContainer === base) return resolve(hostCwd);
    if (base !== "/" && !inContainer.startsWith(`${base}/`)) return null;
    const rel = base === "/" ? inContainer.slice(1) : inContainer.slice(base.length + 1);
    return resolve(hostCwd, ...rel.split("/"));
  }
  if (isAbsolute(raw)) return resolve(raw);
  return ctx.cwd ? resolve(ctx.cwd, raw) : null;
}

const TEMP_ROOTS = [...new Set(["/tmp", "/var/tmp", "/dev/shm", tmpdir()].map((p) => resolve(p)))];

function isUnder(path: string, root: string): boolean {
  return path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);
}

/**
 * Cheap, filesystem-free filter for paths that are never deliverables:
 * temp dirs, any dot-segment (config, memory, .git), dependency trees and the
 * session-files root (each session's own folder is listed separately).
 */
export function isCandidatePath(abs: string): boolean {
  if (!isAbsolute(abs)) return false;
  if (TEMP_ROOTS.some((root) => isUnder(abs, root))) return false;
  if (isUnder(abs, resolve(SESSION_FILES_ROOT))) return false;
  const segments = abs.split(sep).filter(Boolean);
  if (segments.length === 0) return false;
  return !segments.some((s) => s.startsWith(".") || SKIPPED_SEGMENTS.has(s));
}

// ─── Classification: would the Diffs tab show it? ───────────────────────────

const repoRootCache = new Map<string, string | null>();
const decisionCache = new Map<string, "show" | "hide">();
const CACHE_LIMIT = 10_000;

function remember<K, V>(cache: Map<K, V>, key: K, value: V): V {
  if (cache.size >= CACHE_LIMIT) cache.clear();
  cache.set(key, value);
  return value;
}

/** Test hook: forget cached repo roots and decisions. */
export function _resetWrittenFilesCaches(): void {
  repoRootCache.clear();
  decisionCache.clear();
}

/**
 * Nearest enclosing git work tree of `dir` (a folder with a `.git` dir or
 * file), or null. Starts from the nearest folder that exists, since a Write
 * can create its parent folders.
 */
export function findRepoRoot(dir: string): string | null {
  let current = resolve(dir);
  const visited: string[] = [];
  while (true) {
    const cached = repoRootCache.get(current);
    if (cached !== undefined) {
      for (const v of visited) remember(repoRootCache, v, cached);
      return cached;
    }
    let isDir = false;
    try {
      isDir = statSync(current).isDirectory();
    } catch {
      // Not created yet: classify by the nearest existing ancestor.
    }
    if (isDir) {
      visited.push(current);
      if (existsSync(join(current, ".git"))) {
        for (const v of visited) remember(repoRootCache, v, current);
        return current;
      }
    }
    const parent = dirname(current);
    if (parent === current) {
      for (const v of visited) remember(repoRootCache, v, null);
      return null;
    }
    current = parent;
  }
}

/** `git check-ignore`: true = ignored, false = not ignored, null = git failed. */
export function isGitIgnored(repoRoot: string, abs: string): Promise<boolean | null> {
  return new Promise((resolvePromise) => {
    execFile(
      "git",
      ["-C", repoRoot, "check-ignore", "-q", "--", abs],
      { timeout: 3_000, windowsHide: true },
      (error) => {
        if (!error) return resolvePromise(true);
        const code = (error as { code?: unknown }).code;
        resolvePromise(code === 1 ? false : null);
      },
    );
  });
}

/**
 * "show" when the Diffs tab can't show the file (outside any repo, or
 * gitignored), "hide" when it can. A git failure inside a repo hides the file:
 * flooding the panel with source files is worse than missing one deliverable.
 */
export async function classifyWrittenPath(abs: string): Promise<"show" | "hide"> {
  const cached = decisionCache.get(abs);
  if (cached) return cached;
  const repoRoot = findRepoRoot(dirname(abs));
  if (!repoRoot) return remember(decisionCache, abs, "show");
  const ignored = await isGitIgnored(repoRoot, abs);
  return remember(decisionCache, abs, ignored === true ? "show" : "hide");
}

// ─── Per-session index ──────────────────────────────────────────────────────

/**
 * Absolute host path ↔ the path the browser sees. The browser tells written
 * files from folder files by the leading "/", so on Windows "C:\out\a.csv"
 * travels as "/C:/out/a.csv". POSIX paths are unchanged.
 */
export function toWirePath(abs: string, platform: NodeJS.Platform = process.platform): string {
  if (platform !== "win32") return abs;
  return `/${abs.replace(/\\/g, "/").replace(/^\/+/, "")}`;
}

/** Inverse of toWirePath; null for anything that isn't an absolute path. */
export function fromWirePath(wire: string, platform: NodeJS.Platform = process.platform): string | null {
  if (!wire || wire.includes("\0") || !wire.startsWith("/")) return null;
  if (platform !== "win32") return posix.normalize(wire);
  const native = wire.slice(1);
  return /^[A-Za-z]:\//.test(native) ? win32.resolve(native) : null;
}

interface TrackedFile {
  /** Absolute host path. */
  path: string;
  /** When a write to it was first seen (epoch ms). */
  firstAt: number;
  /** When the latest write to it was seen. */
  lastAt: number;
}

interface IndexFile {
  version: 1;
  /** Session cwd when last recorded, for showing locations relative to it. */
  cwd?: string;
  files: TrackedFile[];
}

/** "playground/reports" (inside cwd), "." (cwd itself) or "~/docs" / "/srv/out". */
export function displayLocation(abs: string, cwd: string | undefined, home: string = homedir()): string {
  const dir = dirname(abs);
  if (cwd && isUnder(dir, resolve(cwd))) {
    const rel = relative(resolve(cwd), dir);
    return rel ? rel.split(sep).join("/") : ".";
  }
  if (home && isUnder(dir, resolve(home))) {
    const rel = relative(resolve(home), dir);
    return rel ? `~/${rel.split(sep).join("/")}` : "~";
  }
  return dir.split(sep).join("/");
}

export interface WrittenFilesIndexOptions {
  /** Where per-session index files live. */
  storeDir?: string;
  classify?: (abs: string) => Promise<"show" | "hide">;
  /** Path pre-filter (defaults to isCandidatePath; tests relax it for temp dirs). */
  isCandidate?: (abs: string) => boolean;
  maxPerSession?: number;
}

/**
 * Remembers, per session, the files its tools wrote that belong in the Files
 * panel. Persisted as one small JSON file per session so the list survives
 * server restarts and CLI relaunches.
 */
export class WrittenFilesIndex {
  private readonly storeDir: string;
  private readonly classify: (abs: string) => Promise<"show" | "hide">;
  private readonly isCandidate: (abs: string) => boolean;
  private readonly maxPerSession: number;
  private sessions = new Map<string, IndexFile>();
  private loading = new Map<string, Promise<IndexFile>>();
  private saves = new Map<string, Promise<void>>();

  constructor(opts: WrittenFilesIndexOptions = {}) {
    this.storeDir = opts.storeDir ?? join(SESSION_FILES_ROOT, ".written");
    this.classify = opts.classify ?? classifyWrittenPath;
    this.isCandidate = opts.isCandidate ?? isCandidatePath;
    this.maxPerSession = opts.maxPerSession ?? MAX_TRACKED_PER_SESSION;
  }

  private fileFor(sessionId: string): string {
    return join(this.storeDir, `${sessionId}.json`);
  }

  private async load(sessionId: string): Promise<IndexFile> {
    const existing = this.sessions.get(sessionId);
    if (existing) return existing;
    let pending = this.loading.get(sessionId);
    if (!pending) {
      pending = (async () => {
        let data: IndexFile = { version: 1, files: [] };
        try {
          const parsed = JSON.parse(await readFile(this.fileFor(sessionId), "utf-8")) as Partial<IndexFile>;
          if (Array.isArray(parsed.files)) {
            data = {
              version: 1,
              cwd: typeof parsed.cwd === "string" ? parsed.cwd : undefined,
              files: parsed.files.filter(
                (f): f is TrackedFile =>
                  !!f && typeof f.path === "string" && isAbsolute(f.path)
                  && typeof f.firstAt === "number" && typeof f.lastAt === "number",
              ),
            };
          }
        } catch {
          // No index yet (or unreadable): start empty.
        }
        this.sessions.set(sessionId, data);
        this.loading.delete(sessionId);
        return data;
      })();
      this.loading.set(sessionId, pending);
    }
    return pending;
  }

  /** Write the index atomically; saves for one session are serialized. */
  private save(sessionId: string): Promise<void> {
    const previous = this.saves.get(sessionId) ?? Promise.resolve();
    const next = previous.then(async () => {
      const data = this.sessions.get(sessionId);
      if (!data) return;
      try {
        await mkdir(this.storeDir, { recursive: true });
        const target = this.fileFor(sessionId);
        const tmp = `${target}.${process.pid}.tmp`;
        await writeFile(tmp, JSON.stringify(data));
        await rename(tmp, target);
      } catch (err) {
        console.warn(`[session-files] Could not save written-files index for ${sessionId}:`, err);
      }
    });
    this.saves.set(sessionId, next);
    void next.finally(() => {
      if (this.saves.get(sessionId) === next) this.saves.delete(sessionId);
    });
    return next;
  }

  /**
   * Record that the session's tools wrote these paths (absolute host paths)
   * at `at`. New paths are classified first and only kept when the panel
   * should show them. Resolves true when the index changed.
   */
  async record(sessionId: string, paths: string[], at: number, cwd?: string): Promise<boolean> {
    if (!isValidSessionId(sessionId) || paths.length === 0) return false;
    const data = await this.load(sessionId);
    let changed = false;
    if (cwd && data.cwd !== cwd) {
      data.cwd = cwd;
      changed = true;
    }
    for (const path of new Set(paths)) {
      if (!this.isCandidate(path)) continue;
      const existing = data.files.find((f) => f.path === path);
      if (existing) {
        existing.lastAt = Math.max(existing.lastAt, at);
        changed = true;
        continue;
      }
      if ((await this.classify(path)) !== "show") continue;
      data.files.push({ path, firstAt: at, lastAt: at });
      changed = true;
    }
    if (data.files.length > this.maxPerSession) {
      data.files.sort((a, b) => b.lastAt - a.lastAt);
      data.files.length = this.maxPerSession;
    }
    if (changed) await this.save(sessionId);
    return changed;
  }

  /** Tracked paths (for tests and diagnostics). */
  async paths(sessionId: string): Promise<string[]> {
    if (!isValidSessionId(sessionId)) return [];
    return (await this.load(sessionId)).files.map((f) => f.path);
  }

  /**
   * Stat a tracked file. Null when it's gone, not a regular file, or older
   * than the first write we saw (the write was denied or failed, so the
   * session never actually changed it).
   */
  private async statTracked(file: TrackedFile): Promise<{ size: number; mtime: number } | null> {
    try {
      const st = await lstat(file.path);
      if (!st.isFile() || st.isSymbolicLink()) return null;
      if (st.mtimeMs < file.firstAt - MTIME_SLACK_MS) return null;
      return { size: st.size, mtime: Math.round(st.mtimeMs) };
    } catch {
      return null;
    }
  }

  /** Panel entries for the session's tracked files, newest first. */
  async entries(sessionId: string): Promise<SessionFileEntry[]> {
    if (!isValidSessionId(sessionId)) return [];
    const data = await this.load(sessionId);
    if (data.files.length === 0) return [];
    const out: SessionFileEntry[] = [];
    for (const file of data.files) {
      const st = await this.statTracked(file);
      if (!st) continue;
      const name = basename(file.path);
      const { kind, mime } = typeInfoForPath(name);
      out.push({
        path: toWirePath(file.path),
        name,
        dir: displayLocation(file.path, data.cwd),
        size: st.size,
        mtime: st.mtime,
        kind,
        mime,
        origin: "written",
      });
    }
    out.sort((a, b) => b.mtime - a.mtime || a.path.localeCompare(b.path));
    return out;
  }

  /**
   * Resolve a requested wire path to a servable file. Only paths this
   * session's tools wrote (and that pass the same checks as the listing) are
   * ever served, so the route can't be used to read arbitrary files.
   */
  async resolve(sessionId: string, wirePath: string): Promise<{ abs: string; size: number; mtime: number } | null> {
    if (!isValidSessionId(sessionId)) return null;
    const abs = fromWirePath(wirePath);
    if (!abs) return null;
    const data = await this.load(sessionId);
    const file = data.files.find((f) => f.path === abs);
    if (!file) return null;
    const st = await this.statTracked(file);
    return st ? { abs: file.path, ...st } : null;
  }

  /** Drop a file (by its wire path) from the list; the file itself is left alone. */
  async remove(sessionId: string, wirePath: string): Promise<boolean> {
    if (!isValidSessionId(sessionId)) return false;
    const abs = fromWirePath(wirePath);
    if (!abs) return false;
    const data = await this.load(sessionId);
    const before = data.files.length;
    data.files = data.files.filter((f) => f.path !== abs);
    if (data.files.length === before) return false;
    await this.save(sessionId);
    return true;
  }

  /** Forget a deleted session entirely. Never throws. */
  async forget(sessionId: string): Promise<void> {
    if (!isValidSessionId(sessionId)) return;
    this.sessions.delete(sessionId);
    await (this.saves.get(sessionId) ?? Promise.resolve());
    try {
      await unlink(this.fileFor(sessionId));
    } catch {
      // Nothing recorded for this session.
    }
  }
}

/** The server-wide index. */
export const writtenFilesIndex = new WrittenFilesIndex();

/** Session folder files followed by "written elsewhere" files. */
export async function listAllSessionFiles(
  sessionId: string,
  index: WrittenFilesIndex = writtenFilesIndex,
): Promise<SessionFileEntry[]> {
  const [own, written] = await Promise.all([
    listSessionFiles(sessionId),
    isWrittenFilesEnabled() ? index.entries(sessionId) : Promise.resolve([]),
  ]);
  return [...own, ...written];
}

// ─── Bus wiring ─────────────────────────────────────────────────────────────

interface WrittenFilesBus {
  on(event: "message:assistant", handler: (payload: { sessionId: string; message: unknown }) => void): () => void;
  on(event: "session:deleted", handler: (payload: { sessionId: string }) => void): () => void;
}

/**
 * Record file writes from every assistant message (Claude and Codex alike)
 * and refresh the session's listing when the index changed. `context` says
 * where the session runs so relative and container paths map to host paths.
 */
export function attachWrittenFilesToBus(
  bus: WrittenFilesBus,
  opts: {
    index?: WrittenFilesIndex;
    context: (sessionId: string) => WrittenPathContext;
    onChanged: (sessionId: string) => void;
    now?: () => number;
  },
): () => void {
  const index = opts.index ?? writtenFilesIndex;
  const now = opts.now ?? Date.now;
  const offs = [
    bus.on("message:assistant", ({ sessionId, message }) => {
      if (!isWrittenFilesEnabled()) return;
      const raw = extractWrittenPaths(message);
      if (raw.length === 0) return;
      const ctx = opts.context(sessionId);
      const paths = raw
        .map((p) => resolveWrittenPath(p, ctx))
        .filter((p): p is string => !!p);
      if (paths.length === 0) return;
      const at = now();
      void index
        .record(sessionId, paths, at, ctx.cwd)
        .then((changed) => {
          if (changed) opts.onChanged(sessionId);
        })
        .catch((err) => console.warn(`[session-files] Could not record written files for ${sessionId}:`, err));
    }),
    bus.on("session:deleted", ({ sessionId }) => {
      void index.forget(sessionId);
    }),
  ];
  return () => offs.forEach((off) => off());
}
