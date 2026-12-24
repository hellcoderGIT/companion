import { vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { _resetForTest as resetSettings, updateSettings } from "./settings-manager.js";

// ─── Hoisted mocks ──────────────────────────────────────────────────────────

// Session files: every spawn creates <root>/<sessionId> via
// ensureSessionFilesDir, and session-files.ts reads its root from
// COMPANION_SESSION_FILES_ROOT at import time. Point it at a temp location
// before any import so launches never create folders in ~/.companion.
// (node:crypto is mocked below, so uniqueness comes from pid + time.)
const sessionFilesRoot = await vi.hoisted(async () => {
  const os = await import("node:os");
  const path = await import("node:path");
  const root = path.join(os.tmpdir(), `launcher-session-files-${process.pid}-${Date.now()}`);
  process.env.COMPANION_SESSION_FILES_ROOT = root;
  return root;
});

// Mock randomUUID so session IDs are deterministic
vi.mock("node:crypto", () => ({ randomUUID: () => "test-session-id" }));

// Mock path-resolver for binary resolution
const mockResolveBinary = vi.hoisted(() => vi.fn((_name: string): string | null => "/usr/bin/claude"));
const mockGetEnrichedPath = vi.hoisted(() => vi.fn(() => "/usr/bin:/usr/local/bin"));
vi.mock("./path-resolver.js", () => ({ resolveBinary: mockResolveBinary, getEnrichedPath: mockGetEnrichedPath }));

// Mock container-manager for container validation in relaunch
const mockIsContainerAlive = vi.hoisted(() => vi.fn((): "running" | "stopped" | "missing" => "running"));
const mockHasBinaryInContainer = vi.hoisted(() => vi.fn((): boolean => true));
const mockStartContainer = vi.hoisted(() => vi.fn());
const mockGetContainerById = vi.hoisted(() => vi.fn((_containerId: string) => undefined as any));
vi.mock("./container-manager.js", () => ({
  containerManager: {
    isContainerAlive: mockIsContainerAlive,
    hasBinaryInContainer: mockHasBinaryInContainer,
    startContainer: mockStartContainer,
    getContainerById: mockGetContainerById,
  },
}));

// Mock fs operations for worktree guardrails (CLAUDE.md in .claude dirs)
const mockMkdirSync = vi.hoisted(() => vi.fn());
const mockExistsSync = vi.hoisted(() => vi.fn((..._args: any[]) => false));
const mockReadFileSync = vi.hoisted(() => vi.fn((..._args: any[]) => ""));
const mockWriteFileSync = vi.hoisted(() => vi.fn());
const isMockedPath = vi.hoisted(() => (path: string): boolean => {
  return path.includes(".claude") || path.startsWith("/tmp/worktrees/") || path.startsWith("/tmp/main-repo");
});

vi.mock("node:fs", async (importOriginal) => {
  const actual = (await importOriginal()) as any;
  return {
    ...actual,
    mkdirSync: (...args: any[]) => {
      if (typeof args[0] === "string" && isMockedPath(args[0])) {
        return mockMkdirSync(...args);
      }
      return actual.mkdirSync(...args);
    },
    existsSync: (...args: any[]) => {
      if (typeof args[0] === "string" && isMockedPath(args[0])) {
        return mockExistsSync(...args);
      }
      return actual.existsSync(...args);
    },
    readFileSync: (...args: any[]) => {
      if (typeof args[0] === "string" && isMockedPath(args[0])) {
        return mockReadFileSync(...args);
      }
      return actual.readFileSync(...args);
    },
    writeFileSync: (...args: any[]) => {
      if (typeof args[0] === "string" && isMockedPath(args[0])) {
        return mockWriteFileSync(...args);
      }
      return actual.writeFileSync(...args);
    },
  };
});

// ─── Imports (after mocks) ───────────────────────────────────────────────────

import { SessionStore } from "./session-store.js";
import { CliLauncher } from "./cli-launcher.js";
import { companionBus } from "./event-bus.js";
import { buildSessionFilesPrompt } from "./session-files.js";
import { existsSync } from "node:fs";

// ─── Bun.spawn mock ─────────────────────────────────────────────────────────

let exitResolve: (code: number) => void;

function createMockProc(pid = 12345) {
  let resolve: (code: number) => void;
  const exitedPromise = new Promise<number>((r) => {
    resolve = r;
  });
  exitResolve = resolve!;
  // The Claude stdio transport (ClaudeAdapter.attachStdio) needs a writable
  // stdin and a readable stdout to bridge NDJSON. Provide inert streams that
  // accept writes and never emit so launcher-lifecycle tests stay deterministic.
  return {
    pid,
    kill: vi.fn(),
    exited: exitedPromise,
    stdin: new WritableStream<Uint8Array>(),
    stdout: new ReadableStream<Uint8Array>({ start() {} }),
    stderr: new ReadableStream<Uint8Array>({ start() {} }),
  };
}

function createMockCodexProc(pid = 12345) {
  let resolve: (code: number) => void;
  const exitedPromise = new Promise<number>((r) => {
    resolve = r;
  });
  exitResolve = resolve!;
  return {
    pid,
    kill: vi.fn(),
    exited: exitedPromise,
    stdin: new WritableStream<Uint8Array>(),
    stdout: new ReadableStream<Uint8Array>(),
    stderr: new ReadableStream<Uint8Array>(),
  };
}

function createPendingCodexWsProxyProc(pid = 12345) {
  let resolve: (code: number) => void;
  const exitedPromise = new Promise<number>((r) => {
    resolve = r;
  });

  // Keep stdout open so CodexAdapter can wait for JSON-RPC responses without
  // immediately failing initialization in tests that only care about launcher lifecycle.
  const stdout = new ReadableStream<Uint8Array>({ start() {} });
  const stderr = new ReadableStream<Uint8Array>({ start() {} });

  return {
    proc: {
      pid,
      kill: vi.fn(),
      exited: exitedPromise,
      stdin: new WritableStream<Uint8Array>(),
      stdout,
      stderr,
    },
    resolveExit: resolve!,
  };
}

const mockSpawn = vi.fn();
const mockListen = vi.hoisted(() => vi.fn(() => ({ stop: vi.fn() })));
vi.stubGlobal("Bun", { spawn: mockSpawn, listen: mockListen });

// ─── Test setup ──────────────────────────────────────────────────────────────

let tempDir: string;
let store: SessionStore;
let launcher: CliLauncher;

beforeEach(() => {
  vi.clearAllMocks();
  companionBus.clear();
  delete process.env.COMPANION_CONTAINER_SDK_HOST;
  delete process.env.COMPANION_FORCE_BYPASS_IN_CONTAINER;
  // Default to stdio for most tests; WS launcher behavior is covered explicitly below.
  process.env.COMPANION_CODEX_TRANSPORT = "stdio";
  // Isolate settings: cli-launcher reads claudeBridgeMode at spawn time, and
  // we want every test to start from defaults regardless of the user's real
  // settings.json. Point at a temp path so persistence doesn't leak.
  tempDir = mkdtempSync(join(tmpdir(), "launcher-test-"));
  resetSettings(join(tempDir, "settings.json"));
  // The Agent SDK is the default Claude transport, but most launcher tests
  // exercise the stdio bridge (argv, env, Bun.spawn lifecycle), which is still
  // the opt-out and what containerized sessions use. Pin it here; the SDK
  // transport block below switches to "sdk" and also checks the default.
  updateSettings({ claudeTransport: "stdio" });
  store = new SessionStore(tempDir);
  launcher = new CliLauncher();
  launcher.setStore(store);
  mockSpawn.mockReturnValue(createMockProc());
  mockListen.mockImplementation(() => ({ stop: vi.fn() }));
  mockResolveBinary.mockReturnValue("/usr/bin/claude");
  mockGetContainerById.mockReturnValue(undefined);
});

afterEach(() => {
  delete process.env.COMPANION_CODEX_TRANSPORT;
  delete process.env.COMPANION_CODEX_WS_CONNECT_TIMEOUT_MS;
  delete process.env.COMPANION_CODEX_PONG_TIMEOUT_MS;
  delete process.env.COMPANION_SESSION_FILES;
  rmSync(tempDir, { recursive: true, force: true });
});

afterAll(() => {
  rmSync(sessionFilesRoot, { recursive: true, force: true });
  delete process.env.COMPANION_SESSION_FILES_ROOT;
});

// ─── launch ──────────────────────────────────────────────────────────────────

describe("launch", () => {
  it("creates a session with a UUID and connects immediately over stdio", () => {
    const info = launcher.launch({ cwd: "/tmp/project" });

    expect(info.sessionId).toBe("test-session-id");
    // The stdio transport owns the process and attaches synchronously — there
    // is no WebSocket handshake to wait for, so the session is "connected".
    expect(info.state).toBe("connected");
    expect(info.cwd).toBe("/tmp/project");
    expect(info.createdAt).toBeGreaterThan(0);
  });

  it("records userName on the session info so it persists and can be filtered on", () => {
    const info = launcher.launch({ cwd: "/tmp/project", userName: "Moritz" });
    expect(info.userName).toBe("Moritz");
  });

  it("leaves userName undefined when not provided", () => {
    const info = launcher.launch({ cwd: "/tmp/project" });
    expect(info.userName).toBeUndefined();
  });

  it("spawns CLI with the stdio stream-json transport and flags", () => {
    launcher.launch({ cwd: "/tmp/project" });

    expect(mockSpawn).toHaveBeenCalledOnce();
    const [cmdAndArgs, options] = mockSpawn.mock.calls[0];

    // Binary should be resolved via execSync
    expect(cmdAndArgs[0]).toBe("/usr/bin/claude");

    // Stdio stream-json transport — NOT the legacy --sdk-url WebSocket bridge.
    expect(cmdAndArgs).not.toContain("--sdk-url");
    expect(cmdAndArgs).toContain("--print");
    expect(cmdAndArgs).toContain("--output-format");
    expect(cmdAndArgs).toContain("stream-json");
    expect(cmdAndArgs).toContain("--input-format");
    expect(cmdAndArgs).toContain("--include-partial-messages");
    expect(cmdAndArgs).toContain("--verbose");
    // Routes permission prompts back as can_use_tool over the same pipes.
    const pptIdx = cmdAndArgs.indexOf("--permission-prompt-tool");
    expect(pptIdx).toBeGreaterThan(-1);
    expect(cmdAndArgs[pptIdx + 1]).toBe("stdio");

    // No trailing `-p ""` — the prompt arrives as a stream-json user message.
    expect(cmdAndArgs[cmdAndArgs.length - 1]).not.toBe("");

    // Spawn options: stdin is piped so the server can write NDJSON to the child.
    expect(options.cwd).toBe("/tmp/project");
    expect(options.stdin).toBe("pipe");
    expect(options.stdout).toBe("pipe");
    expect(options.stderr).toBe("pipe");
  });

  it("emits backend:claude-adapter-created so the bridge can attach the adapter", () => {
    const seen: string[] = [];
    companionBus.on("backend:claude-adapter-created", ({ sessionId }) => { seen.push(sessionId); });
    const info = launcher.launch({ cwd: "/tmp/project" });
    expect(seen).toEqual([info.sessionId]);
  });

  it("passes --model when provided", () => {
    launcher.launch({ model: "claude-opus-4-20250514", cwd: "/tmp" });

    const [cmdAndArgs] = mockSpawn.mock.calls[0];
    const modelIdx = cmdAndArgs.indexOf("--model");
    expect(modelIdx).toBeGreaterThan(-1);
    expect(cmdAndArgs[modelIdx + 1]).toBe("claude-opus-4-20250514");
  });

  it("passes --permission-mode when provided", () => {
    launcher.launch({ permissionMode: "bypassPermissions", cwd: "/tmp" });

    const [cmdAndArgs] = mockSpawn.mock.calls[0];
    const modeIdx = cmdAndArgs.indexOf("--permission-mode");
    expect(modeIdx).toBeGreaterThan(-1);
    expect(cmdAndArgs[modeIdx + 1]).toBe("bypassPermissions");
  });

  it("passes --effort when an effort level is provided", () => {
    // The reasoning-effort selector sends e.g. "xhigh"; it must reach the CLI
    // as `--effort xhigh`.
    launcher.launch({ effort: "xhigh", cwd: "/tmp" });

    const [cmdAndArgs] = mockSpawn.mock.calls[0];
    const effortIdx = cmdAndArgs.indexOf("--effort");
    expect(effortIdx).toBeGreaterThan(-1);
    expect(cmdAndArgs[effortIdx + 1]).toBe("xhigh");
  });

  it("omits --effort when no effort level is provided (model default)", () => {
    // Empty/undefined effort means "use the model's built-in default" — the flag
    // must not appear at all so the CLI doesn't override the default.
    launcher.launch({ cwd: "/tmp" });

    const [cmdAndArgs] = mockSpawn.mock.calls[0];
    expect(cmdAndArgs).not.toContain("--effort");
  });

  it("sets CLAUDE_CODE_AUTO_COMPACT_WINDOW when an auto-compact window is chosen (stdio)", () => {
    // The session-start "Ctx" picker sends "1000000"; the CLI reads it from env.
    const info = launcher.launch({ cwd: "/tmp", autoCompactWindow: "1000000" });
    const [, options] = mockSpawn.mock.calls[0];
    expect(options.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe("1000000");
    // Persisted on the session so relaunch/resume keeps the same window.
    expect(info.autoCompactWindow).toBe("1000000");
  });

  it("leaves the auto-compact window to Claude Code when unset or invalid", () => {
    // "Claude default" sends nothing; unknown values (e.g. "auto", which the CLI
    // rejects) are dropped rather than forwarded.
    launcher.launch({ cwd: "/tmp", autoCompactWindow: "auto" });
    const [, options] = mockSpawn.mock.calls[0];
    expect(options.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBeUndefined();
    expect(launcher.getSession("test-session-id")?.autoCompactWindow).toBeUndefined();
  });

  it("passes the auto-compact window into containers via docker -e", () => {
    launcher.launch({
      cwd: "/tmp",
      autoCompactWindow: "400000",
      containerId: "abc123def456",
      containerName: "companion-test",
      containerImage: "companion:latest",
    });
    const [cmdAndArgs] = mockSpawn.mock.calls[0];
    const idx = cmdAndArgs.indexOf("CLAUDE_CODE_AUTO_COMPACT_WINDOW=400000");
    expect(idx).toBeGreaterThan(0);
    expect(cmdAndArgs[idx - 1]).toBe("-e");
  });

  it("downgrades bypassPermissions to acceptEdits for containerized Claude sessions", () => {
    launcher.launch({
      cwd: "/tmp/project",
      permissionMode: "bypassPermissions",
      containerId: "abc123def456",
      containerName: "companion-test",
    });

    const [cmdAndArgs] = mockSpawn.mock.calls[0];
    // With bash -lc wrapping, CLI args are in the last element as a single string
    const bashCmd = cmdAndArgs[cmdAndArgs.length - 1];
    expect(bashCmd).toContain("--permission-mode");
    expect(bashCmd).toContain("acceptEdits");
    expect(bashCmd).not.toContain("bypassPermissions");
  });

  it("passes bypassPermissions through when host launcher runs as root", () => {
    const originalGetuid = process.getuid;
    Object.defineProperty(process, "getuid", {
      value: () => 0,
      configurable: true,
    });

    try {
      launcher.launch({
        cwd: "/tmp/project",
        permissionMode: "bypassPermissions",
      });

      const [cmdAndArgs] = mockSpawn.mock.calls[0];
      const modeIdx = cmdAndArgs.indexOf("--permission-mode");
      expect(modeIdx).toBeGreaterThan(-1);
      expect(cmdAndArgs[modeIdx + 1]).toBe("bypassPermissions");
    } finally {
      Object.defineProperty(process, "getuid", {
        value: originalGetuid,
        configurable: true,
      });
    }
  });

  it("runs containerized Claude over `docker exec -i` with stdio stream-json (no --sdk-url)", () => {
    launcher.launch({
      cwd: "/tmp/project",
      containerId: "abc123def456",
      containerName: "companion-test",
    });

    const [cmdAndArgs] = mockSpawn.mock.calls[0];
    // `docker exec -i` keeps stdin open so the server can drive the CLI.
    expect(cmdAndArgs.slice(0, 3)).toEqual(["docker", "exec", "-i"]);
    expect(cmdAndArgs).toContain("abc123def456");
    // With bash -lc wrapping, CLI args are in the last element as a single string
    const bashCmd = cmdAndArgs[cmdAndArgs.length - 1];
    expect(bashCmd).not.toContain("--sdk-url");
    expect(bashCmd).toContain("--input-format");
    expect(bashCmd).toContain("stream-json");
    expect(bashCmd).toContain("--permission-prompt-tool");
  });

  it("passes --allowedTools for each tool", () => {
    launcher.launch({
      allowedTools: ["Read", "Write", "Bash"],
      cwd: "/tmp",
    });

    const [cmdAndArgs] = mockSpawn.mock.calls[0];
    // Each tool gets its own --allowedTools flag
    const toolFlags = cmdAndArgs.reduce(
      (acc: string[], arg: string, i: number) => {
        if (arg === "--allowedTools") acc.push(cmdAndArgs[i + 1]);
        return acc;
      },
      [],
    );
    expect(toolFlags).toEqual(["Read", "Write", "Bash"]);
  });

  it("passes branching flags when resumeSessionAt/forkSession are provided", () => {
    // These flags enable starting a new branch of work from a prior session point.
    launcher.launch({
      cwd: "/tmp",
      resumeSessionAt: "prior-session-123",
      forkSession: true,
    });

    const [cmdAndArgs] = mockSpawn.mock.calls[0];
    const resumeAtIdx = cmdAndArgs.indexOf("--resume-session-at");
    expect(resumeAtIdx).toBeGreaterThan(-1);
    expect(cmdAndArgs[resumeAtIdx + 1]).toBe("prior-session-123");
    expect(cmdAndArgs).toContain("--fork-session");
  });

  it("resolves binary path via resolveBinary when not absolute", () => {
    mockResolveBinary.mockReturnValue("/usr/local/bin/claude-dev");
    launcher.launch({ claudeBinary: "claude-dev", cwd: "/tmp" });

    expect(mockResolveBinary).toHaveBeenCalledWith("claude-dev");
    const [cmdAndArgs] = mockSpawn.mock.calls[0];
    expect(cmdAndArgs[0]).toBe("/usr/local/bin/claude-dev");
  });

  it("passes absolute binary path directly to resolveBinary", () => {
    mockResolveBinary.mockReturnValue("/opt/bin/claude");
    launcher.launch({
      claudeBinary: "/opt/bin/claude",
      cwd: "/tmp",
    });

    expect(mockResolveBinary).toHaveBeenCalledWith("/opt/bin/claude");
    const [cmdAndArgs] = mockSpawn.mock.calls[0];
    expect(cmdAndArgs[0]).toBe("/opt/bin/claude");
  });

  it("sets state=exited and exitCode=127 when claude binary not found", () => {
    mockResolveBinary.mockReturnValue(null);

    const info = launcher.launch({ cwd: "/tmp" });

    expect(info.state).toBe("exited");
    expect(info.exitCode).toBe(127);
    expect(mockSpawn).not.toHaveBeenCalled();
  });

  it("stores container metadata when containerId provided", () => {
    const info = launcher.launch({
      cwd: "/tmp/project",
      containerId: "abc123def456",
      containerName: "companion-session-1",
      containerImage: "ubuntu:22.04",
    });

    expect(info.containerId).toBe("abc123def456");
    expect(info.containerName).toBe("companion-session-1");
    expect(info.containerImage).toBe("ubuntu:22.04");
    expect(info.containerCwd).toBe("/workspace");
  });

  it("stores explicit containerCwd when provided", () => {
    mockSpawn.mockReturnValueOnce(createMockCodexProc());
    const info = launcher.launch({
      cwd: "/tmp/project",
      backendType: "codex",
      containerId: "abc123def456",
      containerName: "companion-session-1",
      containerImage: "ubuntu:22.04",
      containerCwd: "/workspace/repo",
    });

    expect(info.containerCwd).toBe("/workspace/repo");
  });

  it("uses docker exec -i with bash -lc for containerized Claude sessions", () => {
    // bash -lc ensures ~/.bashrc is sourced so nvm-installed CLIs are on PATH
    launcher.launch({
      cwd: "/tmp/project",
      containerId: "abc123def456",
      containerName: "companion-session-1",
    });

    const [cmdAndArgs] = mockSpawn.mock.calls[0];
    expect(cmdAndArgs[0]).toBe("docker");
    expect(cmdAndArgs[1]).toBe("exec");
    expect(cmdAndArgs[2]).toBe("-i");
    // Should wrap the CLI command in bash -lc for login shell PATH
    expect(cmdAndArgs).toContain("bash");
    expect(cmdAndArgs).toContain("-lc");
  });

  it("sets session pid from spawned process", () => {
    mockSpawn.mockReturnValue(createMockProc(99999));
    const info = launcher.launch({ cwd: "/tmp" });
    expect(info.pid).toBe(99999);
  });

  it("unsets CLAUDECODE to avoid CLI nesting guard", () => {
    launcher.launch({ cwd: "/tmp" });

    const [, options] = mockSpawn.mock.calls[0];
    expect(options.env.CLAUDECODE).toBeUndefined();
  });

  it("merges custom env variables", () => {
    launcher.launch({
      cwd: "/tmp",
      env: { MY_VAR: "hello" },
    });

    const [, options] = mockSpawn.mock.calls[0];
    expect(options.env.MY_VAR).toBe("hello");
    expect(options.env.CLAUDECODE).toBeUndefined();
  });

  it("enables Codex web search when codexInternetAccess=true", () => {
    // Use a fake path where no sibling `node` exists, so the spawn uses
    // the codex binary directly (the explicit-node path is tested separately).
    mockResolveBinary.mockReturnValue("/opt/fake/codex");
    mockSpawn.mockReturnValueOnce(createMockCodexProc());

    launcher.launch({
      backendType: "codex",
      cwd: "/tmp/project",
      codexInternetAccess: true,
      codexSandbox: "danger-full-access",
    });

    const [cmdAndArgs, options] = mockSpawn.mock.calls[0];
    expect(cmdAndArgs[0]).toBe("/opt/fake/codex");
    expect(cmdAndArgs).toContain("app-server");
    expect(cmdAndArgs).toContain("--enable");
    expect(cmdAndArgs).toContain("multi_agent");
    expect(cmdAndArgs).toContain("-c");
    expect(cmdAndArgs).toContain("tools.webSearch=true");
    expect(options.cwd).toBe("/tmp/project");
  });

  it("disables Codex web search when codexInternetAccess=false", () => {
    mockResolveBinary.mockReturnValue("/opt/fake/codex");
    mockSpawn.mockReturnValueOnce(createMockCodexProc());

    launcher.launch({
      backendType: "codex",
      cwd: "/tmp/project",
      codexInternetAccess: false,
      codexSandbox: "workspace-write",
    });

    const [cmdAndArgs] = mockSpawn.mock.calls[0];
    expect(cmdAndArgs).toContain("app-server");
    expect(cmdAndArgs).toContain("--enable");
    expect(cmdAndArgs).toContain("multi_agent");
    expect(cmdAndArgs).toContain("-c");
    expect(cmdAndArgs).toContain("tools.webSearch=false");
  });

  it("spawns codex via sibling node binary to bypass shebang issues", () => {
    // When a `node` binary exists next to the resolved `codex`, the launcher
    // should invoke `node <codex-script>` directly instead of relying on
    // the #!/usr/bin/env node shebang (which may resolve to system Node v12).
    // Create a temp dir with both `codex` and `node` files to simulate nvm layout.
    const tmpBinDir = mkdtempSync(join(tmpdir(), "codex-test-"));
    const fakeCodex = join(tmpBinDir, "codex");
    const fakeNode = join(tmpBinDir, "node");
    const { writeFileSync: realWriteFileSync } = require("node:fs");
    realWriteFileSync(fakeCodex, "#!/usr/bin/env node\n");
    realWriteFileSync(fakeNode, "#!/bin/sh\n");

    mockResolveBinary.mockReturnValue(fakeCodex);
    mockSpawn.mockReturnValueOnce(createMockCodexProc());

    launcher.launch({
      backendType: "codex",
      cwd: "/tmp/project",
      codexSandbox: "workspace-write",
    });

    const [cmdAndArgs] = mockSpawn.mock.calls[0];
    // Sibling node exists, so it should use explicit node invocation
    expect(cmdAndArgs[0]).toBe(fakeNode);
    // The codex script path should be arg 1
    expect(cmdAndArgs[1]).toContain("codex");
    expect(cmdAndArgs).toContain("app-server");
    expect(cmdAndArgs).toContain("--enable");
    expect(cmdAndArgs).toContain("multi_agent");

    // Cleanup
    rmSync(tmpBinDir, { recursive: true, force: true });
  });

  it("sets state=exited and exitCode=127 when codex binary not found", () => {
    mockResolveBinary.mockReturnValue(null);

    const info = launcher.launch({
      backendType: "codex",
      cwd: "/tmp/project",
      codexSandbox: "workspace-write",
    });

    expect(info.state).toBe("exited");
    expect(info.exitCode).toBe(127);
    expect(mockSpawn).not.toHaveBeenCalled();
  });

});

// ─── state management ────────────────────────────────────────────────────────

describe("state management", () => {
  describe("markConnected", () => {
    it("sets state to connected", () => {
      launcher.launch({ cwd: "/tmp" });
      launcher.markConnected("test-session-id");

      const session = launcher.getSession("test-session-id");
      expect(session?.state).toBe("connected");
    });

    it("does nothing for unknown session", () => {
      // Should not throw
      launcher.markConnected("nonexistent");
    });
  });

  describe("setCLISessionId", () => {
    it("stores the CLI session ID", () => {
      launcher.launch({ cwd: "/tmp" });
      launcher.setCLISessionId("test-session-id", "cli-internal-abc");

      const session = launcher.getSession("test-session-id");
      expect(session?.cliSessionId).toBe("cli-internal-abc");
    });

    it("does nothing for unknown session", () => {
      // Should not throw
      launcher.setCLISessionId("nonexistent", "cli-id");
    });
  });

  describe("isAlive", () => {
    it("returns true for non-exited session", () => {
      launcher.launch({ cwd: "/tmp" });
      expect(launcher.isAlive("test-session-id")).toBe(true);
    });

    it("returns false for exited session", async () => {
      launcher.launch({ cwd: "/tmp" });

      // Simulate process exit
      exitResolve(0);
      // Allow the .then callback in spawnCLI to run
      await new Promise((r) => setTimeout(r, 10));

      expect(launcher.isAlive("test-session-id")).toBe(false);
    });

    it("returns false for unknown session", () => {
      expect(launcher.isAlive("nonexistent")).toBe(false);
    });
  });

  describe("listSessions", () => {
    it("returns all sessions", () => {
      // Because randomUUID is mocked to always return the same value,
      // we need to test with a single launch. But we can verify the list.
      launcher.launch({ cwd: "/tmp" });
      const sessions = launcher.listSessions();

      expect(sessions).toHaveLength(1);
      expect(sessions[0].sessionId).toBe("test-session-id");
    });

    it("returns empty array when no sessions exist", () => {
      expect(launcher.listSessions()).toEqual([]);
    });
  });

  describe("getSession", () => {
    it("returns a specific session", () => {
      launcher.launch({ cwd: "/tmp/myproject" });

      const session = launcher.getSession("test-session-id");
      expect(session).toBeDefined();
      expect(session?.cwd).toBe("/tmp/myproject");
    });

    it("returns undefined for unknown session", () => {
      expect(launcher.getSession("nonexistent")).toBeUndefined();
    });
  });

  describe("pruneExited", () => {
    it("removes exited sessions and returns count", async () => {
      launcher.launch({ cwd: "/tmp" });

      // Simulate process exit
      exitResolve(0);
      await new Promise((r) => setTimeout(r, 10));

      expect(launcher.getSession("test-session-id")?.state).toBe("exited");

      const pruned = launcher.pruneExited();
      expect(pruned).toBe(1);
      expect(launcher.listSessions()).toHaveLength(0);
    });

    it("returns 0 when no sessions are exited", () => {
      launcher.launch({ cwd: "/tmp" });
      const pruned = launcher.pruneExited();
      expect(pruned).toBe(0);
      expect(launcher.listSessions()).toHaveLength(1);
    });
  });

  describe("setArchived", () => {
    it("sets the archived flag on a session", () => {
      launcher.launch({ cwd: "/tmp" });
      launcher.setArchived("test-session-id", true);

      const session = launcher.getSession("test-session-id");
      expect(session?.archived).toBe(true);
    });

    it("can unset the archived flag", () => {
      launcher.launch({ cwd: "/tmp" });
      launcher.setArchived("test-session-id", true);
      launcher.setArchived("test-session-id", false);

      const session = launcher.getSession("test-session-id");
      expect(session?.archived).toBe(false);
    });

    it("does nothing for unknown session", () => {
      // Should not throw
      launcher.setArchived("nonexistent", true);
    });
  });

  describe("setPinned", () => {
    it("sets and clears the pinned flag", () => {
      launcher.launch({ cwd: "/tmp" });
      expect(launcher.setPinned("test-session-id", true)).toBe(true);
      expect(launcher.getSession("test-session-id")?.pinned).toBe(true);

      expect(launcher.setPinned("test-session-id", false)).toBe(true);
      // Cleared rather than stored as false, keeping persisted state lean
      expect(launcher.getSession("test-session-id")?.pinned).toBeUndefined();
    });

    it("returns false for an unknown session", () => {
      expect(launcher.setPinned("nonexistent", true)).toBe(false);
    });
  });

  describe("removeSession", () => {
    it("deletes session from internal maps", () => {
      launcher.launch({ cwd: "/tmp" });
      expect(launcher.getSession("test-session-id")).toBeDefined();

      launcher.removeSession("test-session-id");
      expect(launcher.getSession("test-session-id")).toBeUndefined();
      expect(launcher.listSessions()).toHaveLength(0);
    });

    it("does nothing for unknown session", () => {
      // Should not throw
      launcher.removeSession("nonexistent");
    });
  });
});

// ─── kill ────────────────────────────────────────────────────────────────────

describe("kill", () => {
  it("sends SIGTERM via proc.kill", async () => {
    launcher.launch({ cwd: "/tmp" });

    // Grab the mock proc
    const mockProc = mockSpawn.mock.results[0].value;

    // Resolve the exit promise so kill() doesn't wait on the timeout
    setTimeout(() => exitResolve(0), 5);

    const result = await launcher.kill("test-session-id");

    expect(result).toBe(true);
    expect(mockProc.kill).toHaveBeenCalledWith("SIGTERM");
  });

  it("marks session as exited", async () => {
    launcher.launch({ cwd: "/tmp" });

    setTimeout(() => exitResolve(0), 5);
    await launcher.kill("test-session-id");

    const session = launcher.getSession("test-session-id");
    expect(session?.state).toBe("exited");
    expect(session?.exitCode).toBe(-1);
  });

  it("returns false for unknown session", async () => {
    const result = await launcher.kill("nonexistent");
    expect(result).toBe(false);
  });
});

// ─── relaunch ────────────────────────────────────────────────────────────────

describe("relaunch", () => {
  it("kills old process and spawns new one with --resume", async () => {
    // Create first proc whose exit resolves immediately when killed
    let resolveFirst: (code: number) => void;
    const firstProc = {
      pid: 12345,
      kill: vi.fn(() => { resolveFirst(0); }),
      exited: new Promise<number>((r) => { resolveFirst = r; }),
      stdin: new WritableStream<Uint8Array>(),
      stdout: new ReadableStream<Uint8Array>({ start() {} }),
      stderr: new ReadableStream<Uint8Array>({ start() {} }),
    };
    mockSpawn.mockReturnValueOnce(firstProc);

    launcher.launch({ cwd: "/tmp/project", model: "claude-sonnet-4-6" });
    launcher.setCLISessionId("test-session-id", "cli-resume-id");

    // Second proc for the relaunch — never exits during test
    const secondProc = createMockProc(54321);
    mockSpawn.mockReturnValueOnce(secondProc);

    const result = await launcher.relaunch("test-session-id");
    expect(result).toEqual({ ok: true });

    // Old process should have been killed
    expect(firstProc.kill).toHaveBeenCalledWith("SIGTERM");

    // New process should be spawned with --resume
    expect(mockSpawn).toHaveBeenCalledTimes(2);
    const [cmdAndArgs] = mockSpawn.mock.calls[1];
    expect(cmdAndArgs).toContain("--resume");
    expect(cmdAndArgs).toContain("cli-resume-id");

    // After relaunch the stdio transport attaches synchronously, so the session
    // moves straight to "connected" (no WebSocket reconnect to wait for).
    // Allow microtask queue to flush
    await new Promise((r) => setTimeout(r, 10));
    const session = launcher.getSession("test-session-id");
    expect(session?.state).toBe("connected");
  });

  it("reuses launch env variables during relaunch", async () => {
    let resolveFirst: (code: number) => void;
    const firstProc = {
      pid: 12345,
      kill: vi.fn(() => { resolveFirst(0); }),
      exited: new Promise<number>((r) => { resolveFirst = r; }),
      stdin: new WritableStream<Uint8Array>(),
      stdout: new ReadableStream<Uint8Array>({ start() {} }),
      stderr: new ReadableStream<Uint8Array>({ start() {} }),
    };
    mockSpawn.mockReturnValueOnce(firstProc);

    launcher.launch({
      cwd: "/tmp/project",
      containerId: "abc123def456",
      containerName: "companion-test",
      env: { CLAUDE_CODE_OAUTH_TOKEN: "tok-test" },
    });

    const secondProc = createMockProc(54321);
    mockSpawn.mockReturnValueOnce(secondProc);

    const result = await launcher.relaunch("test-session-id");
    expect(result).toEqual({ ok: true });

    const [relaunchCmd] = mockSpawn.mock.calls[1];
    expect(relaunchCmd).toContain("-e");
    expect(relaunchCmd).toContain("CLAUDE_CODE_OAUTH_TOKEN=tok-test");
  });

  it("returns error for unknown session", async () => {
    const result = await launcher.relaunch("nonexistent");
    expect(result.ok).toBe(false);
    expect(result.error).toContain("Session not found");
  });

  it("returns error when container was removed externally", async () => {
    // Launch a containerized session
    launcher.launch({
      cwd: "/tmp/project",
      containerId: "abc123def456",
      containerName: "companion-gone",
    });

    // Simulate container being removed
    mockIsContainerAlive.mockReturnValueOnce("missing");

    const result = await launcher.relaunch("test-session-id");
    expect(result.ok).toBe(false);
    expect(result.error).toContain("companion-gone");
    expect(result.error).toContain("removed externally");

    // Session should be marked as exited
    const session = launcher.getSession("test-session-id");
    expect(session?.state).toBe("exited");
    expect(session?.exitCode).toBe(1);

    // Should NOT have spawned a new process
    expect(mockSpawn).toHaveBeenCalledTimes(1); // only the initial launch
  });

  it("restarts stopped container before spawning CLI", async () => {
    // Create initial proc that exits immediately when killed
    let resolveFirst: (code: number) => void;
    const firstProc = {
      pid: 12345,
      kill: vi.fn(() => { resolveFirst(0); }),
      exited: new Promise<number>((r) => { resolveFirst = r; }),
      stdin: new WritableStream<Uint8Array>(),
      stdout: new ReadableStream<Uint8Array>({ start() {} }),
      stderr: new ReadableStream<Uint8Array>({ start() {} }),
    };
    mockSpawn.mockReturnValueOnce(firstProc);

    launcher.launch({
      cwd: "/tmp/project",
      containerId: "abc123def456",
      containerName: "companion-stopped",
    });

    // Container is stopped but can be restarted
    mockIsContainerAlive.mockReturnValueOnce("stopped");
    mockHasBinaryInContainer.mockReturnValueOnce(true);

    const secondProc = createMockProc(54321);
    mockSpawn.mockReturnValueOnce(secondProc);

    const result = await launcher.relaunch("test-session-id");
    expect(result).toEqual({ ok: true });
    expect(mockStartContainer).toHaveBeenCalledWith("abc123def456");
    expect(mockSpawn).toHaveBeenCalledTimes(2);
  });

  it("returns error when stopped container cannot be restarted", async () => {
    launcher.launch({
      cwd: "/tmp/project",
      containerId: "abc123def456",
      containerName: "companion-dead",
    });

    mockIsContainerAlive.mockReturnValueOnce("stopped");
    mockStartContainer.mockImplementationOnce(() => { throw new Error("container start failed"); });

    const result = await launcher.relaunch("test-session-id");
    expect(result.ok).toBe(false);
    expect(result.error).toContain("companion-dead");
    expect(result.error).toContain("stopped");
    expect(result.error).toContain("container start failed");
  });

  it("returns error when CLI binary not found in container", async () => {
    launcher.launch({
      cwd: "/tmp/project",
      containerId: "abc123def456",
      containerName: "companion-nobin",
    });

    mockIsContainerAlive.mockReturnValueOnce("running");
    mockHasBinaryInContainer.mockReturnValueOnce(false);

    const result = await launcher.relaunch("test-session-id");
    expect(result.ok).toBe(false);
    expect(result.error).toContain("claude");
    expect(result.error).toContain("not found");
    expect(result.error).toContain("companion-nobin");

    const session = launcher.getSession("test-session-id");
    expect(session?.state).toBe("exited");
    expect(session?.exitCode).toBe(127);
  });

  it("skips container validation for non-containerized sessions", async () => {
    // Create initial proc that exits when killed
    let resolveFirst: (code: number) => void;
    const firstProc = {
      pid: 12345,
      kill: vi.fn(() => { resolveFirst(0); }),
      exited: new Promise<number>((r) => { resolveFirst = r; }),
      stdin: new WritableStream<Uint8Array>(),
      stdout: new ReadableStream<Uint8Array>({ start() {} }),
      stderr: new ReadableStream<Uint8Array>({ start() {} }),
    };
    mockSpawn.mockReturnValueOnce(firstProc);

    launcher.launch({ cwd: "/tmp/project" });

    const secondProc = createMockProc(54321);
    mockSpawn.mockReturnValueOnce(secondProc);

    const result = await launcher.relaunch("test-session-id");
    expect(result).toEqual({ ok: true });

    // Container validation methods should NOT have been called
    expect(mockIsContainerAlive).not.toHaveBeenCalled();
    expect(mockHasBinaryInContainer).not.toHaveBeenCalled();
  });
});

// ─── codex websocket launcher ────────────────────────────────────────────────

describe("codex websocket launcher", () => {
  it("spawns codex app-server and a node ws proxy, then attaches a CodexAdapter", async () => {
    // Verify the WS transport path launches two subprocesses:
    // 1) codex app-server --listen ...
    // 2) a Node sidecar proxy that bridges stdio <-> WebSocket
    process.env.COMPANION_CODEX_TRANSPORT = "ws";
    mockResolveBinary.mockReturnValue("/opt/fake/codex");

    const codexProc = createMockProc(2001);
    const { proc: proxyProc } = createPendingCodexWsProxyProc(2002);
    mockSpawn.mockReturnValueOnce(codexProc).mockReturnValueOnce(proxyProc);

    const onAdapter = vi.fn();
    companionBus.on("backend:codex-adapter-created", ({ sessionId, adapter }) => onAdapter(sessionId, adapter));

    launcher.launch({
      backendType: "codex",
      cwd: "/tmp/project",
      codexSandbox: "workspace-write",
    });

    await new Promise((r) => setTimeout(r, 0));

    expect(mockListen).toHaveBeenCalled();
    expect(mockSpawn).toHaveBeenCalledTimes(2);

    const [codexCmd] = mockSpawn.mock.calls[0];
    expect(codexCmd[0]).toBe("/opt/fake/codex");
    expect(codexCmd).toContain("app-server");
    expect(codexCmd).toContain("--enable");
    expect(codexCmd).toContain("multi_agent");
    expect(codexCmd).toContain("--listen");
    expect(codexCmd).toContain("ws://127.0.0.1:4500");

    const [proxyCmd, proxyOpts] = mockSpawn.mock.calls[1];
    expect(proxyCmd[0]).toBe("node");
    expect(proxyCmd[1]).toContain("codex-ws-proxy.cjs");
    expect(proxyCmd[2]).toBe("ws://127.0.0.1:4500");
    // Default connect timeout (30s) and pong timeout (30s) passed to proxy
    expect(proxyCmd[3]).toBe("30000");
    expect(proxyCmd[4]).toBe("30000");
    expect(proxyOpts.stdin).toBe("pipe");
    expect(proxyOpts.stdout).toBe("pipe");
    expect(proxyOpts.stderr).toBe("pipe");

    expect(onAdapter).toHaveBeenCalledTimes(1);
    expect(onAdapter.mock.calls[0][0]).toBe("test-session-id");
  });

  it("skips already-claimed ws ports when selecting Codex host listen port", async () => {
    process.env.COMPANION_CODEX_TRANSPORT = "ws";
    mockResolveBinary.mockReturnValue("/opt/fake/codex");
    (launcher as any).claimedCodexWsPorts.add(4500);

    const codexProc = createMockProc(2101);
    const { proc: proxyProc } = createPendingCodexWsProxyProc(2102);
    mockSpawn.mockReturnValueOnce(codexProc).mockReturnValueOnce(proxyProc);

    launcher.launch({
      backendType: "codex",
      cwd: "/tmp/project",
      codexSandbox: "workspace-write",
    });

    await new Promise((r) => setTimeout(r, 0));

    const [codexCmd] = mockSpawn.mock.calls[0];
    expect(codexCmd).toContain("ws://127.0.0.1:4501");
  });

  it("passes custom connect and pong timeouts from env vars to the ws proxy", async () => {
    // When COMPANION_CODEX_WS_CONNECT_TIMEOUT_MS and COMPANION_CODEX_PONG_TIMEOUT_MS
    // are set, those values should be forwarded as argv[3] and argv[4] to the proxy.
    process.env.COMPANION_CODEX_TRANSPORT = "ws";
    process.env.COMPANION_CODEX_WS_CONNECT_TIMEOUT_MS = "60000";
    process.env.COMPANION_CODEX_PONG_TIMEOUT_MS = "45000";
    mockResolveBinary.mockReturnValue("/opt/fake/codex");

    const codexProc = createMockProc(5001);
    const { proc: proxyProc } = createPendingCodexWsProxyProc(5002);
    mockSpawn.mockReturnValueOnce(codexProc).mockReturnValueOnce(proxyProc);

    companionBus.on("backend:codex-adapter-created", vi.fn());
    launcher.launch({
      backendType: "codex",
      cwd: "/tmp/project",
      codexSandbox: "workspace-write",
    });

    await new Promise((r) => setTimeout(r, 0));

    const [proxyCmd] = mockSpawn.mock.calls[1];
    expect(proxyCmd[3]).toBe("60000");
    expect(proxyCmd[4]).toBe("45000");
  });

  it("relaunch kills the old codex process and ws proxy before spawning replacements", async () => {
    // Verify the WS sidecar is treated as part of session lifecycle during relaunch.
    process.env.COMPANION_CODEX_TRANSPORT = "ws";
    mockResolveBinary.mockReturnValue("/opt/fake/codex");

    let resolveCodex1!: (code: number) => void;
    const codexProc1 = {
      pid: 3001,
      kill: vi.fn(() => resolveCodex1(0)),
      exited: new Promise<number>((r) => { resolveCodex1 = r; }),
      stdin: new WritableStream<Uint8Array>(),
      stdout: new ReadableStream<Uint8Array>({ start() {} }),
      stderr: new ReadableStream<Uint8Array>({ start() {} }),
    };
    const proxy1 = createPendingCodexWsProxyProc(3002);
    proxy1.proc.kill.mockImplementation(() => proxy1.resolveExit(0));

    const codexProc2 = createMockProc(3003);
    const proxy2 = createPendingCodexWsProxyProc(3004);

    mockSpawn
      .mockReturnValueOnce(codexProc1 as any)
      .mockReturnValueOnce(proxy1.proc as any)
      .mockReturnValueOnce(codexProc2 as any)
      .mockReturnValueOnce(proxy2.proc as any);

    launcher.launch({
      backendType: "codex",
      cwd: "/tmp/project",
      codexSandbox: "workspace-write",
    });

    await new Promise((r) => setTimeout(r, 0));

    const result = await launcher.relaunch("test-session-id");
    expect(result).toEqual({ ok: true });
    expect(codexProc1.kill).toHaveBeenCalledWith("SIGTERM");
    expect(proxy1.proc.kill).toHaveBeenCalledWith("SIGTERM");
    expect(mockSpawn).toHaveBeenCalledTimes(4);
  });

  it("kill() returns true and kills the proxy when only a ws proxy remains", async () => {
    // Exercise the proxy-only branch introduced for WS cleanup robustness.
    launcher.launch({ cwd: "/tmp/project" });
    const proxyOnly = createPendingCodexWsProxyProc(4001);

    (launcher as any).processes.delete("test-session-id");
    (launcher as any).codexWsProxies.set("test-session-id", proxyOnly.proc);

    const result = await launcher.kill("test-session-id");
    expect(result).toBe(true);
    expect(proxyOnly.proc.kill).toHaveBeenCalledWith("SIGTERM");
  });

  it("containerized codex ws mode ignores detached launcher exit and uses proxy exit for session liveness", async () => {
    // In container WS mode, docker exec -d exits immediately after launching Codex.
    // The session must remain alive until the proxy (actual transport) exits.
    process.env.COMPANION_CODEX_TRANSPORT = "ws";
    mockGetContainerById.mockReturnValue({
      containerId: "abc123def456",
      name: "companion-codex",
      image: "the-companion:latest",
      portMappings: [{ containerPort: 4502, hostPort: 55021 }],
      hostCwd: "/tmp/project",
      containerCwd: "/workspace",
      state: "running",
    });

    let resolveLauncherProc!: (code: number) => void;
    const detachedLauncherProc = {
      pid: 5001,
      kill: vi.fn(),
      exited: new Promise<number>((r) => { resolveLauncherProc = r; }),
      stdin: new WritableStream<Uint8Array>(),
      stdout: new ReadableStream<Uint8Array>({ start() {} }),
      stderr: new ReadableStream<Uint8Array>({ start() {} }),
    };
    const proxy = createPendingCodexWsProxyProc(5002);

    mockSpawn
      .mockReturnValueOnce(detachedLauncherProc as any)
      .mockReturnValueOnce(proxy.proc as any);

    launcher.launch({
      backendType: "codex",
      cwd: "/tmp/project",
      codexSandbox: "workspace-write",
      containerId: "abc123def456",
      containerName: "companion-codex",
    });

    await new Promise((r) => setTimeout(r, 0));

    const [codexCmd] = mockSpawn.mock.calls[0];
    const codexBashCmd = codexCmd[codexCmd.length - 1];
    expect(codexBashCmd).toContain("--enable");
    expect(codexBashCmd).toContain("multi_agent");
    expect(codexBashCmd).toContain("--listen");
    expect(codexBashCmd).toContain("ws://0.0.0.0:4502");

    const [proxyCmd] = mockSpawn.mock.calls[1];
    expect(proxyCmd[2]).toBe("ws://127.0.0.1:55021");

    resolveLauncherProc(0);
    await new Promise((r) => setTimeout(r, 0));

    expect(launcher.getSession("test-session-id")?.state).not.toBe("exited");

    proxy.resolveExit(7);
    await new Promise((r) => setTimeout(r, 0));

    const session = launcher.getSession("test-session-id");
    expect(session?.state).toBe("exited");
    expect(session?.exitCode).toBe(7);
  });
});

// ─── persistence ─────────────────────────────────────────────────────────────

describe("persistence", () => {
  describe("restoreFromDisk", () => {
    it("recovers sessions from the store", () => {
      // Manually write launcher data to disk to simulate a previous run
      const savedSessions = [
        {
          sessionId: "restored-1",
          pid: 99999,
          state: "connected" as const,
          cwd: "/tmp/project",
          createdAt: Date.now(),
          cliSessionId: "cli-abc",
        },
      ];
      store.saveLauncher(savedSessions);

      // Mock process.kill(pid, 0) to succeed (process is alive)
      const origKill = process.kill;
      const killSpy = vi.spyOn(process, "kill").mockImplementation(((
        pid: number,
        signal?: string | number,
      ) => {
        if (signal === 0) return true;
        return origKill.call(process, pid, signal as any);
      }) as any);

      const newLauncher = new CliLauncher();
      newLauncher.setStore(store);
      const recovered = newLauncher.restoreFromDisk();

      expect(recovered).toBe(1);

      const session = newLauncher.getSession("restored-1");
      expect(session).toBeDefined();
      // Live PIDs get state reset to "starting" awaiting WS reconnect
      expect(session?.state).toBe("starting");
      expect(session?.cliSessionId).toBe("cli-abc");

      killSpy.mockRestore();
    });

    it("marks dead PIDs as exited", () => {
      const savedSessions = [
        {
          sessionId: "dead-1",
          pid: 11111,
          state: "connected" as const,
          cwd: "/tmp/project",
          createdAt: Date.now(),
        },
      ];
      store.saveLauncher(savedSessions);

      // Mock process.kill(pid, 0) to throw (process is dead)
      const killSpy = vi.spyOn(process, "kill").mockImplementation(((
        _pid: number,
        signal?: string | number,
      ) => {
        if (signal === 0) throw new Error("ESRCH");
        return true;
      }) as any);

      const newLauncher = new CliLauncher();
      newLauncher.setStore(store);
      const recovered = newLauncher.restoreFromDisk();

      // Dead sessions don't count as recovered
      expect(recovered).toBe(0);

      const session = newLauncher.getSession("dead-1");
      expect(session).toBeDefined();
      expect(session?.state).toBe("exited");
      expect(session?.exitCode).toBe(-1);

      killSpy.mockRestore();
    });

    it("returns 0 when no store is set", () => {
      const newLauncher = new CliLauncher();
      // No setStore call
      expect(newLauncher.restoreFromDisk()).toBe(0);
    });

    it("returns 0 when store has no launcher data", () => {
      const newLauncher = new CliLauncher();
      newLauncher.setStore(store);
      // Store is empty, no launcher.json file
      expect(newLauncher.restoreFromDisk()).toBe(0);
    });

    it("recovers Docker WS sessions using container liveness instead of PID", () => {
      // Docker WS mode sessions have containerId + codexWsPort.
      // The stored PID is from `docker exec -d` which exits immediately,
      // so container liveness must be checked instead.
      const savedSessions = [
        {
          sessionId: "docker-ws-1",
          pid: 55555,
          state: "connected" as const,
          cwd: "/tmp/project",
          createdAt: Date.now(),
          containerId: "abc123",
          codexWsPort: 32819,
        },
      ];
      store.saveLauncher(savedSessions);

      mockIsContainerAlive.mockReturnValueOnce("running");

      const newLauncher = new CliLauncher();
      newLauncher.setStore(store);
      const recovered = newLauncher.restoreFromDisk();

      expect(recovered).toBe(1);
      expect(mockIsContainerAlive).toHaveBeenCalledWith("abc123");

      const session = newLauncher.getSession("docker-ws-1");
      expect(session).toBeDefined();
      expect(session?.state).toBe("starting");
    });

    it("marks Docker WS sessions as exited when container is stopped", () => {
      const savedSessions = [
        {
          sessionId: "docker-ws-dead",
          pid: 66666,
          state: "connected" as const,
          cwd: "/tmp/project",
          createdAt: Date.now(),
          containerId: "dead-container",
          codexWsPort: 32820,
        },
      ];
      store.saveLauncher(savedSessions);

      mockIsContainerAlive.mockReturnValueOnce("stopped");

      const newLauncher = new CliLauncher();
      newLauncher.setStore(store);
      const recovered = newLauncher.restoreFromDisk();

      expect(recovered).toBe(0);
      expect(mockIsContainerAlive).toHaveBeenCalledWith("dead-container");

      const session = newLauncher.getSession("docker-ws-dead");
      expect(session).toBeDefined();
      expect(session?.state).toBe("exited");
      expect(session?.exitCode).toBe(-1);
    });

    it("preserves already-exited sessions from disk", () => {
      const savedSessions = [
        {
          sessionId: "already-exited",
          pid: 22222,
          state: "exited" as const,
          exitCode: 0,
          cwd: "/tmp/project",
          createdAt: Date.now(),
        },
      ];
      store.saveLauncher(savedSessions);

      const newLauncher = new CliLauncher();
      newLauncher.setStore(store);
      const recovered = newLauncher.restoreFromDisk();

      // Already-exited sessions are loaded but not "recovered"
      expect(recovered).toBe(0);
      const session = newLauncher.getSession("already-exited");
      expect(session).toBeDefined();
      expect(session?.state).toBe("exited");
    });

    it("marks sessions with no PID and no container exited, and persists it", () => {
      // Regression: Agent SDK sessions are saved as "connected" with no PID
      // (the SDK owns the child). On restart there was nothing to check, so the
      // saved "connected" survived. The orchestrator then skipped every
      // relaunch request for a "connected" session, messages piled up in the
      // queue, and the UI kept a socket open to each phantom. With no process
      // and no container nothing can be reattached, so the session is exited.
      // "starting" without a PID is just as unreattachable.
      store.saveLauncher([
        { sessionId: "sdk-phantom", state: "connected", cwd: "/tmp/project", createdAt: Date.now(), cliSessionId: "cli-sdk" },
        { sessionId: "sdk-starting", state: "starting", cwd: "/tmp/project", createdAt: Date.now() },
      ]);

      const newLauncher = new CliLauncher();
      newLauncher.setStore(store);
      const recovered = newLauncher.restoreFromDisk();

      expect(recovered).toBe(0);
      for (const id of ["sdk-phantom", "sdk-starting"]) {
        const session = newLauncher.getSession(id);
        expect(session?.state).toBe("exited");
        expect(session?.exitCode).toBe(-1);
      }
      // The resume id survives, so a later relaunch continues the conversation.
      expect(newLauncher.getSession("sdk-phantom")?.cliSessionId).toBe("cli-sdk");
      // Written back, so launcher.json no longer claims they are connected.
      const saved = store.loadLauncher<Array<{ sessionId: string; state: string }>>()!;
      expect(saved.find((s) => s.sessionId === "sdk-phantom")?.state).toBe("exited");
      expect(saved.find((s) => s.sessionId === "sdk-starting")?.state).toBe("exited");
    });

    it("marks every session that is dead at boot dormant, and only those", () => {
      // Dormant = down since the server started and not resumed yet. Opening a
      // dormant session must not relaunch it (the orchestrator checks this),
      // so a restart never starts CLI processes for every old session. A live
      // PID is reattachable and goes to "starting" instead, never dormant.
      store.saveLauncher([
        { sessionId: "no-process", state: "connected", cwd: "/tmp", createdAt: Date.now() },
        { sessionId: "dead-pid", state: "connected", pid: 11111, cwd: "/tmp", createdAt: Date.now() },
        { sessionId: "live-pid", state: "connected", pid: 22222, cwd: "/tmp", createdAt: Date.now() },
        { sessionId: "was-exited", state: "exited", exitCode: 0, cwd: "/tmp", createdAt: Date.now() },
      ]);
      const killSpy = vi.spyOn(process, "kill").mockImplementation(((pid: number, signal?: string | number) => {
        if (signal === 0 && pid === 11111) throw new Error("ESRCH");
        return true;
      }) as any);

      const newLauncher = new CliLauncher();
      newLauncher.setStore(store);
      newLauncher.restoreFromDisk();

      expect(newLauncher.isDormant("no-process")).toBe(true);
      expect(newLauncher.isDormant("dead-pid")).toBe(true);
      expect(newLauncher.isDormant("was-exited")).toBe(true);
      expect(newLauncher.getSession("live-pid")?.state).toBe("starting");
      expect(newLauncher.isDormant("live-pid")).toBe(false);

      killSpy.mockRestore();
    });

    it("leaves no live transport behind for restored sessions", () => {
      // hasLiveTransport reflects handles held by THIS server instance. A
      // restored session has none until it is relaunched, whatever its saved
      // state says. The orchestrator relies on this to spot phantoms.
      store.saveLauncher([
        { sessionId: "restored", state: "connected", cwd: "/tmp", createdAt: Date.now() },
      ]);
      const newLauncher = new CliLauncher();
      newLauncher.setStore(store);
      newLauncher.restoreFromDisk();
      expect(newLauncher.hasLiveTransport("restored")).toBe(false);
    });
  });
});

// ─── getStartingSessions ─────────────────────────────────────────────────────

describe("getStartingSessions", () => {
  it("returns only sessions in starting state (restored, awaiting relaunch)", () => {
    // Fresh stdio launches connect immediately, so "starting" only arises on
    // restore: restoreFromDisk marks live-PID sessions "starting" until they
    // are relaunched. Persist such a session and restore it via a new launcher.
    store.saveLauncher([
      { sessionId: "restored-1", state: "connected", cwd: "/tmp", createdAt: Date.now(), pid: process.pid, backendType: "claude" },
    ]);
    const restored = new CliLauncher();
    restored.setStore(store);
    restored.restoreFromDisk();

    const starting = restored.getStartingSessions();
    expect(starting).toHaveLength(1);
    expect(starting[0].state).toBe("starting");
    expect(starting[0].sessionId).toBe("restored-1");
  });

  it("excludes freshly launched sessions (stdio connects immediately)", () => {
    launcher.launch({ cwd: "/tmp" });
    // No WebSocket handshake to await — the session is already "connected".
    const starting = launcher.getStartingSessions();
    expect(starting).toHaveLength(0);
  });

  it("returns empty array when no sessions exist", () => {
    expect(launcher.getStartingSessions()).toEqual([]);
  });
});

// ─── isCmdScript platform guard ───────────────────────────────────────────────

describe("isCmdScript platform guard", () => {
  const originalPlatform = process.platform;

  afterEach(() => {
    Object.defineProperty(process, "platform", { value: originalPlatform, configurable: true });
  });

  it("wraps .cmd binary with cmd.exe /c on win32", () => {
    Object.defineProperty(process, "platform", { value: "win32", configurable: true });
    mockResolveBinary.mockReturnValue("C:\\Users\\me\\AppData\\Roaming\\npm\\claude.cmd");

    launcher.launch({ cwd: "/tmp" });

    const [cmdAndArgs] = mockSpawn.mock.calls[0];
    // On Windows, .cmd files should be spawned via cmd.exe /c
    expect(cmdAndArgs[0]).toBe("cmd.exe");
    expect(cmdAndArgs[1]).toBe("/c");
    expect(cmdAndArgs[2]).toBe("C:\\Users\\me\\AppData\\Roaming\\npm\\claude.cmd");
  });

  it("does not wrap .cmd binary with cmd.exe on non-Windows", () => {
    Object.defineProperty(process, "platform", { value: "linux", configurable: true });
    mockResolveBinary.mockReturnValue("/usr/local/bin/claude.cmd");

    launcher.launch({ cwd: "/tmp" });

    const [cmdAndArgs] = mockSpawn.mock.calls[0];
    // On non-Windows, .cmd files should be spawned directly (no cmd.exe wrapping)
    expect(cmdAndArgs[0]).toBe("/usr/local/bin/claude.cmd");
    expect(cmdAndArgs[0]).not.toBe("cmd.exe");
  });
});

// ─── Exit classification (auth vs crash vs normal) ───────────────────────────
// The orchestrator must NOT auto-relaunch a CLI that exited because its
// credentials are invalid/expired — relaunching just loops into the same 401.
// cli-launcher classifies the exit from a tail of stderr + the exit code and
// stamps `reason` onto the session:exited event.
describe("exit reason classification", () => {
  function makeProcWithStderr(stderrText: string) {
    let resolveExit: (c: number) => void;
    const exited = new Promise<number>((r) => { resolveExit = r; });
    const proc = {
      pid: 4242,
      kill: vi.fn(),
      exited,
      stdin: new WritableStream<Uint8Array>(),
      stdout: new ReadableStream<Uint8Array>({ start() {} }),
      stderr: new ReadableStream<Uint8Array>({
        start(controller) {
          if (stderrText) controller.enqueue(new TextEncoder().encode(stderrText));
          controller.close();
        },
      }),
    };
    return { proc, resolveExit: resolveExit! };
  }

  it("classifies a 401 stderr exit as reason 'auth'", async () => {
    const { proc, resolveExit } = makeProcWithStderr(
      "API Error: 401 Invalid authentication credentials\n",
    );
    mockSpawn.mockReturnValueOnce(proc);
    const events: any[] = [];
    companionBus.on("session:exited", (e) => { events.push(e); });

    launcher.launch({ cwd: "/tmp" });
    // Let pipeStream drain the stderr chunk into the tail before the exit fires.
    await new Promise((r) => setTimeout(r, 10));
    resolveExit(1);
    await new Promise((r) => setTimeout(r, 10));

    expect(events).toHaveLength(1);
    expect(events[0].reason).toBe("auth");
  });

  it("classifies a clean (code 0) exit with no auth stderr as 'normal'", async () => {
    const { proc, resolveExit } = makeProcWithStderr("");
    mockSpawn.mockReturnValueOnce(proc);
    const events: any[] = [];
    companionBus.on("session:exited", (e) => { events.push(e); });

    launcher.launch({ cwd: "/tmp" });
    await new Promise((r) => setTimeout(r, 10));
    resolveExit(0);
    await new Promise((r) => setTimeout(r, 10));

    expect(events[0].reason).toBe("normal");
  });

  it("classifies a non-zero exit with no auth stderr as 'crash'", async () => {
    const { proc, resolveExit } = makeProcWithStderr("Segmentation fault\n");
    mockSpawn.mockReturnValueOnce(proc);
    const events: any[] = [];
    companionBus.on("session:exited", (e) => { events.push(e); });

    launcher.launch({ cwd: "/tmp" });
    await new Promise((r) => setTimeout(r, 10));
    resolveExit(139);
    await new Promise((r) => setTimeout(r, 10));

    expect(events[0].reason).toBe("crash");
  });
});

// ─── SDK transport (settings.claudeTransport === "sdk") ─────────────────────
// The launcher must divert Claude spawns to SdkClaudeAdapter when the setting
// is on, mirror the stdio lifecycle contract (adapter-created event,
// session:exited on exit, resume-failure heuristic), route kill/relaunch
// through the adapter's abort(), and keep containerized sessions on stdio.

const sdkMockState = vi.hoisted(() => ({
  instances: [] as Array<{
    sessionId: string;
    opts: Record<string, unknown> | undefined;
    attachOptions: Record<string, unknown> | null;
    exitCb: ((code: number | null) => void) | null;
    abort: ReturnType<typeof vi.fn>;
  }>,
}));

vi.mock("./claude-sdk-adapter.js", () => ({
  SdkClaudeAdapter: class {
    sessionId: string;
    opts: Record<string, unknown> | undefined;
    attachOptions: Record<string, unknown> | null = null;
    exitCb: ((code: number | null) => void) | null = null;
    abort = vi.fn();
    constructor(sessionId: string, opts?: Record<string, unknown>) {
      this.sessionId = sessionId;
      this.opts = opts;
      sdkMockState.instances.push(this as never);
    }
    onExit(cb: (code: number | null) => void) { this.exitCb = cb; }
    attachSdk(options: Record<string, unknown>) { this.attachOptions = options; }
    onBrowserMessage() {}
    onSessionMeta() {}
    onDisconnect() {}
    isConnected() { return true; }
  },
}));

describe("SDK transport spawn", () => {
  beforeEach(() => {
    sdkMockState.instances.length = 0;
    updateSettings({ claudeTransport: "sdk" });
  });

  it("is the default transport when settings say nothing about it", () => {
    // Fresh settings file: no claudeTransport key at all, as on a new install
    // or one that never touched the toggle. Claude sessions must go via the SDK.
    resetSettings(join(tempDir, "fresh-settings.json"));
    launcher.launch({ cwd: "/tmp" });
    expect(sdkMockState.instances).toHaveLength(1);
    expect(mockSpawn).not.toHaveBeenCalled();
  });

  it("spawns via SdkClaudeAdapter instead of Bun.spawn and marks the session connected", () => {
    const info = launcher.launch({ model: "claude-opus-5", permissionMode: "bypassPermissions", cwd: "/tmp" });
    expect(mockSpawn).not.toHaveBeenCalled();
    expect(sdkMockState.instances).toHaveLength(1);
    const inst = sdkMockState.instances[0];
    expect(inst.sessionId).toBe("test-session-id");
    expect(inst.attachOptions?.model).toBe("claude-opus-5");
    expect(inst.attachOptions?.permissionMode).toBe("bypassPermissions");
    // Resolved binary is handed to the SDK so it drives the same logged-in CLI.
    expect(inst.attachOptions?.claudeBinary).toBe("/usr/bin/claude");
    expect(info.state).toBe("connected");
    expect(info.pid).toBeUndefined();
  });

  it("emits backend:claude-adapter-created with the SDK adapter", () => {
    const created: Array<{ sessionId: string }> = [];
    companionBus.on("backend:claude-adapter-created", (e) => { created.push(e as never); });
    launcher.launch({ cwd: "/tmp" });
    expect(created.some((c) => c.sessionId === "test-session-id")).toBe(true);
  });

  it("emits session:exited when the SDK adapter reports exit", async () => {
    const events: Array<{ sessionId: string; exitCode: number }> = [];
    companionBus.on("session:exited", (e) => { events.push(e as never); });
    launcher.launch({ cwd: "/tmp" });
    sdkMockState.instances[0].exitCb?.(143);
    await new Promise((r) => setTimeout(r, 10));
    expect(events.some((e) => e.sessionId === "test-session-id" && e.exitCode === 143)).toBe(true);
    expect(launcher.getSession("test-session-id")?.state).toBe("exited");
  });

  it("clears cliSessionId when the SDK session dies immediately after a resume", async () => {
    launcher.launch({ cwd: "/tmp" });
    launcher.setCLISessionId("test-session-id", "internal-abc");
    await launcher.relaunch("test-session-id");
    // Relaunch spawned a second adapter with --resume semantics…
    expect(sdkMockState.instances).toHaveLength(2);
    expect(sdkMockState.instances[1].attachOptions?.resume).toBe("internal-abc");
    // …and an immediate death must clear the resume id so the next spawn is fresh.
    sdkMockState.instances[1].exitCb?.(1);
    await new Promise((r) => setTimeout(r, 10));
    expect(launcher.getSession("test-session-id")?.cliSessionId).toBeUndefined();
  });

  it("kill() aborts the SDK child and marks the session exited", async () => {
    launcher.launch({ cwd: "/tmp" });
    const killed = await launcher.kill("test-session-id");
    expect(killed).toBe(true);
    expect(sdkMockState.instances[0].abort).toHaveBeenCalledOnce();
    expect(launcher.getSession("test-session-id")?.state).toBe("exited");
  });

  it("hands the auto-compact window to the SDK env and keeps it on relaunch", async () => {
    // SDK transport: the window travels as CLAUDE_CODE_AUTO_COMPACT_WINDOW in the
    // adapter env, and a relaunch (Reconnect / resume) must keep it.
    launcher.launch({ cwd: "/tmp", autoCompactWindow: "400000", env: { MY_VAR: "x" } });
    const env0 = sdkMockState.instances[0].attachOptions?.env as Record<string, string>;
    expect(env0.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe("400000");
    expect(env0.MY_VAR).toBe("x");
    await launcher.relaunch("test-session-id");
    const env1 = sdkMockState.instances[1].attachOptions?.env as Record<string, string>;
    expect(env1.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe("400000");
  });

  it("relaunch aborts the old SDK adapter before spawning the new one", async () => {
    launcher.launch({ cwd: "/tmp" });
    await launcher.relaunch("test-session-id");
    expect(sdkMockState.instances).toHaveLength(2);
    expect(sdkMockState.instances[0].abort).toHaveBeenCalledOnce();
  });

  it("ignores the exit of an SDK adapter that a relaunch already replaced", async () => {
    // relaunch() aborts the old adapter and registers the new one at once, so
    // the old adapter's exit arrives late. Acting on it used to delete the live
    // adapter and mark the running session exited, after which kill() and
    // idle-kill could no longer reach it.
    const exited: string[] = [];
    companionBus.on("session:exited", ({ sessionId }) => { exited.push(sessionId); });
    launcher.launch({ cwd: "/tmp" });
    await launcher.relaunch("test-session-id");
    expect(sdkMockState.instances).toHaveLength(2);

    // The aborted first adapter reports its exit (143) after the relaunch.
    sdkMockState.instances[0].exitCb?.(143);
    await new Promise((r) => setTimeout(r, 10));

    expect(launcher.getSession("test-session-id")?.state).toBe("connected");
    expect(launcher.hasLiveTransport("test-session-id")).toBe(true);
    expect(exited).toEqual([]);
    // kill() still reaches the live adapter.
    await launcher.kill("test-session-id");
    expect(sdkMockState.instances[1].abort).toHaveBeenCalledOnce();
  });

  it("an SDK session restored after a restart is exited and dormant, and relaunch revives it", async () => {
    // End-to-end version of the production bug: launch over the SDK (saved
    // as connected with no PID), "restart" by restoring into a fresh launcher,
    // then resume. Before the fix the restored session stayed "connected" with
    // nothing attached, and only the Reconnect button could revive it.
    launcher.launch({ cwd: "/tmp" });
    launcher.setCLISessionId("test-session-id", "internal-sdk");
    expect(launcher.hasLiveTransport("test-session-id")).toBe(true);
    expect(store.loadLauncher<Array<{ state: string; pid?: number }>>()![0]).toMatchObject({ state: "connected" });

    const restarted = new CliLauncher();
    restarted.setStore(store);
    restarted.restoreFromDisk();
    expect(restarted.getSession("test-session-id")?.state).toBe("exited");
    expect(restarted.hasLiveTransport("test-session-id")).toBe(false);
    expect(restarted.isDormant("test-session-id")).toBe(true);

    // Reconnect / a sent message relaunches it with --resume and ends dormancy.
    const result = await restarted.relaunch("test-session-id");
    expect(result.ok).toBe(true);
    expect(sdkMockState.instances.at(-1)?.attachOptions?.resume).toBe("internal-sdk");
    expect(restarted.getSession("test-session-id")?.state).toBe("connected");
    expect(restarted.hasLiveTransport("test-session-id")).toBe(true);
    expect(restarted.isDormant("test-session-id")).toBe(false);
  });

  it("containerized sessions stay on the stdio transport even with the SDK setting on", () => {
    mockGetContainerById.mockReturnValue({ containerId: "c1", state: "running" });
    launcher.launch({
      cwd: "/tmp",
      containerId: "c1",
      containerName: "test",
      containerImage: "img",
      containerCwd: "/workspace",
    });
    // The SDK cannot docker-exec — spawn must go through Bun.spawn (docker exec -i).
    expect(sdkMockState.instances).toHaveLength(0);
    expect(mockSpawn).toHaveBeenCalled();
  });
});

// ─── Session files wiring ────────────────────────────────────────────────────
// Every spawn (relaunches included) gets the per-session files folder:
// Claude → `--add-dir <dir>` + COMPANION_FILES_DIR env + the files prompt as
// the adapter's appendSystemPrompt; Codex → env + prompt merged into its
// systemPrompt (developerInstructions). Docker sessions use the in-container
// mount path, and get nothing when the container has no mount.

describe("session files wiring", () => {
  /** Capture the Claude adapter the launcher creates (for its base append). */
  function captureClaudeAdapter() {
    const seen: unknown[] = [];
    companionBus.on("backend:claude-adapter-created", ({ adapter }) => { seen.push(adapter); });
    return () => seen[seen.length - 1] as { baseAppendSystemPrompt: string | null };
  }

  /** Capture the Codex adapter the launcher creates (for its options). */
  function captureCodexAdapter() {
    const seen: unknown[] = [];
    companionBus.on("backend:codex-adapter-created", ({ adapter }) => { seen.push(adapter); });
    return () => seen[seen.length - 1] as { options: { systemPrompt?: string } };
  }

  it("launch() uses a caller-provided session id when it is valid and unused", () => {
    // The orchestrator pre-picks the id so it can bind-mount the files folder
    // into a container before launch.
    const info = launcher.launch({ cwd: "/tmp/project", sessionId: "planned-id-1" });
    expect(info.sessionId).toBe("planned-id-1");
    expect(launcher.getSession("planned-id-1")).toBeDefined();
  });

  it("launch() falls back to a generated id for an invalid or already-used session id", () => {
    // Each launch needs its own mock proc (a stream can only be read once).
    mockSpawn
      .mockReturnValueOnce(createMockProc(1))
      .mockReturnValueOnce(createMockProc(2))
      .mockReturnValueOnce(createMockProc(3));
    const bad = launcher.launch({ cwd: "/tmp/project", sessionId: "../escape" });
    expect(bad.sessionId).toBe("test-session-id");

    launcher.launch({ cwd: "/tmp/project", sessionId: "dup-id" });
    const dup = launcher.launch({ cwd: "/tmp/project", sessionId: "dup-id" });
    // Must never hijack an existing session's slot.
    expect(dup.sessionId).not.toBe("dup-id");
  });

  it("Claude: passes --add-dir, exports COMPANION_FILES_DIR and appends the files prompt", () => {
    const getAdapter = captureClaudeAdapter();
    launcher.launch({ cwd: "/tmp/project", sessionId: "files-claude", env: { USER_VAR: "1" } });
    const dir = join(sessionFilesRoot, "files-claude");

    const [cmdAndArgs, options] = mockSpawn.mock.calls[0];
    const addDirIdx = cmdAndArgs.indexOf("--add-dir");
    expect(addDirIdx).toBeGreaterThan(-1);
    expect(cmdAndArgs[addDirIdx + 1]).toBe(dir);
    // The folder exists before the CLI starts so the model can write into it.
    expect(existsSync(dir)).toBe(true);
    // Env var is merged with (not replacing) the caller's env.
    expect(options.env.COMPANION_FILES_DIR).toBe(dir);
    expect(options.env.USER_VAR).toBe("1");
    expect(getAdapter().baseAppendSystemPrompt).toBe(buildSessionFilesPrompt(dir));
  });

  it("Claude: re-applies the files setup on relaunch so the hint survives --resume", async () => {
    let resolveFirst: (code: number) => void;
    const firstProc = {
      pid: 111,
      kill: vi.fn(() => { resolveFirst(0); }),
      exited: new Promise<number>((r) => { resolveFirst = r; }),
      stdin: new WritableStream<Uint8Array>(),
      stdout: new ReadableStream<Uint8Array>({ start() {} }),
      stderr: new ReadableStream<Uint8Array>({ start() {} }),
    };
    mockSpawn.mockReturnValueOnce(firstProc);
    const getAdapter = captureClaudeAdapter();
    launcher.launch({ cwd: "/tmp/project", sessionId: "files-relaunch" });
    launcher.setCLISessionId("files-relaunch", "cli-abc");
    mockSpawn.mockReturnValueOnce(createMockProc(222));

    await launcher.relaunch("files-relaunch");

    const dir = join(sessionFilesRoot, "files-relaunch");
    const [cmdAndArgs] = mockSpawn.mock.calls[1];
    expect(cmdAndArgs).toContain("--resume");
    expect(cmdAndArgs[cmdAndArgs.indexOf("--add-dir") + 1]).toBe(dir);
    expect(getAdapter().baseAppendSystemPrompt).toBe(buildSessionFilesPrompt(dir));
  });

  it("Claude: no files setup when disabled via COMPANION_SESSION_FILES=0", () => {
    process.env.COMPANION_SESSION_FILES = "0";
    const getAdapter = captureClaudeAdapter();
    launcher.launch({ cwd: "/tmp/project", sessionId: "files-off" });

    const [cmdAndArgs, options] = mockSpawn.mock.calls[0];
    expect(cmdAndArgs).not.toContain("--add-dir");
    expect(options.env.COMPANION_FILES_DIR).toBeUndefined();
    expect(getAdapter().baseAppendSystemPrompt).toBeNull();
    expect(existsSync(join(sessionFilesRoot, "files-off"))).toBe(false);
  });

  it("Claude: never inherits the server's own COMPANION_FILES_DIR", () => {
    // A Companion server started from inside a Companion session (agents run
    // dev servers this way) has the PARENT session's folder in process.env.
    // Spreading process.env into the child env would hand every child that
    // folder, so it must be dropped: disabled -> unset, enabled -> own folder.
    vi.stubEnv("COMPANION_FILES_DIR", "/parent/session-files/parent-id");
    try {
      process.env.COMPANION_SESSION_FILES = "0";
      launcher.launch({ cwd: "/tmp/project", sessionId: "files-inherit-off" });
      expect(mockSpawn.mock.calls[0][1].env.COMPANION_FILES_DIR).toBeUndefined();

      delete process.env.COMPANION_SESSION_FILES;
      mockSpawn.mockReturnValueOnce(createMockProc(4242));
      launcher.launch({ cwd: "/tmp/project", sessionId: "files-inherit-on" });
      expect(mockSpawn.mock.calls[1][1].env.COMPANION_FILES_DIR).toBe(
        join(sessionFilesRoot, "files-inherit-on"),
      );
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("Claude in Docker without a files mount: no --add-dir, no env, no prompt", () => {
    // Containers created before the feature have no bind mount, so a host
    // path would be meaningless inside them.
    const getAdapter = captureClaudeAdapter();
    launcher.launch({
      cwd: "/tmp/project",
      sessionId: "files-docker-old",
      containerId: "abc123def456",
      containerName: "companion-test",
    });

    const [cmdAndArgs] = mockSpawn.mock.calls[0];
    const bashCmd = cmdAndArgs[cmdAndArgs.length - 1];
    expect(bashCmd).not.toContain("--add-dir");
    expect(cmdAndArgs.some((a: string) => a.startsWith("COMPANION_FILES_DIR="))).toBe(false);
    expect(getAdapter().baseAppendSystemPrompt).toBeNull();
    expect(launcher.getSession("files-docker-old")?.containerFilesDir).toBeUndefined();
  });

  it("Claude in Docker with a files mount: uses the in-container path", () => {
    const getAdapter = captureClaudeAdapter();
    const info = launcher.launch({
      cwd: "/tmp/project",
      sessionId: "files-docker",
      containerId: "abc123def456",
      containerName: "companion-test",
      containerFilesDir: "/companion-files",
    });

    expect(info.containerFilesDir).toBe("/companion-files");
    const [cmdAndArgs] = mockSpawn.mock.calls[0];
    // docker exec -e COMPANION_FILES_DIR=/companion-files …
    const eIdx = cmdAndArgs.indexOf("COMPANION_FILES_DIR=/companion-files");
    expect(eIdx).toBeGreaterThan(-1);
    expect(cmdAndArgs[eIdx - 1]).toBe("-e");
    const bashCmd = cmdAndArgs[cmdAndArgs.length - 1];
    expect(bashCmd).toContain("'--add-dir' '/companion-files'");
    expect(bashCmd).not.toContain(sessionFilesRoot);
    expect(getAdapter().baseAppendSystemPrompt).toBe(buildSessionFilesPrompt("/companion-files"));
  });

  it("Codex: exports COMPANION_FILES_DIR and sends the files prompt as its systemPrompt", () => {
    mockResolveBinary.mockReturnValue("/opt/fake/codex");
    mockSpawn.mockReturnValueOnce(createMockCodexProc());
    const getAdapter = captureCodexAdapter();
    launcher.launch({ backendType: "codex", cwd: "/tmp/project", sessionId: "files-codex", codexSandbox: "danger-full-access" });
    const dir = join(sessionFilesRoot, "files-codex");

    const [, options] = mockSpawn.mock.calls[0];
    expect(options.env.COMPANION_FILES_DIR).toBe(dir);
    expect(getAdapter().options.systemPrompt).toBe(buildSessionFilesPrompt(dir));
  });

  it("Codex: appends the files prompt after an existing systemPrompt (e.g. Linear context)", () => {
    mockResolveBinary.mockReturnValue("/opt/fake/codex");
    mockSpawn.mockReturnValueOnce(createMockCodexProc());
    const getAdapter = captureCodexAdapter();
    launcher.launch({
      backendType: "codex",
      cwd: "/tmp/project",
      sessionId: "files-codex-linear",
      codexSandbox: "danger-full-access",
      systemPrompt: "Linear issue ENG-1",
    });
    const dir = join(sessionFilesRoot, "files-codex-linear");
    expect(getAdapter().options.systemPrompt).toBe(`Linear issue ENG-1\n\n${buildSessionFilesPrompt(dir)}`);
  });

  it("Codex: leaves systemPrompt and env untouched when the feature is disabled", () => {
    process.env.COMPANION_SESSION_FILES = "0";
    mockResolveBinary.mockReturnValue("/opt/fake/codex");
    mockSpawn.mockReturnValueOnce(createMockCodexProc());
    const getAdapter = captureCodexAdapter();
    launcher.launch({
      backendType: "codex",
      cwd: "/tmp/project",
      sessionId: "files-codex-off",
      codexSandbox: "danger-full-access",
      systemPrompt: "Linear issue ENG-2",
    });
    const [, options] = mockSpawn.mock.calls[0];
    expect(options.env.COMPANION_FILES_DIR).toBeUndefined();
    expect(getAdapter().options.systemPrompt).toBe("Linear issue ENG-2");
  });

  it("Codex: never inherits the server's own COMPANION_FILES_DIR when disabled", () => {
    // Same leak as the Claude case: the parent session's folder must not
    // reach a Codex child through the spread process.env.
    vi.stubEnv("COMPANION_FILES_DIR", "/parent/session-files/parent-id");
    try {
      process.env.COMPANION_SESSION_FILES = "0";
      mockResolveBinary.mockReturnValue("/opt/fake/codex");
      mockSpawn.mockReturnValueOnce(createMockCodexProc());
      launcher.launch({
        backendType: "codex",
        cwd: "/tmp/project",
        sessionId: "files-codex-inherit",
        codexSandbox: "danger-full-access",
      });
      expect(mockSpawn.mock.calls[0][1].env.COMPANION_FILES_DIR).toBeUndefined();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("SDK transport: passes appendSystemPrompt, additionalDirectories and the env var", () => {
    updateSettings({ claudeTransport: "sdk" });
    sdkMockState.instances.length = 0;
    launcher.launch({ cwd: "/tmp/project", sessionId: "files-sdk", env: { USER_VAR: "2" } });
    const dir = join(sessionFilesRoot, "files-sdk");

    const attach = sdkMockState.instances[0].attachOptions!;
    expect(attach.appendSystemPrompt).toBe(buildSessionFilesPrompt(dir));
    expect(attach.additionalDirectories).toEqual([dir]);
    expect(attach.env).toEqual({ USER_VAR: "2", COMPANION_FILES_DIR: dir });
  });

  it("SDK transport: no files options when the feature is disabled", () => {
    process.env.COMPANION_SESSION_FILES = "0";
    updateSettings({ claudeTransport: "sdk" });
    sdkMockState.instances.length = 0;
    launcher.launch({ cwd: "/tmp/project", sessionId: "files-sdk-off", env: { USER_VAR: "3" } });

    const attach = sdkMockState.instances[0].attachOptions!;
    expect(attach.appendSystemPrompt).toBeUndefined();
    expect(attach.additionalDirectories).toBeUndefined();
    expect(attach.env).toEqual({ USER_VAR: "3" });
  });
});
