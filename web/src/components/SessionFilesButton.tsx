import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useStore } from "../store.js";
import { isSessionFileNew } from "../store/session-files-slice.js";
import { useMediaQuery, useSessionFiles } from "../utils/session-files.js";
import { FilesIcon, SessionFilesList } from "./SessionFilesList.js";

/** Below this width the top bar shows the compact icon button instead of the tab. */
export const FILES_TAB_MEDIA_QUERY = "(min-width: 768px)";

/**
 * "Files" entry in the top bar. Only shown once the session has files.
 * - Chat view with room for the dock → toggles the dock.
 * - Otherwise (narrow screens, phones, Diffs tab, MagicUI) → opens the Files
 *   sheet: a popover under the button on larger screens, a bottom sheet on
 *   phones.
 *
 * The top bar renders two variants: `tab` sits next to Session/Diffs on md+,
 * `icon` sits in the always-visible action group on smaller screens (the tab
 * strip scrolls there, so a tab would be pushed out of view). Only the
 * variant that matches the current breakpoint owns the sheet.
 */
export function SessionFilesButton({
  sessionId,
  variant = "tab",
}: {
  sessionId: string;
  variant?: "tab" | "icon";
}) {
  const files = useSessionFiles(sessionId);
  const seen = useStore((s) => s.seenSessionFiles.get(sessionId));
  const dockAvailable = useStore((s) => s.filesDockAvailable);
  const dockOpen = useStore((s) => s.filesDockOpen);
  const sheetOpen = useStore((s) => s.filesSheetOpen);
  const activeTab = useStore((s) => s.activeTab);
  const isWide = useMediaQuery(FILES_TAB_MEDIA_QUERY);
  const buttonRef = useRef<HTMLButtonElement>(null);

  const dockMode = dockAvailable && activeTab === "chat";
  const ownsSheet = variant === "tab" ? isWide : !isWide;

  // The sheet makes no sense once the dock takes over (e.g. window widened),
  // or once the last file is gone (this button unmounts its sheet then, and a
  // stale open flag would pop the sheet up when the next file appears).
  const hasFiles = files.length > 0;
  useEffect(() => {
    if ((dockMode || !hasFiles) && sheetOpen) useStore.getState().setFilesSheetOpen(false);
  }, [dockMode, hasFiles, sheetOpen]);

  // Switching sessions closes the sheet.
  useEffect(() => () => useStore.getState().setFilesSheetOpen(false), [sessionId]);

  if (files.length === 0) return null;
  const newCount = files.filter((f) => isSessionFileNew(seen, f)).length;
  const active = dockMode ? dockOpen : sheetOpen;

  const onClick = () => {
    const store = useStore.getState();
    if (dockMode) store.setFilesDockOpen(!dockOpen);
    else store.setFilesSheetOpen(!sheetOpen);
  };

  const label = `Session files (${files.length}${newCount ? `, ${newCount} new` : ""})`;
  const title = newCount ? `${newCount} new file${newCount === 1 ? "" : "s"}` : "Files saved in this session";
  const countClass = newCount > 0
    ? "bg-cc-primary text-white"
    : "bg-emerald-100 text-emerald-700 dark:bg-emerald-900/60 dark:text-emerald-300";

  return (
    <>
      {variant === "tab" ? (
        <button
          ref={buttonRef}
          type="button"
          onClick={onClick}
          aria-label={label}
          aria-expanded={active}
          aria-haspopup={dockMode ? undefined : "dialog"}
          title={title}
          className={`hidden md:flex h-full px-3 text-[12px] font-medium transition-colors cursor-pointer items-center gap-1.5 border-b-[1.5px] shrink-0 ${
            active ? "text-cc-fg border-cc-primary/60" : "text-cc-muted hover:text-cc-fg border-transparent"
          }`}
        >
          <FilesIcon className="w-3.5 h-3.5" />
          Files
          <span
            className={`text-[9px] rounded-full min-w-[15px] h-[15px] px-1 flex items-center justify-center font-semibold leading-none ${countClass}`}
          >
            {files.length}
          </span>
        </button>
      ) : (
        <button
          ref={buttonRef}
          type="button"
          onClick={onClick}
          aria-label={label}
          aria-expanded={active}
          aria-haspopup="dialog"
          title={title}
          className={`md:hidden relative flex items-center justify-center w-8 h-8 rounded-md transition-colors cursor-pointer shrink-0 ${
            active ? "text-cc-primary bg-cc-active" : "text-cc-muted hover:text-cc-fg hover:bg-cc-hover"
          }`}
        >
          <FilesIcon className="w-[15px] h-[15px]" />
          <span
            className={`absolute top-0.5 right-0 text-[8.5px] rounded-full min-w-[14px] h-[14px] px-[3px] flex items-center justify-center font-semibold leading-none ring-2 ring-cc-bg ${countClass}`}
          >
            {files.length}
          </span>
        </button>
      )}
      {ownsSheet && sheetOpen && !dockMode && (
        <SessionFilesSheet
          sessionId={sessionId}
          anchorRef={buttonRef}
          onClose={() => useStore.getState().setFilesSheetOpen(false)}
        />
      )}
    </>
  );
}

const SHEET_WIDTH = 384;

/**
 * File list overlay. Bottom sheet below 640px, otherwise a popover anchored
 * under the top-bar button. Stays open behind the preview so several files
 * can be checked in a row.
 */
export function SessionFilesSheet({
  sessionId,
  anchorRef,
  onClose,
}: {
  sessionId: string;
  anchorRef?: React.RefObject<HTMLElement | null>;
  onClose: () => void;
}) {
  const files = useSessionFiles(sessionId);
  const previewOpen = useStore((s) => s.filePreview !== null);
  const openFilePreview = useStore((s) => s.openFilePreview);
  const panelRef = useRef<HTMLDivElement>(null);
  const [left, setLeft] = useState<number | null>(null);

  useLayoutEffect(() => {
    const place = () => {
      const rect = anchorRef?.current?.getBoundingClientRect();
      if (!rect) return setLeft(null);
      const ideal = rect.left + rect.width / 2 - SHEET_WIDTH / 2;
      setLeft(Math.max(8, Math.min(ideal, window.innerWidth - SHEET_WIDTH - 8)));
    };
    place();
    window.addEventListener("resize", place);
    return () => window.removeEventListener("resize", place);
  }, [anchorRef]);

  useEffect(() => {
    panelRef.current?.focus();
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // While the preview is open, Escape belongs to it.
      if (e.key === "Escape" && !useStore.getState().filePreview) onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  return createPortal(
    <div className="fixed inset-0 z-50" data-testid="session-files-sheet">
      <div
        className="absolute inset-0 bg-black/30 sm:bg-transparent animate-[fadeIn_0.15s_ease-out]"
        onClick={onClose}
        aria-hidden="true"
      />
      <div
        ref={panelRef}
        role="dialog"
        aria-modal={!previewOpen}
        aria-label="Session files"
        tabIndex={-1}
        style={left !== null ? ({ "--sheet-left": `${left}px` } as React.CSSProperties) : undefined}
        className={`absolute outline-none flex flex-col bg-cc-card border-cc-border shadow-2xl
          inset-x-0 bottom-0 max-h-[80dvh] rounded-t-3xl border-t pb-safe animate-[fadeSlideIn_0.2s_ease-out]
          sm:inset-x-auto sm:bottom-auto sm:top-12 sm:w-[384px] sm:max-h-[min(70vh,640px)] sm:rounded-2xl sm:border sm:pb-0
          ${left !== null ? "sm:left-[var(--sheet-left)]" : "sm:right-3"}`}
      >
        <div className="sm:hidden flex justify-center pt-2.5" aria-hidden="true">
          <span className="w-10 h-1 rounded-full bg-cc-border" />
        </div>
        <div className="flex items-center gap-2 px-4 pt-3 sm:pt-3.5 pb-1">
          <FilesIcon className="w-4 h-4 text-cc-primary" />
          <h2 className="text-[14px] sm:text-[13px] font-semibold text-cc-fg">Files in this session</h2>
          <span className="text-[12px] tabular-nums text-cc-muted">{files.length}</span>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close files"
            className="ml-auto inline-flex items-center justify-center w-8 h-8 rounded-lg text-cc-muted hover:text-cc-fg hover:bg-cc-hover transition-colors cursor-pointer"
          >
            <svg viewBox="0 0 16 16" fill="currentColor" className="w-3.5 h-3.5" aria-hidden="true">
              <path d="M4.646 4.646a.5.5 0 01.708 0L8 7.293l2.646-2.647a.5.5 0 01.708.708L8.707 8l2.647 2.646a.5.5 0 01-.708.708L8 8.707l-2.646 2.647a.5.5 0 01-.708-.708L7.293 8 4.646 5.354a.5.5 0 010-.708z" />
            </svg>
          </button>
        </div>
        <p className="px-4 pb-2 text-[11px] text-cc-muted">Saved by the agent · newest first · tap to preview</p>
        <div className="min-h-0 overflow-y-auto overscroll-contain px-2 pb-2">
          {files.length === 0 ? (
            <p className="px-3 py-8 text-center text-[12px] text-cc-muted">No files in this session.</p>
          ) : (
            <SessionFilesList
              sessionId={sessionId}
              files={files}
              onOpen={(file) => openFilePreview(sessionId, file.path)}
            />
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}
