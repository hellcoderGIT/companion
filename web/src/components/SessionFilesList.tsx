import { useEffect, useState } from "react";
import { api, sessionFileUrl, type SessionFileEntry } from "../api.js";
import { useStore } from "../store.js";
import { isSessionFileNew } from "../store/session-files-slice.js";
import {
  fileBadgeLabel,
  fileKindTileClass,
  formatFileSize,
  formatFileTime,
  formatFileTimestamp,
  useNow,
} from "../utils/session-files.js";

// Shared building blocks for the session Files dock, sheet and preview.

const THUMBNAIL_MAX_BYTES = 4 * 1024 * 1024;

/** Colored tile with the file's extension, or a thumbnail for images. */
export function SessionFileIcon({
  sessionId,
  file,
  size = "md",
}: {
  sessionId: string;
  file: SessionFileEntry;
  size?: "md" | "lg" | "xl";
}) {
  const [thumbFailed, setThumbFailed] = useState(false);
  const dims = size === "xl" ? "w-20 h-20 rounded-2xl text-[15px]" : size === "lg" ? "w-10 h-10 rounded-xl text-[10px]" : "w-9 h-9 rounded-[10px] text-[9px]";
  const showThumb =
    file.kind === "image" && !thumbFailed && file.size > 0 && file.size <= THUMBNAIL_MAX_BYTES;

  if (showThumb) {
    return (
      <span className={`${dims} block shrink-0 overflow-hidden ring-1 ring-cc-border bg-cc-hover`}>
        <img
          src={`${sessionFileUrl(sessionId, file.path)}?v=${file.mtime}`}
          alt=""
          loading="lazy"
          decoding="async"
          onError={() => setThumbFailed(true)}
          className="w-full h-full object-cover"
        />
      </span>
    );
  }
  return (
    <span
      aria-hidden="true"
      className={`${dims} shrink-0 inline-flex items-center justify-center font-bold tracking-wide ring-1 ${fileKindTileClass(file.kind)}`}
    >
      {fileBadgeLabel(file.name)}
    </span>
  );
}

/** Delete a file on the server and update the store with the new listing. */
export async function deleteSessionFileAndSync(sessionId: string, path: string): Promise<void> {
  const res = await api.deleteSessionFile(sessionId, path);
  useStore.getState().setSessionFiles(sessionId, res.files ?? []);
}

const iconButton =
  "inline-flex items-center justify-center w-7 h-7 rounded-lg text-cc-muted hover:text-cc-fg hover:bg-cc-active transition-colors cursor-pointer focus-visible:outline-2 focus-visible:outline-cc-primary";

export function DownloadIcon({ className = "w-3.5 h-3.5" }: { className?: string }) {
  return (
    <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6" className={className} aria-hidden="true">
      <path strokeLinecap="round" strokeLinejoin="round" d="M10 3v9.5m0 0l-3.5-3.5M10 12.5l3.5-3.5M4 14.5v1A1.5 1.5 0 005.5 17h9a1.5 1.5 0 001.5-1.5v-1" />
    </svg>
  );
}

export function TrashIcon({ className = "w-3.5 h-3.5" }: { className?: string }) {
  return (
    <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6" className={className} aria-hidden="true">
      <path strokeLinecap="round" strokeLinejoin="round" d="M4 6h12M8 6V4.5A1 1 0 019 3.5h2a1 1 0 011 1V6m2 0l-.6 9.1a1.5 1.5 0 01-1.5 1.4H8.1a1.5 1.5 0 01-1.5-1.4L6 6m2.5 3v5m3-5v5" />
    </svg>
  );
}

export function RemoveFromListIcon({ className = "w-3.5 h-3.5" }: { className?: string }) {
  return (
    <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6" className={className} aria-hidden="true">
      <path strokeLinecap="round" strokeLinejoin="round" d="M6 6l8 8M14 6l-8 8" />
    </svg>
  );
}

export function FilesIcon({ className = "w-[15px] h-[15px]" }: { className?: string }) {
  return (
    <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5" className={className} aria-hidden="true">
      <path strokeLinecap="round" strokeLinejoin="round" d="M7 3.5h5.5L16 7v8.5A1.5 1.5 0 0114.5 17h-7A1.5 1.5 0 016 15.5V5A1.5 1.5 0 017.5 3.5" />
      <path strokeLinecap="round" strokeLinejoin="round" d="M12.5 3.5V7H16M4 6.5v10A1.5 1.5 0 005.5 18H12" />
    </svg>
  );
}

/** True for a file the session wrote outside its files folder. */
export function isWrittenElsewhere(file: Pick<SessionFileEntry, "origin">): boolean {
  return file.origin === "written";
}

/**
 * Two-step delete: the first click arms the button ("Delete?"), the second
 * deletes. It disarms itself after a few seconds, so a stray tap can't delete.
 *
 * For a file written elsewhere it's a one-click "Remove from list" instead:
 * that file lives in the user's own folders, so the panel never deletes it.
 */
export function DeleteFileButton({
  sessionId,
  file,
  onDeleted,
  variant = "icon",
}: {
  sessionId: string;
  file: SessionFileEntry;
  onDeleted?: () => void;
  variant?: "icon" | "toolbar";
}) {
  const [armed, setArmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (!armed) return;
    const t = setTimeout(() => setArmed(false), 4000);
    return () => clearTimeout(t);
  }, [armed]);

  // A different file in the same slot (e.g. preview navigation) starts disarmed.
  useEffect(() => {
    setArmed(false);
    setFailed(false);
  }, [file.path]);

  const removeOnly = isWrittenElsewhere(file);

  const onClick = async () => {
    if (!armed && !removeOnly) {
      setArmed(true);
      setFailed(false);
      return;
    }
    setBusy(true);
    try {
      await deleteSessionFileAndSync(sessionId, file.path);
      setArmed(false);
      onDeleted?.();
    } catch {
      setFailed(true);
      setArmed(false);
    } finally {
      setBusy(false);
    }
  };

  if (armed) {
    return (
      <button
        type="button"
        onClick={onClick}
        disabled={busy}
        aria-label={`Confirm delete ${file.name}`}
        className="inline-flex items-center gap-1 h-7 px-2.5 rounded-lg bg-cc-error text-white text-[11px] font-semibold shadow-sm hover:brightness-110 transition cursor-pointer animate-[fadeIn_0.12s_ease-out] disabled:opacity-60"
      >
        <TrashIcon className="w-3 h-3" />
        {busy ? "Deleting…" : "Delete?"}
      </button>
    );
  }
  if (removeOnly) {
    return (
      <button
        type="button"
        onClick={onClick}
        disabled={busy}
        aria-label={failed ? `Removing ${file.name} from the list failed, try again` : `Remove ${file.name} from the list`}
        title={failed ? "Couldn't remove it. Try again" : "Remove from list (the file itself stays)"}
        className={`${iconButton} ${variant === "toolbar" ? "w-8 h-8" : ""} ${failed ? "text-cc-error" : ""} disabled:opacity-60`}
      >
        <RemoveFromListIcon className={variant === "toolbar" ? "w-4 h-4" : "w-3.5 h-3.5"} />
      </button>
    );
  }
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={failed ? `Delete ${file.name} failed, try again` : `Delete ${file.name}`}
      title={failed ? "Delete failed. Try again" : "Delete"}
      className={`${iconButton} ${variant === "toolbar" ? "w-8 h-8" : ""} ${failed ? "text-cc-error" : "hover:!text-cc-error"}`}
    >
      <TrashIcon className={variant === "toolbar" ? "w-4 h-4" : "w-3.5 h-3.5"} />
    </button>
  );
}

/** Download link (works for any file type and on mobile). */
export function DownloadFileLink({
  sessionId,
  file,
  variant = "icon",
}: {
  sessionId: string;
  file: SessionFileEntry;
  variant?: "icon" | "toolbar";
}) {
  return (
    <a
      href={sessionFileUrl(sessionId, file.path, { download: true })}
      download={file.name}
      aria-label={`Download ${file.name}`}
      title="Download"
      className={`${iconButton} ${variant === "toolbar" ? "w-8 h-8" : ""}`}
      onClick={() => useStore.getState().markSessionFilesSeen(sessionId, [file])}
    >
      <DownloadIcon className={variant === "toolbar" ? "w-4 h-4" : "w-3.5 h-3.5"} />
    </a>
  );
}

/**
 * Files, newest first. The newest one is tagged "Latest" so it's obvious which
 * version is current; files that appeared or changed since the user last
 * looked get a dot.
 */
export function SessionFilesList({
  sessionId,
  files,
  onOpen,
  density = "comfortable",
}: {
  sessionId: string;
  files: SessionFileEntry[];
  onOpen: (file: SessionFileEntry) => void;
  density?: "compact" | "comfortable";
}) {
  const own = files.filter((f) => !isWrittenElsewhere(f));
  const elsewhere = files.filter(isWrittenElsewhere);
  return (
    <div className="flex flex-col gap-1">
      {own.length > 0 && (
        <FileRows sessionId={sessionId} files={own} onOpen={onOpen} density={density} label="Session files, newest first" />
      )}
      {elsewhere.length > 0 && (
        <section aria-labelledby={`written-elsewhere-${sessionId}`} className={own.length > 0 ? "mt-1 pt-2 border-t border-cc-border" : ""}>
          <h3
            id={`written-elsewhere-${sessionId}`}
            className={`flex items-baseline gap-1.5 pb-1 text-[10px] font-semibold uppercase tracking-wider text-cc-muted ${density === "compact" ? "px-1.5" : "px-2"}`}
            title="Files this session wrote outside its files folder (code changes are in Diffs)"
          >
            Written elsewhere
            <span className="font-normal normal-case tracking-normal text-cc-muted/80">{elsewhere.length}</span>
          </h3>
          <FileRows
            sessionId={sessionId}
            files={elsewhere}
            onOpen={onOpen}
            density={density}
            label="Files written elsewhere, newest first"
          />
        </section>
      )}
    </div>
  );
}

function FileRows({
  sessionId,
  files,
  onOpen,
  density,
  label,
}: {
  sessionId: string;
  files: SessionFileEntry[];
  onOpen: (file: SessionFileEntry) => void;
  density: "compact" | "comfortable";
  label: string;
}) {
  const now = useNow();
  const seen = useStore((s) => s.seenSessionFiles.get(sessionId));
  const showLatest = files.length > 1;

  return (
    <ul className="flex flex-col gap-0.5" aria-label={label}>
      {files.map((file, index) => {
        const isNew = isSessionFileNew(seen, file);
        const isLatest = showLatest && index === 0;
        return (
          <li
            key={file.path}
            className={`group relative flex items-center gap-1 rounded-xl transition-colors hover:bg-cc-hover focus-within:bg-cc-hover ${
              density === "compact" ? "pl-1.5 pr-1 py-1" : "pl-2 pr-1.5 py-1.5"
            }`}
          >
            <button
              type="button"
              onClick={() => onOpen(file)}
              className="flex flex-1 min-w-0 items-center gap-2.5 text-left cursor-pointer rounded-lg focus-visible:outline-2 focus-visible:outline-cc-primary"
              aria-label={`Preview ${isWrittenElsewhere(file) ? `${file.dir}/${file.name}` : file.path}${isNew ? " (new)" : ""}${isLatest ? " (latest)" : ""}`}
            >
              <span className="relative shrink-0">
                <SessionFileIcon sessionId={sessionId} file={file} />
                {isNew && (
                  <span
                    className="absolute -top-0.5 -right-0.5 w-2.5 h-2.5 rounded-full bg-cc-primary ring-2 ring-cc-card"
                    aria-hidden="true"
                  />
                )}
              </span>
              <span className="min-w-0 flex-1">
                <span className="flex items-center gap-1.5 min-w-0">
                  <span className={`truncate text-[13px] leading-5 text-cc-fg ${isNew ? "font-semibold" : "font-medium"}`}>
                    {file.name}
                  </span>
                  {isLatest && (
                    <span className="shrink-0 rounded-full bg-cc-primary/12 px-1.5 py-px text-[9px] font-semibold uppercase tracking-wider text-cc-primary">
                      Latest
                    </span>
                  )}
                </span>
                <span className="block truncate text-[11px] leading-4 text-cc-muted">
                  {file.dir ? `${file.dir}/ · ` : ""}
                  {formatFileSize(file.size)}
                  {" · "}
                  <time dateTime={new Date(file.mtime).toISOString()} title={formatFileTimestamp(file.mtime)}>
                    {formatFileTime(file.mtime, now)}
                  </time>
                </span>
              </span>
            </button>
            <span
              className={
                density === "compact"
                  ? // Dock: a small floating toolbar over the row's right edge,
                    // only on hover/focus, so names keep the full width. Touch
                    // devices tap through to the preview, which has the same actions.
                    "absolute right-1.5 top-1/2 -translate-y-1/2 flex items-center gap-0.5 rounded-lg bg-cc-card p-0.5 shadow-sm ring-1 ring-cc-border opacity-0 pointer-events-none transition-opacity group-hover:opacity-100 group-hover:pointer-events-auto group-focus-within:opacity-100 group-focus-within:pointer-events-auto"
                  : "flex items-center gap-0.5 shrink-0 transition-opacity [@media(hover:hover)]:opacity-0 [@media(hover:hover)]:group-hover:opacity-100 [@media(hover:hover)]:group-focus-within:opacity-100"
              }
            >
              <DownloadFileLink sessionId={sessionId} file={file} />
              <DeleteFileButton sessionId={sessionId} file={file} />
            </span>
          </li>
        );
      })}
    </ul>
  );
}
