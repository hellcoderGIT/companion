import { useStore } from "../store.js";
import { isSessionFileNew } from "../store/session-files-slice.js";
import { useSessionFiles } from "../utils/session-files.js";
import { FilesIcon, SessionFilesList } from "./SessionFilesList.js";

/** Chat-area width at which the 296px dock fits beside the 768px message column. */
export const FILES_DOCK_MIN_CONTAINER_WIDTH = 1440;

/**
 * Files the agent saved in this session, docked in the empty gutter to the
 * right of the chat column (wide screens only; ChatView decides whether there
 * is room). Narrower layouts use the Files button in the top bar instead.
 * Collapses to a small pill; the preference is remembered.
 */
export function SessionFilesDock({ sessionId }: { sessionId: string }) {
  const files = useSessionFiles(sessionId);
  const dockOpen = useStore((s) => s.filesDockOpen);
  const seen = useStore((s) => s.seenSessionFiles.get(sessionId));
  const setFilesDockOpen = useStore((s) => s.setFilesDockOpen);
  const openFilePreview = useStore((s) => s.openFilePreview);

  if (files.length === 0) return null;
  const newCount = files.filter((f) => isSessionFileNew(seen, f)).length;

  if (!dockOpen) {
    return (
      <button
        type="button"
        onClick={() => setFilesDockOpen(true)}
        aria-label={`Show session files (${files.length}${newCount ? `, ${newCount} new` : ""})`}
        aria-expanded={false}
        className="absolute top-4 right-5 z-20 inline-flex items-center gap-1.5 h-8 pl-2.5 pr-3 rounded-full border border-cc-border bg-cc-card/90 backdrop-blur-md text-[12px] font-medium text-cc-fg shadow-sm hover:bg-cc-hover transition-colors cursor-pointer animate-[fadeIn_0.2s_ease-out]"
      >
        <FilesIcon className="w-3.5 h-3.5 text-cc-muted" />
        Files
        <span className="text-cc-muted">{files.length}</span>
        {newCount > 0 && <span className="w-1.5 h-1.5 rounded-full bg-cc-primary" aria-hidden="true" />}
      </button>
    );
  }

  return (
    <aside
      aria-label="Session files"
      className="absolute top-4 right-5 z-20 w-[296px] max-h-[calc(100%-2rem)] flex flex-col rounded-2xl border border-cc-border bg-cc-card/90 backdrop-blur-md shadow-[0_10px_40px_-12px_rgba(0,0,0,0.25)] animate-[fadeSlideIn_0.25s_ease-out]"
    >
      <div className="flex items-center gap-2 pl-3.5 pr-2 pt-3 pb-1.5">
        <FilesIcon className="w-4 h-4 text-cc-primary" />
        <h2 className="text-[12.5px] font-semibold text-cc-fg">Files</h2>
        <span className="text-[11px] tabular-nums text-cc-muted">{files.length}</span>
        {newCount > 0 && (
          <span className="rounded-full bg-cc-primary/12 px-1.5 py-px text-[10px] font-semibold text-cc-primary">
            {newCount} new
          </span>
        )}
        <button
          type="button"
          onClick={() => setFilesDockOpen(false)}
          aria-label="Hide session files"
          aria-expanded={true}
          title="Hide"
          className="ml-auto inline-flex items-center justify-center w-7 h-7 rounded-lg text-cc-muted hover:text-cc-fg hover:bg-cc-hover transition-colors cursor-pointer"
        >
          <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" className="w-3.5 h-3.5" aria-hidden="true">
            <path strokeLinecap="round" strokeLinejoin="round" d="M4 10l4-4 4 4" />
          </svg>
        </button>
      </div>
      <p className="px-3.5 pb-2 text-[10.5px] text-cc-muted">Saved by the agent · newest first</p>
      <div className="min-h-0 overflow-y-auto px-1.5 pb-1.5 [scrollbar-width:thin]">
        <SessionFilesList
          sessionId={sessionId}
          files={files}
          density="compact"
          onOpen={(file) => openFilePreview(sessionId, file.path)}
        />
      </div>
    </aside>
  );
}
