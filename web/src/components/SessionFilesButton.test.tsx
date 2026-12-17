// @vitest-environment jsdom
import { render, screen, fireEvent, act, cleanup } from "@testing-library/react";
import "@testing-library/jest-dom";
import { useRef } from "react";
import type { SessionFileEntry } from "../api.js";

// ─── Mocks ──────────────────────────────────────────────────────────────────
// Real store + real api helpers; only the network calls are stubbed. The
// mount-time listing fetch echoes the store so fixtures aren't clobbered.
const mockListSessionFiles = vi.fn();

vi.mock("../api.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api.js")>();
  return {
    ...actual,
    ensureFileAuthCookie: () => Promise.resolve(),
    api: {
      ...actual.api,
      listSessionFiles: (...args: unknown[]) => mockListSessionFiles(...args),
    },
  };
});

import { useStore } from "../store.js";
import { FILES_TAB_MEDIA_QUERY, SessionFilesButton, SessionFilesSheet } from "./SessionFilesButton.js";

function file(path: string, mtime: number, overrides: Partial<SessionFileEntry> = {}): SessionFileEntry {
  return { path, name: path.split("/").pop()!, dir: "", size: 100, mtime, kind: "text", mime: "text/plain", ...overrides };
}

const NOW = Date.now();
const FILES = [file("new.md", NOW, { kind: "markdown" }), file("old.txt", NOW - 60_000)];

function seedFiles(files = FILES, seen: Record<string, number> = { "old.txt": FILES[1].mtime }) {
  useStore.setState({
    sessionFiles: new Map([["s1", files]]),
    seenSessionFiles: new Map([["s1", seen]]),
  });
}

/** matchMedia stub: `wide` = whether the md breakpoint query matches. */
function setWide(wide: boolean) {
  window.matchMedia = ((query: string) => ({
    matches: wide && query === FILES_TAB_MEDIA_QUERY,
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
}

const originalMatchMedia = window.matchMedia;

beforeEach(() => {
  useStore.getState().reset();
  localStorage.clear();
  useStore.getState().setFilesDockOpen(true);
  useStore.getState().setFilesDockAvailable(false);
  useStore.setState({ activeTab: "chat" });
  setWide(true);
  mockListSessionFiles.mockReset();
  mockListSessionFiles.mockImplementation(async (id: string) => ({
    enabled: true,
    files: useStore.getState().sessionFiles.get(id) ?? [],
  }));
});

afterEach(() => {
  cleanup();
  window.matchMedia = originalMatchMedia;
});

describe("SessionFilesButton", () => {
  it("exports the md breakpoint query", () => {
    // TopBar's tab/icon split relies on this matching Tailwind's md:.
    expect(FILES_TAB_MEDIA_QUERY).toBe("(min-width: 768px)");
  });

  it("renders nothing until the session has files", () => {
    const { container } = render(<SessionFilesButton sessionId="s1" />);
    expect(container).toBeEmptyDOMElement();
    expect(mockListSessionFiles).toHaveBeenCalledWith("s1");
  });

  it("renders the tab with file count and new count", () => {
    // Accessible name carries both counts; title summarises the new files.
    seedFiles();
    render(<SessionFilesButton sessionId="s1" />);
    const btn = screen.getByRole("button", { name: "Session files (2, 1 new)" });
    expect(btn).toHaveTextContent("Files2");
    expect(btn).toHaveAttribute("title", "1 new file");
    expect(btn).toHaveClass("md:flex");
  });

  it("uses plural / neutral titles depending on the new count", () => {
    seedFiles(FILES, {});
    const { unmount } = render(<SessionFilesButton sessionId="s1" />);
    expect(screen.getByRole("button", { name: "Session files (2, 2 new)" })).toHaveAttribute("title", "2 new files");
    unmount();

    seedFiles(FILES, { "new.md": FILES[0].mtime, "old.txt": FILES[1].mtime });
    render(<SessionFilesButton sessionId="s1" />);
    expect(screen.getByRole("button", { name: "Session files (2)" })).toHaveAttribute("title", "Files saved in this session");
  });

  it("renders the compact icon variant", () => {
    seedFiles();
    render(<SessionFilesButton sessionId="s1" variant="icon" />);
    const btn = screen.getByRole("button", { name: "Session files (2, 1 new)" });
    expect(btn).toHaveClass("md:hidden");
    expect(btn).toHaveAttribute("aria-haspopup", "dialog");
    expect(btn).toHaveTextContent("2");
  });

  describe("dock mode (chat tab with room for the dock)", () => {
    beforeEach(() => {
      seedFiles();
      useStore.getState().setFilesDockAvailable(true);
    });

    it("toggles the dock instead of opening the sheet", () => {
      render(<SessionFilesButton sessionId="s1" />);
      const btn = screen.getByRole("button", { name: /Session files/ });
      // Dock toggle is not a popup trigger.
      expect(btn).not.toHaveAttribute("aria-haspopup");
      expect(btn).toHaveAttribute("aria-expanded", "true");

      fireEvent.click(btn);
      expect(useStore.getState().filesDockOpen).toBe(false);
      expect(btn).toHaveAttribute("aria-expanded", "false");
      expect(useStore.getState().filesSheetOpen).toBe(false);

      fireEvent.click(btn);
      expect(useStore.getState().filesDockOpen).toBe(true);
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    });

    it("uses the sheet on the Diffs tab even when the dock is available", () => {
      // The dock lives in ChatView; on the Diffs tab there's no dock to toggle.
      useStore.setState({ activeTab: "diff" });
      render(<SessionFilesButton sessionId="s1" />);
      fireEvent.click(screen.getByRole("button", { name: /Session files/ }));
      expect(useStore.getState().filesSheetOpen).toBe(true);
      expect(screen.getByRole("dialog", { name: "Session files" })).toBeInTheDocument();
    });

    it("closes an open sheet when the dock takes over", () => {
      // E.g. the window widens while the sheet is open on the Diffs tab.
      useStore.setState({ activeTab: "diff", filesSheetOpen: true });
      render(<SessionFilesButton sessionId="s1" />);
      expect(screen.getByRole("dialog")).toBeInTheDocument();
      act(() => useStore.setState({ activeTab: "chat" }));
      expect(useStore.getState().filesSheetOpen).toBe(false);
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    });
  });

  describe("sheet mode", () => {
    beforeEach(() => seedFiles());

    it("tab variant opens and closes the popover sheet on wide screens", () => {
      render(<SessionFilesButton sessionId="s1" />);
      const btn = screen.getByRole("button", { name: /Session files/ });
      expect(btn).toHaveAttribute("aria-haspopup", "dialog");
      expect(btn).toHaveAttribute("aria-expanded", "false");

      fireEvent.click(btn);
      expect(btn).toHaveAttribute("aria-expanded", "true");
      expect(screen.getByRole("dialog", { name: "Session files" })).toBeInTheDocument();

      fireEvent.click(btn);
      expect(useStore.getState().filesSheetOpen).toBe(false);
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    });

    it("only the variant matching the breakpoint owns the sheet", () => {
      // TopBar renders both variants; rendering two sheets would stack
      // duplicate dialogs. Wide → tab owns it; narrow → icon owns it.
      useStore.setState({ filesSheetOpen: true });
      const { unmount } = render(
        <>
          <SessionFilesButton sessionId="s1" variant="tab" />
          <SessionFilesButton sessionId="s1" variant="icon" />
        </>,
      );
      expect(screen.getAllByRole("dialog")).toHaveLength(1);
      unmount();

      setWide(false);
      useStore.setState({ filesSheetOpen: true });
      render(<SessionFilesButton sessionId="s1" variant="tab" />);
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      cleanup();

      useStore.setState({ filesSheetOpen: true });
      render(<SessionFilesButton sessionId="s1" variant="icon" />);
      expect(screen.getByRole("dialog", { name: "Session files" })).toBeInTheDocument();
    });

    it("closes the sheet when the last file disappears", () => {
      // Otherwise a stale open flag would pop the sheet open with the next file.
      useStore.setState({ filesSheetOpen: true });
      render(<SessionFilesButton sessionId="s1" />);
      act(() => useStore.getState().setSessionFiles("s1", []));
      expect(useStore.getState().filesSheetOpen).toBe(false);
    });

    it("closes the sheet when switching sessions or unmounting", () => {
      useStore.setState({
        filesSheetOpen: true,
        sessionFiles: new Map([["s1", FILES], ["s2", FILES]]),
      });
      const { rerender, unmount } = render(<SessionFilesButton sessionId="s1" />);
      rerender(<SessionFilesButton sessionId="s2" />);
      expect(useStore.getState().filesSheetOpen).toBe(false);

      useStore.setState({ filesSheetOpen: true });
      unmount();
      expect(useStore.getState().filesSheetOpen).toBe(false);
    });

    it("closes from the sheet's close button", () => {
      render(<SessionFilesButton sessionId="s1" />);
      fireEvent.click(screen.getByRole("button", { name: /Session files/ }));
      fireEvent.click(screen.getByRole("button", { name: "Close files" }));
      expect(useStore.getState().filesSheetOpen).toBe(false);
    });
  });

  it("passes axe accessibility checks", async () => {
    seedFiles();
    const { container } = render(
      <div>
        <SessionFilesButton sessionId="s1" variant="tab" />
        <SessionFilesButton sessionId="s1" variant="icon" />
      </div>,
    );
    const { axe } = await import("vitest-axe");
    expect(await axe(container)).toHaveNoViolations();
  }, 15_000);
});

describe("SessionFilesSheet", () => {
  /** Renders the sheet anchored to a button at a given position. */
  function AnchoredSheet({ onClose, rect }: { onClose: () => void; rect?: Partial<DOMRect> }) {
    const ref = useRef<HTMLButtonElement>(null);
    return (
      <>
        <button
          type="button"
          ref={(el) => {
            ref.current = el;
            if (el && rect) el.getBoundingClientRect = () => ({ left: 0, width: 0, top: 0, height: 0, ...rect }) as DOMRect;
          }}
        >
          anchor
        </button>
        <SessionFilesSheet sessionId="s1" anchorRef={ref} onClose={onClose} />
      </>
    );
  }

  beforeEach(() => seedFiles());

  it("renders a focused dialog with the file list", () => {
    render(<SessionFilesSheet sessionId="s1" onClose={vi.fn()} />);
    const dialog = screen.getByRole("dialog", { name: "Session files" });
    expect(dialog).toHaveAttribute("aria-modal", "true");
    expect(dialog).toHaveFocus();
    expect(screen.getByRole("heading", { name: "Files in this session" })).toBeInTheDocument();
    expect(screen.getAllByRole("listitem")).toHaveLength(2);
    // Without an anchor it falls back to the right edge.
    expect(dialog.className).toContain("sm:right-3");
  });

  it("shows an empty message when there are no files", () => {
    useStore.setState({ sessionFiles: new Map([["s1", []]]) });
    render(<SessionFilesSheet sessionId="s1" onClose={vi.fn()} />);
    expect(screen.getByText("No files in this session.")).toBeInTheDocument();
  });

  it("opens the preview for a clicked file and stops being modal", () => {
    // The sheet stays open behind the preview so files can be checked in a row.
    render(<SessionFilesSheet sessionId="s1" onClose={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: /Preview new\.md/ }));
    expect(useStore.getState().filePreview).toEqual({ sessionId: "s1", path: "new.md" });
    expect(screen.getByTestId("session-files-sheet").querySelector("[role=dialog]")).toHaveAttribute("aria-modal", "false");
  });

  it("closes on Escape, backdrop click and the close button", () => {
    const onClose = vi.fn();
    render(<SessionFilesSheet sessionId="s1" onClose={onClose} />);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
    // Other keys are ignored.
    fireEvent.keyDown(window, { key: "Enter" });
    expect(onClose).toHaveBeenCalledTimes(1);

    const backdrop = screen.getByTestId("session-files-sheet").firstElementChild as HTMLElement;
    fireEvent.click(backdrop);
    expect(onClose).toHaveBeenCalledTimes(2);

    fireEvent.click(screen.getByRole("button", { name: "Close files" }));
    expect(onClose).toHaveBeenCalledTimes(3);
  });

  it("leaves Escape to the preview while it is open", () => {
    // One Escape should close the preview only, not both overlays.
    const onClose = vi.fn();
    useStore.getState().openFilePreview("s1", "new.md");
    render(<SessionFilesSheet sessionId="s1" onClose={onClose} />);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).not.toHaveBeenCalled();
  });

  it("centers under the anchor button, clamped to the viewport", () => {
    // 384px popover centered on the anchor; clamped to 8px from either edge,
    // and re-placed on window resize.
    const originalWidth = window.innerWidth;
    window.innerWidth = 1200;
    const { unmount } = render(<AnchoredSheet onClose={vi.fn()} rect={{ left: 500, width: 100 }} />);
    const dialog = screen.getByRole("dialog");
    expect(dialog.style.getPropertyValue("--sheet-left")).toBe(`${550 - 192}px`);
    expect(dialog.className).toContain("sm:left-[var(--sheet-left)]");

    act(() => {
      window.innerWidth = 600;
      window.dispatchEvent(new Event("resize"));
    });
    expect(dialog.style.getPropertyValue("--sheet-left")).toBe(`${600 - 384 - 8}px`);
    unmount();

    render(<AnchoredSheet onClose={vi.fn()} rect={{ left: 0, width: 20 }} />);
    expect(screen.getByRole("dialog").style.getPropertyValue("--sheet-left")).toBe("8px");
    window.innerWidth = originalWidth;
  });

  it("passes axe accessibility checks", async () => {
    render(<SessionFilesSheet sessionId="s1" onClose={vi.fn()} />);
    const { axe } = await import("vitest-axe");
    // The sheet is portalled to document.body.
    expect(await axe(document.body)).toHaveNoViolations();
  }, 15_000);
});
