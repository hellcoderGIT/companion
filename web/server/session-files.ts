import { mkdirSync, watch, type FSWatcher } from "node:fs";
import { lstat, readdir, realpath, rm, rmdir, unlink } from "node:fs/promises";
import { join, posix, resolve, sep } from "node:path";
import { COMPANION_HOME } from "./paths.js";

// ─── Session files ──────────────────────────────────────────────────────────
// Every session gets its own "outbox" folder. The model is told (via the
// system prompt / Codex developer instructions) to save files meant for the
// user there. The web UI lists the folder in its Files dock: preview,
// download, delete. The folder is keyed by the Companion session id, so a new
// session never sees another session's files, even for the same user.

/** Root of all per-session file folders (one subfolder per session id). */
export const SESSION_FILES_ROOT =
  process.env.COMPANION_SESSION_FILES_ROOT || join(COMPANION_HOME, "session-files");

/** Where the session folder is bind-mounted inside Docker sessions. */
export const CONTAINER_SESSION_FILES_DIR = "/companion-files";

/** Env var exposed to the CLI (and thus to its Bash tool) with the folder path. */
export const SESSION_FILES_ENV_VAR = "COMPANION_FILES_DIR";

/** Hard caps so a runaway model can't make listing expensive. */
const MAX_LIST_ENTRIES = 1000;
const MAX_LIST_DEPTH = 6;

/** Feature switch. On by default; COMPANION_SESSION_FILES=0 turns it off. */
export function isSessionFilesEnabled(): boolean {
  const raw = (process.env.COMPANION_SESSION_FILES ?? "").trim().toLowerCase();
  return raw !== "0" && raw !== "false" && raw !== "off";
}

const SESSION_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

export function isValidSessionId(sessionId: string): boolean {
  return SESSION_ID_RE.test(sessionId);
}

/** Absolute host path of a session's files folder (not created). */
export function sessionFilesDir(sessionId: string): string {
  if (!isValidSessionId(sessionId)) {
    throw new Error(`Invalid session id for session files: ${JSON.stringify(sessionId)}`);
  }
  return join(SESSION_FILES_ROOT, sessionId);
}

/**
 * Create the session's files folder if needed. Returns the path, or null when
 * the feature is disabled or the folder can't be created (never throws, since
 * it runs on the session spawn path).
 */
export function ensureSessionFilesDir(sessionId: string): string | null {
  if (!isSessionFilesEnabled()) return null;
  try {
    const dir = sessionFilesDir(sessionId);
    mkdirSync(dir, { recursive: true });
    return dir;
  } catch (err) {
    console.warn(`[session-files] Could not create files folder for ${sessionId}:`, err);
    return null;
  }
}

// ─── File kinds & MIME types ────────────────────────────────────────────────

export type SessionFileKind =
  | "image"
  | "pdf"
  | "html"
  | "markdown"
  | "csv"
  | "json"
  | "code"
  | "text"
  | "audio"
  | "video"
  | "spreadsheet"
  | "document"
  | "presentation"
  | "archive"
  | "binary";

interface TypeInfo {
  mime: string;
  kind: SessionFileKind;
}

const TEXT = (mime: string, kind: SessionFileKind = "code"): TypeInfo => ({ mime, kind });

const TYPES: Record<string, TypeInfo> = {
  // Images
  png: { mime: "image/png", kind: "image" },
  jpg: { mime: "image/jpeg", kind: "image" },
  jpeg: { mime: "image/jpeg", kind: "image" },
  gif: { mime: "image/gif", kind: "image" },
  webp: { mime: "image/webp", kind: "image" },
  avif: { mime: "image/avif", kind: "image" },
  bmp: { mime: "image/bmp", kind: "image" },
  ico: { mime: "image/x-icon", kind: "image" },
  svg: { mime: "image/svg+xml", kind: "image" },
  // Documents
  pdf: { mime: "application/pdf", kind: "pdf" },
  html: { mime: "text/html", kind: "html" },
  htm: { mime: "text/html", kind: "html" },
  md: TEXT("text/markdown", "markdown"),
  markdown: TEXT("text/markdown", "markdown"),
  mdx: TEXT("text/markdown", "markdown"),
  txt: TEXT("text/plain", "text"),
  log: TEXT("text/plain", "text"),
  rst: TEXT("text/plain", "text"),
  csv: TEXT("text/csv", "csv"),
  tsv: TEXT("text/tab-separated-values", "csv"),
  json: TEXT("application/json", "json"),
  jsonl: TEXT("application/x-ndjson", "code"),
  ndjson: TEXT("application/x-ndjson", "code"),
  geojson: TEXT("application/geo+json", "json"),
  // Code & config (served as text/plain so browsers never execute them)
  sql: TEXT("text/plain"),
  sh: TEXT("text/plain"),
  bash: TEXT("text/plain"),
  zsh: TEXT("text/plain"),
  ps1: TEXT("text/plain"),
  bat: TEXT("text/plain"),
  py: TEXT("text/plain"),
  rb: TEXT("text/plain"),
  js: TEXT("text/plain"),
  mjs: TEXT("text/plain"),
  cjs: TEXT("text/plain"),
  ts: TEXT("text/plain"),
  tsx: TEXT("text/plain"),
  jsx: TEXT("text/plain"),
  css: TEXT("text/plain"),
  scss: TEXT("text/plain"),
  go: TEXT("text/plain"),
  rs: TEXT("text/plain"),
  java: TEXT("text/plain"),
  kt: TEXT("text/plain"),
  swift: TEXT("text/plain"),
  c: TEXT("text/plain"),
  h: TEXT("text/plain"),
  cpp: TEXT("text/plain"),
  hpp: TEXT("text/plain"),
  cs: TEXT("text/plain"),
  php: TEXT("text/plain"),
  pl: TEXT("text/plain"),
  r: TEXT("text/plain"),
  lua: TEXT("text/plain"),
  yaml: TEXT("text/plain"),
  yml: TEXT("text/plain"),
  toml: TEXT("text/plain"),
  ini: TEXT("text/plain"),
  cfg: TEXT("text/plain"),
  conf: TEXT("text/plain"),
  env: TEXT("text/plain"),
  xml: TEXT("text/plain"),
  graphql: TEXT("text/plain"),
  proto: TEXT("text/plain"),
  dockerfile: TEXT("text/plain"),
  makefile: TEXT("text/plain"),
  diff: TEXT("text/plain"),
  patch: TEXT("text/plain"),
  ics: TEXT("text/plain", "text"),
  vcf: TEXT("text/plain", "text"),
  mermaid: TEXT("text/plain"),
  mmd: TEXT("text/plain"),
  // Media
  mp3: { mime: "audio/mpeg", kind: "audio" },
  wav: { mime: "audio/wav", kind: "audio" },
  ogg: { mime: "audio/ogg", kind: "audio" },
  oga: { mime: "audio/ogg", kind: "audio" },
  m4a: { mime: "audio/mp4", kind: "audio" },
  flac: { mime: "audio/flac", kind: "audio" },
  mp4: { mime: "video/mp4", kind: "video" },
  m4v: { mime: "video/mp4", kind: "video" },
  webm: { mime: "video/webm", kind: "video" },
  mov: { mime: "video/quicktime", kind: "video" },
  // Office
  xlsx: { mime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", kind: "spreadsheet" },
  xls: { mime: "application/vnd.ms-excel", kind: "spreadsheet" },
  ods: { mime: "application/vnd.oasis.opendocument.spreadsheet", kind: "spreadsheet" },
  docx: { mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", kind: "document" },
  doc: { mime: "application/msword", kind: "document" },
  odt: { mime: "application/vnd.oasis.opendocument.text", kind: "document" },
  rtf: { mime: "application/rtf", kind: "document" },
  pptx: { mime: "application/vnd.openxmlformats-officedocument.presentationml.presentation", kind: "presentation" },
  ppt: { mime: "application/vnd.ms-powerpoint", kind: "presentation" },
  odp: { mime: "application/vnd.oasis.opendocument.presentation", kind: "presentation" },
  // Archives
  zip: { mime: "application/zip", kind: "archive" },
  gz: { mime: "application/gzip", kind: "archive" },
  tgz: { mime: "application/gzip", kind: "archive" },
  tar: { mime: "application/x-tar", kind: "archive" },
  bz2: { mime: "application/x-bzip2", kind: "archive" },
  xz: { mime: "application/x-xz", kind: "archive" },
  "7z": { mime: "application/x-7z-compressed", kind: "archive" },
  rar: { mime: "application/vnd.rar", kind: "archive" },
};

/** Lowercased extension ("" if none); extension-less Dockerfile/Makefile count too. */
function extensionOf(path: string): string {
  const base = posix.basename(path).toLowerCase();
  if (base === "dockerfile" || base === "makefile") return base;
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(dot + 1) : "";
}

export function typeInfoForPath(path: string): TypeInfo {
  return TYPES[extensionOf(path)] ?? { mime: "application/octet-stream", kind: "binary" };
}

/**
 * Headers that make serving model-written files safe on the app's own origin.
 * HTML/SVG/XML get a CSP sandbox WITHOUT allow-same-origin, so even opened in
 * a new tab they run in an opaque origin and can't read the auth token or
 * call the API. HTML keeps scripts (charts, interactive reports). PDF is
 * exempt because Chrome's PDF viewer refuses to load in a sandboxed document.
 */
export function securityHeadersFor(path: string): Record<string, string> {
  const { kind, mime } = typeInfoForPath(path);
  const headers: Record<string, string> = { "X-Content-Type-Options": "nosniff" };
  if (kind === "html") {
    headers["Content-Security-Policy"] =
      "sandbox allow-scripts allow-popups allow-popups-to-escape-sandbox allow-forms allow-modals allow-downloads";
  } else if (kind !== "pdf") {
    headers["Content-Security-Policy"] = "sandbox";
  }
  if (mime === "image/svg+xml") {
    headers["Content-Security-Policy"] = "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:";
  }
  return headers;
}

// ─── Listing ────────────────────────────────────────────────────────────────

export interface SessionFileEntry {
  /** Path relative to the session folder, always "/"-separated. */
  path: string;
  /** Base name. */
  name: string;
  /** Parent folder relative to the session folder ("" for top level). */
  dir: string;
  size: number;
  /** Last modification time (epoch ms). */
  mtime: number;
  kind: SessionFileKind;
  mime: string;
  /**
   * "written": a file the session's tools wrote OUTSIDE its files folder (see
   * session-written-files.ts). Then `path` is the absolute host path and `dir`
   * a display location ("playground/reports", "~/out"). Absent for files
   * in the session folder, whose `path` is always relative.
   */
  origin?: "written";
}

function isHiddenName(name: string): boolean {
  return name.startsWith(".");
}

/**
 * List all regular files in a session's folder, newest first.
 * Hidden entries (dotfiles) and symlinks are skipped, and the walk is capped
 * in depth and size. A missing folder simply yields an empty list.
 */
export async function listSessionFiles(sessionId: string): Promise<SessionFileEntry[]> {
  if (!isValidSessionId(sessionId)) return [];
  const root = sessionFilesDir(sessionId);
  const out: SessionFileEntry[] = [];
  const queue: { abs: string; rel: string; depth: number }[] = [{ abs: root, rel: "", depth: 0 }];

  while (queue.length > 0 && out.length < MAX_LIST_ENTRIES) {
    const { abs, rel, depth } = queue.shift()!;
    let names: string[];
    try {
      names = await readdir(abs);
    } catch {
      continue; // missing root or unreadable subfolder
    }
    for (const name of names) {
      if (out.length >= MAX_LIST_ENTRIES) break;
      if (isHiddenName(name)) continue;
      const childAbs = join(abs, name);
      const childRel = rel ? `${rel}/${name}` : name;
      let st;
      try {
        st = await lstat(childAbs);
      } catch {
        continue; // vanished between readdir and lstat
      }
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        if (depth + 1 < MAX_LIST_DEPTH) queue.push({ abs: childAbs, rel: childRel, depth: depth + 1 });
        continue;
      }
      if (!st.isFile()) continue;
      const { kind, mime } = typeInfoForPath(name);
      out.push({ path: childRel, name, dir: rel, size: st.size, mtime: Math.round(st.mtimeMs), kind, mime });
    }
  }

  out.sort((a, b) => b.mtime - a.mtime || a.path.localeCompare(b.path));
  return out;
}

/** Cheap change detector for a listing (paths + mtimes + sizes). */
export function filesSignature(files: SessionFileEntry[]): string {
  return files.map((f) => `${f.path}\u0000${f.mtime}\u0000${f.size}`).join("\u0001");
}

// ─── Path resolution ────────────────────────────────────────────────────────

/**
 * Resolve a user-supplied relative path to an existing regular file inside the
 * session folder. Returns null for anything suspicious: absolute paths, "..",
 * hidden segments, NUL bytes, symlinks, or a realpath that escapes the folder.
 */
export async function resolveSessionFile(
  sessionId: string,
  relPath: string,
): Promise<{ abs: string; size: number; mtime: number } | null> {
  if (!isValidSessionId(sessionId)) return null;
  if (!relPath || relPath.includes("\0") || relPath.includes("\\")) return null;
  if (relPath.startsWith("/")) return null;
  const segments = relPath.split("/");
  if (segments.some((s) => s === "" || s === "." || s === ".." || isHiddenName(s))) return null;

  const root = sessionFilesDir(sessionId);
  const abs = resolve(root, ...segments);
  if (!abs.startsWith(root + sep)) return null;

  try {
    const st = await lstat(abs);
    if (!st.isFile() || st.isSymbolicLink()) return null;
    // Defend against symlinked parent folders pointing outside the root.
    const [realRoot, realAbs] = await Promise.all([realpath(root), realpath(abs)]);
    if (!realAbs.startsWith(realRoot + sep)) return null;
    return { abs, size: st.size, mtime: Math.round(st.mtimeMs) };
  } catch {
    return null;
  }
}

/** Delete one file and prune any folders it leaves empty. */
export async function deleteSessionFile(sessionId: string, relPath: string): Promise<boolean> {
  const resolved = await resolveSessionFile(sessionId, relPath);
  if (!resolved) return false;
  await unlink(resolved.abs);

  const root = sessionFilesDir(sessionId);
  const segments = relPath.split("/");
  for (let i = segments.length - 1; i > 0; i--) {
    const dir = join(root, ...segments.slice(0, i));
    try {
      await rmdir(dir); // only succeeds when empty
    } catch {
      break;
    }
  }
  return true;
}

/** Remove a session's whole files folder (on session delete). Never throws. */
export async function removeSessionFiles(sessionId: string): Promise<void> {
  if (!isValidSessionId(sessionId)) return;
  try {
    await rm(sessionFilesDir(sessionId), { recursive: true, force: true });
  } catch (err) {
    console.warn(`[session-files] Could not remove files folder for ${sessionId}:`, err);
  }
}

// ─── Model instructions ─────────────────────────────────────────────────────

/**
 * The instructions appended to the model's system prompt (Claude) or developer
 * instructions (Codex). `dir` is the path as seen by the model, which differs
 * from the host path for Docker sessions.
 */
export function buildSessionFilesPrompt(dir: string): string {
  return [
    "# Sharing files with the user",
    "",
    `This session has a files folder that the user can see: ${dir}`,
    `(also available as $${SESSION_FILES_ENV_VAR}).`,
    "",
    "Files you save there show up in the user's \"Files\" panel in the Companion web UI. From there the user can preview, download or delete them, also from a phone. The user usually can't browse this machine's filesystem, so this folder is how you hand files over.",
    "- Save files you create *for the user* there: documents, reports, exports (CSV, XLSX, JSON), SQL or shell scripts they should run, diagrams, images, PDFs, HTML pages, archives.",
    "- Don't put project source changes there. Keep editing the project's own files where they are. Keep your own scratch files and helper scripts elsewhere too.",
    "- Use clear, descriptive file names. When you revise a file, overwrite it unless the user wants to keep the old version. The panel lists the newest file first.",
    "- After saving, mention the file name in your reply.",
  ].join("\n");
}

// ─── Live change notifications ──────────────────────────────────────────────

export interface SessionFilesWatcherDeps {
  /** Push a fresh listing to the session's browsers. */
  broadcast: (sessionId: string, files: SessionFileEntry[]) => void;
  /** Debounce for bursts of fs events / tool results. */
  debounceMs?: number;
  /** Injection point for tests. */
  list?: (sessionId: string) => Promise<SessionFileEntry[]>;
  watchFn?: typeof watch;
}

/**
 * Keeps browsers' file lists in sync. Changes are detected two ways because
 * neither is enough on its own: fs.watch (recursive) catches writes as they
 * happen, but on Linux it misses files inside folders created after the watch
 * started; a rescan after each assistant message / turn result catches those.
 * A listing is only broadcast when it actually changed.
 */
export class SessionFilesWatcher {
  private watchers = new Map<string, FSWatcher>();
  private timers = new Map<string, ReturnType<typeof setTimeout>>();
  private signatures = new Map<string, string>();
  private readonly debounceMs: number;
  private readonly list: (sessionId: string) => Promise<SessionFileEntry[]>;
  private readonly watchFn: typeof watch;

  constructor(private deps: SessionFilesWatcherDeps) {
    this.debounceMs = deps.debounceMs ?? 300;
    this.list = deps.list ?? listSessionFiles;
    this.watchFn = deps.watchFn ?? watch;
  }

  /** Start watching a live session's folder (idempotent). */
  watch(sessionId: string): void {
    if (!isSessionFilesEnabled() || !isValidSessionId(sessionId)) return;
    if (this.watchers.has(sessionId)) return;
    const dir = ensureSessionFilesDir(sessionId);
    if (!dir) return;
    try {
      const watcher = this.watchFn(dir, { recursive: true }, () => this.scheduleRefresh(sessionId));
      watcher.on("error", () => this.unwatch(sessionId));
      this.watchers.set(sessionId, watcher);
    } catch (err) {
      // Watch limits (ENOSPC) etc. — the turn-based rescans still work.
      console.warn(`[session-files] fs.watch failed for ${sessionId}:`, err);
    }
  }

  /** Stop watching (session exited or deleted). */
  unwatch(sessionId: string): void {
    const watcher = this.watchers.get(sessionId);
    if (watcher) {
      try { watcher.close(); } catch { /* already closed */ }
      this.watchers.delete(sessionId);
    }
    const timer = this.timers.get(sessionId);
    if (timer) clearTimeout(timer);
    this.timers.delete(sessionId);
  }

  /** Forget everything about a deleted session. */
  forget(sessionId: string): void {
    this.unwatch(sessionId);
    this.signatures.delete(sessionId);
  }

  /** Debounced rescan + broadcast-if-changed. */
  scheduleRefresh(sessionId: string): void {
    if (!isSessionFilesEnabled() || !isValidSessionId(sessionId)) return;
    const existing = this.timers.get(sessionId);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      this.timers.delete(sessionId);
      void this.refresh(sessionId);
    }, this.debounceMs);
    (timer as { unref?: () => void }).unref?.();
    this.timers.set(sessionId, timer);
  }

  /** Rescan now; broadcasts when the listing differs from the last one sent. */
  async refresh(sessionId: string, opts: { force?: boolean } = {}): Promise<SessionFileEntry[]> {
    const files = await this.list(sessionId);
    const signature = filesSignature(files);
    if (opts.force || this.signatures.get(sessionId) !== signature) {
      this.signatures.set(sessionId, signature);
      this.deps.broadcast(sessionId, files);
    }
    return files;
  }

  /** Number of active fs watchers (for tests/diagnostics). */
  get watchCount(): number {
    return this.watchers.size;
  }

  dispose(): void {
    for (const id of [...this.watchers.keys()]) this.unwatch(id);
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
  }
}

// ─── Bus wiring ─────────────────────────────────────────────────────────────

interface SessionFilesBus {
  on(event: "backend:claude-adapter-created" | "backend:codex-adapter-created" | "message:assistant" | "message:result" | "session:exited" | "session:deleted", handler: (payload: { sessionId: string }) => void): () => void;
}

/**
 * Connect a watcher to the companion bus:
 * - a backend adapter is created (spawn/relaunch) → start watching
 * - an assistant message or turn result arrives → debounced rescan (a tool
 *   that wrote a file has finished by the time the next assistant message
 *   or the turn result shows up)
 * - the process exits → final rescan, stop watching
 * - the session is deleted → stop and remove its folder
 * Returns an unsubscribe function.
 */
export function attachSessionFilesToBus(
  bus: SessionFilesBus,
  watcher: SessionFilesWatcher,
  opts: { removeFiles?: (sessionId: string) => Promise<void> } = {},
): () => void {
  const removeFiles = opts.removeFiles ?? removeSessionFiles;
  const offs = [
    bus.on("backend:claude-adapter-created", ({ sessionId }) => watcher.watch(sessionId)),
    bus.on("backend:codex-adapter-created", ({ sessionId }) => watcher.watch(sessionId)),
    bus.on("message:assistant", ({ sessionId }) => watcher.scheduleRefresh(sessionId)),
    bus.on("message:result", ({ sessionId }) => watcher.scheduleRefresh(sessionId)),
    bus.on("session:exited", ({ sessionId }) => {
      watcher.unwatch(sessionId);
      watcher.scheduleRefresh(sessionId);
    }),
    bus.on("session:deleted", ({ sessionId }) => {
      watcher.forget(sessionId);
      void removeFiles(sessionId);
    }),
  ];
  return () => offs.forEach((off) => off());
}
