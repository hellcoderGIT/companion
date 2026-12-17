// @vitest-environment jsdom
import { render, screen, fireEvent, waitFor, act, cleanup } from "@testing-library/react";
import "@testing-library/jest-dom";
import type { SessionFileEntry } from "../api.js";

// ─── Mocks ──────────────────────────────────────────────────────────────────
// Keep the real api.ts (sessionFileUrl etc.) and only stub the network calls.
const mockDeleteSessionFile = vi.fn();

vi.mock("../api.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api.js")>();
  return {
    ...actual,
    api: {
      ...actual.api,
      deleteSessionFile: (...args: unknown[]) => mockDeleteSessionFile(...args),
    },
  };
});

import { useStore } from "../store.js";
import {
  DeleteFileButton,
  DownloadFileLink,
  SessionFileIcon,
  SessionFilesList,
  deleteSessionFileAndSync,
} from "./SessionFilesList.js";

function file(path: string, mtime: number, overrides: Partial<SessionFileEntry> = {}): SessionFileEntry {
  const name = path.split("/").pop()!;
  const dir = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
  return { path, name, dir, size: 2048, mtime, kind: "text", mime: "text/plain", ...overrides };
}

const NOW = Date.now();
const FILES = [
  file("reports/summary.md", NOW - 60_000, { kind: "markdown", mime: "text/markdown" }),
  file("data.csv", NOW - 3_600_000, { kind: "csv", mime: "text/csv", size: 842 }),
];

beforeEach(() => {
  useStore.getState().reset();
  localStorage.clear();
  mockDeleteSessionFile.mockReset();
});

afterEach(() => {
  vi.useRealTimers();
  cleanup();
});

describe("SessionFilesList", () => {
  it("renders every file with name, folder, size and relative time", () => {
    // Rows show the agent-chosen folder before the size, and a <time> element
    // with a machine-readable dateTime.
    render(<SessionFilesList sessionId="s1" files={FILES} onOpen={vi.fn()} />);
    expect(screen.getByRole("list", { name: "Session files, newest first" })).toBeInTheDocument();
    expect(screen.getAllByRole("listitem")).toHaveLength(2);
    expect(screen.getByText("summary.md")).toBeInTheDocument();
    expect(screen.getByText(/reports\/ · 2\.0 KB/)).toBeInTheDocument();
    expect(screen.getByText(/842 B/)).toBeInTheDocument();
    expect(screen.getByText("1m ago")).toBeInTheDocument();
    expect(screen.getByText("1h ago")).toHaveAttribute("dateTime", new Date(FILES[1].mtime).toISOString());
  });

  it("tags only the newest file as Latest when there are several", () => {
    render(<SessionFilesList sessionId="s1" files={FILES} onOpen={vi.fn()} />);
    expect(screen.getAllByText("Latest")).toHaveLength(1);
    expect(screen.getByRole("button", { name: "Preview reports/summary.md (latest)" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Preview data.csv" })).toBeInTheDocument();
  });

  it("does not show Latest for a single file", () => {
    // With one file there is nothing to disambiguate.
    render(<SessionFilesList sessionId="s1" files={[FILES[0]]} onOpen={vi.fn()} />);
    expect(screen.queryByText("Latest")).not.toBeInTheDocument();
  });

  it("marks files that are new since the seen baseline", () => {
    // Baseline knows only data.csv → summary.md is new and gets "(new)" in
    // its accessible name (the visual dot is aria-hidden).
    useStore.setState({ seenSessionFiles: new Map([["s1", { "data.csv": FILES[1].mtime }]]) });
    render(<SessionFilesList sessionId="s1" files={FILES} onOpen={vi.fn()} />);
    expect(screen.getByRole("button", { name: "Preview reports/summary.md (new) (latest)" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Preview data.csv" })).toBeInTheDocument();
    expect(screen.getByText("summary.md")).toHaveClass("font-semibold");
  });

  it("calls onOpen with the clicked file", () => {
    const onOpen = vi.fn();
    render(<SessionFilesList sessionId="s1" files={FILES} onOpen={onOpen} />);
    fireEvent.click(screen.getByRole("button", { name: /Preview data\.csv/ }));
    expect(onOpen).toHaveBeenCalledWith(FILES[1]);
  });

  it("uses compact row padding in the dock", () => {
    // density="compact" is the dock layout with a floating hover toolbar.
    render(<SessionFilesList sessionId="s1" files={FILES} onOpen={vi.fn()} density="compact" />);
    expect(screen.getAllByRole("listitem")[0]).toHaveClass("pl-1.5");
  });

  it("has a download link and a delete button per row", () => {
    render(<SessionFilesList sessionId="s1" files={FILES} onOpen={vi.fn()} />);
    const link = screen.getByRole("link", { name: "Download data.csv" });
    expect(link).toHaveAttribute("href", "/api/sessions/s1/files/raw/data.csv?download=1");
    expect(link).toHaveAttribute("download", "data.csv");
    expect(screen.getByRole("button", { name: "Delete data.csv" })).toBeInTheDocument();
  });

  it("passes axe accessibility checks", async () => {
    useStore.setState({ seenSessionFiles: new Map([["s1", {}]]) });
    const { container } = render(<SessionFilesList sessionId="s1" files={FILES} onOpen={vi.fn()} />);
    const { axe } = await import("vitest-axe");
    expect(await axe(container)).toHaveNoViolations();
  }, 15_000);
});

// ─── Files written elsewhere ────────────────────────────────────────────────
// The server appends files the session's tools wrote outside its folder
// (origin "written", absolute path, display location in `dir`).

function written(path: string, dir: string, mtime: number, overrides: Partial<SessionFileEntry> = {}): SessionFileEntry {
  return { ...file(path, mtime), dir, origin: "written", ...overrides };
}

const WRITTEN = [
  written("/home/demo/shop/playground/reorder.csv", "playground", NOW - 120_000, { kind: "csv", mime: "text/csv" }),
  written("/home/demo/notes/contacts.md", "~/notes", NOW - 7_200_000, { kind: "markdown", mime: "text/markdown" }),
];

describe("SessionFilesList with files written elsewhere", () => {
  it("shows them in their own labelled group after the session files", () => {
    render(<SessionFilesList sessionId="s1" files={[...FILES, ...WRITTEN]} onOpen={vi.fn()} />);
    const own = screen.getByRole("list", { name: "Session files, newest first" });
    const group = screen.getByRole("region", { name: /Written elsewhere/ });
    expect(group).toHaveTextContent("2");
    const elsewhere = screen.getByRole("list", { name: "Files written elsewhere, newest first" });
    expect(group).toContainElement(elsewhere);
    expect(own.compareDocumentPosition(elsewhere) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // Each group has its own Latest tag; previews name the display location.
    expect(screen.getAllByText("Latest")).toHaveLength(2);
    expect(screen.getByRole("button", { name: "Preview playground/reorder.csv (latest)" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Preview ~/notes/contacts.md" })).toBeInTheDocument();
    expect(screen.getByText(/~\/notes\/ · 2\.0 KB/)).toBeInTheDocument();
  });

  it("shows only the written group when the session folder is empty", () => {
    render(<SessionFilesList sessionId="s1" files={WRITTEN} onOpen={vi.fn()} />);
    expect(screen.queryByRole("list", { name: "Session files, newest first" })).not.toBeInTheDocument();
    expect(screen.getByRole("region", { name: /Written elsewhere/ })).toBeInTheDocument();
  });

  it("downloads through the written-files route and offers Remove instead of Delete", () => {
    render(<SessionFilesList sessionId="s1" files={WRITTEN} onOpen={vi.fn()} />);
    expect(screen.getByRole("link", { name: "Download reorder.csv" })).toHaveAttribute(
      "href",
      "/api/sessions/s1/files/written/raw/home/demo/shop/playground/reorder.csv?download=1",
    );
    expect(screen.getByRole("button", { name: "Remove reorder.csv from the list" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Delete reorder.csv" })).not.toBeInTheDocument();
  });

  it("opens a written file like any other", () => {
    const onOpen = vi.fn();
    render(<SessionFilesList sessionId="s1" files={WRITTEN} onOpen={onOpen} />);
    fireEvent.click(screen.getByRole("button", { name: "Preview ~/notes/contacts.md" }));
    expect(onOpen).toHaveBeenCalledWith(WRITTEN[1]);
  });

  it("passes axe accessibility checks with both groups", async () => {
    useStore.setState({ seenSessionFiles: new Map([["s1", {}]]) });
    const { container } = render(<SessionFilesList sessionId="s1" files={[...FILES, ...WRITTEN]} onOpen={vi.fn()} />);
    const { axe } = await import("vitest-axe");
    expect(await axe(container)).toHaveNoViolations();
  }, 15_000);
});

describe("SessionFileIcon", () => {
  it("shows the extension badge for non-images", () => {
    const { container } = render(<SessionFileIcon sessionId="s1" file={file("q.sql", 1, { kind: "code" })} />);
    expect(screen.getByText("SQL")).toBeInTheDocument();
    expect(container.querySelector("img")).toBeNull();
  });

  it("shows a cache-busted thumbnail for small images and falls back on error", () => {
    // ?v=mtime makes the browser reload the thumbnail when the agent rewrites
    // the image; a broken image falls back to the PNG badge.
    const img = file("chart.png", 1234, { kind: "image", mime: "image/png" });
    const { container } = render(<SessionFileIcon sessionId="s1" file={img} size="lg" />);
    const el = container.querySelector("img")!;
    expect(el).toHaveAttribute("src", "/api/sessions/s1/files/raw/chart.png?v=1234");
    fireEvent.error(el);
    expect(container.querySelector("img")).toBeNull();
    expect(screen.getByText("PNG")).toBeInTheDocument();
  });

  it("skips thumbnails for empty or oversized images", () => {
    // Loading a 50MB image just for a 36px tile would be wasteful.
    const { container, rerender } = render(
      <SessionFileIcon sessionId="s1" file={file("big.png", 1, { kind: "image", size: 50 * 1024 * 1024 })} size="xl" />,
    );
    expect(container.querySelector("img")).toBeNull();
    rerender(<SessionFileIcon sessionId="s1" file={file("empty.png", 1, { kind: "image", size: 0 })} />);
    expect(container.querySelector("img")).toBeNull();
  });
});

describe("DownloadFileLink", () => {
  it("marks the file as seen when clicked", () => {
    // Downloading counts as looking at the file: its "new" dot clears.
    const f = file("out.pdf", 50, { kind: "pdf" });
    useStore.setState({ seenSessionFiles: new Map([["s1", {}]]) });
    render(<DownloadFileLink sessionId="s1" file={f} variant="toolbar" />);
    const link = screen.getByRole("link", { name: "Download out.pdf" });
    // jsdom doesn't navigate; prevent its "not implemented" noise.
    link.addEventListener("click", (e) => e.preventDefault());
    fireEvent.click(link);
    expect(useStore.getState().seenSessionFiles.get("s1")).toEqual({ "out.pdf": 50 });
  });
});

describe("DeleteFileButton", () => {
  const f = file("dir/a b.txt", 10);

  it("requires a second click to delete, then syncs the store", async () => {
    // First click only arms the button; the second deletes and the server's
    // new listing replaces the store's.
    const onDeleted = vi.fn();
    mockDeleteSessionFile.mockResolvedValueOnce({ ok: true, files: [file("other.txt", 1)] });
    render(<DeleteFileButton sessionId="s1" file={f} onDeleted={onDeleted} />);

    fireEvent.click(screen.getByRole("button", { name: "Delete a b.txt" }));
    expect(mockDeleteSessionFile).not.toHaveBeenCalled();
    const confirm = screen.getByRole("button", { name: "Confirm delete a b.txt" });
    expect(confirm).toHaveTextContent("Delete?");

    fireEvent.click(confirm);
    await waitFor(() => expect(onDeleted).toHaveBeenCalledTimes(1));
    expect(mockDeleteSessionFile).toHaveBeenCalledWith("s1", "dir/a b.txt");
    expect(useStore.getState().sessionFiles.get("s1")?.map((x) => x.path)).toEqual(["other.txt"]);
    expect(screen.getByRole("button", { name: "Delete a b.txt" })).toBeInTheDocument();
  });

  it("shows a busy state while deleting", async () => {
    let resolve!: (v: unknown) => void;
    mockDeleteSessionFile.mockReturnValueOnce(new Promise((r) => { resolve = r; }));
    render(<DeleteFileButton sessionId="s1" file={f} />);
    fireEvent.click(screen.getByRole("button", { name: "Delete a b.txt" }));
    fireEvent.click(screen.getByRole("button", { name: "Confirm delete a b.txt" }));
    const busy = await screen.findByText("Deleting…");
    expect(busy.closest("button")).toBeDisabled();
    await act(async () => resolve({ ok: true, files: [] }));
  });

  it("reports a failed delete and lets the user retry", async () => {
    // A server error disarms the button and flags it, without calling onDeleted.
    const onDeleted = vi.fn();
    mockDeleteSessionFile.mockRejectedValueOnce(new Error("EACCES"));
    render(<DeleteFileButton sessionId="s1" file={f} onDeleted={onDeleted} variant="toolbar" />);
    fireEvent.click(screen.getByRole("button", { name: "Delete a b.txt" }));
    fireEvent.click(screen.getByRole("button", { name: "Confirm delete a b.txt" }));
    const retry = await screen.findByRole("button", { name: "Delete a b.txt failed, try again" });
    expect(retry).toHaveAttribute("title", "Delete failed. Try again");
    expect(onDeleted).not.toHaveBeenCalled();
    // Arming again clears the failure flag.
    fireEvent.click(retry);
    expect(screen.getByRole("button", { name: "Confirm delete a b.txt" })).toBeInTheDocument();
  });

  it("disarms itself after 4 seconds", () => {
    // A stray tap must not leave a loaded delete button behind.
    vi.useFakeTimers();
    render(<DeleteFileButton sessionId="s1" file={f} />);
    fireEvent.click(screen.getByRole("button", { name: "Delete a b.txt" }));
    expect(screen.getByRole("button", { name: "Confirm delete a b.txt" })).toBeInTheDocument();
    act(() => {
      vi.advanceTimersByTime(4000);
    });
    expect(screen.getByRole("button", { name: "Delete a b.txt" })).toBeInTheDocument();
  });

  it("starts disarmed when a different file takes its slot", () => {
    // Preview navigation reuses the same button instance for the next file.
    const { rerender } = render(<DeleteFileButton sessionId="s1" file={f} />);
    fireEvent.click(screen.getByRole("button", { name: "Delete a b.txt" }));
    rerender(<DeleteFileButton sessionId="s1" file={file("next.txt", 2)} />);
    expect(screen.getByRole("button", { name: "Delete next.txt" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Confirm delete/ })).not.toBeInTheDocument();
  });
});

describe("DeleteFileButton for a file written elsewhere", () => {
  // These files live in the user's own folders: one click removes the entry
  // from the list and the server never deletes the file.
  const w = written("/home/demo/out/a.csv", "~/out", 10);

  it("removes from the list on the first click", async () => {
    const onDeleted = vi.fn();
    mockDeleteSessionFile.mockResolvedValueOnce({ ok: true, files: [] });
    render(<DeleteFileButton sessionId="s1" file={w} onDeleted={onDeleted} />);
    const button = screen.getByRole("button", { name: "Remove a.csv from the list" });
    expect(button).toHaveAttribute("title", "Remove from list (the file itself stays)");
    fireEvent.click(button);
    await waitFor(() => expect(onDeleted).toHaveBeenCalledTimes(1));
    expect(mockDeleteSessionFile).toHaveBeenCalledWith("s1", "/home/demo/out/a.csv");
    expect(useStore.getState().sessionFiles.get("s1")).toEqual([]);
  });

  it("flags a failed removal and allows a retry", async () => {
    mockDeleteSessionFile.mockRejectedValueOnce(new Error("offline"));
    render(<DeleteFileButton sessionId="s1" file={w} variant="toolbar" />);
    fireEvent.click(screen.getByRole("button", { name: "Remove a.csv from the list" }));
    const retry = await screen.findByRole("button", { name: "Removing a.csv from the list failed, try again" });
    expect(retry).toHaveAttribute("title", "Couldn't remove it. Try again");
    expect(retry).toHaveClass("w-8");
  });

  it("passes axe accessibility checks", async () => {
    const { container } = render(<DeleteFileButton sessionId="s1" file={w} />);
    const { axe } = await import("vitest-axe");
    expect(await axe(container)).toHaveNoViolations();
  });
});

describe("deleteSessionFileAndSync", () => {
  it("stores an empty listing when the response has no files", async () => {
    mockDeleteSessionFile.mockResolvedValueOnce({ ok: true });
    await deleteSessionFileAndSync("s1", "a.txt");
    expect(useStore.getState().sessionFiles.get("s1")).toEqual([]);
  });
});
