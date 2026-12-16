// @vitest-environment jsdom
import { act, renderHook, waitFor } from "@testing-library/react";
import type { SessionFileEntry, SessionFileKind } from "../api.js";

// ─── Mocks ──────────────────────────────────────────────────────────────────
// Only the network-facing pieces of api.ts are mocked; the real store is used
// so refreshSessionFiles/useSessionFiles are tested end to end into Zustand.

const mockListSessionFiles = vi.fn();
const mockEnsureFileAuthCookie = vi.fn(() => Promise.resolve());

vi.mock("../api.js", () => ({
  api: { listSessionFiles: (...args: unknown[]) => mockListSessionFiles(...args) },
  ensureFileAuthCookie: () => mockEnsureFileAuthCookie(),
}));

import { useStore } from "../store.js";
import {
  fileBadgeLabel,
  fileKindLabel,
  fileKindTileClass,
  formatFileSize,
  formatFileTime,
  formatFileTimestamp,
  isTextKind,
  refreshSessionFiles,
  useMediaQuery,
  useNow,
  useSessionFiles,
} from "./session-files.js";

function file(path: string, mtime = 1, overrides: Partial<SessionFileEntry> = {}): SessionFileEntry {
  return { path, name: path.split("/").pop()!, dir: "", size: 1, mtime, kind: "text", mime: "text/plain", ...overrides };
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const originalMatchMedia = window.matchMedia;

beforeEach(() => {
  useStore.getState().reset();
  localStorage.clear();
  mockListSessionFiles.mockReset();
  mockEnsureFileAuthCookie.mockClear();
});

afterEach(() => {
  vi.useRealTimers();
  window.matchMedia = originalMatchMedia;
});

// ─── Formatting helpers ─────────────────────────────────────────────────────

describe("formatFileSize", () => {
  it("formats bytes, KB, MB and caps at TB", () => {
    // Bytes stay integers; larger units get one decimal below 100, none above.
    expect(formatFileSize(0)).toBe("0 B");
    expect(formatFileSize(842)).toBe("842 B");
    expect(formatFileSize(1024)).toBe("1.0 KB");
    expect(formatFileSize(12.4 * 1024)).toBe("12.4 KB");
    expect(formatFileSize(150 * 1024)).toBe("150 KB");
    expect(formatFileSize(3.1 * 1024 * 1024)).toBe("3.1 MB");
    expect(formatFileSize(2 * 1024 ** 3)).toBe("2.0 GB");
    // Beyond TB there is no larger unit: stays in TB.
    expect(formatFileSize(2048 * 1024 ** 4)).toBe("2048 TB");
  });

  it("returns an empty string for negative or non-finite sizes", () => {
    expect(formatFileSize(-1)).toBe("");
    expect(formatFileSize(Number.NaN)).toBe("");
    expect(formatFileSize(Number.POSITIVE_INFINITY)).toBe("");
  });
});

describe("formatFileTime", () => {
  // Fixed local "now" so the yesterday / same-year branches are deterministic.
  const now = new Date(2026, 11, 16, 12, 0, 0).getTime();

  it("uses relative wording for recent times", () => {
    expect(formatFileTime(now - 30_000, now)).toBe("just now");
    expect(formatFileTime(now - 4 * 60_000, now)).toBe("4m ago");
    expect(formatFileTime(now - 2 * 3_600_000, now)).toBe("2h ago");
    // Clock skew (mtime in the future) clamps to "just now".
    expect(formatFileTime(now + 60_000, now)).toBe("just now");
  });

  it("says yesterday for the previous calendar day beyond 24h", () => {
    // 28h ago is still yesterday's date relative to noon today.
    const mtime = new Date(2026, 11, 15, 8, 0, 0).getTime();
    expect(formatFileTime(mtime, now)).toBe("yesterday");
  });

  it("shows a short date, adding the year only for other years", () => {
    // Locale-dependent output, so compare with the same Intl call.
    const sameYear = new Date(2026, 10, 2, 9, 0, 0).getTime();
    expect(formatFileTime(sameYear, now)).toBe(
      new Date(sameYear).toLocaleDateString(undefined, { day: "numeric", month: "short" }),
    );
    const lastYear = new Date(2025, 5, 1, 9, 0, 0).getTime();
    expect(formatFileTime(lastYear, now)).toBe(
      new Date(lastYear).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" }),
    );
  });

  it("defaults `now` to the current time", () => {
    expect(formatFileTime(Date.now())).toBe("just now");
  });
});

describe("formatFileTimestamp", () => {
  it("formats an absolute medium date + short time for tooltips", () => {
    const mtime = new Date(2026, 11, 16, 9, 30).getTime();
    expect(formatFileTimestamp(mtime)).toBe(
      new Date(mtime).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }),
    );
  });
});

describe("fileBadgeLabel", () => {
  it("returns the upper-cased extension, at most 4 chars", () => {
    expect(fileBadgeLabel("query.sql")).toBe("SQL");
    expect(fileBadgeLabel("report.final.pdf")).toBe("PDF");
    expect(fileBadgeLabel("component.typescript")).toBe("TYPE");
  });

  it("falls back to FILE without a usable extension", () => {
    // No dot, a leading-dot dotfile, and a trailing dot all have no extension.
    expect(fileBadgeLabel("Makefile")).toBe("FILE");
    expect(fileBadgeLabel(".env")).toBe("FILE");
    expect(fileBadgeLabel("weird.")).toBe("FILE");
  });
});

describe("fileKindTileClass", () => {
  it("maps each kind family to its color, with a neutral default", () => {
    // Kinds that share a family share a tile color.
    const cases: [SessionFileKind, string][] = [
      ["pdf", "bg-red-500/12"],
      ["html", "bg-orange-500/12"],
      ["presentation", "bg-amber-500/14"],
      ["markdown", "bg-sky-500/12"],
      ["text", "bg-sky-500/12"],
      ["document", "bg-sky-500/12"],
      ["csv", "bg-emerald-500/12"],
      ["spreadsheet", "bg-emerald-500/12"],
      ["json", "bg-violet-500/12"],
      ["code", "bg-violet-500/12"],
      ["image", "bg-pink-500/12"],
      ["audio", "bg-indigo-500/12"],
      ["video", "bg-indigo-500/12"],
      ["archive", "bg-yellow-500/14"],
      ["binary", "bg-cc-hover"],
    ];
    for (const [kind, cls] of cases) {
      expect(fileKindTileClass(kind)).toContain(cls);
    }
  });
});

describe("fileKindLabel", () => {
  it("gives a human label per kind; code files use their extension", () => {
    const cases: [SessionFileKind, string][] = [
      ["image", "Image"],
      ["pdf", "PDF document"],
      ["html", "Web page"],
      ["markdown", "Markdown"],
      ["csv", "Table (CSV)"],
      ["json", "JSON"],
      ["text", "Text"],
      ["audio", "Audio"],
      ["video", "Video"],
      ["spreadsheet", "Spreadsheet"],
      ["document", "Document"],
      ["presentation", "Presentation"],
      ["archive", "Archive"],
      ["binary", "File"],
    ];
    for (const [kind, label] of cases) {
      expect(fileKindLabel({ kind, name: "x.bin" })).toBe(label);
    }
    expect(fileKindLabel({ kind: "code", name: "script.py" })).toBe("PY file");
  });
});

describe("isTextKind", () => {
  it("is true only for kinds fetched as text", () => {
    for (const k of ["markdown", "csv", "json", "code", "text", "html"] as SessionFileKind[]) {
      expect(isTextKind(k)).toBe(true);
    }
    for (const k of ["image", "pdf", "audio", "video", "spreadsheet", "document", "presentation", "archive", "binary"] as SessionFileKind[]) {
      expect(isTextKind(k)).toBe(false);
    }
  });
});

// ─── Hooks ──────────────────────────────────────────────────────────────────

describe("useNow", () => {
  it("ticks every interval and clears its timer on unmount", () => {
    // Relative times ("3m ago") depend on this re-render tick.
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 0, 1, 0, 0, 0));
    const { result, unmount } = renderHook(() => useNow(1000));
    const first = result.current;
    expect(first).toBe(Date.now());

    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(result.current).toBe(first + 1000);

    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("useMediaQuery", () => {
  // A controllable MediaQueryList: tests flip `matches` and fire "change".
  function installMatchMedia(initial: boolean) {
    const listeners = new Set<() => void>();
    const state = { matches: initial };
    const mql = {
      get matches() {
        return state.matches;
      },
      media: "",
      addEventListener: vi.fn((_: string, cb: () => void) => listeners.add(cb)),
      removeEventListener: vi.fn((_: string, cb: () => void) => listeners.delete(cb)),
    };
    window.matchMedia = vi.fn(() => mql) as unknown as typeof window.matchMedia;
    return {
      mql,
      listeners,
      set(v: boolean) {
        state.matches = v;
        listeners.forEach((cb) => cb());
      },
    };
  }

  it("returns false with the default (non-matching) test matchMedia", () => {
    const { result } = renderHook(() => useMediaQuery("(min-width: 768px)"));
    expect(result.current).toBe(false);
  });

  it("returns true when the query matches and follows change events", () => {
    // Window resize across the breakpoint fires "change"; the hook re-reads.
    const media = installMatchMedia(true);
    const { result, unmount } = renderHook(() => useMediaQuery("(min-width: 768px)"));
    expect(result.current).toBe(true);
    expect(window.matchMedia).toHaveBeenCalledWith("(min-width: 768px)");

    act(() => media.set(false));
    expect(result.current).toBe(false);
    act(() => media.set(true));
    expect(result.current).toBe(true);

    // Unsubscribes on unmount.
    unmount();
    expect(media.mql.removeEventListener).toHaveBeenCalled();
    expect(media.listeners.size).toBe(0);
  });

  it("returns false where matchMedia is unavailable", () => {
    // Older embedded browsers / SSR-like environments without matchMedia.
    (window as { matchMedia?: unknown }).matchMedia = undefined;
    const { result } = renderHook(() => useMediaQuery("(min-width: 768px)"));
    expect(result.current).toBe(false);
  });
});

describe("refreshSessionFiles", () => {
  it("fetches the listing into the store", async () => {
    const files = [file("a.txt", 2), file("b.txt", 1)];
    mockListSessionFiles.mockResolvedValueOnce({ enabled: true, files });
    await refreshSessionFiles("s1");
    expect(mockListSessionFiles).toHaveBeenCalledWith("s1");
    expect(useStore.getState().sessionFiles.get("s1")).toEqual(files);
  });

  it("treats a missing files array as an empty listing", async () => {
    // Defensive: an older/odd server response without `files` → [].
    mockListSessionFiles.mockResolvedValueOnce({ enabled: false });
    await refreshSessionFiles("s-missing");
    expect(useStore.getState().sessionFiles.get("s-missing")).toEqual([]);
  });

  it("dedupes concurrent calls for the same session", async () => {
    // Dock + top-bar button mount together; only one request may go out.
    const d = deferred<{ enabled: boolean; files: SessionFileEntry[] }>();
    mockListSessionFiles.mockReturnValueOnce(d.promise);
    const p1 = refreshSessionFiles("s-dedupe");
    const p2 = refreshSessionFiles("s-dedupe");
    expect(p2).toBe(p1);
    expect(mockListSessionFiles).toHaveBeenCalledTimes(1);

    d.resolve({ enabled: true, files: [file("x.txt")] });
    await p1;

    // Once settled, the next call fetches again (not cached forever).
    mockListSessionFiles.mockResolvedValueOnce({ enabled: true, files: [] });
    await refreshSessionFiles("s-dedupe");
    expect(mockListSessionFiles).toHaveBeenCalledTimes(2);
    expect(useStore.getState().sessionFiles.get("s-dedupe")).toEqual([]);
  });

  it("does not dedupe across different sessions", async () => {
    mockListSessionFiles.mockResolvedValue({ enabled: true, files: [] });
    await Promise.all([refreshSessionFiles("s-a"), refreshSessionFiles("s-b")]);
    expect(mockListSessionFiles).toHaveBeenCalledTimes(2);
  });

  it("swallows errors and leaves the store untouched", async () => {
    // Session gone / server without the feature: show nothing, never throw.
    mockListSessionFiles.mockRejectedValueOnce(new Error("404"));
    await expect(refreshSessionFiles("s-err")).resolves.toBeUndefined();
    expect(useStore.getState().sessionFiles.has("s-err")).toBe(false);

    // The failed request is not kept in-flight: a retry fetches again.
    mockListSessionFiles.mockResolvedValueOnce({ enabled: true, files: [file("ok.txt")] });
    await refreshSessionFiles("s-err");
    expect(useStore.getState().sessionFiles.get("s-err")).toHaveLength(1);
  });
});

describe("useSessionFiles", () => {
  it("fetches on mount, ensures the auth cookie and returns the store listing", async () => {
    // Exited sessions have no socket, so mount-time fetch is the only source.
    const files = [file("a.txt")];
    mockListSessionFiles.mockResolvedValueOnce({ enabled: true, files });
    const { result } = renderHook(() => useSessionFiles("s-hook"));
    expect(result.current).toEqual([]);
    expect(mockEnsureFileAuthCookie).toHaveBeenCalledTimes(1);
    expect(mockListSessionFiles).toHaveBeenCalledWith("s-hook");
    await waitFor(() => expect(result.current).toEqual(files));
  });

  it("re-renders on later pushes (setSessionFiles) without refetching", async () => {
    mockListSessionFiles.mockResolvedValueOnce({ enabled: true, files: [] });
    const { result } = renderHook(() => useSessionFiles("s-push"));
    await waitFor(() => expect(useStore.getState().sessionFiles.has("s-push")).toBe(true));

    act(() => useStore.getState().setSessionFiles("s-push", [file("new.md")]));
    expect(result.current.map((f) => f.path)).toEqual(["new.md"]);
    expect(mockListSessionFiles).toHaveBeenCalledTimes(1);
  });

  it("returns a stable empty list and does nothing without a session id", () => {
    // Stable reference avoids render loops in consumers that memo on it.
    const { result, rerender } = renderHook(({ id }) => useSessionFiles(id), {
      initialProps: { id: null as string | null | undefined },
    });
    const first = result.current;
    expect(first).toEqual([]);
    rerender({ id: undefined });
    expect(result.current).toBe(first);
    expect(mockListSessionFiles).not.toHaveBeenCalled();
    expect(mockEnsureFileAuthCookie).not.toHaveBeenCalled();
  });

  it("refetches when the session id changes", async () => {
    mockListSessionFiles.mockResolvedValue({ enabled: true, files: [] });
    const { rerender } = renderHook(({ id }) => useSessionFiles(id), { initialProps: { id: "s-one" } });
    rerender({ id: "s-two" });
    await waitFor(() => expect(mockListSessionFiles).toHaveBeenCalledWith("s-two"));
    expect(mockListSessionFiles).toHaveBeenCalledWith("s-one");
  });
});
