// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, act } from "@testing-library/react";
import "vitest-axe/extend-expect";

// Polyfill scrollIntoView for jsdom
Element.prototype.scrollIntoView = vi.fn();

const mockRelaunchSession = vi.fn();
const mockSetCliReconnecting = vi.fn();
const mockSetFilesDockAvailable = vi.fn();
const mockSetSessionNotice = vi.fn();

let mockStoreState: Record<string, unknown> = {};

vi.mock("../store.js", () => {
  const useStore = (selector: (state: Record<string, unknown>) => unknown) => {
    return selector(mockStoreState);
  };
  useStore.getState = () => mockStoreState;
  return { useStore };
});

vi.mock("../api.js", () => ({
  api: {
    relaunchSession: (...args: unknown[]) => mockRelaunchSession(...args),
  },
}));

vi.mock("../analytics.js", () => ({
  captureException: vi.fn(),
}));

// Stub child components to isolate ChatView logic
vi.mock("./MessageFeed.js", () => ({
  MessageFeed: ({ sessionId }: { sessionId: string }) => (
    <div data-testid="message-feed">{sessionId}</div>
  ),
}));

vi.mock("./Composer.js", () => ({
  Composer: ({ sessionId }: { sessionId: string }) => (
    <div data-testid="composer">{sessionId}</div>
  ),
}));

vi.mock("./PermissionBanner.js", () => ({
  PermissionBanner: () => <div data-testid="permission-banner" />,
}));

vi.mock("./AiValidationBadge.js", () => ({
  AiValidationBadge: () => <div data-testid="ai-validation-badge" />,
}));

// The dock itself is covered by SessionFilesDock.test.tsx; here we only care
// whether ChatView mounts it. Keep the real width constant so the gate below
// is tested against the value the app uses.
vi.mock("./SessionFilesDock.js", () => ({
  FILES_DOCK_MIN_CONTAINER_WIDTH: 1440,
  SessionFilesDock: ({ sessionId }: { sessionId: string }) => (
    <div data-testid="session-files-dock">{sessionId}</div>
  ),
}));

vi.mock("./ActivityTray.js", () => ({
  ActivityTray: ({ sessionId }: { sessionId: string }) => (
    <div data-testid="activity-tray">{sessionId}</div>
  ),
}));

import { ChatView } from "./ChatView.js";

function setupStore(overrides: {
  connectionStatus?: "connecting" | "connected" | "disconnected";
  cliConnected?: boolean;
  cliReconnecting?: boolean;
  hasPendingPerms?: boolean;
  hasAiResolved?: boolean;
  notice?: string;
} = {}) {
  const {
    connectionStatus = "connected",
    cliConnected = true,
    cliReconnecting = false,
    hasPendingPerms = false,
    hasAiResolved = false,
    notice,
  } = overrides;

  const connMap = new Map<string, string>();
  connMap.set("s1", connectionStatus);

  const cliMap = new Map<string, boolean>();
  cliMap.set("s1", cliConnected);

  const reconnMap = new Map<string, boolean>();
  if (cliReconnecting) reconnMap.set("s1", true);

  const pendingPerms = new Map();
  if (hasPendingPerms) {
    const permsForSession = new Map();
    permsForSession.set("perm1", { request_id: "perm1", tool: "Bash", command: "ls" });
    pendingPerms.set("s1", permsForSession);
  }

  const aiResolved = new Map();
  if (hasAiResolved) {
    aiResolved.set("s1", [{ tool: "Read", decision: "approved" }]);
  }

  mockStoreState = {
    connectionStatus: connMap,
    cliConnected: cliMap,
    cliReconnecting: reconnMap,
    pendingPermissions: pendingPerms,
    aiResolvedPermissions: aiResolved,
    clearAiResolvedPermissions: vi.fn(),
    setCliReconnecting: mockSetCliReconnecting,
    setFilesDockAvailable: mockSetFilesDockAvailable,
    sessionNotices: new Map(notice ? [["s1", notice]] : []),
    setSessionNotice: mockSetSessionNotice,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
  setupStore();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("ChatView", () => {
  // Session notice: non-blocking warning set at session start (e.g. the
  // home page's pull failed and the session started on the local state).
  it("shows the session notice and dismisses it", () => {
    setupStore({ notice: "`main` is 2 commits behind remote; pull failed" });
    render(<ChatView sessionId="s1" />);
    expect(screen.getByRole("status").textContent).toContain("pull failed");
    fireEvent.click(screen.getByRole("button", { name: "Dismiss notice" }));
    expect(mockSetSessionNotice).toHaveBeenCalledWith("s1", null);
  });

  it("renders no notice when none is set", () => {
    render(<ChatView sessionId="s1" />);
    expect(screen.queryByRole("button", { name: "Dismiss notice" })).toBeNull();
  });

  it("has no axe violations with a session notice", { timeout: 15000 }, async () => {
    vi.useRealTimers();
    setupStore({ notice: "pull failed" });
    const { axe } = await import("vitest-axe");
    const { container } = render(<ChatView sessionId="s1" />);
    expect(await axe(container)).toHaveNoViolations();
  });

  // Renders core children (MessageFeed + Composer)
  it("renders MessageFeed and Composer", () => {
    render(<ChatView sessionId="s1" />);
    expect(screen.getByTestId("message-feed")).toBeTruthy();
    expect(screen.getByTestId("composer")).toBeTruthy();
  });

  // Accessibility scan — needs real timers for async axe import
  it("has no axe violations", { timeout: 15000 }, async () => {
    vi.useRealTimers();
    const { axe } = await import("vitest-axe");
    const { container } = render(<ChatView sessionId="s1" />);
    const results = await axe(container);
    expect(results).toHaveNoViolations();
  });

  // Banner visibility: no banner when CLI is connected
  it("does not show CLI banner when cliConnected=true", () => {
    setupStore({ cliConnected: true });
    render(<ChatView sessionId="s1" />);
    expect(screen.queryByText("CLI disconnected")).toBeNull();
    expect(screen.queryByText(/Reconnecting/)).toBeNull();
  });

  // Banner: shows disconnected state with Reconnect button
  it("shows 'CLI disconnected' banner with Reconnect button when CLI is disconnected", () => {
    setupStore({ cliConnected: false });
    render(<ChatView sessionId="s1" />);
    expect(screen.getByText("CLI disconnected")).toBeTruthy();
    expect(screen.getByText("Reconnect")).toBeTruthy();
  });

  // Banner: shows reconnecting state with spinner, no button
  it("shows spinner and 'Reconnecting' text when cliReconnecting=true", () => {
    setupStore({ cliConnected: false, cliReconnecting: true });
    render(<ChatView sessionId="s1" />);
    // Should show reconnecting text (uses &hellip; entity, rendered as "Reconnecting…")
    expect(screen.getByText(/Reconnecting/)).toBeTruthy();
    // The Reconnect button should NOT be visible during reconnecting
    expect(screen.queryByText("Reconnect")).toBeNull();
    // Spinner element should be present (identified by animate-spin class)
    const spinner = document.querySelector(".animate-spin");
    expect(spinner).toBeTruthy();
  });

  // Click handler: calls api.relaunchSession and sets reconnecting state
  it("calls api.relaunchSession and sets reconnecting state on click", async () => {
    setupStore({ cliConnected: false });
    mockRelaunchSession.mockResolvedValue({ ok: true });

    render(<ChatView sessionId="s1" />);
    fireEvent.click(screen.getByText("Reconnect"));

    // Should set reconnecting state immediately
    expect(mockSetCliReconnecting).toHaveBeenCalledWith("s1", true);
    // Should call the API
    expect(mockRelaunchSession).toHaveBeenCalledWith("s1");
  });

  // Error: shows error message when relaunch fails
  it("shows error message and Retry button when relaunch fails", async () => {
    vi.useRealTimers();
    setupStore({ cliConnected: false });
    mockRelaunchSession.mockRejectedValue(new Error("Server error"));

    render(<ChatView sessionId="s1" />);
    fireEvent.click(screen.getByText("Reconnect"));

    // Wait for the error to appear
    await waitFor(() => {
      expect(screen.getByText("Server error")).toBeTruthy();
    });
    // Should show Retry button
    expect(screen.getByText("Retry")).toBeTruthy();
    // Should have cleared reconnecting state
    expect(mockSetCliReconnecting).toHaveBeenCalledWith("s1", false);
  });

  // Error auto-clears after 4 seconds
  it("auto-clears error after 4 seconds", async () => {
    setupStore({ cliConnected: false });
    mockRelaunchSession.mockRejectedValue(new Error("Timeout"));

    render(<ChatView sessionId="s1" />);
    fireEvent.click(screen.getByText("Reconnect"));

    // Wait for error to show up
    await vi.waitFor(() => {
      expect(screen.getByText("Timeout")).toBeTruthy();
    });

    // Advance timers past the 4-second auto-clear
    vi.advanceTimersByTime(4100);

    // Error should be cleared, back to disconnected state
    await vi.waitFor(() => {
      expect(screen.queryByText("Timeout")).toBeNull();
      expect(screen.getByText("CLI disconnected")).toBeTruthy();
    });
  });

  // WebSocket disconnected banner
  it("shows 'Reconnecting to session...' when browser WS is disconnected", () => {
    setupStore({ connectionStatus: "disconnected", cliConnected: false });
    render(<ChatView sessionId="s1" />);
    expect(screen.getByText("Reconnecting to session...")).toBeTruthy();
  });

  // Permission banners render when present
  it("renders permission banners when pending permissions exist", () => {
    setupStore({ hasPendingPerms: true });
    render(<ChatView sessionId="s1" />);
    expect(screen.getByTestId("permission-banner")).toBeTruthy();
  });

  // AI validation badge renders when present
  it("renders AI validation badge when ai-resolved permissions exist", () => {
    setupStore({ hasAiResolved: true });
    render(<ChatView sessionId="s1" />);
    expect(screen.getByTestId("ai-validation-badge")).toBeTruthy();
  });

  describe("session files dock", () => {
    // ChatView measures the feed area and only mounts the Files dock when
    // there is room for it in the gutter beside the message column. The
    // result is published to the store so the top-bar Files button can
    // choose between toggling the dock and opening the Files sheet.
    let rectSpy: ReturnType<typeof vi.spyOn>;
    let observers: { cb: ResizeObserverCallback; el: Element | null; disconnected: boolean }[];
    const originalResizeObserver = globalThis.ResizeObserver;

    function setFeedWidth(width: number) {
      rectSpy.mockReturnValue({ width, height: 800, top: 0, left: 0, right: width, bottom: 800, x: 0, y: 0, toJSON: () => ({}) } as DOMRect);
    }

    beforeEach(() => {
      rectSpy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect");
      setFeedWidth(0);
      observers = [];
      // jsdom has no ResizeObserver; a fake lets tests drive width changes.
      globalThis.ResizeObserver = class {
        private entry: { cb: ResizeObserverCallback; el: Element | null; disconnected: boolean };
        constructor(cb: ResizeObserverCallback) {
          this.entry = { cb, el: null, disconnected: false };
          observers.push(this.entry);
        }
        observe(el: Element) { this.entry.el = el; }
        unobserve() {}
        disconnect() { this.entry.disconnected = true; }
      } as unknown as typeof ResizeObserver;
    });

    afterEach(() => {
      rectSpy.mockRestore();
      globalThis.ResizeObserver = originalResizeObserver;
    });

    function resize(width: number) {
      act(() => {
        for (const o of observers) {
          if (!o.disconnected) o.cb([{ contentRect: { width } } as ResizeObserverEntry], {} as ResizeObserver);
        }
      });
    }

    it("does not mount the dock when the feed area is narrower than the threshold", () => {
      // Laptop-sized feed: the dock would overlap the messages, so the Files
      // sheet (top-bar button) is used instead.
      setFeedWidth(1200);
      render(<ChatView sessionId="s1" />);
      expect(screen.queryByTestId("session-files-dock")).toBeNull();
      expect(mockSetFilesDockAvailable).toHaveBeenLastCalledWith(false);
    });

    it("mounts the dock for this session when the feed area is wide enough", () => {
      // Exactly at the threshold counts as fitting.
      setFeedWidth(1440);
      render(<ChatView sessionId="s1" />);
      expect(screen.getByTestId("session-files-dock").textContent).toBe("s1");
      expect(mockSetFilesDockAvailable).toHaveBeenLastCalledWith(true);
    });

    it("follows feed-area resizes in both directions", () => {
      // Opening the sidebar or resizing the window changes the feed width
      // without re-rendering ChatView; the ResizeObserver must pick it up.
      render(<ChatView sessionId="s1" />);
      expect(screen.queryByTestId("session-files-dock")).toBeNull();

      resize(1600);
      expect(screen.getByTestId("session-files-dock")).toBeTruthy();
      expect(mockSetFilesDockAvailable).toHaveBeenLastCalledWith(true);

      resize(900);
      expect(screen.queryByTestId("session-files-dock")).toBeNull();
      expect(mockSetFilesDockAvailable).toHaveBeenLastCalledWith(false);
    });

    it("clears dock availability and stops observing on unmount", () => {
      // Leaving the chat view (e.g. to the home page) must not leave the
      // top-bar button thinking a dock exists to toggle.
      setFeedWidth(1600);
      const { unmount } = render(<ChatView sessionId="s1" />);
      expect(mockSetFilesDockAvailable).toHaveBeenLastCalledWith(true);
      unmount();
      expect(mockSetFilesDockAvailable).toHaveBeenLastCalledWith(false);
      expect(observers.every((o) => o.disconnected)).toBe(true);
    });

    it("still measures once when ResizeObserver is unavailable", () => {
      // Older embedded browsers: no live updates, but the initial width
      // still decides whether the dock is shown.
      globalThis.ResizeObserver = undefined as unknown as typeof ResizeObserver;
      setFeedWidth(1600);
      render(<ChatView sessionId="s1" />);
      expect(screen.getByTestId("session-files-dock")).toBeTruthy();
    });
  });
});
