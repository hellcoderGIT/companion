import { useEffect, useState, useSyncExternalStore } from "react";
import { api, ensureFileAuthCookie, type SessionFileEntry, type SessionFileKind } from "../api.js";
import { useStore } from "../store.js";

// Presentation helpers for the session Files dock / sheet / preview.

/** "842 B", "12.4 KB", "3.1 MB". */
export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value >= 100 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}

/** "just now", "4m ago", "2h ago", "yesterday", "12 Dec". */
export function formatFileTime(mtime: number, now: number = Date.now()): string {
  const diff = Math.max(0, now - mtime);
  const mins = Math.floor(diff / 60_000);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const date = new Date(mtime);
  const yesterday = new Date(now);
  yesterday.setDate(yesterday.getDate() - 1);
  if (date.toDateString() === yesterday.toDateString()) return "yesterday";
  const sameYear = date.getFullYear() === new Date(now).getFullYear();
  return date.toLocaleDateString(undefined, sameYear ? { day: "numeric", month: "short" } : { day: "numeric", month: "short", year: "numeric" });
}

/** Absolute timestamp for tooltips. */
export function formatFileTimestamp(mtime: number): string {
  return new Date(mtime).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

/** Short badge text for a file: its extension in caps ("SQL", "PDF"), max 4 chars. */
export function fileBadgeLabel(name: string): string {
  const dot = name.lastIndexOf(".");
  const ext = dot > 0 ? name.slice(dot + 1) : "";
  if (!ext) return "FILE";
  return ext.slice(0, 4).toUpperCase();
}

/** Tailwind classes for the colored file tile, per kind (light + dark). */
export function fileKindTileClass(kind: SessionFileKind): string {
  switch (kind) {
    case "pdf":
      return "bg-red-500/12 text-red-600 dark:text-red-300 ring-red-500/20";
    case "html":
      return "bg-orange-500/12 text-orange-600 dark:text-orange-300 ring-orange-500/20";
    case "presentation":
      return "bg-amber-500/14 text-amber-700 dark:text-amber-300 ring-amber-500/20";
    case "markdown":
    case "text":
    case "document":
      return "bg-sky-500/12 text-sky-700 dark:text-sky-300 ring-sky-500/20";
    case "csv":
    case "spreadsheet":
      return "bg-emerald-500/12 text-emerald-700 dark:text-emerald-300 ring-emerald-500/20";
    case "json":
    case "code":
      return "bg-violet-500/12 text-violet-700 dark:text-violet-300 ring-violet-500/20";
    case "image":
      return "bg-pink-500/12 text-pink-700 dark:text-pink-300 ring-pink-500/20";
    case "audio":
    case "video":
      return "bg-indigo-500/12 text-indigo-700 dark:text-indigo-300 ring-indigo-500/20";
    case "archive":
      return "bg-yellow-500/14 text-yellow-700 dark:text-yellow-300 ring-yellow-500/20";
    default:
      return "bg-cc-hover text-cc-muted ring-cc-border";
  }
}

/** Human label for the kind ("Spreadsheet", "SQL file"…), used in the preview header. */
export function fileKindLabel(file: Pick<SessionFileEntry, "kind" | "name">): string {
  switch (file.kind) {
    case "image": return "Image";
    case "pdf": return "PDF document";
    case "html": return "Web page";
    case "markdown": return "Markdown";
    case "csv": return "Table (CSV)";
    case "json": return "JSON";
    case "text": return "Text";
    case "audio": return "Audio";
    case "video": return "Video";
    case "spreadsheet": return "Spreadsheet";
    case "document": return "Document";
    case "presentation": return "Presentation";
    case "archive": return "Archive";
    case "code": return `${fileBadgeLabel(file.name)} file`;
    default: return "File";
  }
}

/** Kinds whose contents are fetched as text and can be copied to the clipboard. */
export function isTextKind(kind: SessionFileKind): boolean {
  return kind === "markdown" || kind === "csv" || kind === "json" || kind === "code" || kind === "text" || kind === "html";
}

/** Re-render every `intervalMs` so relative times ("3m ago") stay fresh. */
export function useNow(intervalMs = 30_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(id);
  }, [intervalMs]);
  return now;
}

/** Live `matchMedia` result (false where matchMedia is unavailable). */
export function useMediaQuery(query: string): boolean {
  return useSyncExternalStore(
    (onChange) => {
      const mql = typeof window !== "undefined" ? window.matchMedia?.(query) : undefined;
      mql?.addEventListener?.("change", onChange);
      return () => mql?.removeEventListener?.("change", onChange);
    },
    () => (typeof window !== "undefined" ? window.matchMedia?.(query)?.matches ?? false : false),
    () => false,
  );
}

const EMPTY: SessionFileEntry[] = [];
/** Dedupes the mount-time fetch when several components mount together. */
const inflight = new Map<string, Promise<void>>();

/** Fetch a session's listing into the store (shared, deduped). */
export function refreshSessionFiles(sessionId: string): Promise<void> {
  const pending = inflight.get(sessionId);
  if (pending) return pending;
  const p = api.listSessionFiles(sessionId)
    .then((res) => { useStore.getState().setSessionFiles(sessionId, res.files ?? []); })
    .catch(() => {
      // Session gone or server older than this feature: just show nothing.
    })
    .finally(() => { inflight.delete(sessionId); });
  inflight.set(sessionId, p);
  return p;
}

/**
 * Files of a session, kept fresh by session_files pushes. Fetches once per
 * session when mounted (exited sessions have no socket, and the push only
 * fires on change), and makes sure the file-URL auth cookie exists.
 */
export function useSessionFiles(sessionId: string | null | undefined): SessionFileEntry[] {
  const files = useStore((s) => (sessionId ? s.sessionFiles.get(sessionId) : undefined)) ?? EMPTY;
  useEffect(() => {
    if (!sessionId) return;
    void ensureFileAuthCookie();
    void refreshSessionFiles(sessionId);
  }, [sessionId]);
  return files;
}
