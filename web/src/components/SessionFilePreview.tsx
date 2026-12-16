import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import CodeMirror from "@uiw/react-codemirror";
import { EditorView } from "@codemirror/view";
import { fetchSessionFileText, sessionFileUrl, type SessionFileEntry } from "../api.js";
import { useStore } from "../store.js";
import {
  fileKindLabel,
  formatFileSize,
  formatFileTime,
  formatFileTimestamp,
  isTextKind,
  useNow,
} from "../utils/session-files.js";
import { langForPath } from "./file-view-utils.js";
import { MarkdownContent } from "./MessageBubble.js";
import { CopyButton } from "./CopyButton.js";
import {
  DeleteFileButton,
  DownloadFileLink,
  DownloadIcon,
  SessionFileIcon,
} from "./SessionFilesList.js";

/** Text previews load at most this much (Range request); the rest is a download away. */
const TEXT_PREVIEW_MAX_BYTES = 2 * 1024 * 1024;
const CSV_MAX_ROWS = 1000;

type ViewMode = "preview" | "source" | "table";

/** Cache-busting URL so a file the model rewrote is reloaded in <img>/<iframe>. */
function versionedUrl(sessionId: string, file: SessionFileEntry): string {
  return `${sessionFileUrl(sessionId, file.path)}?v=${file.mtime}`;
}

// ─── CSV ────────────────────────────────────────────────────────────────────

/** Guess the delimiter from the first line (German Excel exports use ";"). */
export function detectDelimiter(text: string, isTsv: boolean): string {
  if (isTsv) return "\t";
  const firstLine = text.slice(0, text.indexOf("\n") >= 0 ? text.indexOf("\n") : text.length);
  const counts = [",", ";", "\t", "|"].map((d) => ({ d, n: firstLine.split(d).length - 1 }));
  counts.sort((a, b) => b.n - a.n);
  return counts[0].n > 0 ? counts[0].d : ",";
}

/** Small RFC 4180 parser (quoted fields, escaped quotes, CRLF). */
export function parseCsv(text: string, delimiter: string, maxRows = CSV_MAX_ROWS): { rows: string[][]; truncated: boolean } {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  let i = 0;
  const src = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text; // strip BOM
  while (i < src.length) {
    const ch = src[i];
    if (inQuotes) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          field += '"';
          i += 2;
          continue;
        }
        inQuotes = false;
        i++;
        continue;
      }
      field += ch;
      i++;
      continue;
    }
    if (ch === '"' && field === "") {
      inQuotes = true;
      i++;
      continue;
    }
    if (ch === delimiter) {
      row.push(field);
      field = "";
      i++;
      continue;
    }
    if (ch === "\n" || ch === "\r") {
      row.push(field);
      field = "";
      rows.push(row);
      row = [];
      if (ch === "\r" && src[i + 1] === "\n") i++;
      i++;
      // Header + maxRows data rows collected: only truncated if more follows
      // (a trailing newline after the last row is not more data).
      if (rows.length > maxRows && i < src.length) return { rows, truncated: true };
      continue;
    }
    field += ch;
    i++;
  }
  if (field !== "" || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return { rows, truncated: false };
}

export function CsvTable({ text, isTsv, truncatedSource }: { text: string; isTsv: boolean; truncatedSource: boolean }) {
  const { rows, truncated } = useMemo(() => parseCsv(text, detectDelimiter(text, isTsv)), [text, isTsv]);
  if (rows.length === 0) return <EmptyText />;
  const [header, ...body] = rows;
  return (
    <div className="h-full overflow-auto">
      <table className="min-w-full text-[12px] border-separate border-spacing-0">
        <thead className="sticky top-0 z-10">
          <tr>
            <th scope="col" className="sticky left-0 z-20 bg-cc-code-bg border-b border-r border-cc-border px-2 py-1.5 text-right font-medium text-cc-muted/70 tabular-nums w-10">
              #
            </th>
            {header.map((cell, i) => (
              <th
                scope="col"
                key={i}
                className="bg-cc-code-bg border-b border-cc-border px-3 py-1.5 text-left font-semibold text-cc-fg whitespace-nowrap"
              >
                {cell}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {body.map((r, ri) => (
            <tr key={ri} className="hover:bg-cc-hover">
              <td className="sticky left-0 bg-cc-card border-b border-r border-cc-border px-2 py-1 text-right text-cc-muted/70 tabular-nums">
                {ri + 1}
              </td>
              {header.map((_, ci) => (
                <td key={ci} className="border-b border-cc-border px-3 py-1 text-cc-fg whitespace-nowrap max-w-[28rem] truncate" title={r[ci]}>
                  {r[ci] ?? ""}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      {(truncated || truncatedSource) && (
        <p className="px-3 py-2 text-[11px] text-cc-muted">
          Showing the first {Math.min(body.length, CSV_MAX_ROWS)} rows. Download the file to see everything.
        </p>
      )}
    </div>
  );
}

// ─── Renderers ──────────────────────────────────────────────────────────────

function EmptyText() {
  return <p className="p-8 text-center text-[13px] text-cc-muted">This file is empty.</p>;
}

function CodeViewer({ text, path }: { text: string; path: string }) {
  const darkMode = useStore((s) => s.darkMode);
  const extensions = useMemo(() => {
    const exts = [
      EditorView.lineWrapping,
      EditorView.contentAttributes.of({ "aria-label": "File content" }),
    ];
    const lang = langForPath(path);
    if (lang) exts.push(lang as never);
    return exts;
  }, [path]);
  return (
    <CodeMirror
      value={text}
      readOnly
      editable={false}
      extensions={extensions}
      theme={darkMode ? "dark" : "light"}
      basicSetup={{
        lineNumbers: true,
        foldGutter: true,
        highlightActiveLineGutter: false,
        highlightActiveLine: false,
        dropCursor: false,
        allowMultipleSelections: false,
      }}
      className="h-full text-[13px]"
      height="100%"
    />
  );
}

function NoPreview({
  sessionId,
  file,
  reason,
}: {
  sessionId: string;
  file: SessionFileEntry;
  reason: string;
}) {
  return (
    <div className="h-full flex flex-col items-center justify-center gap-4 p-8 text-center">
      <SessionFileIcon sessionId={sessionId} file={file} size="xl" />
      <div>
        <p className="text-[14px] font-medium text-cc-fg">{file.name}</p>
        <p className="mt-1 text-[12px] text-cc-muted max-w-sm">{reason}</p>
      </div>
      <div className="flex flex-wrap items-center justify-center gap-2">
        <a
          href={sessionFileUrl(sessionId, file.path, { download: true })}
          download={file.name}
          className="inline-flex items-center gap-2 h-9 px-4 rounded-xl bg-cc-primary-btn hover:bg-cc-primary-btn-hover text-white text-[13px] font-medium transition-colors"
        >
          <DownloadIcon className="w-4 h-4" />
          Download · {formatFileSize(file.size)}
        </a>
        <a
          href={sessionFileUrl(sessionId, file.path)}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex items-center gap-2 h-9 px-4 rounded-xl border border-cc-border text-cc-fg hover:bg-cc-hover text-[13px] font-medium transition-colors"
        >
          Open in new tab
        </a>
      </div>
    </div>
  );
}

function ImageView({ src, name }: { src: string; name: string }) {
  const [zoomed, setZoomed] = useState(false);
  return (
    <div
      className={`h-full w-full overflow-auto bg-[length:20px_20px] bg-[position:0_0,10px_10px] [background-image:linear-gradient(45deg,var(--color-cc-hover)_25%,transparent_25%,transparent_75%,var(--color-cc-hover)_75%),linear-gradient(45deg,var(--color-cc-hover)_25%,transparent_25%,transparent_75%,var(--color-cc-hover)_75%)] ${
        zoomed ? "" : "flex items-center justify-center p-4"
      }`}
    >
      <button
        type="button"
        onClick={() => setZoomed((z) => !z)}
        aria-label={zoomed ? "Fit image to window" : "Show image at full size"}
        className={zoomed ? "cursor-zoom-out" : "cursor-zoom-in max-h-full max-w-full"}
      >
        <img
          src={src}
          alt={name}
          className={zoomed ? "max-w-none" : "max-h-[calc(88vh-8rem)] max-w-full object-contain rounded-md shadow-sm"}
        />
      </button>
    </div>
  );
}

function SegmentedControl({
  value,
  options,
  onChange,
}: {
  value: ViewMode;
  options: { value: ViewMode; label: string }[];
  onChange: (v: ViewMode) => void;
}) {
  return (
    <div role="group" aria-label="View mode" className="inline-flex rounded-lg bg-cc-hover p-0.5">
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          aria-pressed={value === o.value}
          onClick={() => onChange(o.value)}
          className={`h-6 px-2.5 rounded-md text-[11px] font-medium transition-colors cursor-pointer ${
            value === o.value ? "bg-cc-card text-cc-fg shadow-sm" : "text-cc-muted hover:text-cc-fg"
          }`}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

/** Loads a text-ish file (first 2 MB) and reloads when the model rewrites it. */
function useFileText(sessionId: string, file: SessionFileEntry | null, enabled: boolean) {
  const [state, setState] = useState<{ key: string; text: string; truncated: boolean; error: string | null } | null>(null);
  const key = file ? `${file.path}@${file.mtime}` : "";
  useEffect(() => {
    if (!file || !enabled) return;
    let cancelled = false;
    fetchSessionFileText(sessionId, file.path, { maxBytes: TEXT_PREVIEW_MAX_BYTES })
      .then((res) => {
        if (!cancelled) setState({ key, text: res.text, truncated: res.truncated, error: null });
      })
      .catch((err: unknown) => {
        if (!cancelled) setState({ key, text: "", truncated: false, error: err instanceof Error ? err.message : "Could not load file" });
      });
    return () => { cancelled = true; };
    // `key` (path + mtime) stands in for `file`: refetch only when it changes.
  }, [sessionId, key, enabled]);
  const current = state && state.key === key ? state : null;
  return { loading: enabled && !current, text: current?.text ?? "", truncated: current?.truncated ?? false, error: current?.error ?? null };
}

function pdfViewerAvailable(): boolean {
  if (typeof navigator === "undefined") return true;
  const flag = (navigator as Navigator & { pdfViewerEnabled?: boolean }).pdfViewerEnabled;
  return flag !== false;
}

function prettyJson(text: string): string {
  if (text.length > 1024 * 1024) return text;
  try {
    return JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    return text;
  }
}

function FileBody({
  sessionId,
  file,
  mode,
  text,
}: {
  sessionId: string;
  file: SessionFileEntry;
  mode: ViewMode;
  text: { loading: boolean; text: string; truncated: boolean; error: string | null };
}) {
  const url = versionedUrl(sessionId, file);

  switch (file.kind) {
    case "image":
      return <ImageView key={file.mtime} src={url} name={file.name} />;
    case "pdf":
      return pdfViewerAvailable() ? (
        <iframe key={file.mtime} src={url} title={file.name} className="w-full h-full bg-white" />
      ) : (
        <NoPreview sessionId={sessionId} file={file} reason="This browser can't show PDFs inline. Open it in a new tab or download it." />
      );
    case "audio":
      return (
        <div className="h-full flex flex-col items-center justify-center gap-6 p-8">
          <SessionFileIcon sessionId={sessionId} file={file} size="xl" />
          <audio key={file.mtime} src={url} controls className="w-full max-w-md" aria-label={file.name} />
        </div>
      );
    case "video":
      return (
        <div className="h-full flex items-center justify-center bg-black">
          <video key={file.mtime} src={url} controls className="max-h-full max-w-full" aria-label={file.name} />
        </div>
      );
    case "html":
      if (mode === "preview") {
        // No allow-same-origin: the page runs in an opaque origin, so it can't
        // read the Companion token or call the API. (The server also sends a
        // CSP sandbox header for the same reason when opened in a new tab.)
        return (
          <iframe
            key={file.mtime}
            src={url}
            title={file.name}
            sandbox="allow-scripts allow-popups allow-popups-to-escape-sandbox allow-forms allow-modals"
            className="w-full h-full bg-white"
          />
        );
      }
      break;
    case "spreadsheet":
    case "document":
    case "presentation":
    case "archive":
    case "binary":
      return (
        <NoPreview
          sessionId={sessionId}
          file={file}
          reason={`${fileKindLabel(file)} files can't be previewed here. Download it to open it in its app.`}
        />
      );
    default:
      break;
  }

  // Text-based kinds
  if (text.loading) {
    return (
      <div className="h-full flex items-center justify-center" role="status" aria-label="Loading file">
        <span className="w-5 h-5 rounded-full border-2 border-cc-primary/25 border-t-cc-primary animate-spin" />
      </div>
    );
  }
  if (text.error) {
    return <NoPreview sessionId={sessionId} file={file} reason={`Couldn't load a preview: ${text.error}`} />;
  }
  if (!text.text) return <EmptyText />;

  const truncatedNote = text.truncated ? (
    <p className="shrink-0 px-4 py-1.5 text-[11px] text-cc-warning bg-cc-warning/8 border-b border-cc-border">
      Large file: showing the first {formatFileSize(TEXT_PREVIEW_MAX_BYTES)}. Download it for the full content.
    </p>
  ) : null;

  let content;
  if (file.kind === "markdown" && mode === "preview") {
    content = (
      <div className="h-full overflow-y-auto">
        <article className="mx-auto max-w-3xl px-5 sm:px-10 py-6 sm:py-10">
          <MarkdownContent text={text.text} />
        </article>
      </div>
    );
  } else if (file.kind === "csv" && mode === "table") {
    content = <CsvTable text={text.text} isTsv={file.name.toLowerCase().endsWith(".tsv")} truncatedSource={text.truncated} />;
  } else {
    content = <CodeViewer text={file.kind === "json" ? prettyJson(text.text) : text.text} path={file.path} />;
  }
  return (
    <div className="h-full flex flex-col min-h-0">
      {truncatedNote}
      <div className="flex-1 min-h-0">{content}</div>
    </div>
  );
}

function defaultMode(file: SessionFileEntry): ViewMode {
  if (file.kind === "csv") return "table";
  if (file.kind === "markdown" || file.kind === "html") return "preview";
  return "source";
}

function modeOptions(file: SessionFileEntry): { value: ViewMode; label: string }[] | null {
  if (file.kind === "csv") return [{ value: "table", label: "Table" }, { value: "source", label: "Raw" }];
  if (file.kind === "markdown" || file.kind === "html") return [{ value: "preview", label: "Preview" }, { value: "source", label: "Source" }];
  return null;
}

// ─── Modal ──────────────────────────────────────────────────────────────────

const toolbarButton =
  "inline-flex items-center justify-center w-8 h-8 rounded-lg text-cc-muted hover:text-cc-fg hover:bg-cc-active transition-colors cursor-pointer disabled:opacity-30 disabled:cursor-default disabled:hover:bg-transparent";

/**
 * Full preview of a session file. Driven by store.filePreview, so the dock,
 * the sheet and anything else can open it. Desktop: large centered dialog.
 * Phones: full screen. ←/→ step through the session's files (newest first),
 * Esc closes. If the model rewrites the open file, the preview reloads.
 */
export function SessionFilePreview() {
  const target = useStore((s) => s.filePreview);
  const files = useStore((s) => (target ? s.sessionFiles.get(target.sessionId) : undefined));
  const closeFilePreview = useStore((s) => s.closeFilePreview);
  const openFilePreview = useStore((s) => s.openFilePreview);
  const markSessionFilesSeen = useStore((s) => s.markSessionFilesSeen);
  const now = useNow();
  const dialogRef = useRef<HTMLDivElement>(null);
  const restoreFocusRef = useRef<HTMLElement | null>(null);

  const list = files ?? [];
  const index = target ? list.findIndex((f) => f.path === target.path) : -1;
  const file = index >= 0 ? list[index] : null;
  const sessionId = target?.sessionId ?? "";

  // The chosen view mode belongs to one file: switching files falls back to
  // that file's default on the very first render (no effect round-trip, so an
  // HTML file never starts a source fetch it doesn't need). A rewrite of the
  // same file keeps the user's choice.
  const fileKey = file ? file.path : "";
  const [modeChoice, setModeChoice] = useState<{ key: string; mode: ViewMode } | null>(null);
  // Forget the choice once another file is shown, so coming back starts fresh.
  if (modeChoice && modeChoice.key !== fileKey) setModeChoice(null);
  const mode: ViewMode =
    modeChoice && modeChoice.key === fileKey ? modeChoice.mode : file ? defaultMode(file) : "source";
  const setMode = useCallback((next: ViewMode) => setModeChoice({ key: fileKey, mode: next }), [fileKey]);

  const needsText = !!file && isTextKind(file.kind) && !(file.kind === "html" && mode === "preview");
  const text = useFileText(sessionId, file, needsText);

  // Mark as seen whenever a file (or a newer version of it) is on screen.
  useEffect(() => {
    if (file) markSessionFilesSeen(sessionId, [file]);
  }, [sessionId, file, markSessionFilesSeen]);

  // Focus management: focus the dialog on open, restore on close.
  const isOpen = !!target;
  useEffect(() => {
    if (!isOpen) return;
    restoreFocusRef.current = document.activeElement as HTMLElement | null;
    dialogRef.current?.focus();
    return () => restoreFocusRef.current?.focus?.();
  }, [isOpen]);

  const go = useCallback(
    (delta: number) => {
      if (!target || index < 0) return;
      const next = list[index + delta];
      if (next) openFilePreview(target.sessionId, next.path);
    },
    [target, index, list, openFilePreview],
  );

  useEffect(() => {
    if (!isOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        closeFilePreview();
        return;
      }
      const el = e.target instanceof HTMLElement ? e.target : null;
      if (el && (el.isContentEditable || el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.closest(".cm-editor"))) return;
      if (e.key === "ArrowLeft") go(-1);
      else if (e.key === "ArrowRight") go(1);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [isOpen, go, closeFilePreview]);

  if (!target) return null;

  const options = file ? modeOptions(file) : null;
  const copyText = file && isTextKind(file.kind) && !text.loading && !text.error ? text.text : null;

  const afterDelete = () => {
    const remaining = useStore.getState().sessionFiles.get(sessionId) ?? [];
    const next = remaining[Math.min(index, remaining.length - 1)];
    if (next) openFilePreview(sessionId, next.path);
    else closeFilePreview();
  };

  return createPortal(
    <div className="fixed inset-0 z-[60] flex items-center justify-center sm:p-6" data-testid="session-file-preview">
      <div
        className="absolute inset-0 bg-black/55 backdrop-blur-sm animate-[fadeIn_0.15s_ease-out]"
        onClick={closeFilePreview}
        aria-hidden="true"
      />
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label={file ? `Preview of ${file.name}` : "File preview"}
        tabIndex={-1}
        className="relative flex flex-col w-full h-full sm:w-[min(1120px,100%)] sm:h-[min(88vh,1000px)] bg-cc-card sm:border sm:border-cc-border sm:rounded-2xl shadow-2xl overflow-hidden outline-none pt-safe sm:pt-0 animate-[fadeSlideIn_0.2s_ease-out]"
      >
        {/* Header */}
        <div className="shrink-0 flex items-center gap-2 sm:gap-3 pl-4 pr-2 sm:px-4 py-2.5 border-b border-cc-border">
          {file && (
            <div className="hidden sm:block shrink-0">
              <SessionFileIcon sessionId={sessionId} file={file} size="lg" />
            </div>
          )}
          <div className="min-w-0 flex-1">
            <h2 className="max-sm:line-clamp-2 max-sm:[overflow-wrap:anywhere] sm:truncate text-[14px] leading-snug font-semibold text-cc-fg" title={file?.path}>
              {file?.name ?? target.path.split("/").pop()}
            </h2>
            {file && (
              <p className="truncate text-[11.5px] text-cc-muted">
                {fileKindLabel(file)} · {formatFileSize(file.size)} ·{" "}
                <time dateTime={new Date(file.mtime).toISOString()} title={formatFileTimestamp(file.mtime)}>
                  modified {formatFileTime(file.mtime, now)}
                </time>
                {index === 0 && list.length > 1 && <span className="text-cc-primary font-medium"> · Latest</span>}
                {file.dir && <span className="hidden sm:inline"> · {file.dir}/</span>}
              </p>
            )}
          </div>

          {list.length > 1 && index >= 0 && (
            <div className="hidden sm:flex items-center gap-0.5 mr-1">
              <button type="button" className={toolbarButton} onClick={() => go(-1)} disabled={index === 0} aria-label="Newer file" title="Newer file (←)">
                <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.7" className="w-3.5 h-3.5" aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" d="M10 3.5L5.5 8l4.5 4.5" /></svg>
              </button>
              <span className="text-[11px] tabular-nums text-cc-muted min-w-[3.25rem] text-center">
                {index + 1} / {list.length}
              </span>
              <button type="button" className={toolbarButton} onClick={() => go(1)} disabled={index >= list.length - 1} aria-label="Older file" title="Older file (→)">
                <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.7" className="w-3.5 h-3.5" aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" d="M6 3.5L10.5 8 6 12.5" /></svg>
              </button>
              <span className="w-px h-5 bg-cc-border mx-1.5" aria-hidden="true" />
            </div>
          )}

          {file && (
            <div className="flex items-center gap-0.5 shrink-0">
              {copyText !== null && copyText !== "" && (
                <CopyButton text={copyText} label="Copy contents" className="!w-8 !h-8" />
              )}
              <a
                href={sessionFileUrl(sessionId, file.path)}
                target="_blank"
                rel="noopener noreferrer"
                className={toolbarButton}
                aria-label={`Open ${file.name} in a new tab`}
                title="Open in new tab"
              >
                <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6" className="w-4 h-4" aria-hidden="true">
                  <path strokeLinecap="round" strokeLinejoin="round" d="M11 4h5v5M16 4l-7 7M8.5 5H5.5A1.5 1.5 0 004 6.5v8A1.5 1.5 0 005.5 16h8a1.5 1.5 0 001.5-1.5v-3" />
                </svg>
              </a>
              <DownloadFileLink sessionId={sessionId} file={file} variant="toolbar" />
              <DeleteFileButton sessionId={sessionId} file={file} variant="toolbar" onDeleted={afterDelete} />
            </div>
          )}
          <span className="w-px h-5 bg-cc-border mx-0.5" aria-hidden="true" />
          <button type="button" onClick={closeFilePreview} className={toolbarButton} aria-label="Close preview" title="Close (Esc)">
            <svg viewBox="0 0 16 16" fill="currentColor" className="w-4 h-4" aria-hidden="true">
              <path d="M4.646 4.646a.5.5 0 01.708 0L8 7.293l2.646-2.647a.5.5 0 01.708.708L8.707 8l2.647 2.646a.5.5 0 01-.708.708L8 8.707l-2.646 2.647a.5.5 0 01-.708-.708L7.293 8 4.646 5.354a.5.5 0 010-.708z" />
            </svg>
          </button>
        </div>

        {/* View-mode bar (markdown/html/csv) */}
        {file && options && (
          <div className="shrink-0 flex items-center gap-3 px-3 sm:px-4 py-1.5 border-b border-cc-border bg-cc-bg/50">
            <SegmentedControl value={mode} options={options} onChange={setMode} />
          </div>
        )}

        {/* Body */}
        <div className="flex-1 min-h-0 bg-cc-card">
          {file ? (
            <FileBody sessionId={sessionId} file={file} mode={mode} text={text} />
          ) : (
            <div className="h-full flex flex-col items-center justify-center gap-2 p-8 text-center">
              <p className="text-[14px] font-medium text-cc-fg">This file no longer exists</p>
              <p className="text-[12px] text-cc-muted">It was deleted or renamed.</p>
            </div>
          )}
        </div>

        {/* Mobile pager */}
        {list.length > 1 && index >= 0 && (
          <div className="sm:hidden shrink-0 flex items-center justify-between gap-2 px-3 py-2 border-t border-cc-border pb-safe">
            <button type="button" onClick={() => go(-1)} disabled={index === 0} className="h-9 px-3 rounded-lg text-[13px] text-cc-fg disabled:opacity-30 hover:bg-cc-hover cursor-pointer">
              ‹ Newer
            </button>
            <span className="text-[12px] tabular-nums text-cc-muted">{index + 1} / {list.length}</span>
            <button type="button" onClick={() => go(1)} disabled={index >= list.length - 1} className="h-9 px-3 rounded-lg text-[13px] text-cc-fg disabled:opacity-30 hover:bg-cc-hover cursor-pointer">
              Older ›
            </button>
          </div>
        )}
      </div>
    </div>,
    document.body,
  );
}
