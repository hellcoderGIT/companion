import {
  mkdirSync,
  readFileSync,
  writeFileSync,
  existsSync,
} from "node:fs";
import { join, dirname } from "node:path";
import { COMPANION_HOME } from "./paths.js";

export const DEFAULT_ANTHROPIC_MODEL = "claude-opus-5-6";

/**
 * Nightly dashboard summarization runs over every active session, so it
 * defaults to the cheapest capable model rather than the general default.
 */
export const DEFAULT_DASHBOARD_MODEL = "claude-haiku-4-5";
export const DASHBOARD_MODEL_OPTIONS = [
  "claude-haiku-4-5",
  "claude-haiku-5-5",
  "claude-sonnet-4-6",
  "claude-sonnet-5",
] as const;
export const DEFAULT_DASHBOARD_RUN_HOUR = 3;

/**
 * The MagicUI watcher streams many small turns per session, so it defaults to
 * the cheapest capable model. Shares the dashboard model option list.
 */
export const DEFAULT_MAGIC_UI_MODEL = DEFAULT_DASHBOARD_MODEL;
export const DEFAULT_DASHBOARD_MAX_SESSIONS_PER_RUN = 30;

export type UpdateChannel = "stable" | "prerelease";

/**
 * What the home page does when the checked-out branch is behind its remote
 * at session start.
 * - "ask" (default): show the "N commits behind. Pull before starting?" prompt.
 * - "pull": pull automatically (fast-forward + autostash); on failure start
 *   the session anyway on the local state and show a non-blocking warning.
 * - "skip": never pull, start right away.
 */
export type BehindRemoteMode = "ask" | "pull" | "skip";

/**
 * How the companion hands the bridge URL to the spawned Claude Code CLI.
 * - "loopback" (default): pass `--sdk-url ws://127.0.0.1:PORT/...` on argv.
 *   Works on Claude Code v1.2.1+ which rejects the literal "localhost".
 * - "jsonHandoff": write a temp JSON descriptor and pass its path via the
 *   CLAUDE_BRIDGE_CONFIG env var, mirroring just-every/code's v0.6.98
 *   approach. More robust if Anthropic further restricts --sdk-url.
 */
export type CliBridgeMode = "loopback" | "jsonHandoff";

/**
 * Compatibility shim for Claude Code 2.1.121+ which rejects every non-Anthropic
 * --sdk-url host. See web/server/claude-versions.ts and claude-patcher.ts.
 *  - "none" (default): plain ws://127.0.0.1:<companion-port>/... Works on 2.1.120
 *    and earlier. Sessions on a stock 2.1.121+ binary will fail.
 *  - "patched": companion has byte-patched the binary so [::1] is allowlisted,
 *    and runs a separate wss://[::1]:<ingress-port>/... TLS listener that
 *    cli-launcher emits as --sdk-url. Survives Claude updates as long as the
 *    hostname literal is still present in the new bundle.
 */
export type ClaudeBridgeMode = "none" | "patched";

export interface CompanionSettings {
  anthropicApiKey: string;
  anthropicModel: string;
  /** OAuth token obtained via `claude setup-token` — injected as CLAUDE_CODE_OAUTH_TOKEN */
  claudeCodeOAuthToken: string;
  /** OpenAI API key for Codex — injected as OPENAI_API_KEY */
  openaiApiKey: string;
  /** Whether the onboarding wizard has been completed */
  onboardingCompleted: boolean;
  linearApiKey: string;
  linearAutoTransition: boolean;
  linearAutoTransitionStateId: string;
  linearAutoTransitionStateName: string;
  linearArchiveTransition: boolean;
  linearArchiveTransitionStateId: string;
  linearArchiveTransitionStateName: string;
  /** @deprecated Used only as staging during wizard flow. Per-agent credentials are in AgentConfig.triggers.linear. */
  linearOAuthClientId: string;
  /** @deprecated Used only as staging during wizard flow. Per-agent credentials are in AgentConfig.triggers.linear. */
  linearOAuthClientSecret: string;
  /** @deprecated Used only as staging during wizard flow. Per-agent credentials are in AgentConfig.triggers.linear. */
  linearOAuthWebhookSecret: string;
  /** @deprecated Used only as staging during wizard flow. Per-agent credentials are in AgentConfig.triggers.linear. */
  linearOAuthAccessToken: string;
  /** @deprecated Used only as staging during wizard flow. Per-agent credentials are in AgentConfig.triggers.linear. */
  linearOAuthRefreshToken: string;
  aiValidationEnabled: boolean;
  aiValidationAutoApprove: boolean;
  aiValidationAutoDeny: boolean;
  /** Opt-in for the nightly dashboard summarization job (burns tokens every night). */
  dashboardEnabled: boolean;
  /** Model used by the dashboard summarizer. Cheap-by-default (Haiku). */
  dashboardModel: string;
  /** Local hour (0-23) at which the nightly dashboard update runs. */
  dashboardRunHour: number;
  /** Cost safety valve: max sessions summarized per run. */
  dashboardMaxSessionsPerRun: number;
  /**
   * Makes the MagicUI session view available to users (default off). Users
   * still opt in per session; see SessionState.magicUiActive. Requires the
   * Claude CLI login — the watcher runs on the subscription, never an API key.
   */
  magicUiEnabled: boolean;
  /** Model used by the MagicUI watcher. Cheap-by-default (Haiku). */
  magicUiModel: string;
  /**
   * Model preselected for new Claude sessions, crons and agents. Empty =
   * automatic (the CLI's recommended default, else the built-in list's first).
   * Optional in fixtures; normalize() applies "".
   */
  defaultClaudeModel?: string;
  /** Same as defaultClaudeModel, for Codex. */
  defaultCodexModel?: string;
  publicUrl: string;
  updateChannel: UpdateChannel;
  /** See BehindRemoteMode. Optional in fixtures; normalize() applies the "ask" default. */
  behindRemoteMode?: BehindRemoteMode;
  dockerAutoUpdate: boolean;
  /**
   * When true (default), a CLI process that exits unexpectedly with no browser
   * attached is proactively relaunched to keep long-running sessions (agents,
   * cron) alive. Disable to experiment with letting dead sessions stay dead.
   */
  proactiveKeepaliveEnabled: boolean;
  /**
   * Also keep *detached* sessions (no browser attached) auto-relaunching.
   *
   * Off by default: relaunching a session nobody has open buys latency nobody
   * is waiting for, while re-initialising its MCP servers each time. On a busy
   * multi-session host that dominates CPU. Detached sessions still revive on
   * demand the moment a message is sent to them. Agent/cron sessions are exempt
   * from this gate and always keep alive.
   */
  keepaliveDetachedSessions: boolean;
  /**
   * When true (default), a CLI whose stdout closes but which does not exit is
   * treated as wedged and killed so recovery can proceed.
   *
   * This machinery was built for older CLI behaviour. Every kill sampled since
   * the /proc instrumentation landed has been a *healthy* process — typically
   * one supervising a background tool call — so it is plausible the wedge it
   * guards against no longer occurs. Disable to test that: the transport is
   * still torn down and the session still relaunches, but the process is left
   * to exit on its own instead of being SIGTERMed.
   */
  wedgeKillEnabled: boolean;
  /**
   * When true (default), a CLI that goes silent while its stdout stays OPEN is
   * probed with a control request and, if it does not answer, treated as
   * disconnected so the session relaunches and replays its in-flight turn.
   *
   * This covers the case no stdout-EOF logic can see: the stream never closes,
   * the process stays healthy, and the session would otherwise hang forever
   * with no error surfaced. Disable to leave silent sessions alone.
   */
  silenceProbeEnabled: boolean;
  /**
   * Which transport drives Claude Code sessions.
   *
   * "stdio" (default): companion spawns `claude --print --input-format
   * stream-json` and bridges its pipes itself (ClaudeAdapter.attachStdio).
   * "sdk": sessions run through the official @anthropic-ai/claude-agent-sdk
   * (SdkClaudeAdapter) — same binary, same subscription auth, but Anthropic's
   * maintained protocol layer instead of ours. Applied at spawn/relaunch time,
   * so flipping this and hitting Reconnect migrates a live session between
   * transports via --resume. Claude sessions only; Codex is unaffected.
   */
  claudeTransport?: "stdio" | "sdk";
  /** See CliBridgeMode. Defaults to "loopback". Optional in fixtures; normalize() applies the default. */
  cliBridgeMode?: CliBridgeMode;
  /** See ClaudeBridgeMode. Defaults to "none". Persists across companion restarts. */
  claudeBridgeMode?: ClaudeBridgeMode;
  /** Ingress URL prefix (e.g. "wss://[::1]:54321") populated when claudeBridgeMode === "patched". Rewritten on every restart. */
  claudeBridgeIngressUrl?: string;
  /** When the user dismisses the incompatibility banner, we record the version so a later bump re-surfaces it. */
  claudeCompatBannerDismissedVersion?: string;
  updatedAt: number;
}

const DEFAULT_PATH = join(COMPANION_HOME, "settings.json");

let loaded = false;
let filePath = DEFAULT_PATH;
let settings: CompanionSettings = {
  anthropicApiKey: "",
  anthropicModel: DEFAULT_ANTHROPIC_MODEL,
  claudeCodeOAuthToken: "",
  openaiApiKey: "",
  onboardingCompleted: false,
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
  aiValidationEnabled: false,
  aiValidationAutoApprove: true,
  aiValidationAutoDeny: false,
  dashboardEnabled: false,
  dashboardModel: DEFAULT_DASHBOARD_MODEL,
  dashboardRunHour: DEFAULT_DASHBOARD_RUN_HOUR,
  dashboardMaxSessionsPerRun: DEFAULT_DASHBOARD_MAX_SESSIONS_PER_RUN,
  magicUiEnabled: false,
  magicUiModel: DEFAULT_MAGIC_UI_MODEL,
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
};

function normalize(raw: Partial<CompanionSettings> | null | undefined): CompanionSettings {
  return {
    anthropicApiKey: typeof raw?.anthropicApiKey === "string" ? raw.anthropicApiKey : "",
    anthropicModel:
      typeof raw?.anthropicModel === "string" && raw.anthropicModel.trim()
        ? raw.anthropicModel === "claude-sonnet-4.6" ? "claude-sonnet-4-6" : raw.anthropicModel
        : DEFAULT_ANTHROPIC_MODEL,
    claudeCodeOAuthToken: typeof raw?.claudeCodeOAuthToken === "string" ? raw.claudeCodeOAuthToken : "",
    openaiApiKey: typeof raw?.openaiApiKey === "string" ? raw.openaiApiKey : "",
    onboardingCompleted: typeof raw?.onboardingCompleted === "boolean" ? raw.onboardingCompleted : false,
    linearApiKey: typeof raw?.linearApiKey === "string" ? raw.linearApiKey : "",
    linearAutoTransition: typeof raw?.linearAutoTransition === "boolean" ? raw.linearAutoTransition : false,
    linearAutoTransitionStateId: typeof raw?.linearAutoTransitionStateId === "string" ? raw.linearAutoTransitionStateId : "",
    linearAutoTransitionStateName: typeof raw?.linearAutoTransitionStateName === "string" ? raw.linearAutoTransitionStateName : "",
    linearArchiveTransition: typeof raw?.linearArchiveTransition === "boolean" ? raw.linearArchiveTransition : false,
    linearArchiveTransitionStateId: typeof raw?.linearArchiveTransitionStateId === "string" ? raw.linearArchiveTransitionStateId : "",
    linearArchiveTransitionStateName: typeof raw?.linearArchiveTransitionStateName === "string" ? raw.linearArchiveTransitionStateName : "",
    linearOAuthClientId: typeof raw?.linearOAuthClientId === "string" ? raw.linearOAuthClientId : "",
    linearOAuthClientSecret: typeof raw?.linearOAuthClientSecret === "string" ? raw.linearOAuthClientSecret : "",
    linearOAuthWebhookSecret: typeof raw?.linearOAuthWebhookSecret === "string" ? raw.linearOAuthWebhookSecret : "",
    linearOAuthAccessToken: typeof raw?.linearOAuthAccessToken === "string" ? raw.linearOAuthAccessToken : "",
    linearOAuthRefreshToken: typeof raw?.linearOAuthRefreshToken === "string" ? raw.linearOAuthRefreshToken : "",
    aiValidationEnabled: typeof raw?.aiValidationEnabled === "boolean" ? raw.aiValidationEnabled : false,
    aiValidationAutoApprove: typeof raw?.aiValidationAutoApprove === "boolean" ? raw.aiValidationAutoApprove : true,
    aiValidationAutoDeny: typeof raw?.aiValidationAutoDeny === "boolean" ? raw.aiValidationAutoDeny : false,
    dashboardEnabled: typeof raw?.dashboardEnabled === "boolean" ? raw.dashboardEnabled : false,
    dashboardModel:
      typeof raw?.dashboardModel === "string" && raw.dashboardModel.trim()
        ? raw.dashboardModel.trim()
        : DEFAULT_DASHBOARD_MODEL,
    dashboardRunHour:
      typeof raw?.dashboardRunHour === "number" && Number.isInteger(raw.dashboardRunHour)
        && raw.dashboardRunHour >= 0 && raw.dashboardRunHour <= 23
        ? raw.dashboardRunHour
        : DEFAULT_DASHBOARD_RUN_HOUR,
    dashboardMaxSessionsPerRun:
      typeof raw?.dashboardMaxSessionsPerRun === "number" && Number.isInteger(raw.dashboardMaxSessionsPerRun)
        && raw.dashboardMaxSessionsPerRun >= 1 && raw.dashboardMaxSessionsPerRun <= 200
        ? raw.dashboardMaxSessionsPerRun
        : DEFAULT_DASHBOARD_MAX_SESSIONS_PER_RUN,
    magicUiEnabled: typeof raw?.magicUiEnabled === "boolean" ? raw.magicUiEnabled : false,
    magicUiModel:
      typeof raw?.magicUiModel === "string" && raw.magicUiModel.trim()
        ? raw.magicUiModel.trim()
        : DEFAULT_MAGIC_UI_MODEL,
    defaultClaudeModel: typeof raw?.defaultClaudeModel === "string" ? raw.defaultClaudeModel.trim() : "",
    defaultCodexModel: typeof raw?.defaultCodexModel === "string" ? raw.defaultCodexModel.trim() : "",
    publicUrl: typeof raw?.publicUrl === "string" ? raw.publicUrl.trim().replace(/\/+$/, "") : "",
    updateChannel: raw?.updateChannel === "prerelease" ? "prerelease" : "stable",
    behindRemoteMode:
      raw?.behindRemoteMode === "pull" || raw?.behindRemoteMode === "skip" ? raw.behindRemoteMode : "ask",
    dockerAutoUpdate: typeof raw?.dockerAutoUpdate === "boolean" ? raw.dockerAutoUpdate : false,
    proactiveKeepaliveEnabled: typeof raw?.proactiveKeepaliveEnabled === "boolean" ? raw.proactiveKeepaliveEnabled : true,
    keepaliveDetachedSessions: typeof raw?.keepaliveDetachedSessions === "boolean" ? raw.keepaliveDetachedSessions : false,
    wedgeKillEnabled: typeof raw?.wedgeKillEnabled === "boolean" ? raw.wedgeKillEnabled : true,
    silenceProbeEnabled: typeof raw?.silenceProbeEnabled === "boolean" ? raw.silenceProbeEnabled : true,
    // The Agent SDK is the default; only an explicit "stdio" opts out.
    claudeTransport: raw?.claudeTransport === "stdio" ? "stdio" : "sdk",
    cliBridgeMode: raw?.cliBridgeMode === "jsonHandoff" ? "jsonHandoff" : "loopback",
    claudeBridgeMode: raw?.claudeBridgeMode === "patched" ? "patched" : "none",
    claudeBridgeIngressUrl: typeof raw?.claudeBridgeIngressUrl === "string" ? raw.claudeBridgeIngressUrl : "",
    claudeCompatBannerDismissedVersion:
      typeof raw?.claudeCompatBannerDismissedVersion === "string" ? raw.claudeCompatBannerDismissedVersion : "",
    updatedAt: typeof raw?.updatedAt === "number" ? raw.updatedAt : 0,
  };
}

function ensureLoaded(): void {
  if (loaded) return;
  try {
    if (existsSync(filePath)) {
      const raw = readFileSync(filePath, "utf-8");
      settings = normalize(JSON.parse(raw) as Partial<CompanionSettings>);
    }
  } catch {
    settings = normalize(null);
  }
  loaded = true;
}

function persist(): void {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, JSON.stringify(settings, null, 2), "utf-8");
}

export function getSettings(): CompanionSettings {
  ensureLoaded();
  return { ...settings };
}

export function updateSettings(
  patch: Partial<Pick<CompanionSettings, "anthropicApiKey" | "anthropicModel" | "claudeCodeOAuthToken" | "openaiApiKey" | "onboardingCompleted" | "linearApiKey" | "linearAutoTransition" | "linearAutoTransitionStateId" | "linearAutoTransitionStateName" | "linearArchiveTransition" | "linearArchiveTransitionStateId" | "linearArchiveTransitionStateName" | "linearOAuthClientId" | "linearOAuthClientSecret" | "linearOAuthWebhookSecret" | "linearOAuthAccessToken" | "linearOAuthRefreshToken" | "aiValidationEnabled" | "aiValidationAutoApprove" | "aiValidationAutoDeny" | "dashboardEnabled" | "dashboardModel" | "dashboardRunHour" | "dashboardMaxSessionsPerRun" | "magicUiEnabled" | "magicUiModel" | "defaultClaudeModel" | "defaultCodexModel" | "publicUrl" | "updateChannel" | "behindRemoteMode" | "dockerAutoUpdate" | "proactiveKeepaliveEnabled" | "keepaliveDetachedSessions" | "wedgeKillEnabled" | "silenceProbeEnabled" | "claudeTransport" | "cliBridgeMode" | "claudeBridgeMode" | "claudeBridgeIngressUrl" | "claudeCompatBannerDismissedVersion">>,
): CompanionSettings {
  ensureLoaded();
  settings = normalize({
    anthropicApiKey: patch.anthropicApiKey ?? settings.anthropicApiKey,
    anthropicModel: patch.anthropicModel ?? settings.anthropicModel,
    claudeCodeOAuthToken: patch.claudeCodeOAuthToken ?? settings.claudeCodeOAuthToken,
    openaiApiKey: patch.openaiApiKey ?? settings.openaiApiKey,
    onboardingCompleted: patch.onboardingCompleted ?? settings.onboardingCompleted,
    linearApiKey: patch.linearApiKey ?? settings.linearApiKey,
    linearAutoTransition: patch.linearAutoTransition ?? settings.linearAutoTransition,
    linearAutoTransitionStateId: patch.linearAutoTransitionStateId ?? settings.linearAutoTransitionStateId,
    linearAutoTransitionStateName: patch.linearAutoTransitionStateName ?? settings.linearAutoTransitionStateName,
    linearArchiveTransition: patch.linearArchiveTransition ?? settings.linearArchiveTransition,
    linearArchiveTransitionStateId: patch.linearArchiveTransitionStateId ?? settings.linearArchiveTransitionStateId,
    linearArchiveTransitionStateName: patch.linearArchiveTransitionStateName ?? settings.linearArchiveTransitionStateName,
    linearOAuthClientId: patch.linearOAuthClientId ?? settings.linearOAuthClientId,
    linearOAuthClientSecret: patch.linearOAuthClientSecret ?? settings.linearOAuthClientSecret,
    linearOAuthWebhookSecret: patch.linearOAuthWebhookSecret ?? settings.linearOAuthWebhookSecret,
    linearOAuthAccessToken: patch.linearOAuthAccessToken ?? settings.linearOAuthAccessToken,
    linearOAuthRefreshToken: patch.linearOAuthRefreshToken ?? settings.linearOAuthRefreshToken,
    aiValidationEnabled: patch.aiValidationEnabled ?? settings.aiValidationEnabled,
    aiValidationAutoApprove: patch.aiValidationAutoApprove ?? settings.aiValidationAutoApprove,
    aiValidationAutoDeny: patch.aiValidationAutoDeny ?? settings.aiValidationAutoDeny,
    dashboardEnabled: patch.dashboardEnabled ?? settings.dashboardEnabled,
    dashboardModel: patch.dashboardModel ?? settings.dashboardModel,
    dashboardRunHour: patch.dashboardRunHour ?? settings.dashboardRunHour,
    dashboardMaxSessionsPerRun: patch.dashboardMaxSessionsPerRun ?? settings.dashboardMaxSessionsPerRun,
    magicUiEnabled: patch.magicUiEnabled ?? settings.magicUiEnabled,
    magicUiModel: patch.magicUiModel ?? settings.magicUiModel,
    defaultClaudeModel: patch.defaultClaudeModel ?? settings.defaultClaudeModel,
    defaultCodexModel: patch.defaultCodexModel ?? settings.defaultCodexModel,
    publicUrl: patch.publicUrl ?? settings.publicUrl,
    updateChannel: patch.updateChannel ?? settings.updateChannel,
    behindRemoteMode: patch.behindRemoteMode ?? settings.behindRemoteMode,
    dockerAutoUpdate: patch.dockerAutoUpdate ?? settings.dockerAutoUpdate,
    proactiveKeepaliveEnabled: patch.proactiveKeepaliveEnabled ?? settings.proactiveKeepaliveEnabled,
    keepaliveDetachedSessions: patch.keepaliveDetachedSessions ?? settings.keepaliveDetachedSessions,
    wedgeKillEnabled: patch.wedgeKillEnabled ?? settings.wedgeKillEnabled,
    silenceProbeEnabled: patch.silenceProbeEnabled ?? settings.silenceProbeEnabled,
    claudeTransport: patch.claudeTransport ?? settings.claudeTransport,
    cliBridgeMode: patch.cliBridgeMode ?? settings.cliBridgeMode,
    claudeBridgeMode: patch.claudeBridgeMode ?? settings.claudeBridgeMode,
    claudeBridgeIngressUrl: patch.claudeBridgeIngressUrl ?? settings.claudeBridgeIngressUrl,
    claudeCompatBannerDismissedVersion:
      patch.claudeCompatBannerDismissedVersion ?? settings.claudeCompatBannerDismissedVersion,
    updatedAt: Date.now(),
  });
  persist();
  return { ...settings };
}

export function _resetForTest(customPath?: string): void {
  loaded = false;
  filePath = customPath || DEFAULT_PATH;
  settings = normalize(null);
}
