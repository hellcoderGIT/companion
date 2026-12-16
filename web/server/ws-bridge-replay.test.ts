import { describe, it, expect, vi } from "vitest";
import { isHistoryBackedEvent, sequenceEvent, shouldBufferForReplay } from "./ws-bridge-replay.js";
import type { BrowserIncomingMessage, ReplayableBrowserIncomingMessage } from "./session-types.js";
import type { Session } from "./ws-bridge-types.js";

describe("isHistoryBackedEvent", () => {
  it("treats persisted system_event subtypes as history-backed", () => {
    // compact_boundary is persisted in messageHistory, so replay fallback can
    // safely skip it and rely on message_history payload.
    const msg: ReplayableBrowserIncomingMessage = {
      type: "system_event",
      event: {
        subtype: "compact_boundary",
        compact_metadata: { trigger: "auto", pre_tokens: 1234 },
        uuid: "u1",
        session_id: "s1",
      },
      timestamp: 1000,
    };

    expect(isHistoryBackedEvent(msg)).toBe(true);
  });

  it("treats hook_progress as transient (not history-backed)", () => {
    // hook_progress is intentionally not persisted to avoid history bloat,
    // so replay fallback must keep sending missed events from the buffer.
    const msg: ReplayableBrowserIncomingMessage = {
      type: "system_event",
      event: {
        subtype: "hook_progress",
        hook_id: "hk-1",
        hook_name: "lint",
        hook_event: "post_tool_use",
        stdout: "running",
        stderr: "",
        output: "running",
        uuid: "u2",
        session_id: "s1",
      },
      timestamp: 1001,
    };

    expect(isHistoryBackedEvent(msg)).toBe(false);
  });
});

describe("shouldBufferForReplay", () => {
  it("excludes session_files snapshots from the replay buffer", () => {
    // The files listing is refetchable via REST, so buffering it would only
    // evict real conversation events from the bounded replay buffer.
    expect(shouldBufferForReplay({ type: "session_files", files: [] })).toBe(false);
  });

  it("still excludes the snapshot types and buffers normal events", () => {
    // Regression guard for the pre-existing exclusions.
    expect(shouldBufferForReplay({ type: "message_history", messages: [] } as BrowserIncomingMessage)).toBe(false);
    expect(shouldBufferForReplay({ type: "event_replay", events: [] } as BrowserIncomingMessage)).toBe(false);
    expect(shouldBufferForReplay({ type: "cli_connected" })).toBe(true);
  });

  it("sequenceEvent assigns a seq to session_files but neither buffers nor persists it", () => {
    // If a caller ever routes the listing through the sequenced path, it must
    // still stay out of the replay buffer.
    const session = { nextEventSeq: 5, eventBuffer: [] } as unknown as Session;
    const persist = vi.fn();
    const out = sequenceEvent(session, { type: "session_files", files: [] }, 600, persist);
    expect(out).toEqual({ type: "session_files", files: [], seq: 5 });
    expect(session.nextEventSeq).toBe(6);
    expect(session.eventBuffer).toEqual([]);
    expect(persist).not.toHaveBeenCalled();
  });
});
