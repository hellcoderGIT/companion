import { mkdtempSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  getSettings,
  updateSettings,
  _resetForTest,
  DEFAULT_ANTHROPIC_MODEL,
} from "./settings-manager.js";

let tempDir: string;
let settingsPath: string;

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), "settings-manager-test-"));
  settingsPath = join(tempDir, "settings.json");
  _resetForTest(settingsPath);
});

afterEach(() => {
  rmSync(tempDir, { recursive: true, force: true });
  _resetForTest();
});

describe("settings-manager", () => {
  it("returns defaults when file is missing", () => {
    expect(getSettings()).toEqual({
      anthropicApiKey: "",
      anthropicModel: DEFAULT_ANTHROPIC_MODEL,
      linearApiKey: "",
      linearAutoTransition: false,
      linearAutoTransitionStateId: "",
      linearAutoTransitionStateName: "",
    linearArchiveTransition: false,
    linearArchiveTransitionStateId: "",
    linearArchiveTransitionStateName: "",
      linearOAuthClientId: "",
      linearOAuthClientSecret: "",
      linearOAuthWebhookSecret: "",
      linearOAuthAccessToken: "",
      linearOAuthRefreshToken: "",
      claudeCodeOAuthToken: "",
      openaiApiKey: "",
      onboardingCompleted: false,
      aiValidationEnabled: false,
      aiValidationAutoApprove: true,
      aiValidationAutoDeny: false,
      dashboardEnabled: false,
      dashboardModel: "claude-haiku-4-5",
      dashboardRunHour: 3,
      dashboardMaxSessionsPerRun: 30,
      magicUiEnabled: false,
      magicUiModel: "claude-haiku-4-5",
      defaultClaudeModel: "",
      defaultCodexModel: "",
      publicUrl: "",
      updateChannel: "stable",
      behindRemoteMode: "ask",
      dockerAutoUpdate: false,
      proactiveKeepaliveEnabled: true,
      keepaliveDetachedSessions: false,
      wedgeKillEnabled: true,
      silenceProbeEnabled: true,
      claudeTransport: "sdk",
      cliBridgeMode: "loopback",
      claudeBridgeMode: "none",
      claudeBridgeIngressUrl: "",
      claudeCompatBannerDismissedVersion: "",
      updatedAt: 0,
    });
  });

  it("updates and persists settings", () => {
    const updated = updateSettings({ anthropicApiKey: "sk-ant-key" });
    expect(updated.anthropicApiKey).toBe("sk-ant-key");
    expect(updated.anthropicModel).toBe(DEFAULT_ANTHROPIC_MODEL);
    expect(updated.linearApiKey).toBe("");
    expect(updated.updatedAt).toBeGreaterThan(0);

    const saved = JSON.parse(readFileSync(settingsPath, "utf-8"));
    expect(saved.anthropicApiKey).toBe("sk-ant-key");
    expect(saved.anthropicModel).toBe(DEFAULT_ANTHROPIC_MODEL);
    expect(saved.linearApiKey).toBe("");
  });

  it("loads existing settings from disk", () => {
    writeFileSync(
      settingsPath,
      JSON.stringify({
        anthropicApiKey: "existing",
        anthropicModel: "claude-haiku-3",
        linearApiKey: "lin_api_abc",
        updatedAt: 123,
      }),
      "utf-8",
    );

    _resetForTest(settingsPath);

    expect(getSettings()).toEqual({
      anthropicApiKey: "existing",
      anthropicModel: "claude-haiku-3",
      linearApiKey: "lin_api_abc",
      linearAutoTransition: false,
      linearAutoTransitionStateId: "",
      linearAutoTransitionStateName: "",
    linearArchiveTransition: false,
    linearArchiveTransitionStateId: "",
    linearArchiveTransitionStateName: "",
      linearOAuthClientId: "",
      linearOAuthClientSecret: "",
      linearOAuthWebhookSecret: "",
      linearOAuthAccessToken: "",
      linearOAuthRefreshToken: "",
      claudeCodeOAuthToken: "",
      openaiApiKey: "",
      onboardingCompleted: false,
      aiValidationEnabled: false,
      aiValidationAutoApprove: true,
      aiValidationAutoDeny: false,
      dashboardEnabled: false,
      dashboardModel: "claude-haiku-4-5",
      dashboardRunHour: 3,
      dashboardMaxSessionsPerRun: 30,
      magicUiEnabled: false,
      magicUiModel: "claude-haiku-4-5",
      defaultClaudeModel: "",
      defaultCodexModel: "",
      publicUrl: "",
      updateChannel: "stable",
      behindRemoteMode: "ask",
      dockerAutoUpdate: false,
      proactiveKeepaliveEnabled: true,
      keepaliveDetachedSessions: false,
      wedgeKillEnabled: true,
      silenceProbeEnabled: true,
      claudeTransport: "sdk",
      cliBridgeMode: "loopback",
      claudeBridgeMode: "none",
      claudeBridgeIngressUrl: "",
      claudeCompatBannerDismissedVersion: "",
      updatedAt: 123,
    });
  });

  it("falls back to defaults for invalid JSON", () => {
    writeFileSync(settingsPath, "not-json", "utf-8");
    _resetForTest(settingsPath);

    expect(getSettings().anthropicModel).toBe(DEFAULT_ANTHROPIC_MODEL);
  });

  // Migration: existing users with the old dot-form model ID should be auto-corrected
  it("migrates persisted claude-sonnet-4.6 (dot) to claude-sonnet-4-6 (hyphen)", () => {
    writeFileSync(
      settingsPath,
      JSON.stringify({
        anthropicApiKey: "sk-ant-existing",
        anthropicModel: "claude-sonnet-4.6",
      }),
      "utf-8",
    );
    _resetForTest(settingsPath);

    const settings = getSettings();
    // The dot→hyphen fix is a typo correction, not a default reset: it must map
    // to Sonnet 4.6 specifically, independent of the current default model.
    expect(settings.anthropicModel).toBe("claude-sonnet-4-6");
    expect(settings.anthropicApiKey).toBe("sk-ant-existing");
  });

  it("updates only model while preserving existing key", () => {
    updateSettings({ anthropicApiKey: "sk-ant-key" });
    const updated = updateSettings({ anthropicModel: "claude-haiku-3" });

    expect(updated.anthropicApiKey).toBe("sk-ant-key");
    expect(updated.anthropicModel).toBe("claude-haiku-3");
    expect(updated.linearApiKey).toBe("");
  });

  it("uses default model when empty model is provided", () => {
    const updated = updateSettings({ anthropicModel: "" });
    expect(updated.anthropicModel).toBe(DEFAULT_ANTHROPIC_MODEL);
  });

  it("normalizes malformed file shape to defaults", () => {
    writeFileSync(
      settingsPath,
      JSON.stringify({
        anthropicApiKey: 123,
        anthropicModel: null,
        linearApiKey: 123,
        updatedAt: "x",
      }),
      "utf-8",
    );
    _resetForTest(settingsPath);

    expect(getSettings()).toEqual({
      anthropicApiKey: "",
      anthropicModel: DEFAULT_ANTHROPIC_MODEL,
      linearApiKey: "",
      linearAutoTransition: false,
      linearAutoTransitionStateId: "",
      linearAutoTransitionStateName: "",
    linearArchiveTransition: false,
    linearArchiveTransitionStateId: "",
    linearArchiveTransitionStateName: "",
      linearOAuthClientId: "",
      linearOAuthClientSecret: "",
      linearOAuthWebhookSecret: "",
      linearOAuthAccessToken: "",
      linearOAuthRefreshToken: "",
      claudeCodeOAuthToken: "",
      openaiApiKey: "",
      onboardingCompleted: false,
      aiValidationEnabled: false,
      aiValidationAutoApprove: true,
      aiValidationAutoDeny: false,
      dashboardEnabled: false,
      dashboardModel: "claude-haiku-4-5",
      dashboardRunHour: 3,
      dashboardMaxSessionsPerRun: 30,
      magicUiEnabled: false,
      magicUiModel: "claude-haiku-4-5",
      defaultClaudeModel: "",
      defaultCodexModel: "",
      publicUrl: "",
      updateChannel: "stable",
      behindRemoteMode: "ask",
      dockerAutoUpdate: false,
      proactiveKeepaliveEnabled: true,
      keepaliveDetachedSessions: false,
      wedgeKillEnabled: true,
      silenceProbeEnabled: true,
      claudeTransport: "sdk",
      cliBridgeMode: "loopback",
      claudeBridgeMode: "none",
      claudeBridgeIngressUrl: "",
      claudeCompatBannerDismissedVersion: "",
      updatedAt: 0,
    });
  });

  it("updates linear key without touching anthropic settings", () => {
    updateSettings({ anthropicApiKey: "sk-ant-key", anthropicModel: "claude-sonnet-4-6" });
    const updated = updateSettings({ linearApiKey: "lin_api_123" });

    expect(updated.anthropicApiKey).toBe("sk-ant-key");
    expect(updated.anthropicModel).toBe("claude-sonnet-4-6");
    expect(updated.linearApiKey).toBe("lin_api_123");
  });

  it("ignores undefined patch values and preserves existing keys", () => {
    updateSettings({ anthropicApiKey: "sk-ant-key", linearApiKey: "lin_api_123" });
    const updated = updateSettings({
      anthropicApiKey: undefined,
      anthropicModel: "claude-haiku-3",
      linearApiKey: undefined,
    });

    expect(updated.anthropicApiKey).toBe("sk-ant-key");
    expect(updated.anthropicModel).toBe("claude-haiku-3");
    expect(updated.linearApiKey).toBe("lin_api_123");
  });

  // Default session models: "" (automatic) by default, persisted when set,
  // and a non-string on disk falls back to automatic.
  it("defaults the default-model settings to automatic and persists them", () => {
    expect(getSettings().defaultClaudeModel).toBe("");
    expect(getSettings().defaultCodexModel).toBe("");
    updateSettings({ defaultClaudeModel: "claude-opus-5-6", defaultCodexModel: "gpt-5.5" });
    _resetForTest(settingsPath);
    expect(getSettings().defaultClaudeModel).toBe("claude-opus-5-6");
    expect(getSettings().defaultCodexModel).toBe("gpt-5.5");
  });

  it("normalizes a non-string persisted default model to automatic", () => {
    writeFileSync(settingsPath, JSON.stringify({ defaultClaudeModel: 42 }), "utf-8");
    _resetForTest(settingsPath);
    expect(getSettings().defaultClaudeModel).toBe("");
  });

  it("updates updateChannel to prerelease", () => {
    const updated = updateSettings({ updateChannel: "prerelease" });
    expect(updated.updateChannel).toBe("prerelease");
  });

  it("defaults updateChannel to stable for invalid values", () => {
    writeFileSync(
      settingsPath,
      JSON.stringify({ updateChannel: "invalid" }),
      "utf-8",
    );
    _resetForTest(settingsPath);
    expect(getSettings().updateChannel).toBe("stable");
  });

  it("preserves updateChannel when updating other settings", () => {
    updateSettings({ updateChannel: "prerelease" });
    const updated = updateSettings({ anthropicModel: "claude-haiku-3" });
    expect(updated.updateChannel).toBe("prerelease");
  });

  // ─── behindRemoteMode ───────────────────────────────────────────────────────
  // Controls the "branch is behind remote" handling at session start. Default
  // must stay "ask" so existing installs see no behaviour change.
  it("defaults behindRemoteMode to ask", () => {
    expect(getSettings().behindRemoteMode).toBe("ask");
  });

  it("updates and persists behindRemoteMode", () => {
    updateSettings({ behindRemoteMode: "pull" });
    _resetForTest(settingsPath);
    expect(getSettings().behindRemoteMode).toBe("pull");
  });

  it("falls back to ask for an invalid persisted behindRemoteMode", () => {
    writeFileSync(settingsPath, JSON.stringify({ behindRemoteMode: "yolo" }), "utf-8");
    _resetForTest(settingsPath);
    expect(getSettings().behindRemoteMode).toBe("ask");
  });

  // ─── publicUrl tests ────────────────────────────────────────────────────────

  // Default settings include publicUrl as empty string
  it("default settings include publicUrl as empty string", () => {
    expect(getSettings().publicUrl).toBe("");
  });

  // updateSettings saves publicUrl when a valid URL is provided
  it("saves publicUrl via updateSettings", () => {
    const updated = updateSettings({ publicUrl: "https://example.com" });
    expect(updated.publicUrl).toBe("https://example.com");

    const saved = JSON.parse(readFileSync(settingsPath, "utf-8"));
    expect(saved.publicUrl).toBe("https://example.com");
  });

  // updateSettings strips trailing slashes from publicUrl
  it("strips trailing slashes from publicUrl", () => {
    const updated = updateSettings({ publicUrl: "https://example.com///" });
    expect(updated.publicUrl).toBe("https://example.com");
  });

  // Missing publicUrl in raw JSON on disk normalizes to empty string
  it("normalizes missing publicUrl in raw JSON to empty string", () => {
    writeFileSync(
      settingsPath,
      JSON.stringify({
        anthropicApiKey: "key",
        anthropicModel: "claude-sonnet-4-6",
      }),
      "utf-8",
    );
    _resetForTest(settingsPath);

    expect(getSettings().publicUrl).toBe("");
  });

  // Updating other settings preserves an existing publicUrl value
  it("preserves publicUrl when updating other settings", () => {
    updateSettings({ publicUrl: "https://example.com" });
    const updated = updateSettings({ anthropicModel: "claude-haiku-3" });
    expect(updated.publicUrl).toBe("https://example.com");
  });

  // claudeTransport selects which layer drives Claude sessions (Agent SDK vs
  // companion's stdio bridge). It must default to "sdk", persist an explicit
  // "stdio" opt-out, and normalize anything invalid to the default "sdk" so a
  // corrupt settings file can never strand sessions on a nonexistent transport.
  it("defaults claudeTransport to sdk and persists the stdio opt-out", () => {
    expect(getSettings().claudeTransport).toBe("sdk");
    const updated = updateSettings({ claudeTransport: "stdio" });
    expect(updated.claudeTransport).toBe("stdio");
    // Survives an unrelated update.
    expect(updateSettings({ anthropicModel: "claude-haiku-3" }).claudeTransport).toBe("stdio");
  });

  it("keeps an explicit stdio opt-out from disk", () => {
    // Installs that deliberately chose the stdio bridge keep it after upgrade.
    writeFileSync(settingsPath, JSON.stringify({ claudeTransport: "stdio" }));
    _resetForTest(settingsPath);
    expect(getSettings().claudeTransport).toBe("stdio");
  });

  it("uses sdk for a settings file without the key (existing installs)", () => {
    // Existing installs that never touched the toggle have no key on disk;
    // they move to the SDK default on upgrade.
    writeFileSync(settingsPath, JSON.stringify({ anthropicModel: "claude-haiku-3" }));
    _resetForTest(settingsPath);
    expect(getSettings().claudeTransport).toBe("sdk");
  });

  it("normalizes an invalid claudeTransport value from disk to sdk", () => {
    writeFileSync(settingsPath, JSON.stringify({ claudeTransport: "warp-drive" }));
    _resetForTest(settingsPath);
    expect(getSettings().claudeTransport).toBe("sdk");
  });
});
