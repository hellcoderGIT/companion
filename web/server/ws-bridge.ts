import type { ServerWebSocket } from "bun";
import type {
  BrowserOutgoingMessage,
  BrowserIncomingMessage,
  SessionState,
  PermissionRequest,
  BackendType,
  McpServerConfig,
  MessageAttachmentData,
} from "./session-types.js";
import { isAuthErrorResult } from "./session-types.js";
import type { SessionStore } from "./session-store.js";
import type { IBackendAdapter } from "./backend-adapter.js";
import { ClaudeAdapter } from "./claude-adapter.js";
import type { RecorderManager } from "./recorder.js";
import { resolveSessionGitInfo } from "./session-git-info.js";
import type {
  Session,
  SocketData,
  CLISocketData,
  BrowserSocketData,
  GitSessionKey,
} from "./ws-bridge-types.js";
import { makeDefaultState } from "./ws-bridge-types.js";
export type { SocketData } from "./ws-bridge-types.js";
import {
  isHistoryBackedEvent,
} from "./ws-bridge-replay.js";
import {
  parseBrowserMessage,
  deduplicateBrowserMessage,
  IDEMPOTENT_BROWSER_MESSAGE_TYPES,
  validateAttachments,
} from "./ws-bridge-browser-ingest.js";
import {
  appendHistory as appendHistoryFn,
  findLastUserMessageAt,
  persistSession as persistSessionFn,
} from "./ws-bridge-persist.js";
import {
  broadcastToBrowsers as broadcastToBrowsersFn,
  sendToBrowser as sendToBrowserFn,
  EVENT_BUFFER_LIMIT,
} from "./ws-bridge-publish.js";
import {
  handleSetAiValidation,
  handleSetMagicUi,
} from "./ws-bridge-controls.js";
import {
  handleSessionSubscribe,
  handleSessionAck,
} from "./ws-bridge-browser.js";
import { validatePermission } from "./ai-validator.js";
import { getEffectiveAiValidation } from "./ai-validation-settings.js";
import { companionBus } from "./event-bus.js";

/** Pull AskUserQuestion answers (keyed by question text) out of a
 *  permission_response's updated_input, if present. */
function extractAskUserAnswers(
  updatedInput?: Record<string, unknown>,
): Record<string, string> | undefined {
  const answers = updatedInput?.answers;
  if (!answers || typeof answers !== "object") return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(answers as Record<string, unknown>)) {
    if (typeof v === "string") out[k] = v;
  }
  return Object.keys(out).length ? out : undefined;
}
import { SessionStateMachine } from "./session-state-machine.js";
import { metricsCollector } from "./metrics-collector.js";
import { log } from "./logger.js";

// ─── Bridge ───────────────────────────────────────────────────────────────────

const RETRYABLE_BACKEND_MESSAGE_TYPES = new Set<BrowserOutgoingMessage["type"]>([
  "user_message",
  "mcp_get_status",
  "mcp_toggle",
  "mcp_reconnect",
  "mcp_set_servers",
]);

/**
 * How many continuation nudges a mid-answer-interrupted turn may get *without
 * producing any output in between*. The counter resets on the turn's next output
 * (see `continuationAttempts`), so this only bounds a turn that dies again
 * having emitted nothing — not a turn that is interrupted repeatedly while
 * making progress.
 *
 * Default 1 keeps the loop protection exactly as strict as the boolean it
 * replaces for the ambiguous case (nudge → died with nothing to show → could be
 * a poison turn), while making the budget *per interruption* instead of per
 * turn. Raise it on hosts where the transport flaps hard enough that a resumed
 * turn sometimes dies before its first token.
 */
const MAX_CONTINUATION_NUDGES = Number(
  process.env.COMPANION_MAX_CONTINUATION_NUDGES || "1",
);

export class WsBridge {
  private static readonly PROCESSED_CLIENT_MSG_ID_LIMIT = 1000;
  /** Maximum number of queued browser→backend messages per session to prevent unbounded memory growth. */
  private static readonly PENDING_MESSAGES_LIMIT = 200;
  private static readonly DISCONNECT_DEBOUNCE_MS = Number(
    process.env.COMPANION_DISCONNECT_DEBOUNCE_MS || "15000",
  );
  /** Shorter debounce for Codex: no WS cycling, so 5s is plenty. */
  private static readonly CODEX_DISCONNECT_DEBOUNCE_MS = Number(
    process.env.COMPANION_CODEX_DISCONNECT_DEBOUNCE_MS || "5000",
  );
  private disconnectTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private idleKillTimers = new Map<string, ReturnType<typeof setInterval>>();
  private sessions = new Map<string, Session>();
  private store: SessionStore | null = null;
  private recorder: RecorderManager | null = null;
  private autoNamingAttempted = new Set<string>();
  private userMsgCounter = 0;
  private static readonly GIT_SESSION_KEYS: GitSessionKey[] = [
    "git_branch",
    "is_worktree",
    "is_containerized",
    "repo_root",
    "git_ahead",
    "git_behind",
  ];

  /** Set the Linear agent session ID on a Companion session and persist it. */
  setLinearSessionId(sessionId: string, linearSessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    session.state.linearSessionId = linearSessionId;
    this.persistSession(session);
  }

  /** Return all sessions that have a linearSessionId set (for map restoration on startup). */
  getLinearSessionMappings(): Array<{ sessionId: string; linearSessionId: string }> {
    const mappings: Array<{ sessionId: string; linearSessionId: string }> = [];
    for (const [sessionId, session] of this.sessions) {
      if (session.state.linearSessionId) {
        mappings.push({ sessionId, linearSessionId: session.state.linearSessionId });
      }
    }
    return mappings;
  }

  /**
   * Pre-populate a session with container info so that handleSystemMessage
   * preserves the host cwd instead of overwriting it with /workspace.
   * Call this right after launcher.launch() for containerized sessions.
   */
  markContainerized(sessionId: string, hostCwd: string): void {
    const session = this.getOrCreateSession(sessionId);
    session.state.is_containerized = true;
    session.state.cwd = hostCwd;
  }

  /**
   * Pre-populate slash_commands and skills on a session so they are
   * available to browsers immediately (before system.init from the CLI).
   * If system.init arrives later, it overwrites these with the CLI's
   * authoritative list (see handleSystemMessage).
   */
  prePopulateCommands(sessionId: string, slashCommands: string[], skills: string[]): void {
    const session = this.getOrCreateSession(sessionId);
    let changed = false;
    if (session.state.slash_commands.length === 0 && slashCommands.length > 0) {
      session.state.slash_commands = slashCommands;
      changed = true;
    }
    if (session.state.skills.length === 0 && skills.length > 0) {
      session.state.skills = skills;
      changed = true;
    }
    if (changed && session.browserSockets.size > 0) {
      this.broadcastToBrowsers(session, { type: "session_init", session: session.state });
    }
  }

  /** Push a message to all connected browsers for a session (public, for PRPoller etc.). */
  broadcastToSession(sessionId: string, msg: BrowserIncomingMessage): void {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    this.broadcastToBrowsers(session, msg);
  }

  /**
   * Send a message to every browser of a session WITHOUT sequencing or replay
   * buffering. For state snapshots that are cheap to refetch (session files),
   * so they don't crowd conversation events out of the replay buffer.
   */
  sendEphemeralToSession(sessionId: string, msg: BrowserIncomingMessage): void {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    for (const ws of session.browserSockets) {
      this.sendToBrowser(ws, msg);
    }
  }

  /** Attach a persistent store. Call restoreFromDisk() after. */
  setStore(store: SessionStore): void {
    this.store = store;
  }

  /** Attach a recorder for raw message capture. */
  setRecorder(recorder: RecorderManager): void {
    this.recorder = recorder;
  }

  /** Restore sessions from disk (call once at startup). */
  restoreFromDisk(): number {
    if (!this.store) return 0;
    const persisted = this.store.loadAll();
    let count = 0;
    for (const p of persisted) {
      if (this.sessions.has(p.id)) continue; // don't overwrite live sessions
      const session: Session = {
        id: p.id,
        backendType: p.state.backend_type || "claude",
        backendAdapter: null,
        browserSockets: new Set(),
        state: p.state,
        pendingPermissions: new Map(p.pendingPermissions || []),
        messageHistory: p.messageHistory || [],
        pendingMessages: p.pendingMessages || [],
        nextEventSeq: p.nextEventSeq && p.nextEventSeq > 0 ? p.nextEventSeq : 1,
        eventBuffer: Array.isArray(p.eventBuffer) ? p.eventBuffer : [],
        lastAckSeq: typeof p.lastAckSeq === "number" ? p.lastAckSeq : 0,
        processedClientMessageIds: Array.isArray(p.processedClientMessageIds) ? p.processedClientMessageIds : [],
        processedClientMessageIdSet: new Set(
          Array.isArray(p.processedClientMessageIds) ? p.processedClientMessageIds : [],
        ),
        lastCliActivityTs: Date.now(),
        lastUserMessageAt:
          typeof p.lastUserMessageAt === "number"
            ? p.lastUserMessageAt
            : findLastUserMessageAt(p.messageHistory || []),
        stateMachine: new SessionStateMachine(p.id, "terminated"),
      };
      session.state.backend_type = session.backendType;
      // Resolve git info for restored sessions (may have been persisted
      // without it). Fire-and-forget: the info lands asynchronously and
      // nothing in the restore path reads it synchronously.
      void resolveSessionGitInfo(session.id, session.state);
      this.sessions.set(p.id, session);
      // Restored sessions with completed turns don't need auto-naming re-triggered
      if (session.state.num_turns > 0) {
        this.autoNamingAttempted.add(session.id);
      }
      count++;
    }
    if (count > 0) {
      console.log(`[ws-bridge] Restored ${count} session(s) from disk`);
    }
    return count;
  }

  /** Persist a session to disk (debounced). Delegates to ws-bridge-persist. */
  private persistSession(session: Session): void {
    persistSessionFn(session, this.store);
  }

  /** In-flight git refresh bookkeeping per session: a refresh requested while
   *  one is running is coalesced into a single re-run (options OR-merged),
   *  because the running pass may be reading a state object that a
   *  `system.init`/`session_update` handler has since replaced. */
  private gitRefreshPending = new Map<string, {
    rerun: boolean;
    options: { broadcastUpdate?: boolean; notifyPoller?: boolean };
  }>();

  /**
   * Fire-and-forget: git resolution now runs async subprocesses, so this
   * returns immediately and broadcasts/persists when the info lands. A
   * browser reconnect storm used to trigger a burst of synchronous git calls
   * (4 per session × every session) that stalled the event loop and starved
   * live CLI stdio streams; concurrent refreshes for the same session are
   * coalesced instead of stacking.
   */
  private refreshGitInfo(
    session: Session,
    options: { broadcastUpdate?: boolean; notifyPoller?: boolean } = {},
  ): void {
    const pending = this.gitRefreshPending.get(session.id);
    if (pending) {
      pending.rerun = true;
      pending.options = {
        broadcastUpdate: pending.options.broadcastUpdate || options.broadcastUpdate,
        notifyPoller: pending.options.notifyPoller || options.notifyPoller,
      };
      return;
    }
    const entry = { rerun: false, options: { ...options } };
    this.gitRefreshPending.set(session.id, entry);
    void (async () => {
      try {
        do {
          entry.rerun = false;
          // Reads session.state fresh on every pass, so a re-run picks up a
          // state object swapped in while the previous pass was mid-flight.
          await this.doRefreshGitInfo(session, entry.options);
        } while (entry.rerun);
      } finally {
        this.gitRefreshPending.delete(session.id);
      }
    })();
  }

  private async doRefreshGitInfo(
    session: Session,
    options: { broadcastUpdate?: boolean; notifyPoller?: boolean } = {},
  ): Promise<void> {
    const before = {
      git_branch: session.state.git_branch,
      is_worktree: session.state.is_worktree,
      is_containerized: session.state.is_containerized,
      repo_root: session.state.repo_root,
      git_ahead: session.state.git_ahead,
      git_behind: session.state.git_behind,
    };

    await resolveSessionGitInfo(session.id, session.state);

    let changed = false;
    for (const key of WsBridge.GIT_SESSION_KEYS) {
      if (session.state[key] !== before[key]) {
        changed = true;
        break;
      }
    }

    if (changed) {
      if (options.broadcastUpdate) {
        this.broadcastToBrowsers(session, {
          type: "session_update",
          session: {
            git_branch: session.state.git_branch,
            is_worktree: session.state.is_worktree,
            is_containerized: session.state.is_containerized,
            repo_root: session.state.repo_root,
            git_ahead: session.state.git_ahead,
            git_behind: session.state.git_behind,
          },
        });
      }
      this.persistSession(session);
    }

    if (options.notifyPoller && session.state.git_branch && session.state.cwd) {
      companionBus.emit("session:git-info-ready", { sessionId: session.id, cwd: session.state.cwd, branch: session.state.git_branch });
    }
  }

  // ── Session management ──────────────────────────────────────────────────

  getOrCreateSession(sessionId: string, backendType?: BackendType): Session {
    let session = this.sessions.get(sessionId);
    if (!session) {
      const type = backendType || "claude";
      session = {
        id: sessionId,
        backendType: type,
        backendAdapter: null,
        browserSockets: new Set(),
        state: makeDefaultState(sessionId, type),
        pendingPermissions: new Map(),
        messageHistory: [],
        pendingMessages: [],
        nextEventSeq: 1,
        eventBuffer: [],
        lastAckSeq: 0,
        processedClientMessageIds: [],
        processedClientMessageIdSet: new Set(),
        lastCliActivityTs: Date.now(),
        stateMachine: new SessionStateMachine(sessionId),
      };
      this.sessions.set(sessionId, session);
      this.wireStateMachineListeners(session);
    } else if (backendType) {
      // Only overwrite backendType when explicitly provided (e.g. attachBackendAdapter)
      // Prevents handleBrowserOpen from resetting codex→claude
      session.backendType = backendType;
      session.state.backend_type = backendType;
    }
    return session;
  }

  getSession(sessionId: string): Session | undefined {
    return this.sessions.get(sessionId);
  }

  getAllSessions(): SessionState[] {
    return Array.from(this.sessions.values()).map((s) => s.state);
  }

  /** Epoch ms of the last user_message sent to a session (undefined if none yet). */
  getLastUserMessageAt(sessionId: string): number | undefined {
    return this.sessions.get(sessionId)?.lastUserMessageAt;
  }

  /** Return per-session memory stats for diagnostics. */
  getSessionMemoryStats(): { id: string; browsers: number; historyLen: number; eventBufferLen: number; pendingMsgs: number }[] {
    return Array.from(this.sessions.values()).map((s) => ({
      id: s.id,
      browsers: s.browserSockets.size,
      historyLen: s.messageHistory.length,
      eventBufferLen: s.eventBuffer.length,
      pendingMsgs: s.pendingMessages.length,
    }));
  }

  /** Return current phase for each session (for metrics gauges). */
  getSessionPhases(): Map<string, import("./session-state-machine.js").SessionPhase> {
    const phases = new Map<string, import("./session-state-machine.js").SessionPhase>();
    for (const [id, session] of this.sessions) {
      phases.set(id, session.stateMachine.phase);
    }
    return phases;
  }

  getCodexRateLimits(sessionId: string) {
    const session = this.sessions.get(sessionId);
    return session?.backendAdapter?.getRateLimits?.() ?? null;
  }

  isCliConnected(sessionId: string): boolean {
    const session = this.sessions.get(sessionId);
    return session?.backendAdapter?.isConnected() ?? false;
  }

  removeSession(sessionId: string) {
    const session = this.sessions.get(sessionId);
    session?.unsubscribeStateMachine?.();
    this.cancelDisconnectTimer(sessionId);
    this.stopIdleKillWatchdog(sessionId);
    this.sessions.delete(sessionId);
    this.autoNamingAttempted.delete(sessionId);
    this.store?.remove(sessionId);
  }

  /** Wire state machine transition listener to broadcast phase changes. */
  private wireStateMachineListeners(session: Session): void {
    // Unsubscribe any previous listener (e.g. from session restoration) to prevent leaks
    session.unsubscribeStateMachine?.();
    session.unsubscribeStateMachine = session.stateMachine.onTransition((event) => {
      companionBus.emit("session:phase-changed", {
        sessionId: event.sessionId,
        from: event.from,
        to: event.to,
        trigger: event.trigger,
      });
      this.broadcastToBrowsers(session, {
        type: "session_phase",
        phase: event.to,
        previousPhase: event.from,
      });
    });
  }

  /**
   * Close all sockets (CLI + browsers) for a session and remove it.
   */
  closeSession(sessionId: string) {
    this.cancelDisconnectTimer(sessionId);
    this.stopIdleKillWatchdog(sessionId);
    const session = this.sessions.get(sessionId);
    if (!session) return;

    // Unsubscribe state machine listener to prevent leaks
    session.unsubscribeStateMachine?.();

    // Disconnect backend adapter (Claude or Codex)
    if (session.backendAdapter) {
      session.backendAdapter.disconnect().catch(() => {});
      session.backendAdapter = null;
    }

    // Close all browser sockets
    for (const ws of session.browserSockets) {
      try { ws.close(); } catch {}
    }
    session.browserSockets.clear();

    this.sessions.delete(sessionId);
    this.autoNamingAttempted.delete(sessionId);
    this.store?.remove(sessionId);
  }

  // ── Backend adapter attachment ────────────────────────────────────────────

  /**
   * Attach a backend adapter (Claude or Codex) to a session.
   * Wires up the shared event pipeline: activity tracking, session state
   * merging, history appending, broadcasting, and persistence.
   */
  attachBackendAdapter(sessionId: string, adapter: IBackendAdapter, backendType?: BackendType): void {
    const session = this.getOrCreateSession(sessionId, backendType);
    session.backendAdapter = adapter;

    // The legacy `--sdk-url` Claude transport has the CLI dial back in over a
    // WebSocket, so its lifecycle (state machine advance, disconnect debounce)
    // is driven by handleCLIOpen/handleCLIClose. Every other adapter — Codex,
    // and the stdio and Agent SDK Claude transports — has the server own the
    // process, so attachment IS the transport-open event and disconnect is a
    // process-exit, handled here like Codex.
    const isLegacyWsClaude = adapter instanceof ClaudeAdapter && !adapter.usesProcessTransport();

    // Advance the state machine so that system_init (starting → ready) is reachable.
    // For legacy WS Claude, handleCLIOpen does starting → initializing via cli_ws_open.
    // For server-owned adapters, the adapter attachment IS the transport open event —
    // no separate WS open fires — so do the equivalent transition here.
    // Also handles relaunched sessions stuck in "terminated": step through
    // terminated → starting → initializing so system_init can land on "ready".
    if (!isLegacyWsClaude) {
      // Cancel any pending disconnect debounce — new adapter is reconnecting
      this.cancelDisconnectTimer(sessionId);
      const phase = session.stateMachine.phase;
      if (phase === "terminated") {
        session.stateMachine.transition("starting", "adapter_reattached");
      }
      // starting → initializing (or reconnecting → initializing)
      session.stateMachine.transition("initializing", "adapter_attached");
    }

    // ── onBrowserMessage — messages from backend → browsers ──────────────
    adapter.onBrowserMessage((msg) => {
      // Track activity for idle detection
      session.lastCliActivityTs = Date.now();
      metricsCollector.recordMessageProcessed(msg.type);

      // -- session_init: merge into session state, broadcast, persist -----
      if (msg.type === "session_init") {
        // Exclude session_id from the spread: the CLI reports its own internal
        // session ID which differs from the Companion's session ID.  Allowing
        // it to overwrite session.state.session_id causes the browser to key
        // the session under the wrong ID, producing duplicate sidebar entries.
        const { slash_commands, skills, session_id: _cliSessionId, ...rest } = msg.session;
        // For containerized sessions, the CLI reports /workspace as its cwd.
        // Keep the host path (set by markContainerized()) for correct project grouping.
        const cwdOverride = session.state.is_containerized ? { cwd: session.state.cwd } : {};
        session.state = {
          ...session.state,
          ...rest,
          // Preserve pre-populated commands/skills when adapter sends empty arrays
          ...(slash_commands?.length ? { slash_commands } : {}),
          ...(skills?.length ? { skills } : {}),
          ...cwdOverride,
          backend_type: session.backendType,
        };
        // A freshly booted/reattached CLI invalidates any prior auth-block: the
        // credentials may have been refreshed out-of-band (e.g. `claude login`
        // + Reconnect). Clear it here so a later unrelated crash isn't wrongly
        // treated as an auth failure and denied keepalive relaunch. authBlocked
        // is re-set the moment another auth-error result arrives.
        session.authBlocked = false;
        // broadcastUpdate: the refresh is async now, so fresh git info can no
        // longer ride along in the snapshot broadcast below — it follows as a
        // session_update once the git calls land (only when something changed).
        this.refreshGitInfo(session, { broadcastUpdate: true, notifyPoller: true });
        this.broadcastToBrowsers(session, { type: "session_init", session: session.state });
        session.stateMachine.transition("ready", "system_init");
        this.persistSession(session);
        return;
      }

      // -- session_update: merge into session state, persist ---------------
      if (msg.type === "session_update") {
        // Exclude session_id — same rationale as session_init above.
        const { slash_commands, skills, session_id: _cliSessionId, ...rest } = msg.session;
        session.state = {
          ...session.state,
          ...rest,
          ...(slash_commands?.length ? { slash_commands } : {}),
          ...(skills?.length ? { skills } : {}),
          backend_type: session.backendType,
        };
        // broadcastUpdate: the refresh is async now, so fresh git info can no
        // longer ride along in the snapshot broadcast below — it follows as a
        // session_update once the git calls land (only when something changed).
        this.refreshGitInfo(session, { broadcastUpdate: true, notifyPoller: true });
        this.persistSession(session);
        if (session.pendingMessages.length > 0 && adapter.isConnected()) {
          this.flushQueuedBrowserMessages(session, adapter, "backend_session_update");
        }
      }

      // -- status_change: update compacting flag ---------------------------
      if (msg.type === "status_change") {
        session.state.is_compacting = msg.status === "compacting";
        if (msg.status === "compacting") {
          session.stateMachine.transition("compacting", "compaction_started");
        } else {
          session.stateMachine.transition("ready", "compaction_ended");
        }
        // Claude status messages may include permissionMode (not in the typed interface).
        // When the CLI changes mode autonomously (e.g. after ExitPlanMode approval),
        // we must broadcast the update so browsers sync their UI (plan toggle, etc.).
        const permMode = (msg as unknown as { permissionMode?: string }).permissionMode;
        if (permMode && permMode !== session.state.permissionMode) {
          session.state.permissionMode = permMode;
          this.broadcastToBrowsers(session, {
            type: "session_update",
            session: { permissionMode: permMode },
          });
        }
        this.persistSession(session);
      }

      if (msg.type === "user_message") {
        const alreadyPersisted = msg.id
          ? session.messageHistory.some((entry) => entry.type === "user_message" && entry.id === msg.id)
          : false;
        if (!alreadyPersisted) {
          this.appendHistory(session, msg);
          this.persistSession(session);
        }
      }

      // -- assistant: append to history, notify listeners ------------------
      if (msg.type === "assistant") {
        // The turn is producing output — it was delivered, so drop the in-flight
        // replay copy (no need to re-send it after a future relaunch).
        session.inFlightUserTurn = undefined;
        // Output after a continuation nudge proves the nudge worked, so give the
        // turn a fresh nudge budget: a later interruption is a new failure, not
        // the same one looping. Guarded so the common path writes nothing.
        if (session.continuationAttempts) session.continuationAttempts = 0;
        const assistantMsg = { ...msg, timestamp: msg.timestamp || Date.now() };
        this.appendHistory(session, assistantMsg);
        this.persistSession(session);
        companionBus.emit("message:assistant", { sessionId: session.id, message: assistantMsg });
      }

      if (msg.type === "stream_event") {
        session.inFlightUserTurn = undefined;
        // Same as the assistant branch: progress clears the nudge budget. This is
        // the earliest output signal, so it is what makes a resumed turn that
        // streams for minutes before failing again eligible for another nudge.
        if (session.continuationAttempts) session.continuationAttempts = 0;
        companionBus.emit("message:stream_event", { sessionId: session.id, message: msg });
      }

      // -- result: update session cost/turns, refresh git, notify listeners
      if (msg.type === "result") {
        const resultData = msg.data;
        // The turn completed (even if it errored) — no replay needed.
        session.inFlightUserTurn = undefined;
        // The turn is genuinely finished, so a later relaunch must not nudge it.
        session.turnAwaitingResult = false;
        // Detect auth failures (expired/invalid credentials). The CLI keeps
        // running in stream-json mode, so this is the primary auth signal — not
        // a process exit. Flag the session so auto-relaunch is skipped (the
        // orchestrator surfaces a re-login banner when it declines to relaunch).
        // We do NOT broadcast auth_status here: the raw result is forwarded to
        // browsers below (catch-all broadcast) and the client renders it via
        // describeResultError, which already includes the re-login guidance plus
        // the specific error detail — a second auth_status bubble would just
        // duplicate that same guidance.
        if (isAuthErrorResult(resultData)) {
          session.authBlocked = true;
        } else if (!resultData.is_error) {
          session.authBlocked = false;
        }
        session.state.total_cost_usd = resultData.total_cost_usd;
        session.state.num_turns = resultData.num_turns;
        if (typeof resultData.total_lines_added === "number") {
          session.state.total_lines_added = resultData.total_lines_added;
        }
        if (typeof resultData.total_lines_removed === "number") {
          session.state.total_lines_removed = resultData.total_lines_removed;
        }
        if (resultData.modelUsage) {
          for (const usage of Object.values(resultData.modelUsage)) {
            if (usage.contextWindow > 0) {
              const pct = Math.round(
                ((usage.inputTokens + usage.outputTokens) / usage.contextWindow) * 100
              );
              session.state.context_used_percent = Math.max(0, Math.min(pct, 100));
            }
          }
        }
        this.refreshGitInfo(session, { broadcastUpdate: true, notifyPoller: true });
        this.appendHistory(session, msg);
        session.stateMachine.transition("ready", "turn_completed");
        this.persistSession(session);
        companionBus.emit("message:result", { sessionId: session.id, message: msg });

        // Trigger auto-naming after first successful result
        if (
          !(resultData as { is_error?: boolean }).is_error &&
          !this.autoNamingAttempted.has(session.id)
        ) {
          this.autoNamingAttempted.add(session.id);
          const firstUserMsg = session.messageHistory.find((m) => m.type === "user_message");
          if (firstUserMsg && firstUserMsg.type === "user_message") {
            companionBus.emit("session:first-turn-completed", { sessionId: session.id, firstUserMessage: firstUserMsg.content });
          }
        }
      }

      // -- permission_request: AI validation, add to pending ---------------
      if (msg.type === "permission_request") {
        const perm = msg.request;
        metricsCollector.recordPermissionRequested(perm.request_id, session.id);

        // AI Validation Mode: evaluate the tool call before showing to user
        const aiSettings = getEffectiveAiValidation(session.state);
        if (
          aiSettings.enabled
          && aiSettings.anthropicApiKey
          && perm.tool_name !== "AskUserQuestion"
          && perm.tool_name !== "ExitPlanMode"
        ) {
          // Run AI validation async
          this.handleAiValidation(session, adapter, perm).catch((err) => {
            console.warn(`[ws-bridge] AI validation error for tool=${perm.tool_name} request_id=${perm.request_id} session=${session.id}, falling through to manual:`, err);
            // On error, fall through to normal permission flow
            session.pendingPermissions.set(perm.request_id, perm);
            session.stateMachine.transition("awaiting_permission", "ai_validation_error_fallback");
            this.persistSession(session);
            this.broadcastToBrowsers(session, msg);
          });
          return; // Don't broadcast yet — AI validation is async
        }

        session.pendingPermissions.set(perm.request_id, perm);
        session.stateMachine.transition("awaiting_permission", "permission_requested");
        this.persistSession(session);
        companionBus.emit("permission:requested", { sessionId: session.id, request: perm });
      }

      // -- permission_cancelled: remove from pending -----------------------
      if (msg.type === "permission_cancelled") {
        const reqId = (msg as { request_id: string }).request_id;
        session.pendingPermissions.delete(reqId);
        // If no more pending permissions, transition back to streaming
        if (session.pendingPermissions.size === 0 && session.stateMachine.phase === "awaiting_permission") {
          session.stateMachine.transition("streaming", "permission_cancelled");
        }
        this.persistSession(session);
        companionBus.emit("permission:cancelled", { sessionId: session.id, requestId: reqId });
      }

      // -- system_event: append to history (except hook_progress) ----------
      if (msg.type === "system_event") {
        const event = msg.event;
        if (event.subtype !== "hook_progress") {
          this.appendHistory(session, msg);
          this.persistSession(session);
        }
      }

      // Broadcast all messages to browsers
      this.broadcastToBrowsers(session, msg);
    });

    // ── onSessionMeta — metadata updates (CLI session ID, model, cwd) ────
    adapter.onSessionMeta((meta) => {
      if (meta.cliSessionId) {
        companionBus.emit("session:cli-id-received", { sessionId: session.id, cliSessionId: meta.cliSessionId });
      }
      if (meta.model) session.state.model = meta.model;
      // For containerized sessions, the CLI reports the container's cwd (e.g. /workspace).
      // Keep the host path (set by markContainerized()) for correct project grouping.
      if (meta.cwd && !session.state.is_containerized) {
        session.state.cwd = meta.cwd;
      }
      session.state.backend_type = session.backendType;
      this.refreshGitInfo(session, { broadcastUpdate: true, notifyPoller: true });
      this.persistSession(session);
      if (session.pendingMessages.length > 0 && adapter.isConnected()) {
        this.flushQueuedBrowserMessages(session, adapter, "backend_session_meta");
      }
    });

    // ── onDisconnect — handle transport disconnection ────────────────────
    adapter.onDisconnect(() => {
      // Guard: only act if THIS adapter is still the active one
      if (session.backendAdapter !== adapter) {
        console.log(`[ws-bridge] Ignoring stale disconnect for session ${sessionId} (adapter replaced)`);
        return;
      }

      // For the legacy WS Claude transport, disconnect is handled by the
      // handleCLIClose debounce logic — do nothing here.
      if (isLegacyWsClaude) {
        return;
      }

      // For server-owned adapters (Codex + stdio Claude): transition to
      // "reconnecting" with a short debounce (5s vs 15s for the legacy WS
      // Claude transport, since there's no WebSocket cycling).
      session.backendAdapter = null;
      // This path serves BOTH stdio Claude and Codex, but every label here used
      // to say "Codex" — so a Claude session's disconnects were filed under the
      // wrong backend in the logs, and forensics silently searched the wrong
      // term. Label from the session's actual backend instead.
      const backend = session.backendType;
      session.stateMachine.transition("reconnecting", `${backend}_adapter_disconnected`);
      this.persistSession(session);
      log.info("ws-bridge", "Backend adapter disconnected, starting debounce", {
        sessionId,
        backendType: backend,
      });

      const existing = this.disconnectTimers.get(sessionId);
      if (existing) clearTimeout(existing);
      this.disconnectTimers.set(sessionId, setTimeout(() => {
        this.disconnectTimers.delete(sessionId);
        // Check if a new adapter reconnected during the grace period
        if (session.backendAdapter?.isConnected()) return;

        log.warn("ws-bridge", "Backend disconnect confirmed", { sessionId, backendType: backend });
        for (const [reqId] of session.pendingPermissions) {
          this.broadcastToBrowsers(session, { type: "permission_cancelled", request_id: reqId });
        }
        session.pendingPermissions.clear();
        session.stateMachine.transition("terminated", "disconnect_confirmed");
        this.persistSession(session);
        this.broadcastCliDisconnected(session, `${backend}_disconnect_confirmed`);

        // Request auto-relaunch regardless of browser state — proactive
        // keepalive in the orchestrator ensures headless sessions stay alive.
        companionBus.emit("session:relaunch-needed", { sessionId, reason: "backend_disconnect" });
      }, WsBridge.CODEX_DISCONNECT_DEBOUNCE_MS));
    });

    // ── onInitError (optional) ───────────────────────────────────────────
    adapter.onInitError?.((error) => {
      log.error("ws-bridge", "Backend init error", { sessionId, error });
      this.broadcastToBrowsers(session, { type: "error", message: error });
    });

    // Replay a turn that was dispatched but never answered before the previous
    // CLI died. --resume restores the conversation context but does NOT re-run
    // an unanswered prompt, so without this the relaunched session sits idle
    // forever ("no answer"). Replay at most once per turn to avoid a poison
    // prompt looping the CLI. Prepended so it runs ahead of any later queue.
    if (
      !isLegacyWsClaude &&
      session.inFlightUserTurn &&
      !session.inFlightTurnReplayed &&
      !session.pendingMessages.includes(session.inFlightUserTurn)
    ) {
      session.pendingMessages.unshift(session.inFlightUserTurn);
      session.inFlightTurnReplayed = true;
      log.info("ws-bridge", "Replaying in-flight user turn after relaunch", {
        sessionId,
      });
      this.broadcastToBrowsers(session, {
        type: "error",
        message: "Reconnected — re-sending your last message, which the previous session didn't answer.",
      });
    } else if (
      !isLegacyWsClaude &&
      // Only when output had already begun: inFlightUserTurn is cleared by the
      // first token, so its absence is what distinguishes "died mid-answer"
      // from "died before answering". Without this check a poison prompt that
      // has exhausted its one replay would get nudged on every subsequent
      // relaunch, defeating inFlightTurnReplayed.
      !session.inFlightUserTurn &&
      session.turnAwaitingResult &&
      (session.continuationAttempts ?? 0) < MAX_CONTINUATION_NUDGES
    ) {
      // The turn died AFTER it had begun answering. `--resume` restores the
      // transcript but does not restart the turn, so without this the session
      // idles forever and a human eventually types "continue" by hand.
      //
      // Re-sending the original prompt is wrong here: work already happened and
      // replaying it would redo tool calls. A continuation nudge asks the model
      // to finish from where the transcript stops instead.
      //
      // Budgeted per *unproductive* nudge, not per turn: the counter resets as
      // soon as the continued turn emits output (see the assistant/stream_event
      // handlers), so a turn interrupted repeatedly still recovers each time
      // while a turn that dies without producing anything stops after
      // MAX_CONTINUATION_NUDGES. Unbounded looping is not a risk here anyway —
      // a nudge can only fire on adapter attach, and attaches are already
      // rate-limited by the orchestrator's MAX_AUTO_RELAUNCHES and
      // MAX_RELAUNCHES_PER_WINDOW caps.
      session.continuationAttempts = (session.continuationAttempts ?? 0) + 1;
      session.pendingMessages.unshift(JSON.stringify({
        type: "user_message",
        content: "Your previous response was interrupted before it finished. Continue from where you left off — do not repeat work that is already in the transcript.",
      }));
      log.info("ws-bridge", "Nudging interrupted turn to continue after relaunch", {
        sessionId,
        attempt: session.continuationAttempts,
        maxAttempts: MAX_CONTINUATION_NUDGES,
      });
      this.broadcastToBrowsers(session, {
        type: "error",
        message: "Reconnected — the previous answer was cut off, asking it to continue.",
      });
    }

    // Flush pending messages for server-owned backends (Codex + stdio Claude),
    // where attachment is the transport-open event. The legacy WS Claude
    // transport flushes in handleCLIOpen after attachWebSocket instead.
    if (!isLegacyWsClaude && session.pendingMessages.length > 0) {
      this.flushQueuedBrowserMessages(session, adapter, "adapter_attach");
      this.persistSession(session);
    }

    // Broadcast cli_connected
    this.broadcastToBrowsers(session, { type: "cli_connected" });
    log.info("ws-bridge", "Backend adapter attached", {
      sessionId,
      backendType: session.backendType,
    });
  }

  /** AI validation for permission requests — shared by Claude and Codex paths. */
  private async handleAiValidation(
    session: Session,
    adapter: IBackendAdapter,
    perm: PermissionRequest,
  ): Promise<void> {
    const aiSettings = getEffectiveAiValidation(session.state);
    const result = await validatePermission(
      perm.tool_name,
      perm.input,
      perm.description,
    );

    perm.ai_validation = {
      verdict: result.verdict,
      reason: result.reason,
      ruleBasedOnly: result.ruleBasedOnly,
    };

    // Auto-approve safe tools
    if (result.verdict === "safe" && aiSettings.autoApprove) {
      metricsCollector.recordPermissionResolved(perm.request_id, "allow", true);
      this.broadcastToBrowsers(session, {
        type: "permission_auto_resolved",
        request: perm,
        behavior: "allow",
        reason: result.reason,
      });
      adapter.send({
        type: "permission_response",
        request_id: perm.request_id,
        behavior: "allow",
        updated_input: perm.input,
      });
      companionBus.emit("permission:resolved", {
        sessionId: session.id,
        requestId: perm.request_id,
        behavior: "allow",
        resolvedBy: "ai",
        toolName: perm.tool_name,
        reason: result.reason,
      });
      return;
    }

    // Auto-deny dangerous tools
    if (result.verdict === "dangerous" && aiSettings.autoDeny) {
      metricsCollector.recordPermissionResolved(perm.request_id, "deny", true);
      this.broadcastToBrowsers(session, {
        type: "permission_auto_resolved",
        request: perm,
        behavior: "deny",
        reason: result.reason,
      });
      adapter.send({
        type: "permission_response",
        request_id: perm.request_id,
        behavior: "deny",
      });
      companionBus.emit("permission:resolved", {
        sessionId: session.id,
        requestId: perm.request_id,
        behavior: "deny",
        resolvedBy: "ai",
        toolName: perm.tool_name,
        reason: result.reason,
      });
      return;
    }

    // Uncertain or auto-action disabled: fall through to manual
    session.pendingPermissions.set(perm.request_id, perm);
    session.stateMachine.transition("awaiting_permission", "ai_validation_manual_fallback");
    this.persistSession(session);
    this.broadcastToBrowsers(session, {
      type: "permission_request",
      request: perm,
    });
    companionBus.emit("permission:requested", { sessionId: session.id, request: perm });
  }

  /** Cancel a pending disconnect debounce timer for a session, if any. */
  cancelDisconnectTimer(sessionId: string): boolean {
    const timer = this.disconnectTimers.get(sessionId);
    if (!timer) return false;
    clearTimeout(timer);
    this.disconnectTimers.delete(sessionId);
    return true;
  }

  // ── CLI WebSocket handlers ──────────────────────────────────────────────

  handleCLIOpen(ws: ServerWebSocket<SocketData>, sessionId: string) {
    metricsCollector.recordWsConnection("cli", "open");
    this.recorder?.recordEvent(sessionId, "ws_open", "cli");
    const session = this.getOrCreateSession(sessionId);

    // Create or retrieve ClaudeAdapter for this session
    let adapter: ClaudeAdapter;
    let isNewAdapter = false;
    if (session.backendAdapter instanceof ClaudeAdapter) {
      adapter = session.backendAdapter;
    } else {
      isNewAdapter = true;
      adapter = new ClaudeAdapter(sessionId, {
        recorder: this.recorder,
        onActivityUpdate: () => { session.lastCliActivityTs = Date.now(); },
        cwd: session.state.cwd,
      });
      // Wire up the shared event pipeline via attachBackendAdapter
      // (also broadcasts cli_connected for new adapters)
      this.attachBackendAdapter(sessionId, adapter);
    }
    // For relaunched sessions the state machine may be "terminated".
    // Step through terminated → starting first so the cli_ws_open trigger can land.
    if (session.stateMachine.phase === "terminated") {
      session.stateMachine.transition("starting", "cli_reattached");
    }
    session.stateMachine.transition("initializing", "cli_ws_open");

    // Cancel any pending disconnect debounce timer — CLI reconnected in time
    if (this.cancelDisconnectTimer(sessionId)) {
      log.info("ws-bridge", "CLI reconnected (debounce cancelled)", { sessionId });
    } else {
      log.info("ws-bridge", "CLI connected", { sessionId });
    }

    // Attach the raw WebSocket to the adapter (flushes pending NDJSON)
    adapter.attachWebSocket(ws);

    // Broadcast cli_connected on reconnection (new adapters already got this
    // via attachBackendAdapter to avoid double-broadcasting)
    if (!isNewAdapter) {
      this.broadcastToBrowsers(session, { type: "cli_connected" });
    }

    // Flush any messages queued while waiting for the CLI WebSocket.
    // Per the SDK protocol, the first user message triggers system.init,
    // so we must send it as soon as the WebSocket is open — NOT wait for
    // system.init (which would create a deadlock for slow-starting sessions
    // like Docker containers where the user message arrives before CLI connects).
    if (session.pendingMessages.length > 0) {
      console.log(`[ws-bridge] Flushing ${session.pendingMessages.length} queued message(s) on CLI connect for session ${sessionId}`);
      const queued = session.pendingMessages.splice(0);
      for (const raw of queued) {
        try {
          const queued_msg = JSON.parse(raw) as BrowserOutgoingMessage;
          adapter.send(queued_msg);
        } catch {
          console.warn(`[ws-bridge] Failed to parse queued message: ${raw.substring(0, 100)}`);
        }
      }
    }
  }

  handleCLIMessage(ws: ServerWebSocket<SocketData>, raw: string | Buffer) {
    const data = typeof raw === "string" ? raw : raw.toString("utf-8");
    const sessionId = (ws.data as CLISocketData).sessionId;
    const session = this.sessions.get(sessionId);
    if (!session) return;

    // Delegate raw NDJSON parsing, dedup, and routing to the ClaudeAdapter
    // (recording is done inside the adapter's handleRawMessage)
    if (!(session.backendAdapter instanceof ClaudeAdapter)) {
      console.warn(`[ws-bridge] handleCLIMessage: no ClaudeAdapter for session ${sessionId}, dropping message`);
      return;
    }
    session.backendAdapter.handleRawMessage(data);
  }

  handleCLIClose(ws: ServerWebSocket<SocketData>) {
    metricsCollector.recordWsConnection("cli", "close");
    const sessionId = (ws.data as CLISocketData).sessionId;
    this.recorder?.recordEvent(sessionId, "ws_close", "cli");
    const session = this.sessions.get(sessionId);
    if (!session) return;

    // Detach the WebSocket from the ClaudeAdapter (guards against stale sockets)
    if (session.backendAdapter instanceof ClaudeAdapter) {
      session.backendAdapter.detachWebSocket(ws);
    }
    // Capture the phase BEFORE we transition to "reconnecting": a close while
    // the session was mid-turn (streaming / awaiting_permission / compacting)
    // is the case that orphans an in-flight reply on the client (the "stuck
    // sparkle"). The debounced log below uses this to flag mid-turn interruptions.
    const phaseAtClose = session.stateMachine.phase;
    const interruptedMidTurn =
      phaseAtClose === "streaming" ||
      phaseAtClose === "awaiting_permission" ||
      phaseAtClose === "compacting";
    session.stateMachine.transition("reconnecting", "cli_ws_closed");

    // Debounce: delay disconnect notification by 15s.
    // CLI cycles its WebSocket every ~30s (close code 1000) and uses exponential
    // backoff (1s → 2s → 4s → 8s → …) on reconnect. After rapid successive
    // disconnects, the backoff can exceed 5s, so we use 15s to cover the worst
    // case (8s backoff + connection overhead).
    const existing = this.disconnectTimers.get(sessionId);
    if (existing) clearTimeout(existing);
    this.disconnectTimers.set(sessionId, setTimeout(() => {
      this.disconnectTimers.delete(sessionId);
      // Check if CLI reconnected during grace period
      if (session.backendAdapter?.isConnected()) return;
      log.warn("ws-bridge", "CLI disconnect confirmed", {
        sessionId,
        phaseAtClose,
        interruptedMidTurn,
      });
      session.stateMachine.transition("terminated", "disconnect_confirmed");
      this.broadcastCliDisconnected(session, "cli_disconnect_confirmed", {
        phaseAtClose,
        interruptedMidTurn,
      });
      for (const [reqId] of session.pendingPermissions) {
        this.broadcastToBrowsers(session, { type: "permission_cancelled", request_id: reqId });
      }
      session.pendingPermissions.clear();

      // Request auto-relaunch regardless of browser state — the proactive
      // keepalive in the orchestrator ensures headless sessions stay alive.
      companionBus.emit("session:relaunch-needed", { sessionId, reason: "backend_disconnect" });
    }, WsBridge.DISCONNECT_DEBOUNCE_MS));
  }

  // ── Browser WebSocket handlers ──────────────────────────────────────────

  handleBrowserOpen(ws: ServerWebSocket<SocketData>, sessionId: string) {
    metricsCollector.recordWsConnection("browser", "open");
    this.recorder?.recordEvent(sessionId, "ws_open", "browser");
    const session = this.getOrCreateSession(sessionId);
    const browserData = ws.data as BrowserSocketData;
    browserData.subscribed = false;
    browserData.lastAckSeq = 0;
    session.browserSockets.add(ws);
    log.info("ws-bridge", "Browser connected", { sessionId, browsers: session.browserSockets.size });

    // Cancel idle kill watchdog — a browser is back
    this.stopIdleKillWatchdog(sessionId);

    // Refresh git state on browser connect so branch changes made mid-session are reflected.
    // broadcastUpdate: the refresh is async now, so fresh git info can no
        // longer ride along in the snapshot broadcast below — it follows as a
        // session_update once the git calls land (only when something changed).
        this.refreshGitInfo(session, { broadcastUpdate: true, notifyPoller: true });

    // Send current session state as snapshot
    const snapshot: BrowserIncomingMessage = {
      type: "session_init",
      session: session.state,
    };
    this.sendToBrowser(ws, snapshot);

    // Replay message history so the browser can reconstruct the conversation
    if (session.messageHistory.length > 0) {
      this.sendToBrowser(ws, {
        type: "message_history",
        messages: session.messageHistory,
      });
    }

    // Send any pending permission requests
    for (const perm of session.pendingPermissions.values()) {
      this.sendToBrowser(ws, { type: "permission_request", request: perm });
    }

    // Notify if backend is not connected and request relaunch.
    // Treat an attached adapter as "alive" during init — `isConnected()`
    // may flip true only after initialize/thread start, and relaunching
    // during that window can kill a healthy startup.
    const backendConnected = !!session.backendAdapter;

    if (!backendConnected && !this.disconnectTimers.has(sessionId)) {
      // Only signal disconnection if we're not within the debounce window
      // (CLI may be mid-reconnect — avoid UI flap and spurious relaunch)
      // Same banner, different trigger: a browser attached to a session whose
      // backend is already gone. Logged in the same shape so both paths surface
      // under one grep.
      log.warn("ws-bridge", "UI: CLI disconnected banner shown", {
        sessionId,
        reason: "backend_dead_on_browser_open",
        backendType: session.backendType,
        phase: session.stateMachine.phase,
        browsers: session.browserSockets.size,
      });
      this.sendToBrowser(ws, { type: "cli_disconnected" });
      companionBus.emit("session:relaunch-needed", { sessionId, reason: "browser_open" });
    }
  }

  handleBrowserMessage(ws: ServerWebSocket<SocketData>, raw: string | Buffer) {
    const data = typeof raw === "string" ? raw : raw.toString("utf-8");
    const sessionId = (ws.data as BrowserSocketData).sessionId;
    const session = this.sessions.get(sessionId);
    if (!session) return;

    // Record raw incoming browser message
    this.recorder?.record(sessionId, "in", data, "browser", session.backendType, session.state.cwd);

    // Pipeline: parse → route (dedup happens inside routeBrowserMessage)
    const msg = parseBrowserMessage(data);
    if (!msg) return;

    this.routeBrowserMessage(session, msg, ws);
  }

  /** Send a user message into a session programmatically (no browser required).
   *  Used by the cron scheduler, agent executor and the session orchestrator
   *  (initial prompt at create time). Goes through the same path as a
   *  browser-sent message: recorded in history, broadcast to attached
   *  browsers, and queued in the persisted pendingMessages if the backend
   *  isn't connected yet. */
  injectUserMessage(
    sessionId: string,
    content: string,
    opts?: {
      attachments?: MessageAttachmentData[];
      /** Browser-generated id so an optimistic local echo dedups against the replayed history entry. */
      clientMsgId?: string;
    },
  ): void {
    const session = this.sessions.get(sessionId);
    if (!session) {
      console.error(`[ws-bridge] Cannot inject message: session ${sessionId} not found`);
      return;
    }
    this.routeBrowserMessage(session, {
      type: "user_message",
      content,
      attachments: opts?.attachments,
      client_msg_id: opts?.clientMsgId,
    });
  }

  /** Configure MCP servers on a session programmatically (no browser required).
   *  Used by the agent executor to set up MCP servers after CLI connects. */
  injectMcpSetServers(sessionId: string, servers: Record<string, McpServerConfig>): void {
    const session = this.sessions.get(sessionId);
    if (!session) {
      console.error(`[ws-bridge] Cannot inject MCP servers: session ${sessionId} not found`);
      return;
    }
    this.routeBrowserMessage(session, { type: "mcp_set_servers", servers });
  }

  /** Send an initialize control request with context appended to the system prompt.
   *  Must be called before the first user message. Claude-specific: uses ClaudeAdapter
   *  to send a raw control_request. If CLI isn't connected yet, the adapter queues it. */
  injectSystemPrompt(sessionId: string, appendSystemPrompt: string): void {
    const session = this.sessions.get(sessionId);
    if (!session) {
      console.error(`[ws-bridge] Cannot inject system prompt: session ${sessionId} not found`);
      return;
    }
    if (session.backendAdapter instanceof ClaudeAdapter) {
      const { randomUUID } = require("node:crypto") as typeof import("node:crypto");
      const ndjson = JSON.stringify({
        type: "control_request",
        request_id: randomUUID(),
        request: { subtype: "initialize", appendSystemPrompt },
      });
      session.backendAdapter.sendRawNDJSON(ndjson);
    }
  }

  handleBrowserClose(ws: ServerWebSocket<SocketData>) {
    metricsCollector.recordWsConnection("browser", "close");
    const sessionId = (ws.data as BrowserSocketData).sessionId;
    this.recorder?.recordEvent(sessionId, "ws_close", "browser");
    const session = this.sessions.get(sessionId);
    if (!session) return;

    session.browserSockets.delete(ws);
    log.info("ws-bridge", "Browser disconnected", { sessionId, browsers: session.browserSockets.size });

    // Start idle kill watchdog when last browser disconnects
    if (session.browserSockets.size === 0 && !this.idleKillTimers.has(sessionId)) {
      this.startIdleKillWatchdog(sessionId);
    }
  }

  // ── Idle kill watchdog ─────────────────────────────────────────────────

  private static readonly IDLE_KILL_THRESHOLD_MS = Number(
    process.env.COMPANION_IDLE_KILL_MINUTES
      ? Number(process.env.COMPANION_IDLE_KILL_MINUTES) * 60_000
      : 24 * 60 * 60_000, // 24 hours default
  );
  private static readonly IDLE_CHECK_INTERVAL_MS = 60_000; // check every 60s

  private startIdleKillWatchdog(sessionId: string) {
    // Reset activity timestamp so we measure from when browsers left, not from
    // last CLI message (which may have been seconds ago during active work)
    const session = this.sessions.get(sessionId);
    if (session) {
      session.lastCliActivityTs = Date.now();
    }
    console.log(`[ws-bridge] Starting idle kill watchdog for ${sessionId} (threshold: ${WsBridge.IDLE_KILL_THRESHOLD_MS / 60_000}min)`);
    const timer = setInterval(() => {
      this.checkIdleKill(sessionId);
    }, WsBridge.IDLE_CHECK_INTERVAL_MS);
    this.idleKillTimers.set(sessionId, timer);
  }

  private stopIdleKillWatchdog(sessionId: string) {
    const timer = this.idleKillTimers.get(sessionId);
    if (timer) {
      clearInterval(timer);
      this.idleKillTimers.delete(sessionId);
      console.log(`[ws-bridge] Cancelled idle kill watchdog for ${sessionId} (browser reconnected)`);
    }
  }

  private checkIdleKill(sessionId: string) {
    const session = this.sessions.get(sessionId);
    if (!session) {
      this.stopIdleKillWatchdog(sessionId);
      return;
    }

    // Browser reconnected — cancel
    if (session.browserSockets.size > 0) {
      this.stopIdleKillWatchdog(sessionId);
      return;
    }

    const idleMs = Date.now() - session.lastCliActivityTs;
    if (idleMs < WsBridge.IDLE_KILL_THRESHOLD_MS) {
      return; // still active or not idle long enough
    }

    // Truly idle with no browsers — kill
    console.log(`[ws-bridge] Idle kill triggered for ${sessionId} (idle ${Math.round(idleMs / 60_000)}min, 0 browsers)`);
    this.stopIdleKillWatchdog(sessionId);
    companionBus.emit("session:idle-kill", { sessionId });
  }

  /** Append to messageHistory with cap. Delegates to ws-bridge-persist. */
  private appendHistory(session: Session, msg: BrowserIncomingMessage) {
    appendHistoryFn(session, msg);
  }

  // ── Browser message routing ─────────────────────────────────────────────

  private routeBrowserMessage(
    session: Session,
    msg: BrowserOutgoingMessage,
    ws?: ServerWebSocket<SocketData>,
  ) {
    // Bridge-level message types — never forwarded to backend
    if (msg.type === "session_subscribe") {
      handleSessionSubscribe(
        session,
        ws,
        msg.last_seq,
        this.sendToBrowser.bind(this),
        isHistoryBackedEvent,
      );
      return;
    }

    if (msg.type === "session_ack") {
      handleSessionAck(session, ws, msg.last_seq, this.persistSession.bind(this));
      return;
    }

    if (msg.type === "user_message") {
      // Validate attachments before doing any work; reject the whole message
      // on failure so the user sees a single clear error rather than a
      // partially-applied turn. This runs before the dedup check, so a refused
      // message is not remembered and the user can retry it under the same id.
      const attachmentError = validateAttachments(msg.attachments);
      if (attachmentError) {
        log.warn("ws-bridge", "Rejecting user_message with invalid attachments", {
          sessionId: session.id,
          error: attachmentError,
        });
        if (ws) {
          this.sendToBrowser(ws, { type: "error", message: `Attachment rejected: ${attachmentError}`, client_msg_id: msg.client_msg_id });
        }
        return;
      }
    }

    // Dedup idempotent messages
    if (deduplicateBrowserMessage(
      msg,
      IDEMPOTENT_BROWSER_MESSAGE_TYPES,
      session,
      WsBridge.PROCESSED_CLIENT_MSG_ID_LIMIT,
      this.persistSession.bind(this),
    )) {
      return;
    }

    // -- set_ai_validation: bridge-level, not forwarded to backend --------
    if (msg.type === "set_ai_validation") {
      handleSetAiValidation(session, msg);
      this.persistSession(session);
      this.broadcastToBrowsers(session, {
        type: "session_update",
        session: {
          aiValidationEnabled: session.state.aiValidationEnabled,
          aiValidationAutoApprove: session.state.aiValidationAutoApprove,
          aiValidationAutoDeny: session.state.aiValidationAutoDeny,
        },
      });
      return;
    }

    // -- set_magic_ui: bridge-level, not forwarded to backend -------------
    if (msg.type === "set_magic_ui") {
      handleSetMagicUi(session, msg);
      this.persistSession(session);
      this.broadcastToBrowsers(session, {
        type: "session_update",
        session: {
          magicUiActive: session.state.magicUiActive,
        },
      });
      companionBus.emit("magic-ui:setting-changed", {
        sessionId: session.id,
        magicUiActive: session.state.magicUiActive,
      });
      return;
    }

    // -- magic_ui_sync: bridge-level snapshot request ---------------------
    if (msg.type === "magic_ui_sync") {
      companionBus.emit("magic-ui:sync-requested", { sessionId: session.id });
      return;
    }

    // -- user_message: store in history before delegating to adapter ------
    if (msg.type === "user_message") {
      metricsCollector.recordTurnStarted(session.id);
      const ts = Date.now();
      const userMessage: BrowserIncomingMessage = {
        type: "user_message",
        content: msg.content,
        timestamp: ts,
        id: msg.client_msg_id || `user-${ts}-${this.userMsgCounter++}`,
        attachments: msg.attachments,
      };
      this.appendHistory(session, userMessage);
      session.lastUserMessageAt = ts;
      const transitioned = session.stateMachine.transition("streaming", "user_message");
      if (!transitioned) {
        // Session not ready yet (e.g. still initializing). Log a warning so
        // protocol drift is visible, but still forward the message — the
        // backend adapter has its own internal queue for pre-init messages.
        log.warn("ws-bridge", "Session not ready for user message, forwarding to adapter queue", {
          sessionId: session.id,
          phase: session.stateMachine.phase,
        });
        // A terminated session has no process to drain that queue, so the
        // message would sit there until some unrelated event (proactive
        // keepalive) happened to relaunch — the user sees a dead session that
        // silently swallows input. Typing into a terminated session is an
        // explicit request to resume it, so ask for the relaunch here:
        // terminated -> starting is legal, and the queue flushes on attach.
        if (session.stateMachine.phase === "terminated") {
          log.info("ws-bridge", "User message in terminated session; requesting relaunch", {
            sessionId: session.id,
          });
          companionBus.emit("session:relaunch-needed", { sessionId: session.id, reason: "user_message" });
        }
      }
      this.persistSession(session);
      this.broadcastToBrowsers(session, userMessage);
      // Track this turn as in-flight so it can be replayed if the CLI dies
      // before answering. Stored as the original outgoing message so the
      // relaunch flush can re-send it verbatim. A new turn resets the
      // one-shot replay guard.
      session.inFlightUserTurn = JSON.stringify(msg);
      session.inFlightTurnReplayed = false;
      // Tracked separately from inFlightUserTurn, which is cleared on the first
      // token: this stays set until the turn actually finishes, so an interrupt
      // *mid-answer* is still recognisable as an unfinished turn.
      session.turnAwaitingResult = true;
      session.continuationAttempts = 0;
      // A fresh turn is an attempt to make progress (e.g. after the user
      // re-authenticated), so clear any stale auth-block — a genuine crash on
      // this new turn should be allowed to auto-relaunch again.
      session.authBlocked = false;
    }

    // -- permission_response: populate updatedInput fallback from pending, then remove -------
    if (msg.type === "permission_response") {
      metricsCollector.recordPermissionResolved(msg.request_id, msg.behavior as "allow" | "deny", false);
      const pending = session.pendingPermissions.get(msg.request_id);
      // When the browser sends allow without updated_input, use the original tool input
      // as a fallback. This matches the pre-adapter behavior.
      if (msg.behavior === "allow" && !msg.updated_input && pending?.input) {
        msg = { ...msg, updated_input: pending.input };
      }
      session.pendingPermissions.delete(msg.request_id);
      session.stateMachine.transition("streaming", "permission_resolved");
      this.persistSession(session);
      companionBus.emit("permission:resolved", {
        sessionId: session.id,
        requestId: msg.request_id,
        behavior: msg.behavior as "allow" | "deny",
        resolvedBy: "user",
        toolName: pending?.tool_name,
        answers: extractAskUserAnswers(msg.updated_input),
      });
    }

    // -- set_model: persist the new model so it survives relaunch, then fall
    // through to forward it to the adapter (switches the live process). ------
    // Without persisting here, a switch takes effect on the running CLI but
    // reverts on the next relaunch (wedge recovery, --resume, server restart),
    // because cli-launcher rebuilds argv from the persisted session.state.model.
    // This is backend-agnostic: it fixes Claude and is required for Codex too.
    // We deliberately do NOT return — the message must still reach the adapter.
    if (msg.type === "set_model" && msg.model) {
      session.state.model = msg.model;
      this.persistSession(session);
      this.broadcastToBrowsers(session, {
        type: "session_update",
        session: { model: msg.model },
      });
    }

    // Delegate to the backend adapter if connected; otherwise queue for later flush.
    // For Claude: adapter may exist but WS is disconnected (CLI cycling). Queue at
    // bridge level so handleCLIOpen flushes via adapter.send() after reconnect.
    if (session.backendAdapter?.isConnected()) {
      if (session.pendingMessages.length > 0) {
        this.flushQueuedBrowserMessages(session, session.backendAdapter, "backend_connected_send");
        // Preserve FIFO ordering: if flush was interrupted and left pending
        // messages, queue this incoming message behind them instead of sending
        // it immediately (which could overtake older queued work).
        if (session.pendingMessages.length > 0) {
          this.enqueuePendingMessage(session, JSON.stringify(msg));
          this.persistSession(session);
          return;
        }
      }
      const sent = session.backendAdapter.send(msg);
      // Codex can be "adapter-connected" while its underlying transport is in a
      // transient disconnected state. If send rejects retryable messages, keep
      // them queued so they can be flushed after reconnect/relaunch.
      if (!sent && RETRYABLE_BACKEND_MESSAGE_TYPES.has(msg.type)) {
        log.warn("ws-bridge", "Backend send failed, re-queuing", {
          sessionId: session.id,
          messageType: msg.type,
        });
        this.enqueuePendingMessage(session, JSON.stringify(msg));
      }
      this.persistSession(session);
    } else {
      // Adapter not yet attached or transport disconnected — queue for when it reconnects
      log.info("ws-bridge", "Backend not connected, queuing message", {
        sessionId: session.id,
        messageType: msg.type,
      });
      this.enqueuePendingMessage(session, JSON.stringify(msg));
      this.persistSession(session);
    }
  }

  // ── Transport helpers (delegate to ws-bridge-publish) ────────────────────

  /** Push a session name update to all connected browsers for a session. */
  broadcastNameUpdate(sessionId: string, name: string): void {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    this.broadcastToBrowsers(session, { type: "session_name_update", name });
  }

  /**
   * Broadcast `cli_disconnected` and record it, in that order, from one place.
   *
   * `cli_disconnected` is what puts the "CLI disconnected / Reconnect" banner in
   * front of the user, so every occurrence must be greppable afterwards — this
   * is the single most reported symptom and was previously logged inconsistently
   * across the four call sites (two `console.log`, one `log.warn` describing the
   * cause rather than the broadcast, one silent).
   *
   * Emitting it here means the log line and the banner cannot drift apart: if
   * the user saw the banner, this line exists.
   */
  private broadcastCliDisconnected(
    session: Session,
    reason: string,
    detail: Record<string, unknown> = {},
  ) {
    log.warn("ws-bridge", "UI: CLI disconnected banner shown", {
      sessionId: session.id,
      reason,
      backendType: session.backendType,
      phase: session.stateMachine.phase,
      browsers: session.browserSockets.size,
      ...detail,
    });
    this.broadcastToBrowsers(session, { type: "cli_disconnected" });
  }

  private broadcastToBrowsers(session: Session, msg: BrowserIncomingMessage) {
    broadcastToBrowsersFn(session, msg, {
      eventBufferLimit: EVENT_BUFFER_LIMIT,
      recorder: this.recorder,
      persistFn: this.persistSession.bind(this),
    });
  }

  private sendToBrowser(ws: ServerWebSocket<SocketData>, msg: BrowserIncomingMessage) {
    sendToBrowserFn(ws, msg);
  }

  /**
   * Flush queued browser-originated messages to an attached backend adapter.
   * Keeps ordering and re-queues retryable messages if dispatch fails.
   */
  /** Enqueue a browser→backend message, dropping the oldest if the queue is full. */
  private enqueuePendingMessage(session: Session, raw: string): void {
    if (session.pendingMessages.length >= WsBridge.PENDING_MESSAGES_LIMIT) {
      const dropped = session.pendingMessages.shift();
      log.warn("ws-bridge", "Pending message queue full, dropping oldest message", {
        sessionId: session.id,
        queueSize: session.pendingMessages.length,
        droppedPreview: dropped?.substring(0, 80),
      });
      this.broadcastToBrowsers(session, {
        type: "error",
        message: "Message queue full: the oldest queued message was discarded.",
      });
    }
    session.pendingMessages.push(raw);
  }

  private flushQueuedBrowserMessages(session: Session, adapter: IBackendAdapter, reason: string): void {
    if (session.pendingMessages.length === 0) return;

    log.info("ws-bridge", "Flushing queued messages", {
      sessionId: session.id,
      backendType: session.backendType,
      reason,
      count: session.pendingMessages.length,
    });

    const queued = session.pendingMessages.splice(0);
    for (let i = 0; i < queued.length; i++) {
      const raw = queued[i];
      let queuedMsg: BrowserOutgoingMessage;
      try {
        queuedMsg = JSON.parse(raw) as BrowserOutgoingMessage;
      } catch {
        log.warn("ws-bridge", "Failed to parse queued message during flush", {
          sessionId: session.id,
          backendType: session.backendType,
          rawPreview: raw.substring(0, 100),
        });
        continue;
      }

      const sent = adapter.send(queuedMsg);
      if (!sent && RETRYABLE_BACKEND_MESSAGE_TYPES.has(queuedMsg.type)) {
        const remaining = queued.slice(i);
        session.pendingMessages = remaining.concat(session.pendingMessages);
        log.warn("ws-bridge", "Queued message flush interrupted, re-queued remaining messages", {
          sessionId: session.id,
          backendType: session.backendType,
          reason,
          failedMessageType: queuedMsg.type,
          remaining: remaining.length,
        });
        break;
      }

      if (!sent) {
        log.warn("ws-bridge", "Dropping non-retryable queued message after flush failure", {
          sessionId: session.id,
          backendType: session.backendType,
          reason,
          failedMessageType: queuedMsg.type,
        });
      }
    }
  }
}
