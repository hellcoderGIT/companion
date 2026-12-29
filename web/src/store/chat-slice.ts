import type { StateCreator } from "zustand";
import type { AppState } from "./index.js";
import type { ChatMessage, MessageDelivery } from "../types.js";

export interface ChatSlice {
  messages: Map<string, ChatMessage[]>;
  streaming: Map<string, string>;
  streamingStartedAt: Map<string, number>;
  streamingOutputTokens: Map<string, number>;
  /** Timestamp of the last activity-bearing message received per session.
   * Drives the stall-aware "Generating" indicator (active → quiet → stalled). */
  lastActivityAt: Map<string, number>;

  appendMessage: (sessionId: string, msg: ChatMessage) => void;
  setMessages: (sessionId: string, msgs: ChatMessage[]) => void;
  /** Set or clear (undefined) the sending state of an own message. */
  setMessageDelivery: (sessionId: string, messageId: string, delivery: MessageDelivery | undefined) => void;
  updateLastAssistantMessage: (sessionId: string, updater: (msg: ChatMessage) => ChatMessage) => void;
  setStreaming: (sessionId: string, text: string | null) => void;
  setStreamingStats: (sessionId: string, stats: { startedAt?: number; outputTokens?: number } | null) => void;
  setLastActivity: (sessionId: string, ts: number) => void;

  promptSuggestions: Map<string, string[]>;
  setPromptSuggestions: (sessionId: string, suggestions: string[]) => void;
  clearPromptSuggestions: (sessionId: string) => void;
}

export const createChatSlice: StateCreator<AppState, [], [], ChatSlice> = (set) => ({
  messages: new Map(),
  streaming: new Map(),
  streamingStartedAt: new Map(),
  streamingOutputTokens: new Map(),
  lastActivityAt: new Map(),

  appendMessage: (sessionId, msg) =>
    set((s) => {
      const existing = s.messages.get(sessionId) || [];
      // Deduplicate: skip if a message with same ID already exists
      if (msg.id && existing.some((m) => m.id === msg.id)) {
        return s;
      }
      const messages = new Map(s.messages);
      messages.set(sessionId, [...existing, msg]);
      return { messages };
    }),

  setMessages: (sessionId, msgs) =>
    set((s) => {
      const messages = new Map(s.messages);
      messages.set(sessionId, msgs);
      return { messages };
    }),

  setMessageDelivery: (sessionId, messageId, delivery) =>
    set((s) => {
      const list = s.messages.get(sessionId);
      const idx = list?.findIndex((m) => m.id === messageId) ?? -1;
      if (!list || idx < 0 || list[idx].delivery === delivery) return s;
      const messages = new Map(s.messages);
      messages.set(sessionId, list.map((m, i) => (i === idx ? { ...m, delivery } : m)));
      return { messages };
    }),

  updateLastAssistantMessage: (sessionId, updater) =>
    set((s) => {
      const messages = new Map(s.messages);
      const list = [...(messages.get(sessionId) || [])];
      for (let i = list.length - 1; i >= 0; i--) {
        if (list[i].role === "assistant") {
          list[i] = updater(list[i]);
          break;
        }
      }
      messages.set(sessionId, list);
      return { messages };
    }),

  setStreaming: (sessionId, text) =>
    set((s) => {
      const streaming = new Map(s.streaming);
      if (text === null) {
        streaming.delete(sessionId);
      } else {
        streaming.set(sessionId, text);
      }
      return { streaming };
    }),

  setStreamingStats: (sessionId, stats) =>
    set((s) => {
      const streamingStartedAt = new Map(s.streamingStartedAt);
      const streamingOutputTokens = new Map(s.streamingOutputTokens);
      if (stats === null) {
        streamingStartedAt.delete(sessionId);
        streamingOutputTokens.delete(sessionId);
      } else {
        if (stats.startedAt !== undefined) streamingStartedAt.set(sessionId, stats.startedAt);
        if (stats.outputTokens !== undefined) streamingOutputTokens.set(sessionId, stats.outputTokens);
      }
      return { streamingStartedAt, streamingOutputTokens };
    }),

  setLastActivity: (sessionId, ts) =>
    set((s) => {
      const lastActivityAt = new Map(s.lastActivityAt);
      lastActivityAt.set(sessionId, ts);
      return { lastActivityAt };
    }),

  promptSuggestions: new Map(),

  setPromptSuggestions: (sessionId, suggestions) =>
    set((s) => {
      const promptSuggestions = new Map(s.promptSuggestions);
      promptSuggestions.set(sessionId, suggestions);
      return { promptSuggestions };
    }),

  clearPromptSuggestions: (sessionId) =>
    set((s) => {
      const promptSuggestions = new Map(s.promptSuggestions);
      promptSuggestions.delete(sessionId);
      return { promptSuggestions };
    }),
});
