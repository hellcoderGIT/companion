import { vi, describe, it, expect, beforeEach, afterEach, afterAll } from "vitest";

// ─── Stub Bun global for vitest (runs under Node, not Bun) ──────────────────
// Bun.hash is used by isDuplicateCLIMessage in ws-bridge-cli-ingest.ts.
// A simple string hash is sufficient for test determinism.
if (typeof globalThis.Bun === "undefined") {
  (globalThis as any).Bun = {
    hash(input: string | Uint8Array): number {
      const s = typeof input === "string" ? input : new TextDecoder().decode(input);
      let h = 0;
      for (let i = 0; i < s.length; i++) {
        h = (Math.imul(31, h) + s.charCodeAt(i)) | 0;
      }
      return h >>> 0; // unsigned 32-bit
    },
  };
}

// Mock node:crypto to return deterministic UUIDs for control_request IDs
let uuidCounter = 0;
vi.mock("node:crypto", () => ({
  randomUUID: () => `test-uuid-${uuidCounter++}`,
}));

// Mock settings-manager to prevent real file system reads
// countDescendants is stubbed so the wedge tests can drive the "process has
// live descendants" branch deterministically, without spawning real children.
// Default 0 (childless) preserves the existing tests' behaviour; individual
// tests override it.
const mockCountDescendants = vi.hoisted(() => vi.fn(() => 0));
// getDescendants is stubbed so the orphan-reaping tests can present a known tree
// without spawning real children. Default empty, matching a childless CLI.
const mockGetDescendants = vi.hoisted(() =>
  vi.fn((): { pid: number; comm?: string; state?: string }[] => []),
);
// stdoutFdOpen can be forced per test to drive the "CLI still holds its stdout"
// (reader-side EOF) attribution. undefined = use the real /proc probe, which is
// what every other test relies on.
const stdoutFdOverride = vi.hoisted(() => ({ value: undefined as boolean | null | undefined }));
vi.mock("./proc-diagnostics.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./proc-diagnostics.js")>();
  return {
    ...actual,
    countDescendants: mockCountDescendants,
    getDescendants: mockGetDescendants,
    stdoutFdOpen: (pid: number | undefined | null) =>
      stdoutFdOverride.value !== undefined ? stdoutFdOverride.value : actual.stdoutFdOpen(pid),
  };
});

// Settings are stubbed so the wedge-kill and silence-probe switches can be
// driven per test. Both default to enabled, matching production.
const mockSettings = vi.hoisted(() => ({
  aiValidationEnabled: false,
  aiValidationAutoApprove: false,
  aiValidationAutoDeny: false,
  anthropicApiKey: "",
  wedgeKillEnabled: true,
  silenceProbeEnabled: true,
}));
vi.mock("./settings-manager.js", () => ({
  getSettings: () => mockSettings,
  DEFAULT_ANTHROPIC_MODEL: "claude-sonnet-4-6",
}));

import { ClaudeAdapter } from "./claude-adapter.js";
import type { BrowserIncomingMessage } from "./session-types.js";
import { log } from "./logger.js";
import { currentBunVersion, hasSpuriousStdoutEofBug } from "./bun-runtime.js";

// ─── Mock socket factory ────────────────────────────────────────────────────

/** Creates a minimal mock ServerWebSocket<SocketData> for CLI connections. */
function createMockSocket(sessionId: string) {
  return {
    data: { kind: "cli" as const, sessionId },
    send: vi.fn(),
    close: vi.fn(),
    readyState: 1,
  } as any;
}

// ─── Helper: build NDJSON CLI messages ──────────────────────────────────────

function makeInitMsg(overrides: Record<string, unknown> = {}) {
  return JSON.stringify({
    type: "system",
    subtype: "init",
    session_id: "cli-123",
    model: "claude-sonnet-4-6",
    cwd: "/test",
    tools: ["Bash", "Read"],
    permissionMode: "default",
    claude_code_version: "1.0",
    mcp_servers: [],
    agents: [],
    slash_commands: [],
    skills: [],
    output_style: "normal",
    uuid: "uuid-1",
    apiKeySource: "env",
    ...overrides,
  });
}

function makeAssistantMsg(overrides: Record<string, unknown> = {}) {
  return JSON.stringify({
    type: "assistant",
    message: {
      id: "msg-1",
      type: "message",
      role: "assistant",
      model: "claude-sonnet-4-6",
      content: [{ type: "text", text: "Hello world" }],
      stop_reason: "end_turn",
      usage: { input_tokens: 10, output_tokens: 5, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
    },
    parent_tool_use_id: null,
    uuid: "asst-uuid-1",
    session_id: "cli-123",
    ...overrides,
  });
}

function makeResultMsg(overrides: Record<string, unknown> = {}) {
  return JSON.stringify({
    type: "result",
    subtype: "success",
    is_error: false,
    result: "Done",
    duration_ms: 1000,
    duration_api_ms: 800,
    num_turns: 1,
    total_cost_usd: 0.01,
    stop_reason: "end_turn",
    usage: { input_tokens: 10, output_tokens: 5, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
    context_used_percent: 5,
    uuid: "result-uuid-1",
    session_id: "cli-123",
    ...overrides,
  });
}

function makeStreamEventMsg(overrides: Record<string, unknown> = {}) {
  return JSON.stringify({
    type: "stream_event",
    event: { type: "content_block_delta", delta: { type: "text_delta", text: "Hi" } },
    parent_tool_use_id: null,
    uuid: "stream-uuid-1",
    session_id: "cli-123",
    ...overrides,
  });
}

function makeControlRequestMsg(overrides: Record<string, unknown> = {}) {
  return JSON.stringify({
    type: "control_request",
    request_id: "ctrl-req-1",
    request: {
      subtype: "can_use_tool",
      tool_name: "Bash",
      input: { command: "ls" },
      description: "List files",
      tool_use_id: "tu-1",
      ...((overrides as any).request ?? {}),
    },
    ...overrides,
    // Restore request if it was overridden
    ...(overrides.request ? { request: overrides.request } : {}),
  });
}

function makeToolProgressMsg(overrides: Record<string, unknown> = {}) {
  return JSON.stringify({
    type: "tool_progress",
    tool_use_id: "tu-1",
    tool_name: "Bash",
    parent_tool_use_id: null,
    elapsed_time_seconds: 2,
    uuid: "tp-uuid-1",
    session_id: "cli-123",
    ...overrides,
  });
}

function makeAuthStatusMsg(overrides: Record<string, unknown> = {}) {
  return JSON.stringify({
    type: "auth_status",
    isAuthenticating: true,
    output: ["Authenticating..."],
    uuid: "auth-uuid-1",
    session_id: "cli-123",
    ...overrides,
  });
}

function makeKeepAliveMsg() {
  return JSON.stringify({ type: "keep_alive" });
}

function makeSystemStatusMsg(overrides: Record<string, unknown> = {}) {
  return JSON.stringify({
    type: "system",
    subtype: "status",
    status: "compacting",
    uuid: "status-uuid-1",
    session_id: "cli-123",
    ...overrides,
  });
}

// ─── Test suite ─────────────────────────────────────────────────────────────

let adapter: ClaudeAdapter;
let browserMessageCb: ReturnType<typeof vi.fn>;
let sessionMetaCb: ReturnType<typeof vi.fn>;
let disconnectCb: ReturnType<typeof vi.fn>;
let onActivityUpdate: ReturnType<typeof vi.fn>;

beforeEach(() => {
  uuidCounter = 0;
  onActivityUpdate = vi.fn();
  adapter = new ClaudeAdapter("sess-1", { onActivityUpdate: onActivityUpdate as unknown as () => void });
  browserMessageCb = vi.fn();
  sessionMetaCb = vi.fn();
  disconnectCb = vi.fn();
  adapter.onBrowserMessage(browserMessageCb as any);
  adapter.onSessionMeta(sessionMetaCb as any);
  adapter.onDisconnect(disconnectCb as unknown as () => void);

  // Suppress console output to prevent Vitest EnvironmentTeardownError
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

// Prevent "Closing rpc while onUserConsoleLog was pending" during teardown
afterAll(() => {
  const noop = () => {};
  console.log = noop;
  console.warn = noop;
  console.error = noop;
});

describe("Protocol drift handling", () => {
  it("logs and surfaces unknown Claude message types", () => {
    const spy = vi.spyOn(log, "warn").mockImplementation(() => {});

    adapter.handleRawMessage(`${JSON.stringify({ type: "brand_new_message", payload: { x: 1 } })}\n`);

    expect(spy).toHaveBeenCalledWith(
      "protocol-monitor",
      "Backend protocol drift detected",
      expect.objectContaining({
        backend: "claude",
        sessionId: "sess-1",
        direction: "incoming",
        messageKind: "message",
        messageName: "brand_new_message",
      }),
    );
    expect(browserMessageCb).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "error",
        message: expect.stringContaining("brand_new_message"),
      }),
    );

    spy.mockRestore();
  });

  it("deduplicates repeated Claude parse-error drift logs", () => {
    const spy = vi.spyOn(log, "warn").mockImplementation(() => {});

    adapter.handleRawMessage("not-json\nstill-not-json\n");

    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith(
      "protocol-monitor",
      "Backend protocol drift detected",
      expect.objectContaining({
        backend: "claude",
        sessionId: "sess-1",
        messageKind: "parse_error",
        messageName: "ndjson",
      }),
    );

    spy.mockRestore();
  });

  it("surfaces parse errors to the browser as error messages", () => {
    // Parse errors should notify the browser so the user sees something
    // instead of a silent failure.
    const spy = vi.spyOn(log, "warn").mockImplementation(() => {});

    adapter.handleRawMessage("{{broken-json}}\n");

    expect(browserMessageCb).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "error",
        message: expect.stringContaining("parse_error"),
      }),
    );

    spy.mockRestore();
  });
});

// ─── Known non-standard CLI message types ────────────────────────────────────

describe("Known non-standard CLI message types", () => {
  it("rate_limit_event is silently consumed without protocol drift warning", () => {
    // The CLI sends rate_limit_event messages with throttle/allow status.
    // These should be silently consumed and NOT trigger protocol drift logs.
    const spy = vi.spyOn(log, "warn").mockImplementation(() => {});
    const ws = createMockSocket("sess-1");
    adapter.attachWebSocket(ws);

    adapter.handleRawMessage(
      JSON.stringify({
        type: "rate_limit_event",
        rate_limit_info: { is_rate_limited: false, resets_at: null },
        uuid: "rl-uuid-1",
      }) + "\n",
    );

    // Should NOT produce a protocol drift warning
    expect(spy).not.toHaveBeenCalledWith(
      "protocol-monitor",
      "Backend protocol drift detected",
      expect.anything(),
    );
    // Should NOT emit an error to the browser
    expect(browserMessageCb).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: "error" }),
    );

    spy.mockRestore();
  });

  it("user echo with plain string content is silently dropped to avoid duplicates", () => {
    // Plain string echoes are duplicates of messages the browser already has
    // (the browser sends user_message → ws-bridge stores it → CLI echoes it
    // back). Silently drop them to prevent duplicate messages in the UI.
    const spy = vi.spyOn(log, "warn").mockImplementation(() => {});
    const ws = createMockSocket("sess-1");
    adapter.attachWebSocket(ws);

    adapter.handleRawMessage(
      JSON.stringify({
        type: "user",
        message: { role: "user", content: "Hello from browser" },
        uuid: "user-echo-1",
        session_id: "cli-123",
      }) + "\n",
    );

    // Should NOT produce a protocol drift warning
    expect(spy).not.toHaveBeenCalledWith(
      "protocol-monitor",
      "Backend protocol drift detected",
      expect.anything(),
    );
    // Should NOT emit to browser — plain string echoes are dropped
    expect(browserMessageCb).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: "user_message" }),
    );

    spy.mockRestore();
  });

  it("user echo with non-string content is silently dropped", () => {
    // User echo messages with tool_result arrays are redundant — the tool
    // results are already present in the subsequent assistant message content
    // blocks. Forwarding them caused raw JSON text bubbles in the chat UI.
    const ws = createMockSocket("sess-1");
    adapter.attachWebSocket(ws);

    const complexContent = [
      { type: "tool_result", tool_use_id: "t1", content: "result" },
    ];
    adapter.handleRawMessage(
      JSON.stringify({
        type: "user",
        message: { role: "user", content: complexContent },
        uuid: "user-echo-2",
        session_id: "cli-123",
      }) + "\n",
    );

    // Should NOT emit a user_message to the browser
    expect(browserMessageCb).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: "user_message" }),
    );
  });
});

// ─── Connection lifecycle ───────────────────────────────────────────────────

describe("Connection lifecycle", () => {
  it("isConnected() returns false initially when no WebSocket is attached", () => {
    // A freshly created adapter has no CLI socket, so it should not be connected.
    expect(adapter.isConnected()).toBe(false);
  });

  it("attachWebSocket stores the socket and makes isConnected() return true", () => {
    // Attaching a mock WebSocket should mark the adapter as connected.
    const ws = createMockSocket("sess-1");
    adapter.attachWebSocket(ws);
    expect(adapter.isConnected()).toBe(true);
  });

  it("detachWebSocket clears the socket and calls disconnectCb", () => {
    // Detaching the current socket should clear the connection and notify
    // the bridge via the disconnect callback.
    const ws = createMockSocket("sess-1");
    adapter.attachWebSocket(ws);
    expect(adapter.isConnected()).toBe(true);

    adapter.detachWebSocket(ws);
    expect(adapter.isConnected()).toBe(false);
    expect(disconnectCb).toHaveBeenCalledOnce();
  });

  it("detachWebSocket with a stale socket (different ws) does nothing", () => {
    // If a new WebSocket replaced an old one, closing the old one should
    // NOT clear the current connection or trigger the disconnect callback.
    const ws1 = createMockSocket("sess-1");
    const ws2 = createMockSocket("sess-1");
    adapter.attachWebSocket(ws1);

    // Replace with ws2
    adapter.attachWebSocket(ws2);

    // Detach ws1 (stale) — should be ignored
    adapter.detachWebSocket(ws1);
    expect(adapter.isConnected()).toBe(true);
    expect(disconnectCb).not.toHaveBeenCalled();
  });

  it("disconnect() closes the socket and clears the connection", async () => {
    // disconnect() should call close() on the socket and clear it.
    const ws = createMockSocket("sess-1");
    adapter.attachWebSocket(ws);

    await adapter.disconnect();
    expect(ws.close).toHaveBeenCalledOnce();
    expect(adapter.isConnected()).toBe(false);
  });

  it("disconnect() with no socket is a no-op", async () => {
    // Calling disconnect when there's no socket should not throw.
    await adapter.disconnect();
    expect(adapter.isConnected()).toBe(false);
  });

  it("handleTransportClose() clears socket without calling disconnectCb", () => {
    // handleTransportClose is used when a WS proxy drops — it clears the
    // socket reference without triggering the disconnect callback so the
    // CLI can reconnect.
    const ws = createMockSocket("sess-1");
    adapter.attachWebSocket(ws);

    adapter.handleTransportClose();
    expect(adapter.isConnected()).toBe(false);
    expect(disconnectCb).not.toHaveBeenCalled();
  });
});

// ─── Message queuing ────────────────────────────────────────────────────────

describe("Message queuing", () => {
  it("messages sent via send() before WebSocket connects are queued", () => {
    // Without an attached WebSocket, outgoing messages should be queued
    // and not lost. We verify by attaching a socket later and checking
    // that the queued messages are flushed.
    const result = adapter.send({ type: "user_message", content: "hello" });
    expect(result).toBe(true);
    // No socket attached — nothing was sent yet.
  });

  it("queued messages are flushed when attachWebSocket is called", () => {
    // Send messages while disconnected, then verify they are delivered
    // when the WebSocket attaches.
    adapter.send({ type: "user_message", content: "first" });
    adapter.send({ type: "user_message", content: "second" });

    const ws = createMockSocket("sess-1");
    adapter.attachWebSocket(ws);

    // Both queued messages should have been flushed to the socket.
    // Each message results in a send() call with NDJSON + newline.
    expect(ws.send).toHaveBeenCalledTimes(2);

    // Verify the first message content
    const firstCall = ws.send.mock.calls[0][0] as string;
    const parsed1 = JSON.parse(firstCall.trim());
    expect(parsed1.type).toBe("user");
    expect(parsed1.message.content).toBe("first");

    // Verify the second message content
    const secondCall = ws.send.mock.calls[1][0] as string;
    const parsed2 = JSON.parse(secondCall.trim());
    expect(parsed2.type).toBe("user");
    expect(parsed2.message.content).toBe("second");
  });

  it("messages sent after WebSocket connects go directly to the socket", () => {
    // Once a socket is attached, messages should be sent immediately
    // without queuing.
    const ws = createMockSocket("sess-1");
    adapter.attachWebSocket(ws);

    adapter.send({ type: "user_message", content: "direct" });

    expect(ws.send).toHaveBeenCalledTimes(1);
    const sent = JSON.parse((ws.send.mock.calls[0][0] as string).trim());
    expect(sent.type).toBe("user");
    expect(sent.message.content).toBe("direct");
  });
});

// ─── send() — outgoing message translation ──────────────────────────────────

describe("send() — outgoing message translation", () => {
  let ws: ReturnType<typeof createMockSocket>;

  beforeEach(() => {
    ws = createMockSocket("sess-1");
    adapter.attachWebSocket(ws);
  });

  /** Helper to parse the last NDJSON sent on the mock socket. */
  function getLastSent(): any {
    const calls = ws.send.mock.calls;
    return JSON.parse((calls[calls.length - 1][0] as string).trim());
  }

  it("user_message → sends NDJSON with type 'user' and user-role message", () => {
    // A user_message from the browser should be translated into Claude Code's
    // NDJSON format: { type: "user", message: { role: "user", content }, ... }
    adapter.send({ type: "user_message", content: "Hello Claude" });
    const sent = getLastSent();
    expect(sent.type).toBe("user");
    expect(sent.message.role).toBe("user");
    expect(sent.message.content).toBe("Hello Claude");
    expect(sent.parent_tool_use_id).toBeNull();
    expect(sent.session_id).toBe("");
  });

  it("user_message with session_id passes it through", () => {
    // When a session_id is provided in the user_message, it should be included.
    adapter.send({ type: "user_message", content: "hi", session_id: "sid-1" });
    const sent = getLastSent();
    expect(sent.session_id).toBe("sid-1");
  });

  it("user_message with image attachment → includes image block before text block", () => {
    // Image attachments should be prepended as image content blocks before
    // a text block in the content array, following the Claude block format.
    adapter.send({
      type: "user_message",
      content: "Describe this",
      attachments: [{ name: "pic.png", media_type: "image/png", data: "base64data", size: 6 }],
    });
    const sent = getLastSent();
    expect(sent.type).toBe("user");
    expect(Array.isArray(sent.message.content)).toBe(true);
    expect(sent.message.content).toHaveLength(2);

    // First block: image
    expect(sent.message.content[0].type).toBe("image");
    expect(sent.message.content[0].source.type).toBe("base64");
    expect(sent.message.content[0].source.media_type).toBe("image/png");
    expect(sent.message.content[0].source.data).toBe("base64data");

    // Second block: text
    expect(sent.message.content[1].type).toBe("text");
    expect(sent.message.content[1].text).toBe("Describe this");
  });

  it("user_message with PDF attachment → stages to disk and references by path (NOT inlined)", async () => {
    // Regression: PDFs must NOT be inlined as base64 `document` blocks (that
    // pushes the whole file into every turn's context and isn't what the user
    // wants). Like every non-image file, a PDF is written to
    // <cwd>/.companion-uploads/ and referenced by relative path so Claude reads
    // it from disk with its Read tool. Mirrors the Codex adapter's behavior.
    const { mkdtempSync, existsSync, readdirSync, readFileSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const tmpCwd = mkdtempSync(join(tmpdir(), "companion-pdf-stage-"));
    try {
      const a = new ClaudeAdapter("sess-pdf", { cwd: tmpCwd });
      const sentRaw: string[] = [];
      a.attachWebSocket({ send: (s: string) => sentRaw.push(s), readyState: 1 } as any);
      a.send({
        type: "user_message",
        content: "Summarize",
        // base64 of "%PDF-1.4\n" → "JVBERi0xLjQK"
        attachments: [{ name: "doc.pdf", media_type: "application/pdf", data: "JVBERi0xLjQK", size: 9 }],
      });
      const sent = JSON.parse(sentRaw[0].trim());

      // No inline document block — content is [text] only.
      expect(sent.message.content.some((b: any) => b.type === "document")).toBe(false);

      // File staged to disk with its decoded content intact.
      const stagingDir = join(tmpCwd, ".companion-uploads");
      expect(existsSync(stagingDir)).toBe(true);
      const files = readdirSync(stagingDir);
      expect(files).toHaveLength(1);
      expect(files[0]).toMatch(/^.{8}-doc\.pdf$/);
      expect(readFileSync(join(stagingDir, files[0]!), "utf-8")).toBe("%PDF-1.4\n");

      // The text block references the staged path so the model can Read it.
      const textBlock = sent.message.content.find((b: any) => b.type === "text");
      expect(textBlock.text).toContain("Summarize");
      expect(textBlock.text).toContain("./.companion-uploads/");
      expect(textBlock.text).toContain("doc.pdf");
    } finally {
      rmSync(tmpCwd, { recursive: true, force: true });
    }
  });

  it("user_message with non-image, non-PDF attachment falls back to text mention when no cwd", () => {
    // Without a known cwd (system_init not received and no cwd passed at
    // construction), the adapter cannot stage files to disk. It should still
    // preserve the text content and not throw.
    adapter.send({
      type: "user_message",
      content: "Look at this",
      attachments: [{ name: "data.csv", media_type: "text/csv", data: "Y29s", size: 3 }],
    });
    const sent = getLastSent();
    expect(sent.type).toBe("user");
    // Content remains a text-only payload (string or single text block);
    // either way, the original text must appear somewhere.
    const content = sent.message.content;
    const asText = typeof content === "string"
      ? content
      : content.map((b: any) => (b.type === "text" ? b.text : "")).join("");
    expect(asText).toContain("Look at this");
  });

  it("user_message with non-image attachment stages file to <cwd>/.companion-uploads/ when cwd is known at construction", async () => {
    // The bridge knows the session cwd before the CLI even connects, so the
    // adapter must accept it via the constructor and stage files immediately.
    const { mkdtempSync, existsSync, readdirSync, readFileSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const tmpCwd = mkdtempSync(join(tmpdir(), "companion-stage-test-"));
    try {
      const a = new ClaudeAdapter("sess-stage", { cwd: tmpCwd });
      const sentRaw: string[] = [];
      a.attachWebSocket({
        send: (s: string) => sentRaw.push(s),
        readyState: 1,
      } as any);
      a.send({
        type: "user_message",
        content: "Look at this",
        // base64 of "col1,col2\n1,2\n" → "Y29sMSxjb2wyCjEsMgo="
        attachments: [{ name: "data.csv", media_type: "text/csv", data: "Y29sMSxjb2wyCjEsMgo=", size: 14 }],
      });
      const sent = JSON.parse(sentRaw[0].trim());

      // Staged file must exist under <cwd>/.companion-uploads
      const stagingDir = join(tmpCwd, ".companion-uploads");
      expect(existsSync(stagingDir)).toBe(true);
      const files = readdirSync(stagingDir);
      expect(files).toHaveLength(1);
      // Filename is "<8charId>-data.csv" (UUID is mocked to test-uuid-N, so
      // the 8-char id slice is the first 8 chars of that mock).
      expect(files[0]).toMatch(/^.{8}-data\.csv$/);
      // Decoded content is preserved
      expect(readFileSync(join(stagingDir, files[0]!), "utf-8")).toBe("col1,col2\n1,2\n");

      // The text block must reference the staged path so the model can Read it
      const textBlock = sent.message.content.find((b: any) => b.type === "text");
      expect(textBlock.text).toContain("Look at this");
      expect(textBlock.text).toContain("./.companion-uploads/");
      expect(textBlock.text).toContain("data.csv");
    } finally {
      rmSync(tmpCwd, { recursive: true, force: true });
    }
  });

  it("user_message with an uploaded attachment references its path, also for images", () => {
    // Large files arrive over HTTP beforehand. An image that big must not be
    // inlined either: there is no data to inline, and the API would refuse it.
    const a = new ClaudeAdapter("sess-uploaded", { cwd: "/nonexistent" });
    const sentRaw: string[] = [];
    a.attachWebSocket({ send: (s: string) => sentRaw.push(s), readyState: 1 } as any);
    a.send({
      type: "user_message",
      content: "Look at this",
      attachments: [{ name: "big.png", media_type: "image/png", data: "", size: 9e6, path: "./.companion-uploads/abcdef12-big.png" }],
    });
    expect(JSON.parse(sentRaw[0].trim()).message.content).toEqual([
      { type: "text", text: expect.stringContaining("- ./.companion-uploads/abcdef12-big.png") },
    ]);
  });

  it("permission_response allow → sends correct control_response NDJSON", () => {
    // An "allow" permission response should be translated into a
    // control_response with behavior: "allow" and updatedInput.
    adapter.send({
      type: "permission_response",
      request_id: "req-1",
      behavior: "allow",
    });
    const sent = getLastSent();
    expect(sent.type).toBe("control_response");
    expect(sent.response.subtype).toBe("success");
    expect(sent.response.request_id).toBe("req-1");
    expect(sent.response.response.behavior).toBe("allow");
    expect(sent.response.response.updatedInput).toEqual({});
  });

  it("permission_response allow with updated_input and updated_permissions", () => {
    // When updated_input and updated_permissions are provided, they should
    // be forwarded in the control_response.
    adapter.send({
      type: "permission_response",
      request_id: "req-2",
      behavior: "allow",
      updated_input: { command: "ls -la" },
      updated_permissions: [{ type: "addRules" as const, rules: [{ toolName: "Bash" }], behavior: "allow" as const, destination: "project" as any }],
    });
    const sent = getLastSent();
    expect(sent.response.response.updatedInput).toEqual({ command: "ls -la" });
    expect(sent.response.response.updatedPermissions).toHaveLength(1);
  });

  it("permission_response deny → sends control_response NDJSON with deny message", () => {
    // A "deny" permission response should include behavior: "deny" and
    // a message explaining the denial.
    adapter.send({
      type: "permission_response",
      request_id: "req-3",
      behavior: "deny",
      message: "Not allowed",
    });
    const sent = getLastSent();
    expect(sent.type).toBe("control_response");
    expect(sent.response.subtype).toBe("success");
    expect(sent.response.request_id).toBe("req-3");
    expect(sent.response.response.behavior).toBe("deny");
    expect(sent.response.response.message).toBe("Not allowed");
  });

  it("permission_response deny without explicit message uses default", () => {
    // When no denial message is provided, a default should be used.
    adapter.send({
      type: "permission_response",
      request_id: "req-4",
      behavior: "deny",
    });
    const sent = getLastSent();
    expect(sent.response.response.message).toBe("Denied by user");
  });

  it("interrupt → sends control_request with subtype 'interrupt'", () => {
    // An interrupt should be translated into a control_request with
    // a deterministic UUID (mocked) and subtype "interrupt".
    adapter.send({ type: "interrupt" });
    const sent = getLastSent();
    expect(sent.type).toBe("control_request");
    expect(sent.request.subtype).toBe("interrupt");
    expect(sent.request_id).toMatch(/^test-uuid-/);
  });

  it("set_model → sends control_request with subtype 'set_model'", () => {
    // The set_model message should forward the model name in a control_request.
    adapter.send({ type: "set_model", model: "claude-opus-4-6" });
    const sent = getLastSent();
    expect(sent.type).toBe("control_request");
    expect(sent.request.subtype).toBe("set_model");
    expect(sent.request.model).toBe("claude-opus-4-6");
  });

  it("set_permission_mode → sends control_request with subtype 'set_permission_mode'", () => {
    // The permission mode change should be forwarded to the CLI backend.
    adapter.send({ type: "set_permission_mode", mode: "plan" });
    const sent = getLastSent();
    expect(sent.type).toBe("control_request");
    expect(sent.request.subtype).toBe("set_permission_mode");
    expect(sent.request.mode).toBe("plan");
  });

  it("set_ai_validation → returns true without sending anything", () => {
    // AI validation state is managed at the bridge level, not forwarded
    // to the CLI. send() should return true (accepted) but not send any data.
    const result = adapter.send({
      type: "set_ai_validation",
      aiValidationEnabled: true,
    });
    expect(result).toBe(true);
    // No message should have been sent to the socket
    expect(ws.send).not.toHaveBeenCalled();
  });

  it("session_subscribe → returns false (handled at bridge level)", () => {
    // session_subscribe is handled by the bridge, not forwarded to the backend.
    const result = adapter.send({ type: "session_subscribe", last_seq: 0 });
    expect(result).toBe(false);
    expect(ws.send).not.toHaveBeenCalled();
  });

  it("session_ack → returns false (handled at bridge level)", () => {
    // session_ack is handled by the bridge, not forwarded to the backend.
    const result = adapter.send({ type: "session_ack", last_seq: 5 });
    expect(result).toBe(false);
    expect(ws.send).not.toHaveBeenCalled();
  });

  it("mcp_get_status → sends control_request with subtype 'mcp_status'", () => {
    // MCP status request should be sent as a control_request and tracked
    // for async response resolution.
    adapter.send({ type: "mcp_get_status" });
    const sent = getLastSent();
    expect(sent.type).toBe("control_request");
    expect(sent.request.subtype).toBe("mcp_status");
    expect(sent.request_id).toMatch(/^test-uuid-/);
  });

  it("send() returns true for accepted messages", () => {
    // Verify that all accepted message types return true.
    expect(adapter.send({ type: "user_message", content: "hi" })).toBe(true);
    expect(adapter.send({ type: "interrupt" })).toBe(true);
    expect(adapter.send({ type: "set_model", model: "m" })).toBe(true);
    expect(adapter.send({ type: "set_permission_mode", mode: "plan" })).toBe(true);
    expect(adapter.send({ type: "mcp_get_status" })).toBe(true);
  });
});

// ─── handleRawMessage() — incoming CLI message routing ──────────────────────

describe("handleRawMessage() — incoming CLI message routing", () => {
  let ws: ReturnType<typeof createMockSocket>;

  beforeEach(() => {
    ws = createMockSocket("sess-1");
    adapter.attachWebSocket(ws);
  });

  it("system init → emits sessionMetaCb and browserMessageCb with session_init", () => {
    // A system init message from the CLI should update session metadata
    // (cliSessionId, model, cwd) and broadcast a session_init to browsers.
    adapter.handleRawMessage(makeInitMsg());

    expect(sessionMetaCb).toHaveBeenCalledOnce();
    expect(sessionMetaCb).toHaveBeenCalledWith({
      cliSessionId: "cli-123",
      model: "claude-sonnet-4-6",
      cwd: "/test",
    });

    expect(browserMessageCb).toHaveBeenCalledOnce();
    const msg = browserMessageCb.mock.calls[0][0];
    expect(msg.type).toBe("session_init");
    expect(msg.session.session_id).toBe("cli-123");
    expect(msg.session.model).toBe("claude-sonnet-4-6");
    expect(msg.session.cwd).toBe("/test");
    expect(msg.session.tools).toEqual(["Bash", "Read"]);
    expect(msg.session.permissionMode).toBe("default");
    expect(msg.session.claude_code_version).toBe("1.0");
    expect(msg.session.mcp_servers).toEqual([]);
  });

  it("system status → emits browserMessageCb with status_change", () => {
    // A system status message (e.g. compacting) should be translated to
    // a status_change browser message.
    adapter.handleRawMessage(makeSystemStatusMsg());

    expect(browserMessageCb).toHaveBeenCalledOnce();
    const msg = browserMessageCb.mock.calls[0][0];
    expect(msg.type).toBe("status_change");
    expect(msg.status).toBe("compacting");
  });

  it("system status with null status → emits status_change with null", () => {
    // When the CLI sends status: null, it means the status is cleared.
    adapter.handleRawMessage(makeSystemStatusMsg({ status: null }));

    const msg = browserMessageCb.mock.calls[0][0];
    expect(msg.type).toBe("status_change");
    expect(msg.status).toBeNull();
  });

  it("assistant → emits browserMessageCb with assistant message including timestamp", () => {
    // An assistant message should be forwarded with its full message payload
    // and a server-assigned timestamp.
    const now = Date.now();
    adapter.handleRawMessage(makeAssistantMsg());

    expect(browserMessageCb).toHaveBeenCalledOnce();
    const msg = browserMessageCb.mock.calls[0][0];
    expect(msg.type).toBe("assistant");
    expect(msg.message.id).toBe("msg-1");
    expect(msg.message.role).toBe("assistant");
    expect(msg.message.content[0].text).toBe("Hello world");
    expect(msg.parent_tool_use_id).toBeNull();
    // Timestamp should be roughly "now"
    expect(msg.timestamp).toBeGreaterThanOrEqual(now);
    expect(msg.timestamp).toBeLessThanOrEqual(Date.now());
  });

  it("synthetic no-op assistant turn → logs a diagnostic warning and still forwards", () => {
    // The CLI fabricates a synthetic no-op turn (model "<synthetic>") when a
    // resume replays an injected meta-continuation instead of the user's real
    // prompt — a prime "stuck session" signature. We must log it to the
    // Companion server log (full detail for the next error search) while still
    // forwarding the message to the browser unchanged.
    const spy = vi.spyOn(log, "warn").mockImplementation(() => {});
    adapter.handleRawMessage(
      makeAssistantMsg({
        message: {
          id: "msg-synth",
          type: "message",
          role: "assistant",
          model: "<synthetic>",
          content: [{ type: "text", text: "No response requested." }],
          stop_reason: "stop_sequence",
          usage: { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
        },
      }),
    );

    // Logged with the session + the synthetic text for diagnosis.
    expect(spy).toHaveBeenCalledWith(
      "claude-adapter",
      expect.stringContaining("synthetic no-op"),
      expect.objectContaining({ stopReason: "stop_sequence", text: "No response requested." }),
    );
    // Still forwarded to the browser (the ws client decides how to render it).
    expect(browserMessageCb).toHaveBeenCalledWith(
      expect.objectContaining({ type: "assistant" }),
    );
    spy.mockRestore();
  });

  it("result → emits browserMessageCb with result data", () => {
    // A result message should be forwarded as-is in the data field.
    adapter.handleRawMessage(makeResultMsg());

    expect(browserMessageCb).toHaveBeenCalledOnce();
    const msg = browserMessageCb.mock.calls[0][0];
    expect(msg.type).toBe("result");
    expect(msg.data.subtype).toBe("success");
    expect(msg.data.total_cost_usd).toBe(0.01);
    expect(msg.data.num_turns).toBe(1);
  });

  it("stream_event → emits browserMessageCb with stream_event", () => {
    // Stream events should be forwarded with the event payload and
    // parent_tool_use_id.
    adapter.handleRawMessage(makeStreamEventMsg());

    expect(browserMessageCb).toHaveBeenCalledOnce();
    const msg = browserMessageCb.mock.calls[0][0];
    expect(msg.type).toBe("stream_event");
    expect(msg.event.type).toBe("content_block_delta");
    expect(msg.parent_tool_use_id).toBeNull();
  });

  it("control_request (can_use_tool) → emits browserMessageCb with permission_request", () => {
    // A tool permission request from the CLI should be translated into
    // a permission_request browser message with all relevant fields.
    adapter.handleRawMessage(makeControlRequestMsg());

    expect(browserMessageCb).toHaveBeenCalledOnce();
    const msg = browserMessageCb.mock.calls[0][0];
    expect(msg.type).toBe("permission_request");
    expect(msg.request.request_id).toBe("ctrl-req-1");
    expect(msg.request.tool_name).toBe("Bash");
    expect(msg.request.input).toEqual({ command: "ls" });
    expect(msg.request.description).toBe("List files");
    expect(msg.request.tool_use_id).toBe("tu-1");
    // Timestamp should be set by the adapter
    expect(typeof msg.request.timestamp).toBe("number");
  });

  it("tool_progress → emits browserMessageCb with tool_progress", () => {
    // Tool progress updates should be forwarded to the browser.
    adapter.handleRawMessage(makeToolProgressMsg());

    expect(browserMessageCb).toHaveBeenCalledOnce();
    const msg = browserMessageCb.mock.calls[0][0];
    expect(msg.type).toBe("tool_progress");
    expect(msg.tool_use_id).toBe("tu-1");
    expect(msg.tool_name).toBe("Bash");
    expect(msg.elapsed_time_seconds).toBe(2);
  });

  it("auth_status → emits browserMessageCb with auth_status", () => {
    // Auth status updates should be forwarded with all relevant fields.
    adapter.handleRawMessage(makeAuthStatusMsg());

    expect(browserMessageCb).toHaveBeenCalledOnce();
    const msg = browserMessageCb.mock.calls[0][0];
    expect(msg.type).toBe("auth_status");
    expect(msg.isAuthenticating).toBe(true);
    expect(msg.output).toEqual(["Authenticating..."]);
  });

  it("auth_status with error → includes error in emission", () => {
    // When the auth status includes an error, it should be forwarded.
    adapter.handleRawMessage(makeAuthStatusMsg({ error: "Token expired" }));

    const msg = browserMessageCb.mock.calls[0][0];
    expect(msg.type).toBe("auth_status");
    expect(msg.error).toBe("Token expired");
  });

  it("keep_alive → no emission to browser", () => {
    // Keep-alive messages are silently consumed and should not be forwarded.
    adapter.handleRawMessage(makeKeepAliveMsg());
    expect(browserMessageCb).not.toHaveBeenCalled();
  });

  it("tool_use_summary → emits browserMessageCb with tool_use_summary", () => {
    // Tool use summary messages should be forwarded with summary text and tool IDs.
    const summaryMsg = JSON.stringify({
      type: "tool_use_summary",
      summary: "Ran bash command successfully",
      preceding_tool_use_ids: ["tu-1", "tu-2"],
      uuid: "tus-uuid-1",
      session_id: "cli-123",
    });
    adapter.handleRawMessage(summaryMsg);

    expect(browserMessageCb).toHaveBeenCalledOnce();
    const msg = browserMessageCb.mock.calls[0][0];
    expect(msg.type).toBe("tool_use_summary");
    expect(msg.summary).toBe("Ran bash command successfully");
    expect(msg.tool_use_ids).toEqual(["tu-1", "tu-2"]);
  });

  it("multiple NDJSON lines in one message are all processed", () => {
    // The CLI may send multiple JSON objects separated by newlines in
    // a single WebSocket message. All should be parsed and routed.
    const combined = makeStreamEventMsg({ uuid: "s1" }) + "\n" + makeToolProgressMsg();
    adapter.handleRawMessage(combined);
    expect(browserMessageCb).toHaveBeenCalledTimes(2);
    expect(browserMessageCb.mock.calls[0][0].type).toBe("stream_event");
    expect(browserMessageCb.mock.calls[1][0].type).toBe("tool_progress");
  });

  it("malformed JSON lines are skipped without crashing", () => {
    // If a line in the NDJSON cannot be parsed, it should be skipped
    // and subsequent valid lines should still be processed.
    // The parse error also surfaces as an error message to the browser.
    const spy = vi.spyOn(log, "warn").mockImplementation(() => {});
    const raw = "not json\n" + makeAssistantMsg();
    adapter.handleRawMessage(raw);
    // Parse error surfaced + valid assistant message processed
    const calls = browserMessageCb.mock.calls.map((args: any[]) => args[0].type);
    expect(calls).toContain("error");
    expect(calls).toContain("assistant");
    spy.mockRestore();
  });
});

// ─── Activity update callback ───────────────────────────────────────────────

describe("Activity update callback", () => {
  let ws: ReturnType<typeof createMockSocket>;

  beforeEach(() => {
    ws = createMockSocket("sess-1");
    adapter.attachWebSocket(ws);
  });

  it("onActivityUpdate called on non-keepalive messages", () => {
    // The activity update callback is used for idle detection. It should
    // fire for all message types except keep_alive.
    adapter.handleRawMessage(makeAssistantMsg());
    expect(onActivityUpdate).toHaveBeenCalledOnce();
  });

  it("onActivityUpdate NOT called on keep_alive messages", () => {
    // Keep-alive messages don't represent real activity and should not
    // trigger the activity update callback.
    adapter.handleRawMessage(makeKeepAliveMsg());
    expect(onActivityUpdate).not.toHaveBeenCalled();
  });

  it("onActivityUpdate called for system, result, stream_event, control_request, tool_progress", () => {
    // Verify the callback fires for multiple different message types.
    adapter.handleRawMessage(makeInitMsg());
    adapter.handleRawMessage(makeResultMsg());
    adapter.handleRawMessage(makeStreamEventMsg());
    adapter.handleRawMessage(makeControlRequestMsg());
    adapter.handleRawMessage(makeToolProgressMsg());

    // init + result + stream_event + control_request + tool_progress = 5 calls
    expect(onActivityUpdate).toHaveBeenCalledTimes(5);
  });
});

// ─── Deduplication ──────────────────────────────────────────────────────────

describe("Deduplication", () => {
  let ws: ReturnType<typeof createMockSocket>;

  beforeEach(() => {
    ws = createMockSocket("sess-1");
    adapter.attachWebSocket(ws);
  });

  it("duplicate assistant messages are filtered out", () => {
    // When the CLI replays messages on WebSocket reconnect, the same
    // assistant message sent twice should only be processed once.
    const assistantNdjson = makeAssistantMsg();
    adapter.handleRawMessage(assistantNdjson);
    adapter.handleRawMessage(assistantNdjson);

    // Only the first should have been emitted
    expect(browserMessageCb).toHaveBeenCalledOnce();
    expect(browserMessageCb.mock.calls[0][0].type).toBe("assistant");
  });

  it("duplicate stream_events with same uuid are filtered out", () => {
    // Stream events with the same UUID should be deduplicated.
    const streamNdjson = makeStreamEventMsg({ uuid: "dup-stream-uuid" });
    adapter.handleRawMessage(streamNdjson);
    adapter.handleRawMessage(streamNdjson);

    // Only the first should have been emitted
    expect(browserMessageCb).toHaveBeenCalledOnce();
  });

  it("stream_events with different uuids are NOT filtered", () => {
    // Different UUIDs indicate distinct events that should both be processed.
    adapter.handleRawMessage(makeStreamEventMsg({ uuid: "stream-1" }));
    adapter.handleRawMessage(makeStreamEventMsg({ uuid: "stream-2" }));

    expect(browserMessageCb).toHaveBeenCalledTimes(2);
  });

  it("non-deduplicable message types (tool_progress, control_request) are never filtered", () => {
    // Tool progress and control request messages should never be deduplicated,
    // even if sent identically twice.
    const toolProgressNdjson = makeToolProgressMsg();
    adapter.handleRawMessage(toolProgressNdjson);
    adapter.handleRawMessage(toolProgressNdjson);
    expect(browserMessageCb).toHaveBeenCalledTimes(2);
  });
});

// ─── Control request/response flow ──────────────────────────────────────────

describe("Control request/response flow", () => {
  let ws: ReturnType<typeof createMockSocket>;

  beforeEach(() => {
    ws = createMockSocket("sess-1");
    adapter.attachWebSocket(ws);
  });

  it("MCP status request creates pending control request and resolves on response", () => {
    // When mcp_get_status is sent, the adapter creates a pending control
    // request. When the CLI responds with the matching request_id, the
    // adapter should resolve it and emit mcp_status to browsers.
    uuidCounter = 100; // Ensure deterministic request_id
    adapter.send({ type: "mcp_get_status" });

    // Extract the request_id from what was sent to the CLI
    const sentRaw = (ws.send.mock.calls[0][0] as string).trim();
    const sent = JSON.parse(sentRaw);
    const requestId = sent.request_id;

    // Simulate CLI response with matching request_id and MCP servers
    const controlResponse = JSON.stringify({
      type: "control_response",
      response: {
        subtype: "success",
        request_id: requestId,
        response: {
          mcpServers: [
            { name: "test-server", status: "connected", config: { type: "stdio" }, scope: "project", tools: [] },
          ],
        },
      },
    });
    adapter.handleRawMessage(controlResponse);

    // The adapter should have emitted an mcp_status browser message
    expect(browserMessageCb).toHaveBeenCalledOnce();
    const msg = browserMessageCb.mock.calls[0][0];
    expect(msg.type).toBe("mcp_status");
    expect(msg.servers).toHaveLength(1);
    expect(msg.servers[0].name).toBe("test-server");
  });

  it("control response with no pending request is silently ignored", () => {
    // If a control_response arrives with an unknown request_id,
    // it should be silently ignored (no crash, no emission).
    const controlResponse = JSON.stringify({
      type: "control_response",
      response: {
        subtype: "success",
        request_id: "unknown-request-id",
        response: {},
      },
    });
    adapter.handleRawMessage(controlResponse);
    // No emission to the browser
    expect(browserMessageCb).not.toHaveBeenCalled();
  });

  it("error control response logs warning and doesn't call resolve", () => {
    // When the CLI responds with an error control_response, the adapter
    // should log a warning and NOT call the resolve callback. The pending
    // request should be cleaned up.
    uuidCounter = 200;
    adapter.send({ type: "mcp_get_status" });

    const sentRaw = (ws.send.mock.calls[0][0] as string).trim();
    const sent = JSON.parse(sentRaw);
    const requestId = sent.request_id;

    const errorResponse = JSON.stringify({
      type: "control_response",
      response: {
        subtype: "error",
        request_id: requestId,
        error: "MCP status unavailable",
      },
    });
    adapter.handleRawMessage(errorResponse);

    // console.warn should have been called with the error
    expect(console.warn).toHaveBeenCalledWith(
      expect.stringContaining("mcp_status failed"),
      // Note: console.warn is a mock, we just check the first arg
    );
    // No mcp_status should have been emitted
    expect(browserMessageCb).not.toHaveBeenCalled();
  });

  it("pending control request is removed after successful resolution", () => {
    // After a control response resolves a pending request, sending the
    // same response again should be a no-op (not double-resolve).
    uuidCounter = 300;
    adapter.send({ type: "mcp_get_status" });

    const sentRaw = (ws.send.mock.calls[0][0] as string).trim();
    const sent = JSON.parse(sentRaw);
    const requestId = sent.request_id;

    const successResponse = JSON.stringify({
      type: "control_response",
      response: {
        subtype: "success",
        request_id: requestId,
        response: { mcpServers: [] },
      },
    });

    // First resolution
    adapter.handleRawMessage(successResponse);
    expect(browserMessageCb).toHaveBeenCalledOnce();

    // Second resolution — should be ignored (pending already removed)
    browserMessageCb.mockClear();
    adapter.handleRawMessage(successResponse);
    expect(browserMessageCb).not.toHaveBeenCalled();
  });
});

// ─── System init flushes pending messages ───────────────────────────────────

describe("System init flushes pending messages", () => {
  it("messages queued before init are flushed after init", () => {
    // When the CLI socket is connected but the adapter has pending messages
    // from before the connection, the init handler also flushes them.
    // This tests the scenario where messages are sent before the socket
    // is attached, then the socket attaches (flushing queue), and additional
    // messages are sent before init — those get queued internally too.

    // First, send a message before socket is attached (queued)
    adapter.send({ type: "user_message", content: "queued-msg" });

    // Attach socket — this flushes the pendingMessages
    const ws = createMockSocket("sess-1");
    adapter.attachWebSocket(ws);

    expect(ws.send).toHaveBeenCalledTimes(1);
    const firstSent = JSON.parse((ws.send.mock.calls[0][0] as string).trim());
    expect(firstSent.message.content).toBe("queued-msg");
  });
});

// ─── Edge cases ─────────────────────────────────────────────────────────────

describe("Edge cases", () => {
  it("adapter works without onActivityUpdate callback", () => {
    // Creating an adapter without the onActivityUpdate option should not
    // cause errors when processing messages.
    const plainAdapter = new ClaudeAdapter("sess-2");
    const cb = vi.fn();
    plainAdapter.onBrowserMessage(cb);

    const ws = createMockSocket("sess-2");
    plainAdapter.attachWebSocket(ws);
    plainAdapter.handleRawMessage(makeAssistantMsg());

    expect(cb).toHaveBeenCalledOnce();
  });

  it("adapter works without any callbacks registered", () => {
    // Processing messages without any registered callbacks should not throw.
    const plainAdapter = new ClaudeAdapter("sess-3");
    const ws = createMockSocket("sess-3");
    plainAdapter.attachWebSocket(ws);

    // Should not throw even without callbacks
    expect(() => plainAdapter.handleRawMessage(makeInitMsg())).not.toThrow();
    expect(() => plainAdapter.handleRawMessage(makeAssistantMsg())).not.toThrow();
  });

  it("system init with agents, slash_commands, and skills", () => {
    // Verify that optional fields from the init message are forwarded.
    const cb = vi.fn();
    adapter.onBrowserMessage(cb);

    const ws = createMockSocket("sess-1");
    adapter.attachWebSocket(ws);

    adapter.handleRawMessage(
      makeInitMsg({
        agents: ["agent-1"],
        slash_commands: ["/help"],
        skills: ["skill-1"],
      }),
    );

    // We have 2 registered callbacks for browserMessage (one from beforeEach, one here)
    // but only the last one registered on the adapter will fire (it overwrites).
    const msg = cb.mock.calls[0][0];
    expect(msg.session.agents).toEqual(["agent-1"]);
    expect(msg.session.slash_commands).toEqual(["/help"]);
    expect(msg.session.skills).toEqual(["skill-1"]);
  });

  it("empty NDJSON data produces no emissions", () => {
    // An empty string or whitespace-only message should produce no emissions.
    const ws = createMockSocket("sess-1");
    adapter.attachWebSocket(ws);
    adapter.handleRawMessage("");
    adapter.handleRawMessage("   \n  \n  ");
    expect(browserMessageCb).not.toHaveBeenCalled();
  });
});

// ─── control_cancel_request handling ─────────────────────────────────────────

describe("control_cancel_request", () => {
  it("emits permission_cancelled to browser", () => {
    // When the CLI cancels a pending control request (e.g. tool permission
    // that is no longer needed), the adapter should notify browsers so they
    // can remove the pending permission UI.
    const ws = createMockSocket("sess-1");
    adapter.attachWebSocket(ws);

    const msg = JSON.stringify({ type: "control_cancel_request", request_id: "req-cancel-1" });
    adapter.handleRawMessage(msg);

    expect(browserMessageCb).toHaveBeenCalledOnce();
    const emitted = browserMessageCb.mock.calls[0][0];
    expect(emitted.type).toBe("permission_cancelled");
    expect(emitted.request_id).toBe("req-cancel-1");
  });
});

// ─── Enriched can_use_tool fields ────────────────────────────────────────────

describe("enriched can_use_tool", () => {
  it("forwards title, display_name, blocked_path, decision_reason", () => {
    // Newer CLI versions may include enriched fields on can_use_tool requests
    // (title, display_name, blocked_path, decision_reason). The adapter should
    // forward all of these to the browser in the permission_request.
    const ws = createMockSocket("sess-1");
    adapter.attachWebSocket(ws);

    const msg = JSON.stringify({
      type: "control_request",
      request_id: "req-enriched-1",
      request: {
        subtype: "can_use_tool",
        tool_name: "Edit",
        input: { file_path: "/test.ts" },
        tool_use_id: "tu-enriched-1",
        title: "Edit a TypeScript file",
        display_name: "File Editor",
        blocked_path: "/test.ts",
        decision_reason: "File is outside trusted directories",
      },
    });
    adapter.handleRawMessage(msg);

    expect(browserMessageCb).toHaveBeenCalledOnce();
    const emitted = browserMessageCb.mock.calls[0][0];
    expect(emitted.type).toBe("permission_request");
    const perm = emitted.request;
    expect(perm.title).toBe("Edit a TypeScript file");
    expect(perm.display_name).toBe("File Editor");
    expect(perm.blocked_path).toBe("/test.ts");
    expect(perm.decision_reason).toBe("File is outside trusted directories");
  });

  it("works without enriched fields (backward compat)", () => {
    // Older CLI versions do not include enriched fields. The adapter should
    // still emit a valid permission_request with those fields undefined.
    const ws = createMockSocket("sess-1");
    adapter.attachWebSocket(ws);

    const msg = JSON.stringify({
      type: "control_request",
      request_id: "req-basic-1",
      request: {
        subtype: "can_use_tool",
        tool_name: "Bash",
        input: { command: "ls" },
        tool_use_id: "tu-basic-1",
      },
    });
    adapter.handleRawMessage(msg);

    expect(browserMessageCb).toHaveBeenCalledOnce();
    const emitted = browserMessageCb.mock.calls[0][0];
    expect(emitted.type).toBe("permission_request");
    const perm = emitted.request;
    expect(perm.title).toBeUndefined();
    expect(perm.display_name).toBeUndefined();
  });
});

// ─── end_session outgoing ────────────────────────────────────────────────────

describe("end_session", () => {
  it("sends end_session control_request to CLI", () => {
    // The browser can request the session to end. This should be translated
    // into a control_request with subtype "end_session" and the reason forwarded.
    const ws = createMockSocket("sess-1");
    adapter.attachWebSocket(ws);

    adapter.send({ type: "end_session", reason: "user closed" } as any);

    const sent = JSON.parse((ws.send.mock.calls[0][0] as string).trim());
    expect(sent.type).toBe("control_request");
    expect(sent.request.subtype).toBe("end_session");
    expect(sent.request.reason).toBe("user closed");
  });
});

// ─── stop_task outgoing ──────────────────────────────────────────────────────

describe("stop_task", () => {
  it("sends stop_task control_request to CLI", () => {
    // The browser can stop a running task. This should be translated into
    // a control_request with subtype "stop_task" and the task_id forwarded.
    const ws = createMockSocket("sess-1");
    adapter.attachWebSocket(ws);

    adapter.send({ type: "stop_task", task_id: "task-123" } as any);

    const sent = JSON.parse((ws.send.mock.calls[0][0] as string).trim());
    expect(sent.type).toBe("control_request");
    expect(sent.request.subtype).toBe("stop_task");
    expect(sent.request.task_id).toBe("task-123");
  });
});

// ─── update_environment_variables outgoing ───────────────────────────────────

describe("update_environment_variables", () => {
  it("sends update_environment_variables directly (not as control_request)", () => {
    // Environment variable updates are sent as a top-level message type,
    // not wrapped in a control_request, because the CLI expects them
    // as a distinct message kind.
    const ws = createMockSocket("sess-1");
    adapter.attachWebSocket(ws);

    adapter.send({ type: "update_environment_variables", variables: { TOKEN: "new-val" } } as any);

    const sent = JSON.parse((ws.send.mock.calls[0][0] as string).trim());
    expect(sent.type).toBe("update_environment_variables");
    expect(sent.variables.TOKEN).toBe("new-val");
  });
});

// ─── Streamlined messages ────────────────────────────────────────────────────

describe("streamlined messages", () => {
  it("forwards streamlined_text to browser", () => {
    // In simplified output mode, the CLI sends streamlined_text messages
    // instead of full assistant messages. These should be forwarded as-is.
    const ws = createMockSocket("sess-1");
    adapter.attachWebSocket(ws);

    const msg = JSON.stringify({ type: "streamlined_text", text: "Hello world", session_id: "s1", uuid: "u1" });
    adapter.handleRawMessage(msg);

    expect(browserMessageCb).toHaveBeenCalledOnce();
    const emitted = browserMessageCb.mock.calls[0][0];
    expect(emitted.type).toBe("streamlined_text");
    expect(emitted.text).toBe("Hello world");
  });

  it("forwards streamlined_tool_use_summary to browser", () => {
    // In simplified output mode, tool use summaries are sent as
    // streamlined_tool_use_summary. These should be forwarded with the summary text.
    const ws = createMockSocket("sess-1");
    adapter.attachWebSocket(ws);

    const msg = JSON.stringify({ type: "streamlined_tool_use_summary", tool_summary: "Read 2 files", session_id: "s1", uuid: "u2" });
    adapter.handleRawMessage(msg);

    expect(browserMessageCb).toHaveBeenCalledOnce();
    const emitted = browserMessageCb.mock.calls[0][0];
    expect(emitted.type).toBe("streamlined_tool_use_summary");
    expect(emitted.tool_summary).toBe("Read 2 files");
  });
});

// ─── Prompt suggestion ───────────────────────────────────────────────────────

describe("prompt_suggestion", () => {
  it("forwards prompt suggestions to browser", () => {
    // The CLI can suggest next prompts to the user. These should be forwarded
    // so the browser can render suggestion chips in the UI.
    const ws = createMockSocket("sess-1");
    adapter.attachWebSocket(ws);

    const msg = JSON.stringify({ type: "prompt_suggestion", suggestions: ["Fix the bug", "Add tests"], session_id: "s1", uuid: "u3" });
    adapter.handleRawMessage(msg);

    expect(browserMessageCb).toHaveBeenCalledOnce();
    const emitted = browserMessageCb.mock.calls[0][0];
    expect(emitted.type).toBe("prompt_suggestion");
    expect(emitted.suggestions).toEqual(["Fix the bug", "Add tests"]);
  });
});

// ─── Stdio transport disconnect propagation ──────────────────────────────────
//
// Regression coverage for the "endless generating, no output" bug: when the
// stdio (stream-json) transport dies, the adapter must fire its disconnect
// callback so the bridge can show the reconnect banner and trigger relaunch.
// Previously the stdio paths only flipped `stdioConnected = false` silently,
// leaving the bridge believing the backend was still attached.

/**
 * Build a minimal mock of Bun's Subprocess driving the stdio transport.
 * - `stdout` is a controllable ReadableStream (call `endStdout()` to close it).
 * - `exited` resolves when `resolveExit()` is called.
 * - `kill()` is a spy that flips `killed` and resolves `exited`.
 */
function createMockProc() {
  let stdoutController: ReadableStreamDefaultController<Uint8Array>;
  const stdout = new ReadableStream<Uint8Array>({
    start(controller) {
      stdoutController = controller;
    },
  });

  const stdinWrites: Uint8Array[] = [];
  const stdin = { write: (data: Uint8Array) => (stdinWrites.push(data), data.length) };

  let resolveExit!: () => void;
  const exited = new Promise<number>((resolve) => {
    resolveExit = () => resolve(0);
  });

  const proc = {
    pid: 4242,
    stdin,
    stdout,
    exitCode: null as number | null,
    killed: false,
    kill: vi.fn(() => {
      proc.killed = true;
      proc.exitCode = 0;
      resolveExit();
    }),
    exited,
  };

  return {
    proc: proc as any,
    /** Raw chunks written to the child's stdin (NDJSON + "\n" each). */
    stdinWrites,
    endStdout: () => stdoutController.close(),
    pushStdout: (line: string) => stdoutController.enqueue(new TextEncoder().encode(line)),
    resolveExit: () => {
      proc.exitCode = 0;
      resolveExit();
    },
  };
}

describe("stdio transport disconnect propagation", () => {
  it("kills a wedged process that does not exit within the grace period", async () => {
    // The wedge case: the worker stops emitting (e.g. after a 429) and closes
    // stdout but the process keeps running and never exits. After the grace
    // window the adapter must kill it (so the relaunch path's PID-liveness guard
    // is cleared) and report disconnect.
    vi.useFakeTimers();
    try {
      const { proc, endStdout } = createMockProc();
      adapter.attachStdio(proc);
      expect(adapter.isConnected()).toBe(true);

      endStdout();
      // Within the grace window the process is still alive → not killed yet.
      await vi.advanceTimersByTimeAsync(0);
      expect(proc.kill).not.toHaveBeenCalled();

      // The old flat 2s grace used to kill here. It no longer does: measured
      // over 22 production kills that timer never caught a genuinely hung
      // process — all 22 were healthy CLIs that had finished reaping and simply
      // had not exited yet, and each kill destroyed the user's in-flight turn.
      // The window is now 10s (COMPANION_STDOUT_CLOSE_GRACE_MS).
      await vi.advanceTimersByTimeAsync(2100);
      expect(proc.kill).not.toHaveBeenCalled();

      // Past the stall window with no self-exit → treated as wedged and killed,
      // so the relaunch path's PID-liveness guard is still cleared.
      await vi.advanceTimersByTimeAsync(9000);
      expect(proc.kill).toHaveBeenCalledTimes(1);
      expect(adapter.isConnected()).toBe(false);
      expect(disconnectCb).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does NOT kill a process that is supervising live descendants", async () => {
    // The dominant real-world case, from a captured kill:
    //   graceReason=result state="R (running)" threads=28
    //   descendants=[bash, gh, tail]
    // Those are the agent's own tool subprocesses — a background command still
    // running after the turn's `result`. The CLI closed stdout normally at
    // end-of-turn and stayed alive to supervise that work.
    //
    // Its descendant count holds STEADY (nothing is being reaped), so any
    // drop-based test reads it as stalled and kills a process that is actively
    // working. It must survive well past the stall window.
    vi.useFakeTimers();
    mockCountDescendants.mockReturnValue(3); // bash + gh + tail
    try {
      const { proc, endStdout } = createMockProc();
      adapter.attachStdio(proc);

      endStdout();
      await vi.advanceTimersByTimeAsync(0);
      expect(proc.kill).not.toHaveBeenCalled();

      // Far beyond the 10s stall window that would fire for a childless
      // process. Still busy, so still not killed.
      await vi.advanceTimersByTimeAsync(60_000);
      expect(proc.kill).not.toHaveBeenCalled();

      // Once the background work finishes and the children are gone, the stall
      // window starts accumulating and a genuinely idle process is killed —
      // recovery is deferred, not abandoned.
      mockCountDescendants.mockReturnValue(0);
      await vi.advanceTimersByTimeAsync(11_000);
      expect(proc.kill).toHaveBeenCalledTimes(1);
    } finally {
      mockCountDescendants.mockReturnValue(0);
      vi.useRealTimers();
    }
  });

  it("does NOT kill a process that exits on its own within the grace period", async () => {
    // The common, healthy case: the CLI closes stdout a beat before it exits
    // cleanly (e.g. right after a `result`). Killing here would convert a code-0
    // exit into a SIGTERM (143) and force a needless relaunch, so the adapter
    // must wait out the grace and let the process exit on its own.
    vi.useFakeTimers();
    try {
      const { proc, endStdout, resolveExit } = createMockProc();
      adapter.attachStdio(proc);

      endStdout();      // stdout closes while the process is still alive
      resolveExit();    // ...but the process exits on its own during the grace
      await vi.advanceTimersByTimeAsync(2100);

      expect(proc.kill).not.toHaveBeenCalled();
      expect(adapter.isConnected()).toBe(false);
      expect(disconnectCb).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does NOT kill a process that closed stdout after a terminal result, even past the short grace", async () => {
    // Regression for the dominant 143-exit relaunch churn on busy hosts: after a
    // turn-ending `result`, the CLI closes stdout but can take longer than the
    // short (mid-stream) grace to flush teardown (MCP servers, etc.) and exit
    // code-0. Because the last substantive message was a `result`, the adapter
    // must treat the EOF as a clean shutdown and wait the longer result-grace
    // instead of SIGTERM-ing a code-0 exit into a 143 + needless relaunch.
    vi.useFakeTimers();
    try {
      const { proc, endStdout, pushStdout, resolveExit } = createMockProc();
      adapter.attachStdio(proc);

      // The CLI finishes a turn cleanly, then its stdout EOFs while still alive.
      pushStdout('{"type":"result","subtype":"success"}\n');
      await vi.advanceTimersByTimeAsync(0); // let the reader route the result
      endStdout();

      // Past the SHORT grace (2s) the process is still alive — but the result
      // marker means we must NOT kill it yet (the mid-stream path would have).
      await vi.advanceTimersByTimeAsync(2100);
      expect(proc.kill).not.toHaveBeenCalled();
      expect(adapter.isConnected()).toBe(true); // still finishing its clean exit

      // It exits on its own within the longer result grace → never killed.
      resolveExit();
      await vi.advanceTimersByTimeAsync(0);
      expect(proc.kill).not.toHaveBeenCalled();
      expect(adapter.isConnected()).toBe(false);
      expect(disconnectCb).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("kills a process that wedges AFTER a result, once the longer result grace elapses", async () => {
    // The result-grace is generous but BOUNDED: a turn can end cleanly and the
    // process then deadlock in teardown and never exit. Recovery must not be
    // blocked forever — past the longer grace the wedged process is still killed.
    vi.useFakeTimers();
    try {
      const { proc, endStdout, pushStdout } = createMockProc();
      adapter.attachStdio(proc);

      pushStdout('{"type":"result","subtype":"success"}\n');
      await vi.advanceTimersByTimeAsync(0);
      endStdout();

      // Short grace passes without a kill (result path uses the longer grace)...
      await vi.advanceTimersByTimeAsync(2100);
      expect(proc.kill).not.toHaveBeenCalled();

      // Past the OLD 10s result grace but inside the new 20s one. Raised
      // because on a multi-user host five kills missed the 10s window by under
      // 150ms (10008-10141ms) — pure off-by-a-hair losses of healthy sessions.
      await vi.advanceTimersByTimeAsync(9000);
      expect(proc.kill).not.toHaveBeenCalled();

      // ...but past the longer result grace (10s) with no self-exit → killed.
      await vi.advanceTimersByTimeAsync(10_000);
      expect(proc.kill).toHaveBeenCalledTimes(1);
      expect(adapter.isConnected()).toBe(false);
      expect(disconnectCb).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("fires disconnect on process exit", async () => {
    const { proc, resolveExit } = createMockProc();
    adapter.attachStdio(proc);

    resolveExit();
    await proc.exited;
    await new Promise((r) => setTimeout(r, 0));

    expect(adapter.isConnected()).toBe(false);
    expect(disconnectCb).toHaveBeenCalledTimes(1);
  });

  it("fires the disconnect callback at most once across both teardown paths", async () => {
    // Both the stdout-reader finally AND proc.exited can trip; the disconnectCb
    // must still fire exactly once (the bridge dedupes relaunch, but the UI
    // banner/state transition should not flap).
    const { proc, endStdout, resolveExit } = createMockProc();
    adapter.attachStdio(proc);

    endStdout();
    resolveExit();
    await proc.exited;
    await new Promise((r) => setTimeout(r, 0));

    expect(disconnectCb).toHaveBeenCalledTimes(1);
  });

  it("does not kill a process that has already exited", async () => {
    // If the process exited on its own, stdout closes too — but we must not
    // call kill() on an already-dead process.
    const { proc, endStdout } = createMockProc();
    adapter.attachStdio(proc);

    proc.exitCode = 0; // simulate process already exited before stdout drains
    endStdout();
    await new Promise((r) => setTimeout(r, 0));

    expect(proc.kill).not.toHaveBeenCalled();
    expect(disconnectCb).toHaveBeenCalledTimes(1);
  });
});

/**
 * Silence probe — a failure mode none of the stdout-EOF machinery can see.
 *
 * Reported from production: the CLI stops emitting mid-`thinking_delta` while
 * its stdout stays OPEN and the process stays healthy (S/ep_poll, 12s CPU over
 * 13min), with upstream HTTPS sockets ESTABLISHED and idle. Because nothing
 * ever closes the stream, no wedge warning, kill, relaunch or error fires, and
 * the session hangs indefinitely showing "Still working…".
 *
 * A stalled CLI also stops answering control requests, which is the signal the
 * probe keys on.
 */
describe("stdio silence probe", () => {
  let adapter: ClaudeAdapter;
  let disconnectCb: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    adapter = new ClaudeAdapter("silence-session");
    disconnectCb = vi.fn();
    adapter.onDisconnect(disconnectCb as unknown as () => void);
    mockSettings.silenceProbeEnabled = true;
  });

  afterEach(() => {
    mockSettings.silenceProbeEnabled = true;
    vi.useRealTimers();
  });

  it("declares the transport dead when a silent CLI never answers the probe", async () => {
    vi.useFakeTimers();
    const { proc } = createMockProc();
    adapter.attachStdio(proc);
    expect(adapter.isConnected()).toBe(true);

    // A turn must be outstanding: the probe no longer escalates on an idle
    // session, because silence there just means the user has not typed.
    adapter.send({ type: "user_message", content: "do something" });

    // Silence short of the probe threshold: nothing happens yet.
    await vi.advanceTimersByTimeAsync(110_000);
    expect(disconnectCb).not.toHaveBeenCalled();

    // Past the threshold the probe is sent, but the CLI never replies.
    await vi.advanceTimersByTimeAsync(20_000);
    expect(disconnectCb).not.toHaveBeenCalled();

    // Past the probe timeout the transport is treated as dead, handing off to
    // the relaunch path that replays the in-flight turn.
    await vi.advanceTimersByTimeAsync(65_000);
    expect(disconnectCb).toHaveBeenCalledTimes(1);
    expect(adapter.isConnected()).toBe(false);
  });

  it("does NOT fire while the CLI keeps emitting", async () => {
    // The critical false-positive guard. A working session must never be torn
    // down — every previous timer in this file was too aggressive and killed
    // healthy processes.
    vi.useFakeTimers();
    const { proc, pushStdout } = createMockProc();
    adapter.attachStdio(proc);

    for (let i = 0; i < 10; i++) {
      await vi.advanceTimersByTimeAsync(60_000);
      pushStdout(
        JSON.stringify({ type: "keep_alive", uuid: `ka-${i}`, session_id: "s" }) + "\n",
      );
    }
    await vi.advanceTimersByTimeAsync(60_000);

    // 10+ minutes elapsed, but the stream kept proving life.
    expect(disconnectCb).not.toHaveBeenCalled();
    expect(adapter.isConnected()).toBe(true);
  });

  it("treats a late reply as proof of life and cancels the pending probe", async () => {
    // The CLI answers *after* the probe goes out but before the timeout. That
    // is a slow CLI, not a dead one, and must not be torn down.
    vi.useFakeTimers();
    const { proc, pushStdout } = createMockProc();
    adapter.attachStdio(proc);

    await vi.advanceTimersByTimeAsync(130_000); // probe sent
    pushStdout(
      JSON.stringify({ type: "keep_alive", uuid: "late", session_id: "s" }) + "\n",
    );
    await vi.advanceTimersByTimeAsync(65_000); // past what would have been the timeout

    expect(disconnectCb).not.toHaveBeenCalled();
    expect(adapter.isConnected()).toBe(true);
  });

  it("does NOT kill a session that is silent because a tool is running", async () => {
    // Production regression: a session running its test suite (a single ~200s
    // Bash call) was declared dead at 182s of silence and relaunched, losing the
    // turn. The CLI does not service control requests while a synchronous tool
    // runs, so an unanswered probe proves nothing.
    vi.useFakeTimers();
    const { proc, pushStdout } = createMockProc();
    adapter.attachStdio(proc);

    pushStdout(
      JSON.stringify({
        type: "assistant",
        message: {
          role: "assistant",
          model: "m",
          content: [{ type: "tool_use", id: "tu-slow", name: "Bash", input: {} }],
        },
        session_id: "s",
      }) + "\n",
    );

    // Well past probe-after + probe-timeout, which previously killed it.
    await vi.advanceTimersByTimeAsync(300_000);

    expect(disconnectCb).not.toHaveBeenCalled();
    expect(adapter.isConnected()).toBe(true);
  });

  /**
   * Idle sessions must never be torn down by the probe.
   *
   * Silence on an idle session means the user has not typed — indistinguishable
   * from a dead turn by elapsed time alone. Escalating there produced "Response
   * interrupted — the backend disconnected" banners for turns that never
   * existed, which is most of the disconnect noise users report. Observed on
   * this very session: `CLI silent; sending liveness probe silentForMs=133784`
   * while simply waiting for input.
   */
  it("never escalates on an idle session with no turn outstanding", async () => {
    vi.useFakeTimers();
    const { proc } = createMockProc();
    adapter.attachStdio(proc);

    // Ten minutes of silence with no user message ever sent.
    await vi.advanceTimersByTimeAsync(600_000);

    expect(disconnectCb).not.toHaveBeenCalled();
    expect(adapter.isConnected()).toBe(true);
  });

  it("stops escalating once the turn completes", async () => {
    // The turn ends mid-silence: what was a recoverable stall becomes an idle
    // session, and must stop being a kill candidate.
    vi.useFakeTimers();
    const { proc, pushStdout } = createMockProc();
    adapter.attachStdio(proc);
    adapter.send({ type: "user_message", content: "quick question" });

    pushStdout(JSON.stringify({
      type: "result", subtype: "success", is_error: false,
      duration_ms: 5, num_turns: 1, session_id: "s", uuid: "r-idle",
    }) + "\n");
    await vi.advanceTimersByTimeAsync(10);

    await vi.advanceTimersByTimeAsync(600_000);

    expect(disconnectCb).not.toHaveBeenCalled();
    expect(adapter.isConnected()).toBe(true);
  });

  /**
   * The probe flag must gate ONLY the probe.
   *
   * Measured on a multi-user host: `checkSilence()` early-returned on
   * silenceProbeEnabled, which disabled the stdout-open probe *and* the
   * turn-stall detector together. Operators turning the probe off to stop
   * spurious kills were left with no detection at all for a CLI that goes
   * silent with stdout still open — the failure mode that hangs a session
   * indefinitely with no error and needs a manual kill.
   */
  it("still detects a stalled turn when the silence probe is disabled", async () => {
    vi.useFakeTimers();
    mockSettings.silenceProbeEnabled = false;
    try {
      const { proc, pushStdout } = createMockProc();
      adapter.attachStdio(proc);
      adapter.send({ type: "user_message", content: "do work" });

      // Output begins, then the turn dies while the transport stays responsive.
      pushStdout(JSON.stringify({
        type: "stream_event",
        event: { type: "content_block_delta", delta: { type: "text_delta", text: "hi" } },
        session_id: "s", uuid: "se-stall",
      }) + "\n");
      await vi.advanceTimersByTimeAsync(10);

      // Keep the transport alive so the probe path could never fire anyway.
      for (let i = 0; i < 12; i++) {
        await vi.advanceTimersByTimeAsync(30_000);
        pushStdout(JSON.stringify({ type: "keep_alive", session_id: "s", uuid: `ka-${i}` }) + "\n");
      }

      // Turn-stall must still fire despite the probe being off.
      expect(disconnectCb).toHaveBeenCalled();
    } finally {
      mockSettings.silenceProbeEnabled = true;
      vi.useRealTimers();
    }
  });

  it("does not run the silence probe when disabled", async () => {
    // The flag must still do its job for the probe itself.
    vi.useFakeTimers();
    mockSettings.silenceProbeEnabled = false;
    try {
      const { proc } = createMockProc();
      adapter.attachStdio(proc);
      adapter.send({ type: "user_message", content: "work" });

      // Total silence well past probe + timeout, but no turn output tracking
      // has aged enough to trip turn-stall.
      await vi.advanceTimersByTimeAsync(200_000);

      expect(disconnectCb).not.toHaveBeenCalled();
    } finally {
      mockSettings.silenceProbeEnabled = true;
      vi.useRealTimers();
    }
  });

  it("still escalates when a tool call blows the grace ceiling", async () => {
    // A tool that never returns must not suppress recovery forever.
    vi.useFakeTimers();
    const { proc, pushStdout } = createMockProc();
    adapter.attachStdio(proc);

    // Establish an outstanding turn — escalation is gated on one, so that an
    // idle session is never torn down for simply having nothing to say.
    adapter.send({ type: "user_message", content: "run a tool" });

    pushStdout(
      JSON.stringify({
        type: "assistant",
        message: {
          role: "assistant",
          model: "m",
          content: [{ type: "tool_use", id: "tu-stuck", name: "Bash", input: {} }],
        },
        session_id: "s",
      }) + "\n",
    );

    await vi.advanceTimersByTimeAsync(700_000); // past the 660s ceiling

    expect(disconnectCb).toHaveBeenCalledTimes(1);
    expect(adapter.isConnected()).toBe(false);
  });

  it("does nothing when the silence probe is disabled", async () => {
    vi.useFakeTimers();
    mockSettings.silenceProbeEnabled = false;
    const { proc } = createMockProc();
    adapter.attachStdio(proc);

    await vi.advanceTimersByTimeAsync(600_000);

    expect(disconnectCb).not.toHaveBeenCalled();
    expect(adapter.isConnected()).toBe(true);
  });
});

/**
 * Turn-stall — the variant the silence probe structurally cannot catch.
 *
 * Reported from production on 0.111.1 (session aa37e7de): the turn died at
 * 02:10:56 mid-`stream_event` while the CLI kept answering probes. Each reply
 * refreshes `lastInboundAt` and pushes escalation out another interval — five
 * probes were answered before the process went silent outright and the existing
 * probe could fire, landing recovery at 02:29:33. An 18.6-minute hang, nearly
 * all of it after the turn was already dead. Turn progress has to be tracked
 * independently of transport liveness.
 */
describe("stdio turn-stall detection", () => {
  let adapter: ClaudeAdapter;
  let disconnectCb: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    adapter = new ClaudeAdapter("turn-stall-session");
    disconnectCb = vi.fn();
    adapter.onDisconnect(disconnectCb as unknown as () => void);
    mockSettings.silenceProbeEnabled = true;
  });

  afterEach(() => {
    mockSettings.silenceProbeEnabled = true;
    vi.useRealTimers();
  });

  const controlResponse = (i: number) =>
    JSON.stringify({
      type: "control_response",
      response: { subtype: "mcp_status", request_id: `r-${i}` },
    }) + "\n";

  const streamEvent = () =>
    JSON.stringify({
      type: "stream_event",
      event: { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "" } },
      session_id: "s",
    }) + "\n";

  const startTurn = () => adapter.send({ type: "user_message", content: "go" } as never);

  it("fires when the CLI answers control requests but the turn is dead", async () => {
    vi.useFakeTimers();
    const { proc, pushStdout } = createMockProc();
    adapter.attachStdio(proc);
    startTurn();

    // The turn streams briefly, then dies — exactly the aa37e7de shape.
    pushStdout(streamEvent());
    await vi.advanceTimersByTimeAsync(1_000);

    // ...while the transport stays chatty. This is what pins the silence probe
    // permanently disarmed, so anything that fires here is the turn-stall check.
    for (let i = 0; i < 12; i++) {
      await vi.advanceTimersByTimeAsync(30_000);
      pushStdout(controlResponse(i));
    }

    expect(disconnectCb).toHaveBeenCalledTimes(1);
    expect(adapter.isConnected()).toBe(false);
  });

  it("does NOT fire while a tool call is outstanding", async () => {
    // The critical false-positive guard: a long `Bash` run legitimately emits
    // nothing for many minutes and must never be torn down.
    vi.useFakeTimers();
    const { proc, pushStdout } = createMockProc();
    adapter.attachStdio(proc);
    startTurn();

    pushStdout(
      JSON.stringify({
        type: "assistant",
        message: {
          role: "assistant",
          model: "m",
          content: [{ type: "tool_use", id: "tu-1", name: "Bash", input: {} }],
        },
        session_id: "s",
      }) + "\n",
    );

    // Keep the transport answering so the (separate) silence probe stays out of
    // it — this test is only about the turn-stall check.
    for (let i = 0; i < 20; i++) {
      await vi.advanceTimersByTimeAsync(30_000);
      pushStdout(controlResponse(i));
    }

    expect(disconnectCb).not.toHaveBeenCalled();
    expect(adapter.isConnected()).toBe(true);
  });

  it("resumes watching once the tool result comes back", async () => {
    vi.useFakeTimers();
    const { proc, pushStdout } = createMockProc();
    adapter.attachStdio(proc);
    startTurn();

    pushStdout(
      JSON.stringify({
        type: "assistant",
        message: {
          role: "assistant",
          model: "m",
          content: [{ type: "tool_use", id: "tu-1", name: "Bash", input: {} }],
        },
        session_id: "s",
      }) + "\n",
    );
    for (let i = 0; i < 14; i++) {
      await vi.advanceTimersByTimeAsync(30_000);
      pushStdout(controlResponse(i));
    }
    expect(disconnectCb).not.toHaveBeenCalled();

    // Tool finished; the model should now be producing output again. It does
    // not, so the exemption lifts and the stall is caught.
    pushStdout(
      JSON.stringify({
        type: "user",
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu-1", content: "ok" }] },
        session_id: "s",
      }) + "\n",
    );
    for (let i = 0; i < 12; i++) {
      await vi.advanceTimersByTimeAsync(30_000);
      pushStdout(controlResponse(100 + i));
    }

    expect(disconnectCb).toHaveBeenCalledTimes(1);
  });

  it("does NOT fire on an idle session with no turn outstanding", async () => {
    // A session simply waiting for the user emits nothing for hours.
    vi.useFakeTimers();
    const { proc, pushStdout } = createMockProc();
    adapter.attachStdio(proc);

    for (let i = 0; i < 12; i++) {
      await vi.advanceTimersByTimeAsync(30_000);
      pushStdout(controlResponse(i));
    }

    expect(disconnectCb).not.toHaveBeenCalled();
    expect(adapter.isConnected()).toBe(true);
  });

  it("does NOT fire while the turn keeps producing output", async () => {
    vi.useFakeTimers();
    const { proc, pushStdout } = createMockProc();
    adapter.attachStdio(proc);
    startTurn();

    for (let i = 0; i < 12; i++) {
      await vi.advanceTimersByTimeAsync(30_000);
      pushStdout(streamEvent());
    }

    expect(disconnectCb).not.toHaveBeenCalled();
    expect(adapter.isConnected()).toBe(true);
  });

  it("does NOT fire after the turn ends with a result", async () => {
    vi.useFakeTimers();
    const { proc, pushStdout } = createMockProc();
    adapter.attachStdio(proc);
    startTurn();

    pushStdout(
      JSON.stringify({ type: "result", subtype: "success", is_error: false, session_id: "s" }) + "\n",
    );
    for (let i = 0; i < 12; i++) {
      await vi.advanceTimersByTimeAsync(30_000);
      pushStdout(controlResponse(i));
    }

    expect(disconnectCb).not.toHaveBeenCalled();
    expect(adapter.isConnected()).toBe(true);
  });
});

/**
 * Orphaned MCP descendants.
 *
 * Signals go to a pid, not a tree, so killing a wedged CLI leaves its 2-3 stdio
 * MCP servers (and, for @playwright/mcp, a headless chromium) re-parented to
 * init with no client that can ever reach them. Under kill/relaunch churn they
 * accumulate: a production box was found holding 123 orphans across 11.9 GB of
 * 23 GB total, starving the surviving CLIs until they stopped answering — which
 * caused more kills, and more orphans.
 */
describe("orphaned descendant reaping", () => {
  let adapter: ClaudeAdapter;
  let killSpy: ReturnType<typeof vi.spyOn>;
  let signalled: { pid: number; sig: unknown }[];

  beforeEach(() => {
    adapter = new ClaudeAdapter("orphan-session");
    signalled = [];
    // Simulate a live process table: signal 0 succeeds, real signals recorded.
    killSpy = vi.spyOn(process, "kill").mockImplementation(((pid: number, sig?: unknown) => {
      if (sig === 0) return true;
      signalled.push({ pid, sig });
      return true;
    }) as unknown as typeof process.kill);
  });

  afterEach(() => {
    killSpy.mockRestore();
    mockGetDescendants.mockReturnValue([]);
    vi.useRealTimers();
  });

  /** Drive the wedge path far enough to trigger killWithEscalation. */
  const wedgeAndKill = async (endStdout: () => void) => {
    endStdout();
    await vi.advanceTimersByTimeAsync(11_000); // past the stdout-close grace
  };

  it("terminates descendants that outlived the CLI", async () => {
    vi.useFakeTimers();
    mockGetDescendants.mockReturnValue([{ pid: 99001 }, { pid: 99002 }]);
    const { proc, endStdout } = createMockProc();
    adapter.attachStdio(proc);

    await wedgeAndKill(endStdout);

    expect(proc.kill).toHaveBeenCalled();
    expect(signalled.map((s) => s.pid).sort()).toEqual([99001, 99002]);
    expect(signalled.every((s) => s.sig === "SIGTERM")).toBe(true);
  });

  it("escalates to SIGKILL for descendants that ignore SIGTERM", async () => {
    // Chromium routinely ignores SIGTERM.
    vi.useFakeTimers();
    mockGetDescendants.mockReturnValue([{ pid: 99003 }]);
    const { proc, endStdout } = createMockProc();
    adapter.attachStdio(proc);

    await wedgeAndKill(endStdout);
    expect(signalled).toEqual([{ pid: 99003, sig: "SIGTERM" }]);

    await vi.advanceTimersByTimeAsync(2100);
    expect(signalled).toContainEqual({ pid: 99003, sig: "SIGKILL" });
  });

  it("does NOT signal a pid whose identity can no longer be confirmed", async () => {
    // The recycled-pid guard. A snapshotted descendant carrying a `comm` is only
    // signalled if /proc still reports that same comm — otherwise the pid has
    // been reused by an unrelated process and must be left alone. Here /proc has
    // no such entry at all, so it must be skipped.
    vi.useFakeTimers();
    mockGetDescendants.mockReturnValue([{ pid: 99004, comm: "npm exec" }]);
    const { proc, endStdout } = createMockProc();
    adapter.attachStdio(proc);

    await wedgeAndKill(endStdout);

    expect(proc.kill).toHaveBeenCalled();
    expect(signalled).toEqual([]);
  });

  it("skips descendants that already exited with their parent", async () => {
    vi.useFakeTimers();
    killSpy.mockImplementation(((pid: number, sig?: unknown) => {
      if (sig === 0) throw new Error("ESRCH"); // nothing alive
      signalled.push({ pid, sig });
      return true;
    }) as unknown as typeof process.kill);
    mockGetDescendants.mockReturnValue([{ pid: 99005 }, { pid: 99006 }]);
    const { proc, endStdout } = createMockProc();
    adapter.attachStdio(proc);

    await wedgeAndKill(endStdout);

    expect(signalled).toEqual([]);
  });

  it("is a no-op for a childless CLI", async () => {
    vi.useFakeTimers();
    mockGetDescendants.mockReturnValue([]);
    const { proc, endStdout } = createMockProc();
    adapter.attachStdio(proc);

    await wedgeAndKill(endStdout);

    expect(proc.kill).toHaveBeenCalled();
    expect(signalled).toEqual([]);
  });
});

/**
 * Reader-side EOF attribution.
 *
 * When our stdout reader reports EOF while the CLI still holds its stdout open,
 * the EOF cannot have come from the CLI (a stream socket only EOFs once the
 * peer closes or shuts down). Kernel tracing pinned this on Bun < 1.4.5, which
 * resolves the reader with `done` on a socket that is still open. The warning
 * must name the runtime so production counts can be split by Bun version.
 */
describe("reader-side EOF attribution", () => {
  let warnSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    warnSpy = vi.spyOn(log, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    stdoutFdOverride.value = undefined;
    warnSpy.mockRestore();
    vi.useRealTimers();
  });

  const readerSideWarning = () =>
    warnSpy.mock.calls.find((c: unknown[]) => String(c[1]).includes("EOF was reader-side"));

  it("tags the warning with the Bun version and whether it is a known-bad runtime", async () => {
    // The CLI's fd 1 is still open when the reader sees EOF: provably synthetic.
    vi.useFakeTimers();
    stdoutFdOverride.value = true;
    const adapter = new ClaudeAdapter("reader-side-session");
    const { proc, endStdout } = createMockProc();
    adapter.attachStdio(proc);

    endStdout();
    await vi.advanceTimersByTimeAsync(11_000);

    const call = readerSideWarning();
    expect(call).toBeDefined();
    // Compare against the module itself so the test holds under any runtime
    // (vitest runs on Node, where there is no Bun version at all).
    expect(call?.[2]).toEqual({
      sessionId: "reader-side-session",
      pid: 4242,
      bun: currentBunVersion(),
      knownBunBug: hasSpuriousStdoutEofBug(currentBunVersion()),
    });
    // Attribution is diagnostics only: the dead transport is still recovered.
    expect(proc.kill).toHaveBeenCalled();
  });

  it("stays silent when the CLI really closed its stdout", async () => {
    // A genuine EOF (fd 1 gone) is the CLI's doing, not a runtime bug.
    vi.useFakeTimers();
    stdoutFdOverride.value = false;
    const adapter = new ClaudeAdapter("real-eof-session");
    const { proc, endStdout } = createMockProc();
    adapter.attachStdio(proc);

    endStdout();
    await vi.advanceTimersByTimeAsync(11_000);

    expect(readerSideWarning()).toBeUndefined();
  });
});

/**
 * stderr on the kill path.
 *
 * The launcher already captures a rolling stderr tail to classify *exit*
 * reasons, but the wedge path kills the process rather than letting it exit, so
 * that buffer was never surfaced. Every wedge warning therefore reported kernel
 * state (S/ep_poll, RSS, fds) and nothing about what the CLI itself said before
 * dropping stdout — which is the one piece of evidence that could explain a
 * wedge rather than merely report it. In production 35 of 36 kills were
 * `no_descendants` on healthy sleeping processes with no explanation available.
 */
describe("stderr tail on kill warnings", () => {
  let warnSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    warnSpy = vi.spyOn(log, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    warnSpy.mockRestore();
    vi.useRealTimers();
  });

  const wedgeWarning = () =>
    warnSpy.mock.calls.find((c: unknown[]) => String(c[1]).includes("killing wedged process"));

  it("includes the CLI's stderr in the wedge-kill warning", async () => {
    vi.useFakeTimers();
    const adapter = new ClaudeAdapter("stderr-session", {
      getStderrTail: () => "FATAL: upstream stream closed unexpectedly",
    });
    const { proc, endStdout } = createMockProc();
    adapter.attachStdio(proc);

    endStdout();
    await vi.advanceTimersByTimeAsync(11_000);

    const call = wedgeWarning();
    expect(call).toBeDefined();
    expect(call?.[2]).toMatchObject({ stderrTail: "FATAL: upstream stream closed unexpectedly" });
  });

  it("omits the field entirely when the CLI said nothing", async () => {
    // A quiet failure should stay quiet rather than log an empty string.
    vi.useFakeTimers();
    const adapter = new ClaudeAdapter("stderr-quiet", { getStderrTail: () => "   " });
    const { proc, endStdout } = createMockProc();
    adapter.attachStdio(proc);

    endStdout();
    await vi.advanceTimersByTimeAsync(11_000);

    expect(wedgeWarning()?.[2]).toMatchObject({ stderrTail: undefined });
  });

  it("caps a chatty process so it cannot flood the log", async () => {
    vi.useFakeTimers();
    const adapter = new ClaudeAdapter("stderr-loud", { getStderrTail: () => "x".repeat(5000) });
    const { proc, endStdout } = createMockProc();
    adapter.attachStdio(proc);

    endStdout();
    await vi.advanceTimersByTimeAsync(11_000);

    const tail = (wedgeWarning()?.[2] as { stderrTail?: string })?.stderrTail;
    expect(tail).toHaveLength(600);
  });

  it("still kills when the stderr reader throws", async () => {
    // Diagnostics must never be able to block recovery.
    vi.useFakeTimers();
    const adapter = new ClaudeAdapter("stderr-throws", {
      getStderrTail: () => { throw new Error("launcher gone"); },
    });
    const { proc, endStdout } = createMockProc();
    adapter.attachStdio(proc);

    endStdout();
    await vi.advanceTimersByTimeAsync(11_000);

    expect(proc.kill).toHaveBeenCalled();
    expect(wedgeWarning()?.[2]).toMatchObject({ stderrTail: undefined });
  });

  it("works when no stderr reader is supplied at all", async () => {
    vi.useFakeTimers();
    const adapter = new ClaudeAdapter("stderr-absent");
    const { proc, endStdout } = createMockProc();
    adapter.attachStdio(proc);

    endStdout();
    await vi.advanceTimersByTimeAsync(11_000);

    expect(proc.kill).toHaveBeenCalled();
    expect(wedgeWarning()).toBeDefined();
  });
});

/**
 * rate_limit_event was previously discarded with the comment "no user-facing
 * action needed". Recorded traffic disagrees: across 200 events there were 14
 * `allowed_warning` and 3 `rejected`, none of which reached the UI or the logs.
 * It is also the only signal we get about plan-window usage.
 */
describe("rate_limit_event surfacing", () => {
  it("forwards the info to the browser", async () => {
    const emitted: BrowserIncomingMessage[] = [];
    const a = new ClaudeAdapter("rl-1");
    a.onBrowserMessage((m) => emitted.push(m));
    const { proc, pushStdout } = createMockProc();
    a.attachStdio(proc);

    pushStdout(JSON.stringify({
      type: "rate_limit_event",
      rate_limit_info: {
        status: "allowed_warning",
        utilization: 0.95,
        rateLimitType: "five_hour",
        resetsAt: 1784441400,
      },
      uuid: "rl-uuid-1",
      session_id: "s",
    }) + "\n");
    await new Promise((r) => setTimeout(r, 20));

    const msg = emitted.find((m) => m.type === "rate_limit") as
      | { type: "rate_limit"; info: Record<string, unknown> }
      | undefined;
    expect(msg).toBeDefined();
    expect(msg?.info.status).toBe("allowed_warning");
    // Utilization must survive intact — it drives the meter fill.
    expect(msg?.info.utilization).toBe(0.95);
  });

  it("still forwards allowed events so the UI can clear a stale warning", async () => {
    // If only warnings were forwarded, a session would stay visually throttled
    // after recovering.
    const emitted: BrowserIncomingMessage[] = [];
    const a = new ClaudeAdapter("rl-2");
    a.onBrowserMessage((m) => emitted.push(m));
    const { proc, pushStdout } = createMockProc();
    a.attachStdio(proc);

    pushStdout(JSON.stringify({
      type: "rate_limit_event",
      rate_limit_info: { status: "allowed", rateLimitType: "five_hour" },
      session_id: "s",
    }) + "\n");
    await new Promise((r) => setTimeout(r, 20));

    expect(emitted.some((m) => m.type === "rate_limit")).toBe(true);
  });

  it("tolerates a missing rate_limit_info without throwing", async () => {
    // A throw here would kill the stdout reader for the life of the process —
    // the exact failure the e2e harness hit with Bun.hash.
    const a = new ClaudeAdapter("rl-3");
    const { proc, pushStdout } = createMockProc();
    a.attachStdio(proc);

    expect(() => {
      pushStdout(JSON.stringify({ type: "rate_limit_event", session_id: "s" }) + "\n");
    }).not.toThrow();
    await new Promise((r) => setTimeout(r, 20));
    expect(a.isConnected()).toBe(true);
  });
});

// ─── appendSystemPrompt (session-files hint) ────────────────────────────────
// The launcher hands the adapter a base system-prompt append (the session
// files instructions). It travels in the stdio `initialize` handshake. Because
// an initialize carrying its own appendSystemPrompt REPLACES the CLI's append,
// the base text must be merged into every outbound initialize.
describe("appendSystemPrompt (session-files hint)", () => {
  const BASE = "# Sharing files with the user\nSave files to /files.";

  /** Decode the NDJSON frames written to the mock child's stdin. */
  function framesOf(stdinWrites: Uint8Array[]): any[] {
    const text = stdinWrites.map((c) => new TextDecoder().decode(c)).join("");
    return text.split("\n").filter(Boolean).map((l) => JSON.parse(l));
  }

  /** Flush the WritableStream wrapper around the mock stdin. */
  const flush = () => new Promise((r) => setTimeout(r, 0));

  it("includes the (trimmed) base text in the baseline stdio initialize", async () => {
    // The first real message triggers the one-time initialize; it must carry
    // the base append so the model sees the files instructions.
    const a = new ClaudeAdapter("files-1", { appendSystemPrompt: `  ${BASE}  \n` });
    const { proc, stdinWrites } = createMockProc();
    a.attachStdio(proc);
    a.send({ type: "user_message", content: "hi" });
    await flush();

    const frames = framesOf(stdinWrites);
    expect(frames[0].type).toBe("control_request");
    expect(frames[0].request).toEqual({ subtype: "initialize", appendSystemPrompt: BASE });
    expect(frames[1].type).toBe("user");
  });

  it("omits appendSystemPrompt from the baseline initialize when none (or only whitespace) is configured", async () => {
    // Regression guard: adapters without the option keep the bare initialize.
    for (const opts of [undefined, { appendSystemPrompt: "   " }]) {
      const a = new ClaudeAdapter("files-2", opts);
      const { proc, stdinWrites } = createMockProc();
      a.attachStdio(proc);
      a.send({ type: "user_message", content: "hi" });
      await flush();
      expect(framesOf(stdinWrites)[0].request).toEqual({ subtype: "initialize" });
    }
  });

  it("merges the base text after a caller-supplied append (agent/Linear context) without a second initialize", async () => {
    // injectSystemPrompt sends its own initialize first. The baseline one is
    // skipped, so the caller's frame must carry both texts.
    const a = new ClaudeAdapter("files-3", { appendSystemPrompt: BASE });
    const { proc, stdinWrites } = createMockProc();
    a.attachStdio(proc);
    a.sendRawNDJSON(JSON.stringify({
      type: "control_request",
      request_id: "r1",
      request: { subtype: "initialize", appendSystemPrompt: "Linear issue context" },
    }));
    await flush();

    const frames = framesOf(stdinWrites);
    const inits = frames.filter((f) => f.request?.subtype === "initialize");
    expect(inits).toHaveLength(1);
    expect(inits[0].request_id).toBe("r1");
    expect(inits[0].request.appendSystemPrompt).toBe(`Linear issue context\n\n${BASE}`);
  });

  it("adds the base text to a caller initialize that has no append of its own", async () => {
    const a = new ClaudeAdapter("files-4", { appendSystemPrompt: BASE });
    const ws = createMockSocket("files-4");
    a.attachWebSocket(ws);
    a.sendRawNDJSON(JSON.stringify({ type: "control_request", request_id: "r2", request: { subtype: "initialize" } }));
    const sent = JSON.parse((ws.send.mock.calls[0][0] as string).trim());
    expect(sent.request.appendSystemPrompt).toBe(BASE);
  });

  it("does not duplicate the base text when the caller's append already contains it", async () => {
    const a = new ClaudeAdapter("files-5", { appendSystemPrompt: BASE });
    const ws = createMockSocket("files-5");
    a.attachWebSocket(ws);
    const raw = JSON.stringify({
      type: "control_request",
      request_id: "r3",
      request: { subtype: "initialize", appendSystemPrompt: `ctx\n\n${BASE}` },
    });
    a.sendRawNDJSON(raw);
    // Passed through byte-for-byte.
    expect((ws.send.mock.calls[0][0] as string).trim()).toBe(raw);
  });

  it("passes non-initialize frames through untouched, even if they mention 'initialize'", async () => {
    // The cheap substring pre-check must not rewrite user content or other
    // control requests; unparseable frames are left as-is too.
    const a = new ClaudeAdapter("files-6", { appendSystemPrompt: BASE });
    const ws = createMockSocket("files-6");
    a.attachWebSocket(ws);
    const frames = [
      JSON.stringify({ type: "user", message: { role: "user", content: "please initialize the repo" } }),
      JSON.stringify({ type: "control_request", request_id: "r4", request: { subtype: "interrupt", note: "initialize" } }),
      "not json but says initialize",
    ];
    for (const f of frames) a.sendRawNDJSON(f);
    expect(ws.send.mock.calls.map((c: unknown[]) => (c[0] as string).trim())).toEqual(frames);
  });

  it("merges into an initialize that was queued before the transport attached", async () => {
    // Messages sent before attachStdio are queued; the merge happens at send
    // time, so the flushed frame already carries the base text.
    const a = new ClaudeAdapter("files-7", { appendSystemPrompt: BASE });
    a.sendRawNDJSON(JSON.stringify({
      type: "control_request",
      request_id: "r5",
      request: { subtype: "initialize", appendSystemPrompt: "agent ctx" },
    }));
    const { proc, stdinWrites } = createMockProc();
    a.attachStdio(proc);
    await flush();

    const inits = framesOf(stdinWrites).filter((f) => f.request?.subtype === "initialize");
    expect(inits).toHaveLength(1);
    expect(inits[0].request.appendSystemPrompt).toBe(`agent ctx\n\n${BASE}`);
  });
});
