// @vitest-environment jsdom
import { lazy, Suspense } from "react";
import { render, screen, fireEvent, waitFor, act, cleanup } from "@testing-library/react";
import "@testing-library/jest-dom";
import type { SessionFileEntry } from "../api.js";

// ─── Mocks ──────────────────────────────────────────────────────────────────

const mockFetchSessionFileText = vi.fn();
const mockDeleteSessionFile = vi.fn();

// Real sessionFileUrl etc.; only the network calls are stubbed.
vi.mock("../api.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api.js")>();
  return {
    ...actual,
    fetchSessionFileText: (...args: unknown[]) => mockFetchSessionFileText(...args),
    api: {
      ...actual.api,
      deleteSessionFile: (...args: unknown[]) => mockDeleteSessionFile(...args),
    },
  };
});

// CodeMirror needs real layout APIs jsdom lacks; a stub that renders the value
// (inside .cm-editor, like the real one) is enough to check what we pass it.
let lastCodeMirrorProps: Record<string, unknown> | null = null;
vi.mock("@uiw/react-codemirror", () => ({
  default: (props: { value?: string }) => {
    lastCodeMirrorProps = props;
    return (
      <div className="cm-editor" data-testid="code-viewer">
        <pre className="cm-content">{props.value}</pre>
      </div>
    );
  },
}));

import { useStore } from "../store.js";
import { SessionFilePreview, detectDelimiter, parseCsv } from "./SessionFilePreview.js";

// ─── Fixtures ───────────────────────────────────────────────────────────────

function file(path: string, kind: SessionFileEntry["kind"], overrides: Partial<SessionFileEntry> = {}): SessionFileEntry {
  const name = path.split("/").pop()!;
  const dir = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
  return { path, name, dir, size: 2048, mtime: Date.now() - 60_000, kind, mime: "application/octet-stream", ...overrides };
}

/** Put files in the store (all seen) and open the preview on `path`. */
function openPreview(files: SessionFileEntry[], path: string, sessionId = "s1") {
  useStore.setState({
    sessionFiles: new Map([[sessionId, files]]),
    seenSessionFiles: new Map([[sessionId, Object.fromEntries(files.map((f) => [f.path, f.mtime]))]]),
    filePreview: { sessionId, path },
  });
}

function textResult(text: string, truncated = false) {
  return Promise.resolve({ text, truncated });
}

const dialog = () => screen.getByRole("dialog", { name: /Preview of|File preview/ });

/**
 * Browser key events target the focused element (the dialog after open, or
 * body), never `window`, so dispatch there and let it bubble to the
 * window-level listener.
 */
function press(key: string) {
  fireEvent.keyDown(document.activeElement ?? document.body, { key });
}

beforeEach(() => {
  useStore.getState().reset();
  localStorage.clear();
  useStore.setState({ darkMode: false });
  mockFetchSessionFileText.mockReset();
  mockFetchSessionFileText.mockImplementation(() => textResult("hello"));
  mockDeleteSessionFile.mockReset();
  lastCodeMirrorProps = null;
});

afterEach(() => {
  cleanup();
});

// ─── CSV helpers ────────────────────────────────────────────────────────────

describe("detectDelimiter", () => {
  it("uses tab for .tsv files regardless of content", () => {
    expect(detectDelimiter("a,b,c", true)).toBe("\t");
  });

  it("picks the most frequent delimiter on the first line", () => {
    // German Excel exports use ";"; only the header line is inspected.
    expect(detectDelimiter("a;b;c\n1,2,3,4,5", false)).toBe(";");
    expect(detectDelimiter("a,b,c\n1;2", false)).toBe(",");
    expect(detectDelimiter("a\tb\tc", false)).toBe("\t");
    expect(detectDelimiter("a|b|c", false)).toBe("|");
  });

  it("falls back to comma when the first line has no delimiter", () => {
    expect(detectDelimiter("single\n1;2;3", false)).toBe(",");
    expect(detectDelimiter("", false)).toBe(",");
  });
});

describe("parseCsv", () => {
  it("parses simple rows, with or without a trailing newline", () => {
    expect(parseCsv("a,b\n1,2\n", ",")).toEqual({ rows: [["a", "b"], ["1", "2"]], truncated: false });
    expect(parseCsv("a,b\n1,2", ",")).toEqual({ rows: [["a", "b"], ["1", "2"]], truncated: false });
  });

  it("handles RFC 4180 quoting: delimiters, newlines and escaped quotes inside quotes", () => {
    const csv = 'name,note\n"Doe, J","said ""hi""\nthen left"\n';
    expect(parseCsv(csv, ",").rows).toEqual([
      ["name", "note"],
      ["Doe, J", 'said "hi"\nthen left'],
    ]);
  });

  it("treats a quote in the middle of an unquoted field literally", () => {
    // Only a quote at the start of a field opens a quoted section.
    expect(parseCsv('5" screen,x', ",").rows).toEqual([['5" screen', "x"]]);
  });

  it("accepts CRLF and bare CR line endings and keeps empty fields", () => {
    expect(parseCsv("a,b\r\n1,\r\n", ",").rows).toEqual([["a", "b"], ["1", ""]]);
    expect(parseCsv("a\rb", ",").rows).toEqual([["a"], ["b"]]);
  });

  it("strips a UTF-8 BOM and honours the given delimiter", () => {
    // Excel adds a BOM; it must not end up in the first header cell.
    expect(parseCsv("﻿h1;h2\nx;y", ";").rows).toEqual([["h1", "h2"], ["x", "y"]]);
  });

  it("returns no rows for empty input", () => {
    expect(parseCsv("", ",")).toEqual({ rows: [], truncated: false });
    expect(parseCsv("﻿", ",")).toEqual({ rows: [], truncated: false });
  });

  it("does not report truncation when exactly maxRows body rows end with a newline", () => {
    // Regression: the limit check used to fire right after the last row's
    // newline, flagging a complete file (header + maxRows rows + trailing
    // newline) as cut off.
    expect(parseCsv("h\n1\n2\n", ",", 2)).toEqual({ rows: [["h"], ["1"], ["2"]], truncated: false });
    expect(parseCsv("h\r\n1\r\n2\r\n", ",", 2)).toEqual({ rows: [["h"], ["1"], ["2"]], truncated: false });
    // One more data row beyond the limit is real truncation.
    expect(parseCsv("h\n1\n2\n3", ",", 2).truncated).toBe(true);
  });

  it("stops after maxRows body rows and reports truncation", () => {
    // maxRows counts body rows: header + maxRows rows are kept.
    const { rows, truncated } = parseCsv("h\n1\n2\n3\n4\n", ",", 2);
    expect(truncated).toBe(true);
    expect(rows).toEqual([["h"], ["1"], ["2"]]);
  });
});

// ─── Modal ──────────────────────────────────────────────────────────────────

describe("SessionFilePreview", () => {
  it("renders nothing without a preview target", () => {
    const { container } = render(<SessionFilePreview />);
    expect(container).toBeEmptyDOMElement();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("can be lazy-loaded the way App does", async () => {
    // App.tsx imports the modal with React.lazy to keep it off the main bundle.
    const Lazy = lazy(() => import("./SessionFilePreview.js").then((m) => ({ default: m.SessionFilePreview })));
    openPreview([file("a.png", "image")], "a.png");
    render(<Suspense fallback={null}><Lazy /></Suspense>);
    // This asserts that the modal can be lazy-loaded, not how fast. On shared
    // CI runners the Suspense resolve plus the first accessible-name role
    // scan of the dialog has taken ~1.2s, just past findBy's 1s default.
    expect(
      await screen.findByRole("dialog", { name: "Preview of a.png" }, { timeout: 5000 }),
    ).toBeInTheDocument();
  });

  it("shows the header: name, kind, size, time, Latest, folder and position", () => {
    const files = [file("out/report.md", "markdown"), file("b.txt", "text"), file("c.txt", "text")];
    openPreview(files, "out/report.md");
    render(<SessionFilePreview />);
    expect(dialog()).toHaveAttribute("aria-modal", "true");
    expect(screen.getByRole("heading", { name: "report.md" })).toHaveAttribute("title", "out/report.md");
    expect(screen.getByText(/Markdown · 2\.0 KB ·/)).toBeInTheDocument();
    expect(screen.getByText("modified 1m ago")).toBeInTheDocument();
    expect(screen.getByText("· Latest", { exact: false })).toBeInTheDocument();
    expect(screen.getByText("· out/", { exact: false })).toBeInTheDocument();
    // Counter appears in the desktop header and the mobile pager.
    expect(screen.getAllByText("1 / 3")).toHaveLength(2);
  });

  it("focuses the dialog on open and restores focus on close", () => {
    // Keyboard users land in the modal and get back to where they were.
    const trigger = document.createElement("button");
    trigger.textContent = "trigger";
    document.body.appendChild(trigger);
    trigger.focus();

    openPreview([file("a.png", "image")], "a.png");
    render(<SessionFilePreview />);
    expect(dialog()).toHaveFocus();

    act(() => useStore.getState().closeFilePreview());
    expect(trigger).toHaveFocus();
    trigger.remove();
  });

  it("marks the open file as seen", () => {
    // Opening a new file clears its "new" dot in the dock/sheet.
    const f = file("fresh.txt", "text", { mtime: 999 });
    useStore.setState({
      sessionFiles: new Map([["s1", [f]]]),
      seenSessionFiles: new Map([["s1", {}]]),
      filePreview: { sessionId: "s1", path: "fresh.txt" },
    });
    render(<SessionFilePreview />);
    expect(useStore.getState().seenSessionFiles.get("s1")).toEqual({ "fresh.txt": 999 });
  });

  describe("renderers", () => {
    it("image: shows the cache-busted image and toggles zoom", () => {
      const f = file("pics/chart.png", "image", { mtime: 42 });
      openPreview([f], f.path);
      render(<SessionFilePreview />);
      const img = screen.getByRole("img", { name: "chart.png" });
      expect(img).toHaveAttribute("src", "/api/sessions/s1/files/raw/pics/chart.png?v=42");
      // Binary kinds never fetch text.
      expect(mockFetchSessionFileText).not.toHaveBeenCalled();

      fireEvent.click(screen.getByRole("button", { name: "Show image at full size" }));
      expect(screen.getByRole("button", { name: "Fit image to window" })).toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Fit image to window" }));
      expect(screen.getByRole("button", { name: "Show image at full size" })).toBeInTheDocument();
    });

    it("pdf: embeds the browser viewer, or offers download when it's unavailable", () => {
      const f = file("doc.pdf", "pdf", { mtime: 7 });
      openPreview([f], f.path);
      const { unmount } = render(<SessionFilePreview />);
      // (The header h2 also carries the path as title, so query the iframe.)
      expect(document.querySelector("iframe[title='doc.pdf']")).toHaveAttribute("src", "/api/sessions/s1/files/raw/doc.pdf?v=7");
      unmount();

      // Browsers without an inline PDF viewer (e.g. many mobile browsers).
      Object.defineProperty(navigator, "pdfViewerEnabled", { value: false, configurable: true });
      try {
        render(<SessionFilePreview />);
        expect(screen.getByText(/can't show PDFs inline/)).toBeInTheDocument();
        expect(document.querySelector("iframe")).toBeNull();
      } finally {
        delete (navigator as { pdfViewerEnabled?: boolean }).pdfViewerEnabled;
      }
    });

    it("audio and video: native players with accessible names", () => {
      const audio = file("voice.mp3", "audio");
      const video = file("clip.mp4", "video");
      openPreview([audio, video], audio.path);
      render(<SessionFilePreview />);
      expect(document.querySelector("audio")).toHaveAttribute("aria-label", "voice.mp3");
      press("ArrowRight");
      expect(document.querySelector("video")).toHaveAttribute("aria-label", "clip.mp4");
    });

    it("html: sandboxed iframe without allow-same-origin, plus a Source view", async () => {
      // No allow-same-origin: the agent's page runs in an opaque origin and
      // can't read the Companion token or call the API.
      const f = file("site/index.html", "html", { mtime: 3 });
      mockFetchSessionFileText.mockImplementation(() => textResult("<h1>Hi</h1>"));
      openPreview([f], f.path);
      render(<SessionFilePreview />);
      const frame = screen.getByTitle("index.html");
      expect(frame.tagName).toBe("IFRAME");
      expect(frame).toHaveAttribute("src", "/api/sessions/s1/files/raw/site/index.html?v=3");
      expect(frame).toHaveAttribute(
        "sandbox",
        "allow-scripts allow-popups allow-popups-to-escape-sandbox allow-forms allow-modals",
      );
      expect(frame.getAttribute("sandbox")).not.toContain("allow-same-origin");
      expect(screen.getByRole("button", { name: "Preview" })).toHaveAttribute("aria-pressed", "true");

      fireEvent.click(screen.getByRole("button", { name: "Source" }));
      expect(await screen.findByTestId("code-viewer")).toHaveTextContent("<h1>Hi</h1>");
      expect(screen.queryByTitle("index.html")).not.toBeInTheDocument();
    });

    it("html: opening in Preview mode never fetches the source text", () => {
      // Regression: the view mode used to start as "source" and switch to the
      // file's default in an effect, so opening an HTML file kicked off (and
      // then cancelled) a source download of up to 2 MB.
      const f = file("out/report.html", "html", { mtime: 1 });
      openPreview([f], f.path);
      render(<SessionFilePreview />);
      expect(screen.getByTitle("report.html").tagName).toBe("IFRAME");
      expect(mockFetchSessionFileText).not.toHaveBeenCalled();
    });

    it("view mode is per file: a choice resets on switching files but survives a rewrite", async () => {
      // Picking "Raw" on a CSV must not leak to the next file, while the agent
      // rewriting the same CSV (new mtime) keeps the user's choice.
      const csv = file("data.csv", "csv", { mtime: 10 });
      const md = file("notes.md", "markdown", { mtime: 5 });
      mockFetchSessionFileText.mockImplementation(() => textResult("a,b\n1,2\n"));
      openPreview([csv, md], csv.path);
      render(<SessionFilePreview />);
      fireEvent.click(screen.getByRole("button", { name: "Raw" }));
      expect(screen.getByRole("button", { name: "Raw" })).toHaveAttribute("aria-pressed", "true");

      // Same file rewritten → still Raw.
      act(() => {
        useStore.getState().setSessionFiles("s1", [{ ...csv, mtime: 20 }, md]);
      });
      expect(screen.getByRole("button", { name: "Raw" })).toHaveAttribute("aria-pressed", "true");

      // Another file → its own default (markdown → Preview).
      act(() => {
        useStore.getState().openFilePreview("s1", md.path);
      });
      expect(screen.getByRole("button", { name: "Preview" })).toHaveAttribute("aria-pressed", "true");

      // Back to the CSV → default Table again, the earlier Raw choice is gone.
      act(() => {
        useStore.getState().openFilePreview("s1", csv.path);
      });
      expect(await screen.findByRole("button", { name: "Table" })).toHaveAttribute("aria-pressed", "true");
    });

    it("markdown: renders formatted by default and raw in Source mode", async () => {
      const f = file("notes.md", "markdown");
      mockFetchSessionFileText.mockImplementation(() => textResult("# Title\n\nSome **bold** text"));
      openPreview([f], f.path);
      render(<SessionFilePreview />);
      expect(await screen.findByRole("heading", { name: "Title", level: 1 })).toBeInTheDocument();
      expect(mockFetchSessionFileText).toHaveBeenCalledWith("s1", "notes.md", { maxBytes: 2 * 1024 * 1024 });
      // Text kinds get a Copy button once loaded.
      expect(screen.getByRole("button", { name: "Copy contents" })).toBeInTheDocument();

      fireEvent.click(screen.getByRole("button", { name: "Source" }));
      expect(screen.getByRole("button", { name: "Source" })).toHaveAttribute("aria-pressed", "true");
      expect(screen.getByTestId("code-viewer")).toHaveTextContent("# Title Some **bold** text");
    });

    it("csv: table by default with row numbers, Raw toggle shows the source", async () => {
      const f = file("data.csv", "csv");
      mockFetchSessionFileText.mockImplementation(() => textResult("name;qty\nApple;3\nPear;\n"));
      openPreview([f], f.path);
      render(<SessionFilePreview />);
      const table = await screen.findByRole("table");
      expect(screen.getByRole("columnheader", { name: "name" })).toBeInTheDocument();
      expect(screen.getByRole("columnheader", { name: "qty" })).toBeInTheDocument();
      expect(table.querySelectorAll("tbody tr")).toHaveLength(2);
      expect(screen.getByRole("cell", { name: "Apple" })).toHaveAttribute("title", "Apple");
      expect(screen.queryByText(/Showing the first/)).not.toBeInTheDocument();

      fireEvent.click(screen.getByRole("button", { name: "Raw" }));
      expect(screen.queryByRole("table")).not.toBeInTheDocument();
      expect(screen.getByTestId("code-viewer")).toHaveTextContent("name;qty Apple;3 Pear;");
      fireEvent.click(screen.getByRole("button", { name: "Table" }));
      expect(screen.getByRole("table")).toBeInTheDocument();
    });

    it("csv: .tsv files split on tabs and a truncated source shows a note", async () => {
      // A Range-truncated download can't show every row; say so.
      const f = file("data.tsv", "csv");
      mockFetchSessionFileText.mockImplementation(() => textResult("a\tb\n1,5\t2\n", true));
      openPreview([f], f.path);
      render(<SessionFilePreview />);
      expect(await screen.findByRole("columnheader", { name: "a" })).toBeInTheDocument();
      expect(screen.getByRole("cell", { name: "1,5" })).toBeInTheDocument();
      expect(screen.getByText("Showing the first 1 rows. Download the file to see everything.")).toBeInTheDocument();
      expect(screen.getByText(/Large file: showing the first 2\.0 MB/)).toBeInTheDocument();
    });

    it("csv: a BOM-only file renders as empty", async () => {
      const f = file("empty.csv", "csv");
      mockFetchSessionFileText.mockImplementation(() => textResult("﻿"));
      openPreview([f], f.path);
      render(<SessionFilePreview />);
      expect(await screen.findByText("This file is empty.")).toBeInTheDocument();
    });

    it("json: pretty-prints valid JSON and leaves invalid JSON as-is", async () => {
      const f = file("data.json", "json");
      mockFetchSessionFileText.mockImplementation(() => textResult('{"a":1,"b":[true]}'));
      openPreview([f, file("bad.json", "json")], f.path);
      render(<SessionFilePreview />);
      await screen.findByTestId("code-viewer");
      expect(lastCodeMirrorProps?.value).toBe('{\n  "a": 1,\n  "b": [\n    true\n  ]\n}');
      // No view-mode bar for JSON.
      expect(screen.queryByRole("group", { name: "View mode" })).not.toBeInTheDocument();

      mockFetchSessionFileText.mockImplementation(() => textResult("{oops"));
      press("ArrowRight");
      await waitFor(() => expect(lastCodeMirrorProps?.value).toBe("{oops"));
    });

    it("json: skips pretty-printing above 1 MB", async () => {
      // Parsing + re-serialising huge JSON would freeze the tab.
      const big = `{"k":"${"x".repeat(1024 * 1024)}"}`;
      mockFetchSessionFileText.mockImplementation(() => textResult(big));
      openPreview([file("big.json", "json")], "big.json");
      render(<SessionFilePreview />);
      await screen.findByTestId("code-viewer");
      expect(lastCodeMirrorProps?.value).toBe(big);
    });

    it("code: read-only CodeMirror with the language extension and theme", async () => {
      // Light check only (CodeMirror is stubbed): the value, read-only flags,
      // a language extension for known extensions, and the dark theme.
      useStore.setState({ darkMode: true });
      mockFetchSessionFileText.mockImplementation(() => textResult("print('hi')"));
      openPreview([file("script.py", "code"), file("data.weird", "code")], "script.py");
      render(<SessionFilePreview />);
      expect(await screen.findByTestId("code-viewer")).toHaveTextContent("print('hi')");
      expect(lastCodeMirrorProps).toMatchObject({ readOnly: true, editable: false, theme: "dark" });
      const pyExtensions = (lastCodeMirrorProps?.extensions as unknown[]).length;
      expect(screen.getByText(/PY file/)).toBeInTheDocument();

      // Unknown extension: no language extension added.
      press("ArrowRight");
      await waitFor(() => expect(screen.getByText(/WEIR file/)).toBeInTheDocument());
      await waitFor(() => expect((lastCodeMirrorProps?.extensions as unknown[]).length).toBe(pyExtensions - 1));
    });

    it("binary-ish kinds: no preview, with download and open-in-tab links", () => {
      const f = file("deck.pptx", "presentation", { size: 3 * 1024 * 1024 });
      openPreview([f], f.path);
      render(<SessionFilePreview />);
      expect(screen.getByText("Presentation files can't be previewed here. Download it to open it in its app.")).toBeInTheDocument();
      const download = screen.getByRole("link", { name: /Download · 3\.0 MB/ });
      expect(download).toHaveAttribute("href", "/api/sessions/s1/files/raw/deck.pptx?download=1");
      expect(download).toHaveAttribute("download", "deck.pptx");
      expect(screen.getByRole("link", { name: "Open in new tab" })).toHaveAttribute("target", "_blank");
      expect(mockFetchSessionFileText).not.toHaveBeenCalled();
      // Non-text kinds have nothing to copy.
      expect(screen.queryByRole("button", { name: "Copy contents" })).not.toBeInTheDocument();
    });

    it("shows a loading state until the text arrives", async () => {
      let resolve!: (v: { text: string; truncated: boolean }) => void;
      mockFetchSessionFileText.mockImplementation(() => new Promise((r) => { resolve = r; }));
      openPreview([file("a.txt", "text")], "a.txt");
      render(<SessionFilePreview />);
      expect(screen.getByRole("status", { name: "Loading file" })).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Copy contents" })).not.toBeInTheDocument();
      await act(async () => resolve({ text: "done", truncated: false }));
      expect(screen.getByTestId("code-viewer")).toHaveTextContent("done");
    });

    it("shows the load error with download links", async () => {
      mockFetchSessionFileText.mockImplementation(() => Promise.reject(new Error("File not found")));
      openPreview([file("a.txt", "text")], "a.txt");
      render(<SessionFilePreview />);
      expect(await screen.findByText("Couldn't load a preview: File not found")).toBeInTheDocument();
      expect(screen.getByRole("link", { name: /Download ·/ })).toBeInTheDocument();
    });

    it("uses a generic message for non-Error rejections", async () => {
      mockFetchSessionFileText.mockImplementation(() => Promise.reject("nope"));
      openPreview([file("a.txt", "text")], "a.txt");
      render(<SessionFilePreview />);
      expect(await screen.findByText("Couldn't load a preview: Could not load file")).toBeInTheDocument();
    });

    it("says so when a text file is empty", async () => {
      mockFetchSessionFileText.mockImplementation(() => textResult(""));
      openPreview([file("a.txt", "text")], "a.txt");
      render(<SessionFilePreview />);
      expect(await screen.findByText("This file is empty.")).toBeInTheDocument();
    });

    it("reloads the text when the agent rewrites the open file, keeping the view mode", async () => {
      // Same path, newer mtime → refetch; the user's Source/Preview choice stays.
      const f = file("notes.md", "markdown", { mtime: 1 });
      mockFetchSessionFileText.mockImplementation(() => textResult("# One"));
      openPreview([f], f.path);
      render(<SessionFilePreview />);
      await screen.findByRole("heading", { name: "One" });
      fireEvent.click(screen.getByRole("button", { name: "Source" }));
      const callsBefore = mockFetchSessionFileText.mock.calls.length;

      mockFetchSessionFileText.mockImplementation(() => textResult("# Two"));
      act(() => useStore.getState().setSessionFiles("s1", [{ ...f, mtime: 2 }]));
      await waitFor(() => expect(screen.getByTestId("code-viewer")).toHaveTextContent("# Two"));
      expect(mockFetchSessionFileText.mock.calls.length).toBeGreaterThan(callsBefore);
      expect(screen.getByRole("button", { name: "Source" })).toHaveAttribute("aria-pressed", "true");
    });
  });

  describe("navigation", () => {
    const files = [file("a.txt", "text"), file("b.png", "image"), file("c.zip", "archive")];

    it("ArrowRight/ArrowLeft step through older/newer files and stop at the ends", () => {
      openPreview(files, "a.txt");
      render(<SessionFilePreview />);
      // Already at the newest file: ← does nothing.
      press("ArrowLeft");
      expect(useStore.getState().filePreview?.path).toBe("a.txt");

      press("ArrowRight");
      expect(useStore.getState().filePreview?.path).toBe("b.png");
      expect(screen.getAllByText("2 / 3")).toHaveLength(2);
      press("ArrowRight");
      expect(useStore.getState().filePreview?.path).toBe("c.zip");
      // At the oldest file: → does nothing.
      press("ArrowRight");
      expect(useStore.getState().filePreview?.path).toBe("c.zip");

      press("ArrowLeft");
      expect(useStore.getState().filePreview?.path).toBe("b.png");
    });

    it("header and mobile pager buttons navigate and disable at the ends", () => {
      openPreview(files, "a.txt");
      render(<SessionFilePreview />);
      expect(screen.getByRole("button", { name: "Newer file" })).toBeDisabled();
      expect(screen.getByRole("button", { name: "‹ Newer" })).toBeDisabled();

      fireEvent.click(screen.getByRole("button", { name: "Older file" }));
      expect(useStore.getState().filePreview?.path).toBe("b.png");
      fireEvent.click(screen.getByRole("button", { name: "Older ›" }));
      expect(useStore.getState().filePreview?.path).toBe("c.zip");
      expect(screen.getByRole("button", { name: "Older file" })).toBeDisabled();
      expect(screen.getByRole("button", { name: "Older ›" })).toBeDisabled();

      fireEvent.click(screen.getByRole("button", { name: "Newer file" }));
      expect(useStore.getState().filePreview?.path).toBe("b.png");
      fireEvent.click(screen.getByRole("button", { name: "‹ Newer" }));
      expect(useStore.getState().filePreview?.path).toBe("a.txt");
    });

    it("hides the pager for a single file", () => {
      openPreview([files[0]], "a.txt");
      render(<SessionFilePreview />);
      expect(screen.queryByRole("button", { name: "Older file" })).not.toBeInTheDocument();
      expect(screen.queryByText("1 / 1")).not.toBeInTheDocument();
      expect(screen.queryByText(/Latest/)).not.toBeInTheDocument();
    });

    it("ignores arrow keys typed into inputs or the code editor", async () => {
      // Arrow keys move the caret there; they must not switch files.
      openPreview(files, "a.txt");
      render(<SessionFilePreview />);
      const editor = await screen.findByTestId("code-viewer");
      fireEvent.keyDown(editor.querySelector(".cm-content")!, { key: "ArrowRight" });
      expect(useStore.getState().filePreview?.path).toBe("a.txt");

      const input = document.createElement("input");
      document.body.appendChild(input);
      fireEvent.keyDown(input, { key: "ArrowRight" });
      expect(useStore.getState().filePreview?.path).toBe("a.txt");
      input.remove();
    });

    it("resets the view mode per file type when switching files", async () => {
      // Moving from a markdown file in Source mode to a CSV opens the CSV as a table.
      mockFetchSessionFileText.mockImplementation((_s: string, path: string) =>
        textResult(path.endsWith(".csv") ? "h\n1\n" : "# md"));
      openPreview([file("a.md", "markdown"), file("b.csv", "csv")], "a.md");
      render(<SessionFilePreview />);
      fireEvent.click(screen.getByRole("button", { name: "Source" }));
      press("ArrowRight");
      expect(await screen.findByRole("table")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Table" })).toHaveAttribute("aria-pressed", "true");
    });
  });

  describe("closing", () => {
    it("Escape closes the preview", () => {
      openPreview([file("a.png", "image")], "a.png");
      render(<SessionFilePreview />);
      const event = new KeyboardEvent("keydown", { key: "Escape", cancelable: true });
      act(() => {
        window.dispatchEvent(event);
      });
      expect(event.defaultPrevented).toBe(true);
      expect(useStore.getState().filePreview).toBeNull();
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    });

    it("the close button and the backdrop close the preview", () => {
      openPreview([file("a.png", "image")], "a.png");
      const { unmount } = render(<SessionFilePreview />);
      fireEvent.click(screen.getByRole("button", { name: "Close preview" }));
      expect(useStore.getState().filePreview).toBeNull();
      unmount();

      openPreview([file("a.png", "image")], "a.png");
      render(<SessionFilePreview />);
      fireEvent.click(screen.getByTestId("session-file-preview").firstElementChild as HTMLElement);
      expect(useStore.getState().filePreview).toBeNull();
    });
  });

  it("shows 'This file no longer exists' when the target is missing", () => {
    // E.g. the agent deleted/renamed the file while the preview was open.
    openPreview([file("other.txt", "text")], "gone/old.txt");
    render(<SessionFilePreview />);
    expect(screen.getByRole("dialog", { name: "File preview" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "old.txt" })).toBeInTheDocument();
    expect(screen.getByText("This file no longer exists")).toBeInTheDocument();
    expect(screen.getByText("It was deleted or renamed.")).toBeInTheDocument();
    // No file actions and no pager without a file.
    expect(screen.queryByRole("link", { name: /Download/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Older file" })).not.toBeInTheDocument();
    expect(mockFetchSessionFileText).not.toHaveBeenCalled();
  });

  it("also handles a session with no listing in the store", () => {
    useStore.setState({ filePreview: { sessionId: "unknown", path: "x.txt" } });
    render(<SessionFilePreview />);
    expect(screen.getByText("This file no longer exists")).toBeInTheDocument();
  });

  it("toolbar links: open in new tab and download", () => {
    openPreview([file("dir/r e.pdf", "pdf")], "dir/r e.pdf");
    render(<SessionFilePreview />);
    const open = screen.getByRole("link", { name: "Open r e.pdf in a new tab" });
    expect(open).toHaveAttribute("href", "/api/sessions/s1/files/raw/dir/r%20e.pdf");
    expect(open).toHaveAttribute("rel", "noopener noreferrer");
    expect(screen.getByRole("link", { name: "Download r e.pdf" })).toHaveAttribute(
      "href",
      "/api/sessions/s1/files/raw/dir/r%20e.pdf?download=1",
    );
  });

  describe("delete", () => {
    const files = [file("a.png", "image"), file("b.png", "image"), file("c.png", "image")];

    async function deleteCurrent(name: string) {
      fireEvent.click(screen.getByRole("button", { name: `Delete ${name}` }));
      fireEvent.click(screen.getByRole("button", { name: `Confirm delete ${name}` }));
    }

    it("moves to the next (older) file after deleting", async () => {
      mockDeleteSessionFile.mockResolvedValueOnce({ ok: true, files: [files[0], files[2]] });
      openPreview(files, "b.png");
      render(<SessionFilePreview />);
      await deleteCurrent("b.png");
      await waitFor(() => expect(useStore.getState().filePreview?.path).toBe("c.png"));
      expect(mockDeleteSessionFile).toHaveBeenCalledWith("s1", "b.png");
      expect(screen.getByRole("dialog", { name: "Preview of c.png" })).toBeInTheDocument();
    });

    it("moves to the previous file when the oldest one is deleted", async () => {
      mockDeleteSessionFile.mockResolvedValueOnce({ ok: true, files: [files[0], files[1]] });
      openPreview(files, "c.png");
      render(<SessionFilePreview />);
      await deleteCurrent("c.png");
      await waitFor(() => expect(useStore.getState().filePreview?.path).toBe("b.png"));
    });

    it("closes the preview when the last file is deleted", async () => {
      mockDeleteSessionFile.mockResolvedValueOnce({ ok: true, files: [] });
      openPreview([files[0]], "a.png");
      render(<SessionFilePreview />);
      await deleteCurrent("a.png");
      await waitFor(() => expect(useStore.getState().filePreview).toBeNull());
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    });

    it("stays on the file when the delete fails", async () => {
      mockDeleteSessionFile.mockRejectedValueOnce(new Error("EBUSY"));
      openPreview(files, "a.png");
      render(<SessionFilePreview />);
      await deleteCurrent("a.png");
      expect(await screen.findByRole("button", { name: "Delete a.png failed, try again" })).toBeInTheDocument();
      expect(useStore.getState().filePreview?.path).toBe("a.png");
    });
  });

  describe("accessibility", () => {
    it("passes axe for a markdown preview", async () => {
      mockFetchSessionFileText.mockImplementation(() => textResult("# Report\n\nBody"));
      openPreview([file("r.md", "markdown"), file("b.txt", "text")], "r.md");
      render(<SessionFilePreview />);
      await screen.findByRole("heading", { name: "Report" });
      const { axe } = await import("vitest-axe");
      expect(await axe(document.body)).toHaveNoViolations();
    }, 15_000);

    it("passes axe for a CSV table", async () => {
      mockFetchSessionFileText.mockImplementation(() => textResult("a,b\n1,2\n"));
      openPreview([file("t.csv", "csv")], "t.csv");
      render(<SessionFilePreview />);
      await screen.findByRole("table");
      const { axe } = await import("vitest-axe");
      expect(await axe(document.body)).toHaveNoViolations();
    }, 15_000);

    it("passes axe for an image and a no-preview file", async () => {
      openPreview([file("i.png", "image"), file("z.zip", "archive")], "i.png");
      render(<SessionFilePreview />);
      const { axe } = await import("vitest-axe");
      expect(await axe(document.body)).toHaveNoViolations();
      press("ArrowRight");
      expect(screen.getByText(/Archive files can't be previewed/)).toBeInTheDocument();
      expect(await axe(document.body)).toHaveNoViolations();
    }, 15_000);
  });
});
