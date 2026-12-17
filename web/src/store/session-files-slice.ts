import type { StateCreator } from "zustand";
import type { AppState } from "./index.js";
import type { SessionFileEntry } from "../../server/session-files.js";

/**
 * Session files: what the model saved into the session's files folder, as
 * pushed by the server (session_files) or fetched via REST. Plus the UI state
 * shared by the Files dock (wide chat view), the Files sheet (narrow screens,
 * Diffs tab, MagicUI) and the preview modal.
 *
 * "Seen" tracking: per session we remember the mtime of every file the user
 * has looked at. The first listing a browser sees for a session becomes the
 * baseline (all seen), so only files that appear or change afterwards are
 * flagged as new. Persisted in localStorage per session.
 */
export interface FilePreviewTarget {
  sessionId: string;
  path: string;
}

export interface SessionFilesSlice {
  sessionFiles: Map<string, SessionFileEntry[]>;
  /** path → mtime the user has seen, per session. */
  seenSessionFiles: Map<string, Record<string, number>>;
  filePreview: FilePreviewTarget | null;
  filesSheetOpen: boolean;
  /** User preference: show the dock in the chat gutter when there's room. */
  filesDockOpen: boolean;
  /** Set by ChatView: true while its gutter is wide enough for the dock. */
  filesDockAvailable: boolean;

  setSessionFiles: (sessionId: string, files: SessionFileEntry[]) => void;
  markSessionFilesSeen: (sessionId: string, files: SessionFileEntry[]) => void;
  openFilePreview: (sessionId: string, path: string) => void;
  closeFilePreview: () => void;
  setFilesSheetOpen: (open: boolean) => void;
  setFilesDockOpen: (open: boolean) => void;
  setFilesDockAvailable: (available: boolean) => void;
}

const SEEN_KEY_PREFIX = "cc-session-files-seen:";
const DOCK_OPEN_KEY = "cc-files-dock-open";

function loadSeen(sessionId: string): Record<string, number> | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = localStorage.getItem(SEEN_KEY_PREFIX + sessionId);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" ? (parsed as Record<string, number>) : null;
  } catch {
    return null;
  }
}

function saveSeen(sessionId: string, seen: Record<string, number>): void {
  if (typeof window === "undefined") return;
  try {
    localStorage.setItem(SEEN_KEY_PREFIX + sessionId, JSON.stringify(seen));
  } catch {
    // Quota exceeded or storage disabled: "new" markers just won't persist.
  }
}

function loadDockOpen(): boolean {
  if (typeof window === "undefined") return true;
  try {
    return localStorage.getItem(DOCK_OPEN_KEY) !== "0";
  } catch {
    return true;
  }
}

/** True when the file appeared or changed since the user last saw it. */
export function isSessionFileNew(seen: Record<string, number> | undefined, file: SessionFileEntry): boolean {
  if (!seen) return false; // no baseline yet → nothing is "new"
  const seenMtime = seen[file.path];
  return seenMtime === undefined || seenMtime < file.mtime;
}

export const createSessionFilesSlice: StateCreator<AppState, [], [], SessionFilesSlice> = (set, get) => ({
  sessionFiles: new Map(),
  seenSessionFiles: new Map(),
  filePreview: null,
  filesSheetOpen: false,
  filesDockOpen: loadDockOpen(),
  filesDockAvailable: false,

  setSessionFiles: (sessionId, files) =>
    set((s) => {
      const sessionFiles = new Map(s.sessionFiles);
      sessionFiles.set(sessionId, files);
      if (s.seenSessionFiles.has(sessionId)) return { sessionFiles };

      // First listing for this session in this store: load the persisted
      // "seen" map, or make this listing the baseline.
      const seenSessionFiles = new Map(s.seenSessionFiles);
      let seen = loadSeen(sessionId);
      if (!seen) {
        seen = Object.fromEntries(files.map((f) => [f.path, f.mtime]));
        saveSeen(sessionId, seen);
      }
      seenSessionFiles.set(sessionId, seen);
      return { sessionFiles, seenSessionFiles };
    }),

  markSessionFilesSeen: (sessionId, files) => {
    const current = get().seenSessionFiles.get(sessionId) ?? loadSeen(sessionId) ?? {};
    let changed = false;
    const next = { ...current };
    for (const f of files) {
      if (next[f.path] === undefined || next[f.path] < f.mtime) {
        next[f.path] = f.mtime;
        changed = true;
      }
    }
    if (!changed && get().seenSessionFiles.has(sessionId)) return;
    // Drop entries for files that no longer exist so the map can't grow forever.
    const existing = new Set((get().sessionFiles.get(sessionId) ?? []).map((f) => f.path));
    if (existing.size > 0) {
      for (const path of Object.keys(next)) {
        if (!existing.has(path)) delete next[path];
      }
    }
    saveSeen(sessionId, next);
    set((s) => {
      const seenSessionFiles = new Map(s.seenSessionFiles);
      seenSessionFiles.set(sessionId, next);
      return { seenSessionFiles };
    });
  },

  openFilePreview: (sessionId, path) => set({ filePreview: { sessionId, path } }),
  closeFilePreview: () => set({ filePreview: null }),
  setFilesSheetOpen: (open) => set({ filesSheetOpen: open }),
  setFilesDockOpen: (open) => {
    try {
      localStorage.setItem(DOCK_OPEN_KEY, open ? "1" : "0");
    } catch {
      // ignore
    }
    set({ filesDockOpen: open });
  },
  setFilesDockAvailable: (available) => {
    if (get().filesDockAvailable !== available) set({ filesDockAvailable: available });
  },
});
