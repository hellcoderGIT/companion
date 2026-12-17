// @vitest-environment jsdom
import { useStore } from "../store.js";
import { isSessionFileNew } from "./session-files-slice.js";
import type { SessionFileEntry } from "../../server/session-files.js";

// Tests for the session-files slice: the per-session file listing pushed by
// the server, the "seen" baseline persisted in localStorage, and the UI flags
// shared by the Files dock, sheet and preview modal.

function file(path: string, mtime: number, overrides: Partial<SessionFileEntry> = {}): SessionFileEntry {
  const name = path.split("/").pop() ?? path;
  const dir = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
  return { path, name, dir, size: 100, mtime, kind: "text", mime: "text/plain", ...overrides };
}

const SEEN_KEY = (id: string) => `cc-session-files-seen:${id}`;

/**
 * Make a localStorage method throw. jsdom's Storage methods live on
 * Storage.prototype; the Map-based polyfill from test-setup has them as own
 * properties, so spy wherever the method actually lives.
 */
function breakStorage(method: "getItem" | "setItem") {
  const target = typeof Storage !== "undefined" && localStorage instanceof Storage ? Storage.prototype : localStorage;
  return vi.spyOn(target, method).mockImplementation(() => {
    throw new Error("storage unavailable");
  });
}

beforeEach(() => {
  useStore.getState().reset();
  localStorage.clear();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("setSessionFiles", () => {
  it("stores the listing per session", () => {
    // The listing is stored verbatim under its session id; other sessions are untouched.
    const files = [file("a.txt", 2), file("b.txt", 1)];
    useStore.getState().setSessionFiles("s1", files);
    expect(useStore.getState().sessionFiles.get("s1")).toEqual(files);
    expect(useStore.getState().sessionFiles.has("s2")).toBe(false);
  });

  it("makes the first listing the seen baseline and persists it", () => {
    // Files that already exist when the browser first sees a session are not
    // "new": the first listing becomes the baseline, saved to localStorage.
    useStore.getState().setSessionFiles("s1", [file("a.txt", 10), file("dir/b.md", 20)]);

    const seen = useStore.getState().seenSessionFiles.get("s1");
    expect(seen).toEqual({ "a.txt": 10, "dir/b.md": 20 });
    expect(JSON.parse(localStorage.getItem(SEEN_KEY("s1"))!)).toEqual({ "a.txt": 10, "dir/b.md": 20 });
    for (const f of useStore.getState().sessionFiles.get("s1")!) {
      expect(isSessionFileNew(seen, f)).toBe(false);
    }
  });

  it("flags files added or changed after the baseline as new", () => {
    // Later listings keep the baseline, so a newly added file and a rewritten
    // (newer mtime) file are both "new"; the untouched one is not.
    useStore.getState().setSessionFiles("s1", [file("a.txt", 10), file("b.txt", 20)]);
    useStore.getState().setSessionFiles("s1", [file("c.txt", 30), file("b.txt", 25), file("a.txt", 10)]);

    const seen = useStore.getState().seenSessionFiles.get("s1");
    // Baseline unchanged by the second listing.
    expect(seen).toEqual({ "a.txt": 10, "b.txt": 20 });
    const [c, b, a] = useStore.getState().sessionFiles.get("s1")!;
    expect(isSessionFileNew(seen, c)).toBe(true);
    expect(isSessionFileNew(seen, b)).toBe(true);
    expect(isSessionFileNew(seen, a)).toBe(false);
  });

  it("an empty first listing is a baseline too, so the first file saved later is new", () => {
    // A session with no files yet still gets a (empty) baseline; the file the
    // agent saves afterwards must be flagged.
    useStore.getState().setSessionFiles("s1", []);
    expect(useStore.getState().seenSessionFiles.get("s1")).toEqual({});
    useStore.getState().setSessionFiles("s1", [file("report.pdf", 5)]);
    const seen = useStore.getState().seenSessionFiles.get("s1");
    expect(isSessionFileNew(seen, file("report.pdf", 5))).toBe(true);
  });

  it("loads a persisted seen map instead of re-baselining (e.g. after a reload)", () => {
    // A seen map from a previous page load wins over the new listing, so files
    // that appeared while the tab was closed still show as new.
    localStorage.setItem(SEEN_KEY("s1"), JSON.stringify({ "a.txt": 10 }));
    useStore.getState().setSessionFiles("s1", [file("a.txt", 10), file("b.txt", 20)]);

    const seen = useStore.getState().seenSessionFiles.get("s1");
    expect(seen).toEqual({ "a.txt": 10 });
    expect(isSessionFileNew(seen, file("b.txt", 20))).toBe(true);
    // The persisted map is not overwritten by the listing.
    expect(JSON.parse(localStorage.getItem(SEEN_KEY("s1"))!)).toEqual({ "a.txt": 10 });
  });

  it("re-baselines when the persisted seen map is corrupt or not an object", () => {
    // Unparseable JSON and non-object JSON are both ignored (treated as no
    // baseline), so the current listing becomes the new baseline.
    localStorage.setItem(SEEN_KEY("bad-json"), "{not json");
    useStore.getState().setSessionFiles("bad-json", [file("a.txt", 1)]);
    expect(useStore.getState().seenSessionFiles.get("bad-json")).toEqual({ "a.txt": 1 });

    localStorage.setItem(SEEN_KEY("scalar"), "42");
    useStore.getState().setSessionFiles("scalar", [file("b.txt", 2)]);
    expect(useStore.getState().seenSessionFiles.get("scalar")).toEqual({ "b.txt": 2 });
  });

  it("keeps working when localStorage.setItem throws (quota exceeded)", () => {
    // Persisting the baseline is best-effort: a storage failure must not
    // break the listing update.
    const setItem = breakStorage("setItem");
    expect(() => useStore.getState().setSessionFiles("s1", [file("a.txt", 1)])).not.toThrow();
    expect(setItem).toHaveBeenCalled();
    expect(useStore.getState().sessionFiles.get("s1")).toHaveLength(1);
    expect(useStore.getState().seenSessionFiles.get("s1")).toEqual({ "a.txt": 1 });
  });
});

describe("markSessionFilesSeen", () => {
  it("records newer mtimes and persists them", () => {
    // Opening a new/changed file clears its "new" flag and saves the update.
    useStore.getState().setSessionFiles("s1", [file("a.txt", 10)]);
    const listing = [file("b.txt", 30), file("a.txt", 20)];
    useStore.getState().setSessionFiles("s1", listing);

    useStore.getState().markSessionFilesSeen("s1", [listing[0]]);
    const seen = useStore.getState().seenSessionFiles.get("s1");
    expect(seen).toEqual({ "a.txt": 10, "b.txt": 30 });
    expect(isSessionFileNew(seen, listing[0])).toBe(false);
    // a.txt was rewritten and not looked at yet → still new.
    expect(isSessionFileNew(seen, listing[1])).toBe(true);
    expect(JSON.parse(localStorage.getItem(SEEN_KEY("s1"))!)).toEqual({ "a.txt": 10, "b.txt": 30 });
  });

  it("prunes entries for files that no longer exist", () => {
    // The seen map must not grow forever: paths missing from the current
    // listing are dropped whenever something is marked seen.
    useStore.getState().setSessionFiles("s1", [file("old.txt", 1), file("keep.txt", 2)]);
    useStore.getState().setSessionFiles("s1", [file("new.txt", 3), file("keep.txt", 2)]);

    useStore.getState().markSessionFilesSeen("s1", [file("new.txt", 3)]);
    expect(useStore.getState().seenSessionFiles.get("s1")).toEqual({ "keep.txt": 2, "new.txt": 3 });
  });

  it("does not prune when there is no listing for the session", () => {
    // Without a listing we can't tell which paths are gone, so nothing is dropped.
    localStorage.setItem(SEEN_KEY("s1"), JSON.stringify({ "x.txt": 1 }));
    useStore.getState().markSessionFilesSeen("s1", [file("y.txt", 2)]);
    expect(useStore.getState().seenSessionFiles.get("s1")).toEqual({ "x.txt": 1, "y.txt": 2 });
  });

  it("is a no-op when nothing changed and the session is already tracked", () => {
    // Re-marking an already-seen version must not create a new state object
    // (avoids needless re-renders) nor rewrite localStorage.
    useStore.getState().setSessionFiles("s1", [file("a.txt", 10)]);
    const before = useStore.getState().seenSessionFiles;
    const target = typeof Storage !== "undefined" && localStorage instanceof Storage ? Storage.prototype : localStorage;
    const setItem = vi.spyOn(target, "setItem");

    useStore.getState().markSessionFilesSeen("s1", [file("a.txt", 10)]);
    // An older mtime than what was seen doesn't count either.
    useStore.getState().markSessionFilesSeen("s1", [file("a.txt", 5)]);

    expect(useStore.getState().seenSessionFiles).toBe(before);
    expect(setItem).not.toHaveBeenCalled();
  });

  it("starts from the persisted map, or from scratch, when the session isn't tracked yet", () => {
    // Untracked session with a persisted map: merges into it.
    localStorage.setItem(SEEN_KEY("s1"), JSON.stringify({ "a.txt": 1 }));
    useStore.getState().markSessionFilesSeen("s1", [file("a.txt", 1)]);
    // Nothing changed, but the session wasn't in the store yet → now it is.
    expect(useStore.getState().seenSessionFiles.get("s1")).toEqual({ "a.txt": 1 });

    // Untracked session without persisted data: starts from an empty map.
    useStore.getState().markSessionFilesSeen("s2", [file("b.txt", 7)]);
    expect(useStore.getState().seenSessionFiles.get("s2")).toEqual({ "b.txt": 7 });
    expect(JSON.parse(localStorage.getItem(SEEN_KEY("s2"))!)).toEqual({ "b.txt": 7 });
  });
});

describe("isSessionFileNew", () => {
  it("is false without a baseline, true for unseen paths and newer mtimes", () => {
    // No baseline yet → nothing can be new.
    expect(isSessionFileNew(undefined, file("a.txt", 1))).toBe(false);
    // Unknown path → new; same/older mtime → not new; newer mtime → new.
    expect(isSessionFileNew({}, file("a.txt", 1))).toBe(true);
    expect(isSessionFileNew({ "a.txt": 5 }, file("a.txt", 5))).toBe(false);
    expect(isSessionFileNew({ "a.txt": 5 }, file("a.txt", 4))).toBe(false);
    expect(isSessionFileNew({ "a.txt": 5 }, file("a.txt", 6))).toBe(true);
  });
});

describe("preview / sheet / dock UI state", () => {
  it("openFilePreview and closeFilePreview set and clear the target", () => {
    // The preview modal is driven entirely by this target.
    useStore.getState().openFilePreview("s1", "dir/a.txt");
    expect(useStore.getState().filePreview).toEqual({ sessionId: "s1", path: "dir/a.txt" });
    useStore.getState().closeFilePreview();
    expect(useStore.getState().filePreview).toBeNull();
  });

  it("setFilesSheetOpen toggles the sheet flag", () => {
    useStore.getState().setFilesSheetOpen(true);
    expect(useStore.getState().filesSheetOpen).toBe(true);
    useStore.getState().setFilesSheetOpen(false);
    expect(useStore.getState().filesSheetOpen).toBe(false);
  });

  it("setFilesDockOpen updates state and persists the preference", () => {
    // The dock open/closed preference survives reloads via cc-files-dock-open.
    useStore.getState().setFilesDockOpen(false);
    expect(useStore.getState().filesDockOpen).toBe(false);
    expect(localStorage.getItem("cc-files-dock-open")).toBe("0");
    useStore.getState().setFilesDockOpen(true);
    expect(useStore.getState().filesDockOpen).toBe(true);
    expect(localStorage.getItem("cc-files-dock-open")).toBe("1");
  });

  it("setFilesDockOpen still updates state when localStorage throws", () => {
    breakStorage("setItem");
    useStore.getState().setFilesDockOpen(false);
    expect(useStore.getState().filesDockOpen).toBe(false);
  });

  it("setFilesDockAvailable only updates the store when the value changes", () => {
    // ChatView calls this on every resize; same-value calls must not notify
    // subscribers (would re-render the top bar on every resize tick).
    useStore.getState().setFilesDockAvailable(false);
    const listener = vi.fn();
    const unsub = useStore.subscribe(listener);
    useStore.getState().setFilesDockAvailable(false);
    expect(listener).not.toHaveBeenCalled();
    useStore.getState().setFilesDockAvailable(true);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(useStore.getState().filesDockAvailable).toBe(true);
    unsub();
    useStore.getState().setFilesDockAvailable(false);
  });
});

describe("initial dock preference", () => {
  it("reads cc-files-dock-open when the store is created", async () => {
    // A persisted "0" starts the dock collapsed; anything else starts open.
    localStorage.setItem("cc-files-dock-open", "0");
    vi.resetModules();
    const closed = await import("../store.js");
    expect(closed.useStore.getState().filesDockOpen).toBe(false);

    localStorage.removeItem("cc-files-dock-open");
    vi.resetModules();
    const open = await import("../store.js");
    expect(open.useStore.getState().filesDockOpen).toBe(true);
  });

  it("defaults to open when localStorage.getItem throws", async () => {
    breakStorage("getItem");
    vi.resetModules();
    const mod = await import("./session-files-slice.js");
    // Build the slice directly so other slices' storage reads don't interfere.
    const slice = mod.createSessionFilesSlice(vi.fn(), vi.fn() as never, {} as never);
    expect(slice.filesDockOpen).toBe(true);
  });
});

describe("reset", () => {
  it("clears session files, seen maps, preview and sheet state", () => {
    // Logging out / resetting the store must not leak another session's files.
    useStore.getState().setSessionFiles("s1", [file("a.txt", 1)]);
    useStore.getState().openFilePreview("s1", "a.txt");
    useStore.getState().setFilesSheetOpen(true);

    useStore.getState().reset();

    const s = useStore.getState();
    expect(s.sessionFiles.size).toBe(0);
    expect(s.seenSessionFiles.size).toBe(0);
    expect(s.filePreview).toBeNull();
    expect(s.filesSheetOpen).toBe(false);
  });
});
