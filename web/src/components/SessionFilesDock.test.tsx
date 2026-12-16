// @vitest-environment jsdom
import { render, screen, fireEvent, waitFor, cleanup } from "@testing-library/react";
import "@testing-library/jest-dom";
import type { SessionFileEntry } from "../api.js";

// ─── Mocks ──────────────────────────────────────────────────────────────────
// Real store + real api helpers; only the network calls are stubbed. The
// mount-time listing fetch echoes whatever the test put in the store, so it
// doesn't clobber the fixture.
const mockListSessionFiles = vi.fn();
const mockDeleteSessionFile = vi.fn();

vi.mock("../api.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api.js")>();
  return {
    ...actual,
    ensureFileAuthCookie: () => Promise.resolve(),
    api: {
      ...actual.api,
      listSessionFiles: (...args: unknown[]) => mockListSessionFiles(...args),
      deleteSessionFile: (...args: unknown[]) => mockDeleteSessionFile(...args),
    },
  };
});

import { useStore } from "../store.js";
import { FILES_DOCK_MIN_CONTAINER_WIDTH, SessionFilesDock } from "./SessionFilesDock.js";

function file(path: string, mtime: number, overrides: Partial<SessionFileEntry> = {}): SessionFileEntry {
  return { path, name: path.split("/").pop()!, dir: "", size: 100, mtime, kind: "text", mime: "text/plain", ...overrides };
}

const NOW = Date.now();
const FILES = [file("new.md", NOW, { kind: "markdown" }), file("old.txt", NOW - 60_000)];

/** Store fixture: two files, baseline knows only old.txt → one new file. */
function seedFiles(files = FILES, seen: Record<string, number> = { "old.txt": FILES[1].mtime }) {
  useStore.setState({
    sessionFiles: new Map([["s1", files]]),
    seenSessionFiles: new Map([["s1", seen]]),
  });
}

beforeEach(() => {
  useStore.getState().reset();
  localStorage.clear();
  useStore.getState().setFilesDockOpen(true);
  mockListSessionFiles.mockReset();
  mockListSessionFiles.mockImplementation(async (id: string) => ({
    enabled: true,
    files: useStore.getState().sessionFiles.get(id) ?? [],
  }));
  mockDeleteSessionFile.mockReset();
});

afterEach(() => {
  cleanup();
});

describe("SessionFilesDock", () => {
  it("exports the container width the dock needs", () => {
    // ChatView uses this to decide whether the gutter can hold the dock.
    expect(FILES_DOCK_MIN_CONTAINER_WIDTH).toBe(1440);
  });

  it("renders nothing while the session has no files, but fetches the listing", async () => {
    const { container } = render(<SessionFilesDock sessionId="s1" />);
    expect(container).toBeEmptyDOMElement();
    await waitFor(() => expect(mockListSessionFiles).toHaveBeenCalledWith("s1"));
    expect(container).toBeEmptyDOMElement();
  });

  it("renders the open dock with count, new badge and the file list", () => {
    seedFiles();
    render(<SessionFilesDock sessionId="s1" />);
    const dock = screen.getByRole("complementary", { name: "Session files" });
    expect(dock).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Files" })).toBeInTheDocument();
    expect(screen.getByText("2")).toBeInTheDocument();
    expect(screen.getByText("1 new")).toBeInTheDocument();
    expect(screen.getByText("Saved by the agent · newest first")).toBeInTheDocument();
    expect(screen.getByRole("list", { name: "Session files, newest first" })).toBeInTheDocument();
  });

  it("omits the new badge when everything has been seen", () => {
    seedFiles(FILES, { "new.md": FILES[0].mtime, "old.txt": FILES[1].mtime });
    render(<SessionFilesDock sessionId="s1" />);
    expect(screen.queryByText(/new$/)).not.toBeInTheDocument();
  });

  it("opens the preview for a clicked file", () => {
    seedFiles();
    render(<SessionFilesDock sessionId="s1" />);
    fireEvent.click(screen.getByRole("button", { name: /Preview old\.txt/ }));
    expect(useStore.getState().filePreview).toEqual({ sessionId: "s1", path: "old.txt" });
  });

  it("collapses to a pill and expands again, persisting the preference", () => {
    // The open/closed choice is a user preference stored in localStorage.
    seedFiles();
    render(<SessionFilesDock sessionId="s1" />);
    const hide = screen.getByRole("button", { name: "Hide session files" });
    expect(hide).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(hide);

    expect(useStore.getState().filesDockOpen).toBe(false);
    expect(localStorage.getItem("cc-files-dock-open")).toBe("0");
    expect(screen.queryByRole("complementary")).not.toBeInTheDocument();
    const pill = screen.getByRole("button", { name: "Show session files (2, 1 new)" });
    expect(pill).toHaveAttribute("aria-expanded", "false");

    fireEvent.click(pill);
    expect(useStore.getState().filesDockOpen).toBe(true);
    expect(screen.getByRole("complementary", { name: "Session files" })).toBeInTheDocument();
  });

  it("collapsed pill omits the new count when nothing is new", () => {
    seedFiles(FILES, { "new.md": FILES[0].mtime, "old.txt": FILES[1].mtime });
    useStore.getState().setFilesDockOpen(false);
    render(<SessionFilesDock sessionId="s1" />);
    expect(screen.getByRole("button", { name: "Show session files (2)" })).toBeInTheDocument();
  });

  it("passes axe accessibility checks when open", async () => {
    seedFiles();
    const { container } = render(<SessionFilesDock sessionId="s1" />);
    const { axe } = await import("vitest-axe");
    expect(await axe(container)).toHaveNoViolations();
  }, 15_000);

  it("passes axe accessibility checks when collapsed", async () => {
    seedFiles();
    useStore.getState().setFilesDockOpen(false);
    const { container } = render(<SessionFilesDock sessionId="s1" />);
    const { axe } = await import("vitest-axe");
    expect(await axe(container)).toHaveNoViolations();
  }, 15_000);
});
