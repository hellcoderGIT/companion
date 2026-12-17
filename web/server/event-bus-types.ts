// Typed event map for the Companion internal event bus.
// Each key is a namespaced event name; values are the payload passed to handlers.

import type { BrowserIncomingMessage, PermissionRequest } from "./session-types.js";
import type { CodexAdapter } from "./codex-adapter.js";
import type { ClaudeAdapter } from "./claude-adapter.js";
import type { SessionPhase } from "./session-state-machine.js";

/** Why `session:relaunch-needed` was emitted. */
export type RelaunchReason =
  /** A browser attached to a session whose backend is gone. */
  | "browser_open"
  /** The user sent a message to a session whose backend is gone. */
  | "user_message"
  /** A running backend's transport dropped (crash, wedge, kill). */
  | "backend_disconnect";

export interface CompanionEventMap {
  // ── Session lifecycle ──────────────────────────────────────────────

  /** CLI reported its internal session ID (used for --resume). */
  "session:cli-id-received": { sessionId: string; cliSessionId: string };

  /**
   * CLI/Codex process exited. `reason` classifies why, derived from the exit
   * code and a tail of stderr: "auth" (expired/invalid credentials — must NOT
   * auto-relaunch), "normal" (clean exit), or "crash"/undefined (recoverable).
   */
  "session:exited": {
    sessionId: string;
    exitCode: number | null;
    reason?: "auth" | "normal" | "crash";
  };

  /** Session was permanently deleted (not archived). Owners of per-session
   *  resources (e.g. the session files folder) clean up on this. */
  "session:deleted": { sessionId: string };

  /** A session's backend is gone and something wants it running again.
   *  `reason` says what asked: the orchestrator treats a browser merely opening
   *  a session differently from the user sending it a message (see
   *  CliLauncher.isDormant). */
  "session:relaunch-needed": { sessionId: string; reason?: RelaunchReason };

  /** Idle-kill threshold reached with no connected browsers. */
  "session:idle-kill": { sessionId: string };

  /** First non-error turn completed (triggers auto-naming). */
  "session:first-turn-completed": {
    sessionId: string;
    firstUserMessage: string;
  };

  /** Git info resolved for a session (branch and cwd known). */
  "session:git-info-ready": { sessionId: string; cwd: string; branch: string };

  /** Session phase changed (formal state machine transition). */
  "session:phase-changed": {
    sessionId: string;
    from: SessionPhase;
    to: SessionPhase;
    trigger: string;
  };

  // ── Backend integration ────────────────────────────────────────────

  /** Codex adapter created and ready to be attached to WsBridge. */
  "backend:codex-adapter-created": {
    sessionId: string;
    adapter: CodexAdapter;
  };

  /** Claude adapter (stdio stream-json transport) created and ready to attach. */
  "backend:claude-adapter-created": {
    sessionId: string;
    adapter: ClaudeAdapter;
  };

  // ── Per-session messages (high volume) ─────────────────────────────

  /** An assistant message was processed and broadcast to browsers. */
  "message:assistant": {
    sessionId: string;
    message: BrowserIncomingMessage;
  };

  /** A stream event was processed and broadcast to browsers. */
  "message:stream_event": {
    sessionId: string;
    message: BrowserIncomingMessage;
  };

  /** A result (turn completion) was processed and broadcast to browsers. */
  "message:result": { sessionId: string; message: BrowserIncomingMessage };

  // ── Permission flow (transport-agnostic; emitted at bridge level) ───

  /** A permission request was stored and broadcast to browsers. */
  "permission:requested": { sessionId: string; request: PermissionRequest };

  /** A permission request was resolved — by the user or by AI validation. */
  "permission:resolved": {
    sessionId: string;
    requestId: string;
    behavior: "allow" | "deny";
    resolvedBy: "user" | "ai";
    toolName?: string;
    /** For AskUserQuestion allows: the answers keyed by question text. */
    answers?: Record<string, string>;
    reason?: string;
  };

  /** A permission request was cancelled by the CLI (e.g. interrupt). */
  "permission:cancelled": { sessionId: string; requestId: string };

  // ── MagicUI ────────────────────────────────────────────────────────

  /** Per-session MagicUI opt-in changed via set_magic_ui. */
  "magic-ui:setting-changed": {
    sessionId: string;
    magicUiActive: boolean | null | undefined;
  };

  /** A browser asked for the current dashboard snapshot (join/resync). */
  "magic-ui:sync-requested": { sessionId: string };
}
