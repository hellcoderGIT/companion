import { useEffect, useRef, useState, useCallback } from "react";
import { api } from "../api.js";
import { ClaudeAuthPanel } from "./ClaudeAuthPanel.js";
import { CodexAuthPanel } from "./CodexAuthPanel.js";
import { useStore } from "../store.js";
import { getTelemetryPreferenceEnabled, setTelemetryPreferenceEnabled } from "../analytics.js";
import { navigateToSession, navigateHome } from "../utils/routing.js";
import { useBackendModels } from "../utils/use-backend-models.js";
import { setPreferredDefaultModel } from "../utils/backends.js";
import type { BackendType } from "../types.js";

/**
 * "Default model" picker for one backend. Options come from the live model
 * list (installed CLI / Codex app-server), falling back to the static list.
 * "" = automatic: whatever the CLI recommends.
 */
function DefaultModelSelect({
  backend,
  label,
  value,
  onChange,
}: {
  backend: BackendType;
  label: string;
  value: string;
  onChange: (next: string) => void;
}) {
  const models = useBackendModels(backend);
  const id = `default-model-${backend}`;
  return (
    <div className="flex items-center justify-between px-3 py-2 min-h-[44px] rounded-lg text-sm bg-cc-hover text-cc-fg">
      <label htmlFor={id}>{label}</label>
      <select
        id={id}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className="ml-3 max-w-[60%] px-2 py-1.5 text-xs bg-cc-bg rounded-lg border border-cc-border text-cc-fg focus:outline-none focus:ring-1 focus:ring-cc-primary"
      >
        <option value="">Automatic (CLI default)</option>
        {/* Keep a saved model selectable even if the current CLI no longer lists it. */}
        {value && !models.some((m) => m.value === value) && <option value={value}>{value}</option>}
        {models.map((m) => (
          <option key={m.value} value={m.value}>{m.label}</option>
        ))}
      </select>
    </div>
  );
}

interface SettingsPageProps {
  embedded?: boolean;
}

const CATEGORIES = [
  { id: "general", label: "General" },
  { id: "webhooks", label: "Webhooks" },
  { id: "authentication", label: "Authentication" },
  { id: "notifications", label: "Notifications" },
  { id: "providers", label: "Providers" },
  { id: "anthropic", label: "Anthropic" },
  { id: "ai-validation", label: "AI Validation" },
  { id: "dashboard", label: "Dashboard" },
  { id: "magic-ui", label: "Magic UI" },
  { id: "updates", label: "Updates" },
  { id: "telemetry", label: "Telemetry" },
  { id: "environments", label: "Environments" },
] as const;

type CategoryId = (typeof CATEGORIES)[number]["id"];

export function SettingsPage({ embedded = false }: SettingsPageProps) {
  const [anthropicApiKey, setAnthropicApiKey] = useState("");
  const [anthropicModel, setAnthropicModel] = useState("claude-sonnet-4-6");
  const [configured, setConfigured] = useState(false);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);
  const darkMode = useStore((s) => s.darkMode);
  const toggleDarkMode = useStore((s) => s.toggleDarkMode);
  const diffBase = useStore((s) => s.diffBase);
  const setDiffBase = useStore((s) => s.setDiffBase);
  const density = useStore((s) => s.density);
  const toggleDensity = useStore((s) => s.toggleDensity);
  const notificationSound = useStore((s) => s.notificationSound);
  const toggleNotificationSound = useStore((s) => s.toggleNotificationSound);
  const notificationDesktop = useStore((s) => s.notificationDesktop);
  const setNotificationDesktop = useStore((s) => s.setNotificationDesktop);
  const updateInfo = useStore((s) => s.updateInfo);
  const setUpdateInfo = useStore((s) => s.setUpdateInfo);
  const setUpdateOverlayActive = useStore((s) => s.setUpdateOverlayActive);
  const notificationApiAvailable = typeof Notification !== "undefined";
  const [updateChannel, setUpdateChannel] = useState<"stable" | "prerelease">("stable");
  const [defaultClaudeModel, setDefaultClaudeModel] = useState("");
  const [defaultCodexModel, setDefaultCodexModel] = useState("");
  const [dockerAutoUpdate, setDockerAutoUpdate] = useState(false);
  const [proactiveKeepaliveEnabled, setProactiveKeepaliveEnabled] = useState(true);
  const [behindRemoteMode, setBehindRemoteMode] = useState<"ask" | "pull" | "skip">("ask");
  const [wedgeKillEnabled, setWedgeKillEnabled] = useState(true);
  const [silenceProbeEnabled, setSilenceProbeEnabled] = useState(true);
  const [claudeTransport, setClaudeTransport] = useState<"stdio" | "sdk">("sdk");
  const [cliBridgeMode, setCliBridgeMode] = useState<"loopback" | "jsonHandoff">("loopback");
  const [checkingUpdates, setCheckingUpdates] = useState(false);
  const [updatingApp, setUpdatingApp] = useState(false);
  const [updateStatus, setUpdateStatus] = useState("");
  const [updateError, setUpdateError] = useState("");
  const [telemetryEnabled, setTelemetryEnabled] = useState(getTelemetryPreferenceEnabled());
  const [aiValidationEnabled, setAiValidationEnabled] = useState(false);
  const [aiValidationAutoApprove, setAiValidationAutoApprove] = useState(true);
  const [aiValidationAutoDeny, setAiValidationAutoDeny] = useState(false);
  const [dashboardEnabled, setDashboardEnabled] = useState(false);
  const [dashboardModel, setDashboardModel] = useState("claude-haiku-4-5");
  const [dashboardRunHour, setDashboardRunHour] = useState(3);
  const [dashboardMaxSessionsPerRun, setDashboardMaxSessionsPerRun] = useState(30);
  const [magicUiEnabled, setMagicUiEnabled] = useState(false);
  const [magicUiModel, setMagicUiModel] = useState("claude-haiku-4-5");
  const [claudeCliAvailable, setClaudeCliAvailable] = useState(true);
  const [publicUrl, setPublicUrl] = useState("");
  const [activeSection, setActiveSection] = useState<CategoryId>("general");
  const [apiKeyFocused, setApiKeyFocused] = useState(false);
  const [verifying, setVerifying] = useState(false);
  const [verifyResult, setVerifyResult] = useState<{ valid: boolean; error?: string } | null>(null);

  // Provider tokens state
  const [claudeCodeToken, setClaudeCodeToken] = useState("");
  const [claudeCodeTokenConfigured, setClaudeCodeTokenConfigured] = useState(false);
  const [openaiApiKey, setOpenaiApiKey] = useState("");
  const [openaiApiKeyConfigured, setOpenaiApiKeyConfigured] = useState(false);
  const [providerSaving, setProviderSaving] = useState(false);
  const [providerSaved, setProviderSaved] = useState(false);
  const [providerError, setProviderError] = useState("");
  const [claudeTokenFocused, setClaudeTokenFocused] = useState(false);
  const [openaiKeyFocused, setOpenaiKeyFocused] = useState(false);

  // Auth section state
  const [authToken, setAuthToken] = useState<string | null>(null);
  const [tokenRevealed, setTokenRevealed] = useState(false);
  const [qrCodes, setQrCodes] = useState<{ label: string; url: string; qrDataUrl: string }[] | null>(null);
  const [selectedQrIndex, setSelectedQrIndex] = useState(0);
  const [qrLoading, setQrLoading] = useState(false);
  const [regenerating, setRegenerating] = useState(false);
  const [tokenCopied, setTokenCopied] = useState(false);

  const contentRef = useRef<HTMLDivElement>(null);
  const sectionRefs = useRef<Record<string, HTMLElement | null>>({});

  // IntersectionObserver to track which section is in view
  useEffect(() => {
    const container = contentRef.current;
    if (!container) return;

    const observer = new IntersectionObserver(
      (entries) => {
        // Find the topmost visible section
        let topEntry: IntersectionObserverEntry | null = null;
        for (const entry of entries) {
          if (entry.isIntersecting) {
            if (!topEntry || entry.boundingClientRect.top < topEntry.boundingClientRect.top) {
              topEntry = entry;
            }
          }
        }
        if (topEntry?.target?.id) {
          setActiveSection(topEntry.target.id as CategoryId);
        }
      },
      {
        root: container,
        rootMargin: "-10% 0px -70% 0px",
        threshold: 0,
      },
    );

    for (const cat of CATEGORIES) {
      const el = sectionRefs.current[cat.id];
      if (el) observer.observe(el);
    }

    return () => observer.disconnect();
  }, [loading]); // re-attach after loading completes and sections render

  const scrollToSection = useCallback((id: CategoryId) => {
    setActiveSection(id);
    const el = sectionRefs.current[id];
    if (el) {
      el.scrollIntoView({ behavior: "smooth", block: "start" });
    }
  }, []);

  useEffect(() => {
    api
      .getSettings()
      .then((s) => {
        setConfigured(s.anthropicApiKeyConfigured);
        setClaudeCodeTokenConfigured(s.claudeCodeOAuthTokenConfigured);
        setOpenaiApiKeyConfigured(s.openaiApiKeyConfigured);
        setAnthropicModel(s.anthropicModel || "claude-sonnet-4-6");
        if (typeof s.aiValidationEnabled === "boolean") setAiValidationEnabled(s.aiValidationEnabled);
        if (typeof s.aiValidationAutoApprove === "boolean") setAiValidationAutoApprove(s.aiValidationAutoApprove);
        if (typeof s.aiValidationAutoDeny === "boolean") setAiValidationAutoDeny(s.aiValidationAutoDeny);
        if (typeof s.dashboardEnabled === "boolean") setDashboardEnabled(s.dashboardEnabled);
        if (typeof s.dashboardModel === "string" && s.dashboardModel) setDashboardModel(s.dashboardModel);
        if (typeof s.dashboardRunHour === "number") setDashboardRunHour(s.dashboardRunHour);
        if (typeof s.dashboardMaxSessionsPerRun === "number") setDashboardMaxSessionsPerRun(s.dashboardMaxSessionsPerRun);
        if (typeof s.magicUiEnabled === "boolean") setMagicUiEnabled(s.magicUiEnabled);
        if (typeof s.magicUiModel === "string" && s.magicUiModel) setMagicUiModel(s.magicUiModel);
        if (typeof s.claudeCliAvailable === "boolean") setClaudeCliAvailable(s.claudeCliAvailable);
        if (s.updateChannel === "stable" || s.updateChannel === "prerelease") setUpdateChannel(s.updateChannel);
        if (typeof s.defaultClaudeModel === "string") setDefaultClaudeModel(s.defaultClaudeModel);
        if (typeof s.defaultCodexModel === "string") setDefaultCodexModel(s.defaultCodexModel);
        if (typeof s.dockerAutoUpdate === "boolean") setDockerAutoUpdate(s.dockerAutoUpdate);
        if (typeof s.proactiveKeepaliveEnabled === "boolean") setProactiveKeepaliveEnabled(s.proactiveKeepaliveEnabled);
        if (s.behindRemoteMode === "ask" || s.behindRemoteMode === "pull" || s.behindRemoteMode === "skip") setBehindRemoteMode(s.behindRemoteMode);
        if (typeof s.wedgeKillEnabled === "boolean") setWedgeKillEnabled(s.wedgeKillEnabled);
        if (typeof s.silenceProbeEnabled === "boolean") setSilenceProbeEnabled(s.silenceProbeEnabled);
        if (s.claudeTransport === "sdk" || s.claudeTransport === "stdio") setClaudeTransport(s.claudeTransport);
        if (s.cliBridgeMode === "loopback" || s.cliBridgeMode === "jsonHandoff") setCliBridgeMode(s.cliBridgeMode);
        if (typeof s.publicUrl === "string") {
          setPublicUrl(s.publicUrl);
          useStore.getState().setPublicUrl(s.publicUrl);
        }
      })
      .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)))
      .finally(() => setLoading(false));

    // Fetch auth token in parallel (non-blocking)
    api.getAuthToken().then((res) => setAuthToken(res.token)).catch(() => {});
  }, []);

  async function onSave(e: React.FormEvent) {
    e.preventDefault();
    setSaving(true);
    setError("");
    setSaved(false);
    try {
      const nextKey = anthropicApiKey.trim();
      const payload: { anthropicApiKey?: string; anthropicModel: string } = {
        anthropicModel: anthropicModel.trim() || "claude-sonnet-4-6",
      };
      if (nextKey) {
        payload.anthropicApiKey = nextKey;
      }

      const res = await api.updateSettings(payload);
      setConfigured(res.anthropicApiKeyConfigured);
      setAnthropicApiKey("");
      setSaved(true);
      setTimeout(() => setSaved(false), 1800);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }

  async function toggleAiValidation(field: "aiValidationEnabled" | "aiValidationAutoApprove" | "aiValidationAutoDeny") {
    const current = field === "aiValidationEnabled" ? aiValidationEnabled
      : field === "aiValidationAutoApprove" ? aiValidationAutoApprove
      : aiValidationAutoDeny;
    const newValue = !current;
    // Optimistic UI update
    if (field === "aiValidationEnabled") setAiValidationEnabled(newValue);
    else if (field === "aiValidationAutoApprove") setAiValidationAutoApprove(newValue);
    else setAiValidationAutoDeny(newValue);

    try {
      await api.updateSettings({ [field]: newValue });
    } catch {
      // Revert on failure
      if (field === "aiValidationEnabled") setAiValidationEnabled(current);
      else if (field === "aiValidationAutoApprove") setAiValidationAutoApprove(current);
      else setAiValidationAutoDeny(current);
    }
  }

  async function toggleDashboardEnabled() {
    const current = dashboardEnabled;
    setDashboardEnabled(!current);
    try {
      await api.updateSettings({ dashboardEnabled: !current });
    } catch {
      setDashboardEnabled(current);
    }
  }

  async function toggleMagicUiEnabled() {
    const current = magicUiEnabled;
    setMagicUiEnabled(!current);
    try {
      const s = await api.updateSettings({ magicUiEnabled: !current });
      // Keep the store's availability flag in sync so the TopBar toggle
      // appears/disappears without a reload.
      useStore.getState().setMagicUiAvailable(!!s.magicUiEnabled && !!s.claudeCliAvailable);
    } catch {
      setMagicUiEnabled(current);
    }
  }

  async function saveMagicUiModel(model: string, revert: () => void) {
    try {
      await api.updateSettings({ magicUiModel: model });
    } catch {
      revert();
    }
  }

  async function saveDashboardSetting(
    patch: { dashboardModel?: string; dashboardRunHour?: number; dashboardMaxSessionsPerRun?: number },
    revert: () => void,
  ) {
    try {
      await api.updateSettings(patch);
    } catch {
      revert();
    }
  }

  async function onCheckUpdates() {
    setCheckingUpdates(true);
    setUpdateStatus("");
    setUpdateError("");
    try {
      const info = await api.forceCheckForUpdate();
      setUpdateInfo(info);
      if (info.updateAvailable && info.latestVersion) {
        setUpdateStatus(`Update v${info.latestVersion} is available.`);
      } else {
        setUpdateStatus("You are up to date.");
      }
    } catch (err: unknown) {
      setUpdateError(err instanceof Error ? err.message : String(err));
    } finally {
      setCheckingUpdates(false);
    }
  }

  async function onTriggerUpdate() {
    setUpdatingApp(true);
    setUpdateStatus("");
    setUpdateError("");
    try {
      // Flag so the Docker image update dialog appears after restart
      localStorage.setItem("companion_docker_prompt_pending", "1");
      const res = await api.triggerUpdate();
      setUpdateStatus(res.message);
      setUpdateOverlayActive(true);
    } catch (err: unknown) {
      localStorage.removeItem("companion_docker_prompt_pending");
      setUpdateError(err instanceof Error ? err.message : String(err));
      setUpdatingApp(false);
    }
  }

  const setSectionRef = useCallback((id: string) => (el: HTMLElement | null) => {
    sectionRefs.current[id] = el;
  }, []);

  return (
    <div className={`${embedded ? "h-full" : "h-[100dvh]"} bg-cc-bg text-cc-fg font-sans-ui antialiased flex flex-col`}>
      {/* Header */}
      <div className="shrink-0 max-w-5xl w-full mx-auto px-4 sm:px-8 pt-6 sm:pt-10">
        <div className="flex items-start justify-between gap-3 mb-6">
          <div>
            <h1 className="text-xl font-semibold text-cc-fg">Settings</h1>
            <p className="mt-1 text-sm text-cc-muted">
              Configure API access, notifications, appearance, and workspace defaults.
            </p>
          </div>
          {!embedded && (
            <button
              onClick={() => {
                const sessionId = useStore.getState().currentSessionId;
                if (sessionId) {
                  navigateToSession(sessionId);
                } else {
                  navigateHome();
                }
              }}
              className="px-3 py-2.5 min-h-[44px] rounded-lg text-sm text-cc-muted hover:text-cc-fg hover:bg-cc-hover transition-colors cursor-pointer"
            >
              Back
            </button>
          )}
        </div>
      </div>

      {/* Mobile horizontal nav */}
      <div className="sm:hidden shrink-0 border-b border-cc-border">
        <nav
          className="flex gap-1 px-4 py-2 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
          aria-label="Settings categories"
        >
          {CATEGORIES.map((cat) => (
            <button
              key={cat.id}
              type="button"
              onClick={() => scrollToSection(cat.id)}
              className={`shrink-0 px-3 py-2 min-h-[44px] rounded-lg text-sm font-medium transition-colors cursor-pointer ${
                activeSection === cat.id
                  ? "text-cc-primary bg-cc-primary/8"
                  : "text-cc-muted hover:text-cc-fg hover:bg-cc-hover"
              }`}
            >
              {cat.label}
            </button>
          ))}
        </nav>
      </div>

      {/* Body: desktop sidebar + content */}
      <div className="flex-1 min-h-0 flex max-w-5xl w-full mx-auto">
        {/* Desktop sidebar nav */}
        <nav
          className="hidden sm:flex flex-col gap-0.5 w-44 shrink-0 pt-2 pr-6 pl-8 sticky top-0 self-start"
          aria-label="Settings categories"
        >
          {CATEGORIES.map((cat) => (
            <button
              key={cat.id}
              type="button"
              onClick={() => scrollToSection(cat.id)}
              className={`text-left px-3 py-2 min-h-[44px] rounded-lg text-sm font-medium transition-colors cursor-pointer ${
                activeSection === cat.id
                  ? "text-cc-primary bg-cc-primary/8"
                  : "text-cc-muted hover:text-cc-fg hover:bg-cc-hover"
              }`}
            >
              {cat.label}
            </button>
          ))}
        </nav>

        {/* Scrollable content */}
        <div ref={contentRef} className="flex-1 min-w-0 overflow-y-auto px-4 sm:px-8 sm:pl-0 pb-safe">
          <div className="space-y-10 py-4 sm:py-2">
            {/* General */}
            <section id="general" ref={setSectionRef("general")}>
              <h2 className="text-sm font-semibold text-cc-fg mb-4">General</h2>
              <div className="space-y-3">
                <button
                  type="button"
                  onClick={toggleDarkMode}
                  className="w-full flex items-center justify-between px-3 py-3 min-h-[44px] rounded-lg text-sm bg-cc-hover text-cc-fg hover:bg-cc-active transition-colors cursor-pointer"
                >
                  <span>Theme</span>
                  <span className="text-xs text-cc-muted">{darkMode ? "Dark" : "Light"}</span>
                </button>

                <DefaultModelSelect
                  backend="claude"
                  label="Default model (Claude Code)"
                  value={defaultClaudeModel}
                  onChange={async (next) => {
                    const prev = defaultClaudeModel;
                    setDefaultClaudeModel(next);
                    setPreferredDefaultModel("claude", next);
                    try {
                      await api.updateSettings({ defaultClaudeModel: next });
                    } catch {
                      setDefaultClaudeModel(prev);
                      setPreferredDefaultModel("claude", prev);
                    }
                  }}
                />
                <DefaultModelSelect
                  backend="codex"
                  label="Default model (Codex)"
                  value={defaultCodexModel}
                  onChange={async (next) => {
                    const prev = defaultCodexModel;
                    setDefaultCodexModel(next);
                    setPreferredDefaultModel("codex", next);
                    try {
                      await api.updateSettings({ defaultCodexModel: next });
                    } catch {
                      setDefaultCodexModel(prev);
                      setPreferredDefaultModel("codex", prev);
                    }
                  }}
                />
                <p className="text-xs text-cc-muted px-1">
                  Preselected for new sessions, scheduled tasks and agents. You can still switch per session.
                  Automatic uses the model the installed CLI recommends.
                </p>

                <button
                  type="button"
                  onClick={toggleDensity}
                  className="w-full flex items-center justify-between px-3 py-3 min-h-[44px] rounded-lg text-sm bg-cc-hover text-cc-fg hover:bg-cc-active transition-colors cursor-pointer"
                >
                  <span>Message density</span>
                  <span className="text-xs text-cc-muted">
                    {density === "compact" ? "Compact" : "Standard"}
                  </span>
                </button>
                <p className="text-xs text-cc-muted px-1">
                  Standard shows commands, diffs and tool output inline. Compact collapses each of
                  them to a single line you can expand on demand, and hides empty thinking steps.
                  This setting is stored in this browser only.
                </p>

                <button
                  type="button"
                  onClick={() => setDiffBase(diffBase === "last-commit" ? "default-branch" : "last-commit")}
                  className="w-full flex items-center justify-between px-3 py-3 min-h-[44px] rounded-lg text-sm bg-cc-hover text-cc-fg hover:bg-cc-active transition-colors cursor-pointer"
                >
                  <span>Diff compare against</span>
                  <span className="text-xs text-cc-muted">
                    {diffBase === "last-commit" ? "Last commit (HEAD)" : "Default branch"}
                  </span>
                </button>
                <p className="text-xs text-cc-muted px-1">
                  Last commit shows only uncommitted changes. Default branch shows all changes since diverging from main.
                </p>

                <div className="flex items-center justify-between px-3 py-2 min-h-[44px] rounded-lg text-sm bg-cc-hover text-cc-fg">
                  <label htmlFor="behind-remote-mode">Branch behind remote</label>
                  <select
                    id="behind-remote-mode"
                    value={behindRemoteMode}
                    onChange={async (e) => {
                      const v = e.target.value;
                      const next = v === "pull" || v === "skip" ? v : "ask";
                      const prev = behindRemoteMode;
                      setBehindRemoteMode(next);
                      try {
                        await api.updateSettings({ behindRemoteMode: next });
                      } catch {
                        setBehindRemoteMode(prev);
                      }
                    }}
                    className="ml-3 px-2 py-1.5 text-xs bg-cc-bg rounded-lg border border-cc-border text-cc-fg focus:outline-none focus:ring-1 focus:ring-cc-primary"
                  >
                    <option value="ask">Ask before starting (default)</option>
                    <option value="pull">Pull, continue on failure</option>
                    <option value="skip">Don&apos;t pull</option>
                  </select>
                </div>
                <p className="text-xs text-cc-muted px-1">
                  What to do when a new session starts on a branch that is behind its remote.
                  &quot;Pull, continue on failure&quot; never blocks: if the pull fails, the session starts on the
                  local state and shows a warning. Pulls are fast-forward only and carry uncommitted changes along
                  when they merge cleanly; files whose local edits would conflict block the pull and are left
                  untouched. Worktree sessions skip this and start from the up-to-date remote branch.
                </p>

                <div className="pt-3 border-t border-cc-border">
                  <div className="flex items-center justify-between">
                    <div>
                      <span className="block text-sm font-medium">Claude Code bridge mode</span>
                      <p className="mt-0.5 text-xs text-cc-muted">
                        How the Companion hands the bridge URL to the spawned Claude Code CLI. Loopback is the default fix for Claude Code v1.2.1+ which rejects the literal "localhost". JSON handoff is the more robust just-every/code-style approach: writes a temp descriptor with a one-shot token and passes its path via CLAUDE_BRIDGE_CONFIG.
                      </p>
                    </div>
                    <select
                      aria-label="CLI bridge mode"
                      value={cliBridgeMode}
                      onChange={async (e) => {
                        const next = e.target.value === "jsonHandoff" ? "jsonHandoff" : "loopback";
                        const prev = cliBridgeMode;
                        setCliBridgeMode(next);
                        try {
                          await api.updateSettings({ cliBridgeMode: next });
                        } catch {
                          setCliBridgeMode(prev);
                        }
                      }}
                      className="ml-3 px-2 py-1.5 text-xs bg-cc-bg rounded-lg border border-cc-border text-cc-fg focus:outline-none focus:ring-1 focus:ring-cc-primary"
                    >
                      <option value="loopback">Loopback (default)</option>
                      <option value="jsonHandoff">JSON handoff (experimental)</option>
                    </select>
                  </div>
                </div>

                <div className="pt-3 border-t border-cc-border">
                  <button
                    type="button"
                    role="switch"
                    aria-checked={proactiveKeepaliveEnabled}
                    aria-label="Proactive keepalive relaunch"
                    onClick={async () => {
                      const next = !proactiveKeepaliveEnabled;
                      const prev = proactiveKeepaliveEnabled;
                      setProactiveKeepaliveEnabled(next);
                      try {
                        await api.updateSettings({ proactiveKeepaliveEnabled: next });
                      } catch {
                        setProactiveKeepaliveEnabled(prev);
                      }
                    }}
                    className="w-full flex items-center justify-between px-3 py-3 min-h-[44px] rounded-lg text-sm bg-cc-hover text-cc-fg hover:bg-cc-active transition-colors cursor-pointer"
                  >
                    <span>Proactive keepalive relaunch</span>
                    <span className="text-xs text-cc-muted">{proactiveKeepaliveEnabled ? "On" : "Off"}</span>
                  </button>
                  <p className="mt-1 text-xs text-cc-muted px-1">
                    When on (default), a CLI process that exits unexpectedly with no browser attached is
                    automatically relaunched to keep long-running sessions (agents, cron) alive. Turn off to
                    experiment with letting dead sessions stay dead.
                  </p>
                </div>

                <div className="pt-3 border-t border-cc-border">
                  <button
                    type="button"
                    role="switch"
                    aria-checked={wedgeKillEnabled}
                    aria-label="Kill wedged CLI processes"
                    onClick={async () => {
                      const next = !wedgeKillEnabled;
                      const prev = wedgeKillEnabled;
                      setWedgeKillEnabled(next);
                      try {
                        await api.updateSettings({ wedgeKillEnabled: next });
                      } catch {
                        setWedgeKillEnabled(prev);
                      }
                    }}
                    className="w-full flex items-center justify-between px-3 py-3 min-h-[44px] rounded-lg text-sm bg-cc-hover text-cc-fg hover:bg-cc-active transition-colors cursor-pointer"
                  >
                    <span>Kill wedged CLI processes</span>
                    <span className="text-xs text-cc-muted">{wedgeKillEnabled ? "On" : "Off"}</span>
                  </button>
                  <p className="mt-1 text-xs text-cc-muted px-1">
                    When on (default), a CLI whose output stream closes but which does not exit is treated as
                    wedged and killed so the session can recover. This was built for older CLI behaviour, and
                    every process sampled since has turned out to be healthy — usually one supervising a
                    background command. Turn off to test whether the wedge still happens at all: sessions
                    still relaunch, but processes are left to exit on their own instead of being terminated.
                  </p>
                </div>

                <div className="pt-3 border-t border-cc-border">
                  <button
                    type="button"
                    role="switch"
                    aria-checked={silenceProbeEnabled}
                    aria-label="Probe silent CLI processes"
                    onClick={async () => {
                      const next = !silenceProbeEnabled;
                      const prev = silenceProbeEnabled;
                      setSilenceProbeEnabled(next);
                      try {
                        await api.updateSettings({ silenceProbeEnabled: next });
                      } catch {
                        setSilenceProbeEnabled(prev);
                      }
                    }}
                    className="w-full flex items-center justify-between px-3 py-3 min-h-[44px] rounded-lg text-sm bg-cc-hover text-cc-fg hover:bg-cc-active transition-colors cursor-pointer"
                  >
                    <span>Probe silent CLI processes</span>
                    <span className="text-xs text-cc-muted">{silenceProbeEnabled ? "On" : "Off"}</span>
                  </button>
                  <p className="mt-1 text-xs text-cc-muted px-1">
                    When on (default), a CLI that stops responding while its output stream stays open is sent a
                    liveness probe after ~2 minutes of silence. If it does not answer within a further minute the
                    session is relaunched and the in-flight turn replayed. Without this such a session hangs
                    indefinitely showing &ldquo;Still working&hellip;&rdquo; with no error, because nothing ever closes
                    the stream for companion to notice.
                  </p>
                </div>

                <div className="pt-3 border-t border-cc-border">
                  <button
                    type="button"
                    role="switch"
                    aria-checked={claudeTransport === "sdk"}
                    aria-label="Use Agent SDK transport"
                    onClick={async () => {
                      const next = claudeTransport === "sdk" ? "stdio" : "sdk";
                      const prev = claudeTransport;
                      setClaudeTransport(next);
                      try {
                        await api.updateSettings({ claudeTransport: next });
                      } catch {
                        setClaudeTransport(prev);
                      }
                    }}
                    className="w-full flex items-center justify-between px-3 py-3 min-h-[44px] rounded-lg text-sm bg-cc-hover text-cc-fg hover:bg-cc-active transition-colors cursor-pointer"
                  >
                    <span>Use Agent SDK transport</span>
                    <span className="text-xs text-cc-muted">{claudeTransport === "sdk" ? "SDK" : "stdio"}</span>
                  </button>
                  <p className="mt-1 text-xs text-cc-muted px-1">
                    Claude Code only — Codex sessions are unaffected. When on (default), Claude sessions run
                    through Anthropic&rsquo;s official Agent SDK: same <code>claude</code> binary, same
                    subscription login and usage windows, with the protocol layer maintained upstream. Turn it
                    off to fall back to companion&rsquo;s own stdio bridge. Applies at launch time, so flip it
                    and hit Reconnect on a session to migrate it (history is preserved via resume).
                    Containerized sessions always use the stdio bridge.
                  </p>
                </div>
              </div>
            </section>

            {/* Webhooks */}
            <section id="webhooks" ref={setSectionRef("webhooks")}>
              <h2 className="text-sm font-semibold text-cc-fg mb-4">Webhooks</h2>
              <div className="space-y-4">
                <p className="text-xs text-cc-muted">
                  The public URL is used for webhook URLs that external services (Linear, GitHub) send events to.
                  Set this to the externally-reachable address of your Companion instance.
                </p>
                <p className="text-xs text-cc-muted">
                  Tip:{" "}
                  <a
                    href="#/integrations/tailscale"
                    className="text-cc-primary hover:underline"
                  >
                    Use the Tailscale integration
                  </a>{" "}
                  to get an HTTPS URL automatically.
                </p>
                <div>
                  <label className="block text-xs font-medium text-cc-fg mb-1.5" htmlFor="public-url">
                    Public URL
                  </label>
                  <input
                    id="public-url"
                    type="url"
                    aria-label="Public URL"
                    value={publicUrl}
                    onChange={(e) => setPublicUrl(e.target.value)}
                    placeholder="https://your-domain.example.com"
                    className="w-full px-3 py-2.5 min-h-[44px] text-sm bg-cc-bg rounded-lg border border-cc-border text-cc-fg placeholder:text-cc-muted focus:outline-none focus:ring-1 focus:ring-cc-primary font-mono-code"
                  />
                  <p className="mt-1.5 text-[10px] text-cc-muted">
                    {publicUrl
                      ? `Using: ${publicUrl}`
                      : `Fallback: ${typeof window !== "undefined" ? window.location.origin : "http://localhost:3456"}`}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={async () => {
                    setSaving(true);
                    setError("");
                    try {
                      const res = await api.updateSettings({ publicUrl: publicUrl.trim() });
                      setPublicUrl(res.publicUrl);
                      useStore.getState().setPublicUrl(res.publicUrl);
                      setSaved(true);
                      setTimeout(() => setSaved(false), 1800);
                    } catch (err: unknown) {
                      setError(err instanceof Error ? err.message : String(err));
                    } finally {
                      setSaving(false);
                    }
                  }}
                  disabled={saving}
                  className="px-4 py-2 min-h-[44px] rounded-lg text-sm font-medium bg-cc-primary text-white hover:opacity-90 transition-opacity disabled:opacity-50 cursor-pointer"
                >
                  {saving ? "Saving..." : saved ? "Saved!" : "Save Public URL"}
                </button>
              </div>
            </section>

            {/* Authentication */}
            <section id="authentication" ref={setSectionRef("authentication")}>
              <h2 className="text-sm font-semibold text-cc-fg mb-4">Authentication</h2>
              <div className="space-y-4">
                <p className="text-xs text-cc-muted">
                  Use the auth token or QR code to connect additional devices (e.g. mobile over Tailscale).
                </p>

                {/* Token display */}
                <div>
                  <label className="block text-sm font-medium mb-1.5">Auth Token</label>
                  <div className="flex items-center gap-2">
                    <div className="flex-1 px-3 py-2.5 min-h-[44px] text-sm bg-cc-bg rounded-lg text-cc-fg font-mono-code select-all break-all flex items-center">
                      {authToken
                        ? tokenRevealed
                          ? authToken
                          : "\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022"
                        : <span className="text-cc-muted">Loading...</span>}
                    </div>
                    <button
                      type="button"
                      onClick={() => setTokenRevealed((v) => !v)}
                      className="px-3 py-2.5 min-h-[44px] rounded-lg text-sm bg-cc-hover hover:bg-cc-active text-cc-fg transition-colors cursor-pointer"
                      title={tokenRevealed ? "Hide token" : "Show token"}
                    >
                      {tokenRevealed ? "Hide" : "Show"}
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        if (authToken) {
                          navigator.clipboard.writeText(authToken).then(() => {
                            setTokenCopied(true);
                            setTimeout(() => setTokenCopied(false), 1500);
                          });
                        }
                      }}
                      disabled={!authToken}
                      className="px-3 py-2.5 min-h-[44px] rounded-lg text-sm bg-cc-hover hover:bg-cc-active text-cc-fg transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
                      title="Copy token to clipboard"
                    >
                      {tokenCopied ? "Copied" : "Copy"}
                    </button>
                  </div>
                </div>

                {/* QR code with address tabs */}
                <div>
                  <label className="block text-sm font-medium mb-1.5">Mobile Login QR</label>
                  {qrCodes && qrCodes.length > 0 ? (
                    <div className="space-y-3">
                      {/* Address tabs — pick which network to use */}
                      {qrCodes.length > 1 && (
                        <div className="flex gap-1">
                          {qrCodes.map((qr, i) => (
                            <button
                              key={qr.label}
                              type="button"
                              onClick={() => setSelectedQrIndex(i)}
                              className={`px-3 py-1.5 rounded-md text-xs font-medium transition-colors cursor-pointer ${
                                i === selectedQrIndex
                                  ? "bg-cc-primary text-white"
                                  : "bg-cc-hover text-cc-muted hover:text-cc-fg"
                              }`}
                            >
                              {qr.label}
                            </button>
                          ))}
                        </div>
                      )}
                      <div className="inline-block rounded-lg bg-white p-2">
                        <img
                          src={qrCodes[selectedQrIndex].qrDataUrl}
                          alt={`QR code for ${qrCodes[selectedQrIndex].label} login`}
                          className="w-48 h-48"
                        />
                      </div>
                      <div className="px-3 py-2 rounded-lg bg-cc-bg text-sm font-mono-code text-cc-fg break-all select-all">
                        {qrCodes[selectedQrIndex].url}
                      </div>
                      <p className="text-xs text-cc-muted">
                        Scan with your phone&apos;s camera app — it will open the URL and auto-authenticate.
                      </p>
                    </div>
                  ) : qrCodes && qrCodes.length === 0 ? (
                    <p className="text-xs text-cc-muted">
                      No remote addresses detected (LAN or Tailscale). Connect to a network to generate a QR code.
                    </p>
                  ) : (
                    <button
                      type="button"
                      onClick={async () => {
                        setQrLoading(true);
                        try {
                          const data = await api.getAuthQr();
                          setQrCodes(data.qrCodes);
                        } catch {
                          // QR generation failed silently — user can retry
                        } finally {
                          setQrLoading(false);
                        }
                      }}
                      disabled={qrLoading}
                      className={`px-3 py-2 min-h-[44px] rounded-lg text-sm font-medium transition-colors ${
                        qrLoading
                          ? "bg-cc-hover text-cc-muted cursor-not-allowed"
                          : "bg-cc-hover hover:bg-cc-active text-cc-fg cursor-pointer"
                      }`}
                    >
                      {qrLoading ? "Generating..." : "Show QR Code"}
                    </button>
                  )}
                </div>

                {/* Regenerate token */}
                <div className="pt-2">
                  <button
                    type="button"
                    onClick={async () => {
                      if (!confirm("Regenerate auth token? All existing sessions on other devices will be signed out.")) return;
                      setRegenerating(true);
                      try {
                        const res = await api.regenerateAuthToken();
                        setAuthToken(res.token);
                        setTokenRevealed(true);
                        setQrCodes(null); // invalidate old QR
                      } catch {
                        // Regeneration failed
                      } finally {
                        setRegenerating(false);
                      }
                    }}
                    disabled={regenerating}
                    className={`px-3 py-2 min-h-[44px] rounded-lg text-sm font-medium transition-colors ${
                      regenerating
                        ? "bg-cc-hover text-cc-muted cursor-not-allowed"
                        : "bg-cc-error/10 hover:bg-cc-error/20 text-cc-error cursor-pointer"
                    }`}
                  >
                    {regenerating ? "Regenerating..." : "Regenerate Token"}
                  </button>
                  <p className="mt-1.5 text-xs text-cc-muted">
                    Creates a new token. All other signed-in devices will need to re-authenticate.
                  </p>
                </div>
              </div>
            </section>

            {/* Notifications */}
            <section id="notifications" ref={setSectionRef("notifications")}>
              <h2 className="text-sm font-semibold text-cc-fg mb-4">Notifications</h2>
              <div className="space-y-3">
                <button
                  type="button"
                  onClick={toggleNotificationSound}
                  className="w-full flex items-center justify-between px-3 py-3 min-h-[44px] rounded-lg text-sm bg-cc-hover text-cc-fg hover:bg-cc-active transition-colors cursor-pointer"
                >
                  <span>Sound</span>
                  <span className="text-xs text-cc-muted">{notificationSound ? "On" : "Off"}</span>
                </button>
                {notificationApiAvailable && (
                  <button
                    type="button"
                    onClick={async () => {
                      if (!notificationDesktop) {
                        if (Notification.permission !== "granted") {
                          const result = await Notification.requestPermission();
                          if (result !== "granted") return;
                        }
                        setNotificationDesktop(true);
                      } else {
                        setNotificationDesktop(false);
                      }
                    }}
                    className="w-full flex items-center justify-between px-3 py-3 min-h-[44px] rounded-lg text-sm bg-cc-hover text-cc-fg hover:bg-cc-active transition-colors cursor-pointer"
                  >
                    <span>Desktop Alerts</span>
                    <span className="text-xs text-cc-muted">{notificationDesktop ? "On" : "Off"}</span>
                  </button>
                )}
              </div>
            </section>

            {/* Providers */}
            <section id="providers" ref={setSectionRef("providers")}>
              <h2 className="text-sm font-semibold text-cc-fg mb-4">Providers</h2>
              <div className="space-y-6">
                <p className="text-xs text-cc-muted">
                  Configure authentication tokens for Claude Code and Codex. These are injected into sessions automatically.
                </p>

                <ClaudeAuthPanel />

                {/* Claude Code OAuth Token */}
                <div className="space-y-2">
                  <label className="block text-sm font-medium" htmlFor="claude-code-token">
                    Claude Code OAuth Token
                  </label>
                  <p className="text-xs text-cc-muted">
                    Optional fallback for headless setups. Generate one with <code className="font-mono-code bg-cc-code-bg px-1 py-0.5 rounded text-cc-code-fg">claude setup-token</code> and paste it here.
                  </p>
                  <input
                    id="claude-code-token"
                    type="password"
                    value={claudeCodeTokenConfigured && !claudeTokenFocused && !claudeCodeToken ? "••••••••••••••••" : claudeCodeToken}
                    onChange={(e) => setClaudeCodeToken(e.target.value)}
                    onFocus={() => setClaudeTokenFocused(true)}
                    onBlur={() => setClaudeTokenFocused(false)}
                    placeholder={claudeCodeTokenConfigured ? "Enter a new token to replace" : "Paste token from claude setup-token"}
                    className="w-full px-3 py-2.5 min-h-[44px] text-sm bg-cc-bg rounded-lg text-cc-fg placeholder:text-cc-muted focus:outline-none focus:ring-1 focus:ring-cc-primary/40 transition-shadow"
                  />
                  <p className="text-xs text-cc-muted">
                    {claudeCodeTokenConfigured ? "Claude Code token configured" : "Claude Code token not configured"}
                  </p>
                </div>

                <CodexAuthPanel />

                {/* OpenAI API Key (Codex) */}
                <div className="space-y-2">
                  <label className="block text-sm font-medium" htmlFor="openai-api-key">
                    OpenAI API Key (Codex)
                  </label>
                  <p className="text-xs text-cc-muted">
                    Optional fallback for Codex sessions when you aren&apos;t signing in with a ChatGPT subscription above.
                  </p>
                  <input
                    id="openai-api-key"
                    type="password"
                    value={openaiApiKeyConfigured && !openaiKeyFocused && !openaiApiKey ? "••••••••••••••••" : openaiApiKey}
                    onChange={(e) => setOpenaiApiKey(e.target.value)}
                    onFocus={() => setOpenaiKeyFocused(true)}
                    onBlur={() => setOpenaiKeyFocused(false)}
                    placeholder={openaiApiKeyConfigured ? "Enter a new key to replace" : "sk-..."}
                    className="w-full px-3 py-2.5 min-h-[44px] text-sm bg-cc-bg rounded-lg text-cc-fg placeholder:text-cc-muted focus:outline-none focus:ring-1 focus:ring-cc-primary/40 transition-shadow"
                  />
                  <p className="text-xs text-cc-muted">
                    {openaiApiKeyConfigured ? "OpenAI key configured" : "OpenAI key not configured"}
                  </p>
                </div>

                {providerError && (
                  <div className="px-3 py-2 rounded-lg bg-cc-error/10 border border-cc-error/20 text-xs text-cc-error">
                    {providerError}
                  </div>
                )}

                {providerSaved && (
                  <div className="px-3 py-2 rounded-lg bg-cc-success/10 border border-cc-success/20 text-xs text-cc-success">
                    Provider settings saved.
                  </div>
                )}

                <button
                  type="button"
                  disabled={providerSaving || (!claudeCodeToken.trim() && !openaiApiKey.trim())}
                  onClick={async () => {
                    setProviderSaving(true);
                    setProviderError("");
                    setProviderSaved(false);
                    try {
                      const payload: { claudeCodeOAuthToken?: string; openaiApiKey?: string } = {};
                      if (claudeCodeToken.trim()) payload.claudeCodeOAuthToken = claudeCodeToken.trim();
                      if (openaiApiKey.trim()) payload.openaiApiKey = openaiApiKey.trim();
                      const res = await api.updateSettings(payload);
                      setClaudeCodeTokenConfigured(res.claudeCodeOAuthTokenConfigured);
                      setOpenaiApiKeyConfigured(res.openaiApiKeyConfigured);
                      setClaudeCodeToken("");
                      setOpenaiApiKey("");
                      setProviderSaved(true);
                      setTimeout(() => setProviderSaved(false), 1800);
                    } catch (err: unknown) {
                      setProviderError(err instanceof Error ? err.message : String(err));
                    } finally {
                      setProviderSaving(false);
                    }
                  }}
                  className={`px-4 py-2 min-h-[44px] rounded-lg text-sm font-medium transition-colors ${
                    providerSaving || (!claudeCodeToken.trim() && !openaiApiKey.trim())
                      ? "bg-cc-hover text-cc-muted cursor-not-allowed"
                      : "bg-cc-primary hover:bg-cc-primary-hover text-white cursor-pointer"
                  }`}
                >
                  {providerSaving ? "Saving..." : "Save Provider Settings"}
                </button>
              </div>
            </section>

            {/* Anthropic */}
            <section id="anthropic" ref={setSectionRef("anthropic")}>
              <h2 className="text-sm font-semibold text-cc-fg mb-4">Anthropic</h2>
              <form onSubmit={onSave} className="space-y-4">
                <div>
                  <label className="block text-sm font-medium mb-1.5" htmlFor="anthropic-key">
                    Anthropic API Key
                  </label>
                  <input
                    id="anthropic-key"
                    type="password"
                    value={configured && !apiKeyFocused && !anthropicApiKey ? "••••••••••••••••" : anthropicApiKey}
                    onChange={(e) => { setAnthropicApiKey(e.target.value); setVerifyResult(null); }}
                    onFocus={() => setApiKeyFocused(true)}
                    onBlur={() => setApiKeyFocused(false)}
                    placeholder={configured ? "Enter a new key to replace" : "sk-ant-api03-..."}
                    className="w-full px-3 py-2.5 min-h-[44px] text-sm bg-cc-bg rounded-lg text-cc-fg placeholder:text-cc-muted focus:outline-none focus:ring-1 focus:ring-cc-primary/40 transition-shadow"
                  />
                  <p className="mt-1.5 text-xs text-cc-muted">
                    Auto-renaming is disabled until this key is configured.
                  </p>
                </div>

                <div>
                  <label className="block text-sm font-medium mb-1.5" htmlFor="anthropic-model">
                    Anthropic Model
                  </label>
                  <input
                    id="anthropic-model"
                    type="text"
                    value={anthropicModel}
                    onChange={(e) => setAnthropicModel(e.target.value)}
                    placeholder="claude-sonnet-4-6"
                    className="w-full px-3 py-2.5 min-h-[44px] text-sm bg-cc-bg rounded-lg text-cc-fg placeholder:text-cc-muted focus:outline-none focus:ring-1 focus:ring-cc-primary/40 transition-shadow"
                  />
                </div>

                {error && (
                  <div className="px-3 py-2 rounded-lg bg-cc-error/10 border border-cc-error/20 text-xs text-cc-error">
                    {error}
                  </div>
                )}

                {saved && (
                  <div className="px-3 py-2 rounded-lg bg-cc-success/10 border border-cc-success/20 text-xs text-cc-success">
                    Settings saved.
                  </div>
                )}

                <div className="flex items-center justify-between">
                  <span className="text-xs text-cc-muted">
                    {loading ? "Loading..." : configured ? "Anthropic key configured" : "Anthropic key not configured"}
                  </span>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      disabled={verifying || !anthropicApiKey.trim()}
                      onClick={async () => {
                        setVerifying(true);
                        setVerifyResult(null);
                        try {
                          const result = await api.verifyAnthropicKey(anthropicApiKey.trim());
                          setVerifyResult(result);
                          setTimeout(() => setVerifyResult(null), 5000);
                        } catch (err: unknown) {
                          setVerifyResult({ valid: false, error: err instanceof Error ? err.message : String(err) });
                          setTimeout(() => setVerifyResult(null), 5000);
                        } finally {
                          setVerifying(false);
                        }
                      }}
                      className={`px-3 py-2 min-h-[44px] rounded-lg text-sm font-medium transition-colors ${
                        verifying || !anthropicApiKey.trim()
                          ? "bg-cc-hover text-cc-muted cursor-not-allowed"
                          : "bg-cc-hover hover:bg-cc-active text-cc-fg cursor-pointer"
                      }`}
                    >
                      {verifying ? "Verifying..." : "Verify"}
                    </button>
                    <button
                      type="submit"
                      disabled={saving || loading}
                      className={`px-3 py-2 min-h-[44px] rounded-lg text-sm font-medium transition-colors ${
                        saving || loading
                          ? "bg-cc-hover text-cc-muted cursor-not-allowed"
                          : "bg-cc-primary hover:bg-cc-primary-hover text-white cursor-pointer"
                      }`}
                    >
                      {saving ? "Saving..." : "Save"}
                    </button>
                  </div>
                </div>

                {verifyResult && (
                  <div className={`px-3 py-2 rounded-lg text-xs ${
                    verifyResult.valid
                      ? "bg-cc-success/10 border border-cc-success/20 text-cc-success"
                      : "bg-cc-error/10 border border-cc-error/20 text-cc-error"
                  }`}>
                    {verifyResult.valid ? "API key is valid." : `Invalid API key${verifyResult.error ? `: ${verifyResult.error}` : "."}`}
                  </div>
                )}
              </form>
            </section>

            {/* AI Validation */}
            <section id="ai-validation" ref={setSectionRef("ai-validation")}>
              <h2 className="text-sm font-semibold text-cc-fg mb-4">AI Validation</h2>
              <div className="space-y-3">
                <p className="text-xs text-cc-muted leading-relaxed">
                  When enabled, an AI model evaluates tool calls before they execute.
                  Safe operations are auto-approved, dangerous ones are blocked,
                  and uncertain cases are shown to you with a recommendation.
                  Requires an Anthropic API key. These settings serve as defaults
                  for new sessions. Each session can override AI validation
                  independently via the shield icon in the session header.
                </p>

                <button
                  type="button"
                  onClick={() => toggleAiValidation("aiValidationEnabled")}
                  disabled={!configured}
                  className={`w-full flex items-center justify-between px-3 py-3 min-h-[44px] rounded-lg transition-colors ${
                    !configured
                      ? "bg-cc-hover text-cc-muted cursor-not-allowed opacity-60"
                      : "bg-cc-hover hover:bg-cc-active text-cc-fg cursor-pointer"
                  }`}
                >
                  <span className="text-sm">AI Validation Mode</span>
                  <span className={`text-xs font-medium ${aiValidationEnabled && configured ? "text-cc-success" : "text-cc-muted"}`}>
                    {aiValidationEnabled && configured ? "On" : "Off"}
                  </span>
                </button>
                {!configured && (
                  <p className="text-[11px] text-cc-warning">Configure an Anthropic API key above to enable AI validation.</p>
                )}

                {aiValidationEnabled && configured && (
                  <>
                    <button
                      type="button"
                      onClick={() => toggleAiValidation("aiValidationAutoApprove")}
                      className="w-full flex items-center justify-between px-3 py-3 min-h-[44px] rounded-lg bg-cc-hover hover:bg-cc-active text-cc-fg transition-colors cursor-pointer"
                    >
                      <div>
                        <span className="text-sm">Auto-approve safe tools</span>
                        <p className="text-[11px] text-cc-muted mt-0.5">Automatically allow read-only tools and benign commands</p>
                      </div>
                      <span className={`text-xs font-medium ${aiValidationAutoApprove ? "text-cc-success" : "text-cc-muted"}`}>
                        {aiValidationAutoApprove ? "On" : "Off"}
                      </span>
                    </button>

                    <button
                      type="button"
                      onClick={() => toggleAiValidation("aiValidationAutoDeny")}
                      className="w-full flex items-center justify-between px-3 py-3 min-h-[44px] rounded-lg bg-cc-hover hover:bg-cc-active text-cc-fg transition-colors cursor-pointer"
                    >
                      <div>
                        <span className="text-sm">Auto-deny dangerous tools</span>
                        <p className="text-[11px] text-cc-muted mt-0.5">Automatically block destructive commands like rm -rf</p>
                      </div>
                      <span className={`text-xs font-medium ${aiValidationAutoDeny ? "text-cc-success" : "text-cc-muted"}`}>
                        {aiValidationAutoDeny ? "On" : "Off"}
                      </span>
                    </button>
                  </>
                )}
              </div>
            </section>

            {/* Dashboard */}
            <section id="dashboard" ref={setSectionRef("dashboard")}>
              <h2 className="text-sm font-semibold text-cc-fg mb-4">Project Dashboard</h2>
              <div className="space-y-3">
                <p className="text-xs text-cc-muted leading-relaxed">
                  A nightly job summarizes every session with recent activity so the{" "}
                  <a href="#/dashboard" className="underline hover:no-underline">dashboard</a>{" "}
                  can show where each project stands. It runs through the Claude Code CLI
                  with the same login your normal sessions use — no separate API key needed.
                  This is opt-in because it spends tokens every night. You can always
                  refresh manually with "Update now" on the dashboard, even when the
                  nightly run is off.
                </p>

                <button
                  type="button"
                  onClick={toggleDashboardEnabled}
                  className="w-full flex items-center justify-between px-3 py-3 min-h-[44px] rounded-lg bg-cc-hover hover:bg-cc-active text-cc-fg transition-colors cursor-pointer"
                >
                  <span className="text-sm">Nightly dashboard updates</span>
                  <span className={`text-xs font-medium ${dashboardEnabled ? "text-cc-success" : "text-cc-muted"}`}>
                    {dashboardEnabled ? "On" : "Off"}
                  </span>
                </button>

                <div>
                  <label className="block text-sm font-medium mb-1.5" htmlFor="dashboard-model">
                    Summarization model
                  </label>
                  <select
                    id="dashboard-model"
                    value={dashboardModel}
                    onChange={(e) => {
                      const prev = dashboardModel;
                      setDashboardModel(e.target.value);
                      saveDashboardSetting({ dashboardModel: e.target.value }, () => setDashboardModel(prev));
                    }}
                    className="w-full px-3 py-2.5 min-h-[44px] text-sm bg-cc-bg rounded-lg text-cc-fg focus:outline-none focus:ring-1 focus:ring-cc-primary/40 transition-shadow"
                  >
                    <option value="claude-haiku-4-5">Claude Haiku 4.5 — cheapest, recommended</option>
                    <option value="claude-haiku-5-5">Claude Haiku 5.5</option>
                    <option value="claude-sonnet-4-6">Claude Sonnet 4.6</option>
                    <option value="claude-sonnet-5">Claude Sonnet 5</option>
                  </select>
                  <p className="mt-1.5 text-xs text-cc-muted">
                    Summarize-and-classify doesn't need an expensive model — Haiku keeps the nightly cost low.
                  </p>
                </div>

                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="block text-sm font-medium mb-1.5" htmlFor="dashboard-run-hour">
                      Run at
                    </label>
                    <select
                      id="dashboard-run-hour"
                      value={dashboardRunHour}
                      onChange={(e) => {
                        const prev = dashboardRunHour;
                        const next = Number(e.target.value);
                        setDashboardRunHour(next);
                        saveDashboardSetting({ dashboardRunHour: next }, () => setDashboardRunHour(prev));
                      }}
                      className="w-full px-3 py-2.5 min-h-[44px] text-sm bg-cc-bg rounded-lg text-cc-fg focus:outline-none focus:ring-1 focus:ring-cc-primary/40 transition-shadow"
                    >
                      {Array.from({ length: 24 }, (_, hour) => (
                        <option key={hour} value={hour}>
                          {String(hour).padStart(2, "0")}:00
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className="block text-sm font-medium mb-1.5" htmlFor="dashboard-max-sessions">
                      Max sessions per run
                    </label>
                    <select
                      id="dashboard-max-sessions"
                      value={dashboardMaxSessionsPerRun}
                      onChange={(e) => {
                        const prev = dashboardMaxSessionsPerRun;
                        const next = Number(e.target.value);
                        setDashboardMaxSessionsPerRun(next);
                        saveDashboardSetting({ dashboardMaxSessionsPerRun: next }, () => setDashboardMaxSessionsPerRun(prev));
                      }}
                      className="w-full px-3 py-2.5 min-h-[44px] text-sm bg-cc-bg rounded-lg text-cc-fg focus:outline-none focus:ring-1 focus:ring-cc-primary/40 transition-shadow"
                    >
                      {[10, 20, 30, 50, 100, 200].map((n) => (
                        <option key={n} value={n}>{n}</option>
                      ))}
                    </select>
                  </div>
                </div>
              </div>
            </section>

            {/* Magic UI */}
            <section id="magic-ui" ref={setSectionRef("magic-ui")}>
              <h2 className="text-sm font-semibold text-cc-fg mb-4">Magic UI</h2>
              <div className="space-y-3">
                <p className="text-xs text-cc-muted leading-relaxed">
                  An experimental session view: a cheap watcher model follows the
                  session and paints a live, full-width dashboard — condensed
                  progress, charts, open points, and decisions — instead of the
                  classic chat column. Turning this on only makes the view{" "}
                  <em>available</em>; each user still enables it per session from
                  the top bar, and the watcher only runs for sessions that opted
                  in. Uses the Claude Code CLI login — no separate API key.
                </p>

                {!claudeCliAvailable && (
                  <p className="text-xs text-cc-warning">
                    Requires the Claude Code CLI login — no Claude CLI was found
                    on this server, so Magic UI stays unavailable.
                  </p>
                )}

                <button
                  type="button"
                  onClick={toggleMagicUiEnabled}
                  disabled={!claudeCliAvailable}
                  className={`w-full flex items-center justify-between px-3 py-3 min-h-[44px] rounded-lg bg-cc-hover text-cc-fg transition-colors ${
                    claudeCliAvailable ? "hover:bg-cc-active cursor-pointer" : "opacity-50 cursor-not-allowed"
                  }`}
                >
                  <span className="text-sm">Magic UI available to users</span>
                  <span className={`text-xs font-medium ${magicUiEnabled && claudeCliAvailable ? "text-cc-success" : "text-cc-muted"}`}>
                    {magicUiEnabled && claudeCliAvailable ? "On" : "Off"}
                  </span>
                </button>

                <div>
                  <label className="block text-sm font-medium mb-1.5" htmlFor="magic-ui-model">
                    Watcher model
                  </label>
                  <select
                    id="magic-ui-model"
                    value={magicUiModel}
                    disabled={!claudeCliAvailable}
                    onChange={(e) => {
                      const prev = magicUiModel;
                      setMagicUiModel(e.target.value);
                      saveMagicUiModel(e.target.value, () => setMagicUiModel(prev));
                    }}
                    className="w-full px-3 py-2.5 min-h-[44px] text-sm bg-cc-bg rounded-lg text-cc-fg focus:outline-none focus:ring-1 focus:ring-cc-primary/40 transition-shadow disabled:opacity-50"
                  >
                    <option value="claude-haiku-4-5">Claude Haiku 4.5 — cheapest, recommended</option>
                    <option value="claude-haiku-5-5">Claude Haiku 5.5</option>
                    <option value="claude-sonnet-4-6">Claude Sonnet 4.6</option>
                    <option value="claude-sonnet-5">Claude Sonnet 5</option>
                  </select>
                  <p className="mt-1.5 text-xs text-cc-muted">
                    The watcher runs many small turns per session — Haiku keeps it fast and cheap.
                  </p>
                </div>
              </div>
            </section>

            {/* Updates */}
            <section id="updates" ref={setSectionRef("updates")}>
              <h2 className="text-sm font-semibold text-cc-fg mb-4">Updates</h2>
              <div className="space-y-3">
                {updateInfo ? (
                  <p className="text-xs text-cc-muted">
                    Current version: v{updateInfo.currentVersion}
                    {updateInfo.latestVersion ? ` • Latest: v${updateInfo.latestVersion}` : ""}
                    {updateInfo.channel === "prerelease" ? " (prerelease)" : ""}
                  </p>
                ) : (
                  <p className="text-xs text-cc-muted">Version information not loaded yet.</p>
                )}

                <div>
                  <span id="update-channel-label" className="block text-sm font-medium mb-1.5">
                    Update Channel
                  </span>
                  <div className="flex gap-1" role="radiogroup" aria-labelledby="update-channel-label">
                    <button
                      type="button"
                      role="radio"
                      aria-checked={updateChannel === "stable"}
                      onClick={async () => {
                        if (updateChannel === "stable") return;
                        setUpdateChannel("stable");
                        try {
                          await api.updateSettings({ updateChannel: "stable" });
                        } catch {
                          setUpdateChannel("prerelease");
                          return;
                        }
                        try {
                          const info = await api.forceCheckForUpdate();
                          setUpdateInfo(info);
                        } catch { /* settings saved; swallow check error */ }
                      }}
                      className={`px-3 py-2 min-h-[44px] rounded-lg text-sm font-medium transition-colors cursor-pointer ${
                        updateChannel === "stable"
                          ? "bg-cc-primary text-white"
                          : "bg-cc-hover text-cc-muted hover:text-cc-fg hover:bg-cc-active"
                      }`}
                    >
                      Stable
                    </button>
                    <button
                      type="button"
                      role="radio"
                      aria-checked={updateChannel === "prerelease"}
                      onClick={async () => {
                        if (updateChannel === "prerelease") return;
                        setUpdateChannel("prerelease");
                        try {
                          await api.updateSettings({ updateChannel: "prerelease" });
                        } catch {
                          setUpdateChannel("stable");
                          return;
                        }
                        try {
                          const info = await api.forceCheckForUpdate();
                          setUpdateInfo(info);
                        } catch { /* settings saved; swallow check error */ }
                      }}
                      className={`px-3 py-2 min-h-[44px] rounded-lg text-sm font-medium transition-colors cursor-pointer ${
                        updateChannel === "prerelease"
                          ? "bg-cc-primary text-white"
                          : "bg-cc-hover text-cc-muted hover:text-cc-fg hover:bg-cc-active"
                      }`}
                    >
                      Prerelease
                    </button>
                  </div>
                  <p className="mt-1.5 text-xs text-cc-muted">
                    {updateChannel === "prerelease"
                      ? "Tracking prerelease channel. You will receive preview builds from the latest main branch."
                      : "Tracking stable channel. You will only receive versioned releases."}
                  </p>
                </div>

                <div className="flex items-center justify-between">
                  <div>
                    <span className="block text-sm font-medium">Auto-update Docker image</span>
                    <p className="mt-0.5 text-xs text-cc-muted">
                      Automatically re-pull the sandbox Docker image when updating The Companion
                    </p>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={dockerAutoUpdate}
                    onClick={async () => {
                      const next = !dockerAutoUpdate;
                      setDockerAutoUpdate(next);
                      try {
                        await api.updateSettings({ dockerAutoUpdate: next });
                      } catch {
                        setDockerAutoUpdate(!next);
                      }
                    }}
                    className={`relative inline-flex h-6 w-11 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors ${
                      dockerAutoUpdate ? "bg-cc-primary" : "bg-cc-hover"
                    }`}
                  >
                    <span
                      className={`pointer-events-none inline-block h-5 w-5 rounded-full bg-white shadow transform transition-transform ${
                        dockerAutoUpdate ? "translate-x-5" : "translate-x-0"
                      }`}
                    />
                  </button>
                </div>

                {updateError && (
                  <div className="px-3 py-2 rounded-lg bg-cc-error/10 border border-cc-error/20 text-xs text-cc-error">
                    {updateError}
                  </div>
                )}

                {updateStatus && (
                  <div className="px-3 py-2 rounded-lg bg-cc-success/10 border border-cc-success/20 text-xs text-cc-success">
                    {updateStatus}
                  </div>
                )}

                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    onClick={onCheckUpdates}
                    disabled={checkingUpdates}
                    className={`px-3 py-2 min-h-[44px] rounded-lg text-sm font-medium transition-colors ${
                      checkingUpdates
                        ? "bg-cc-hover text-cc-muted cursor-not-allowed"
                        : "bg-cc-hover hover:bg-cc-active text-cc-fg cursor-pointer"
                    }`}
                  >
                    {checkingUpdates ? "Checking..." : "Check for updates"}
                  </button>

                  {updateInfo?.isServiceMode ? (
                    <button
                      type="button"
                      onClick={onTriggerUpdate}
                      disabled={updatingApp || updateInfo.updateInProgress || !updateInfo.updateAvailable}
                      className={`px-3 py-2 min-h-[44px] rounded-lg text-sm font-medium transition-colors ${
                        updatingApp || updateInfo.updateInProgress || !updateInfo.updateAvailable
                          ? "bg-cc-hover text-cc-muted cursor-not-allowed"
                          : "bg-cc-primary hover:bg-cc-primary-hover text-white cursor-pointer"
                      }`}
                    >
                      {updatingApp || updateInfo.updateInProgress ? "Updating..." : "Update & Restart"}
                    </button>
                  ) : (
                    <p className="text-xs text-cc-muted self-center">
                      Install service mode with <code className="font-mono-code bg-cc-code-bg px-1 py-0.5 rounded text-cc-code-fg">the-companion install</code> to enable one-click updates.
                    </p>
                  )}
                </div>
              </div>
            </section>

            {/* Telemetry */}
            <section id="telemetry" ref={setSectionRef("telemetry")}>
              <h2 className="text-sm font-semibold text-cc-fg mb-4">Telemetry</h2>
              <div className="space-y-3">
                <p className="text-xs text-cc-muted">
                  Anonymous product analytics and crash reports via PostHog to improve reliability.
                </p>
                <button
                  type="button"
                  onClick={() => {
                    const next = !telemetryEnabled;
                    setTelemetryPreferenceEnabled(next);
                    setTelemetryEnabled(next);
                  }}
                  className="w-full flex items-center justify-between px-3 py-3 min-h-[44px] rounded-lg text-sm bg-cc-hover text-cc-fg hover:bg-cc-active transition-colors cursor-pointer"
                >
                  <span>Usage analytics and errors</span>
                  <span className="text-xs text-cc-muted">{telemetryEnabled ? "On" : "Off"}</span>
                </button>
                <p className="text-xs text-cc-muted">
                  Browser Do Not Track is respected automatically.
                </p>
              </div>
            </section>

            {/* Environments */}
            <section id="environments" ref={setSectionRef("environments")}>
              <h2 className="text-sm font-semibold text-cc-fg mb-4">Environments</h2>
              <div className="space-y-3">
                <p className="text-xs text-cc-muted">
                  Manage reusable environment profiles used when creating sessions.
                </p>
                <button
                  type="button"
                  onClick={() => {
                    window.location.hash = "#/environments";
                  }}
                  className="px-3 py-2 min-h-[44px] rounded-lg text-sm font-medium bg-cc-primary hover:bg-cc-primary-hover text-white transition-colors cursor-pointer"
                >
                  Open Environments Page
                </button>
              </div>
            </section>
          </div>
        </div>
      </div>
    </div>
  );
}
