import type {
  SessionState,
  PermissionRequest,
  AiValidationInfo,
  ContentBlock,
  BrowserIncomingMessage,
  BrowserOutgoingMessage,
  MessageAttachmentData,
  BackendType,
  McpServerDetail,
  RateLimitInfo,
  McpServerConfig,
  CreationProgressEvent,
} from "../server/session-types.js";

export type { SessionState, PermissionRequest, AiValidationInfo, ContentBlock, BrowserIncomingMessage, BrowserOutgoingMessage, MessageAttachmentData, BackendType, McpServerDetail, McpServerConfig, CreationProgressEvent, RateLimitInfo };
export type { SessionPhase } from "../server/session-state-machine.js";

export type MessageDelivery =
  | { state: "waiting" }
  | { state: "uploading"; progress: number }
  | { state: "failed"; error?: string };

export interface ChatMessage {
  id: string;
  role: "user" | "assistant" | "system";
  content: string;
  contentBlocks?: ContentBlock[];
  attachments?: MessageAttachmentData[];
  /** Only on own messages the server has not confirmed yet; absent = sent normally. */
  delivery?: MessageDelivery;
  timestamp: number;
  parentToolUseId?: string | null;
  isStreaming?: boolean;
  streamingPhase?: "thinking" | "text";
  model?: string;
  stopReason?: string | null;
  /** Marks a Companion-generated diagnostic notice (rendered as a subtle
   * italic system line) rather than a real CLI system message. Used for
   * surfacing interruptions / synthetic no-op turns to the user. */
  meta?: boolean;
  /** Stable event code for a meta notice (e.g. "interrupted_mid_stream"),
   * used to dedupe repeated notices during reconnect storms. */
  metaCode?: string;
  /** Long-form body for a system line — currently a subagent's full task
   * report, which can run to thousands of characters. Deliberately kept out
   * of `content` so it is never inlined into the chat feed: it is collapsed
   * behind a disclosure at standard density and omitted entirely in compact. */
  detail?: string;
}

export interface TaskItem {
  id: string;
  subject: string;
  description: string;
  activeForm?: string;
  status: "pending" | "in_progress" | "completed";
  owner?: string;
  blockedBy?: string[];
}

export type ProcessStatus = "running" | "completed" | "failed" | "stopped";

export interface ProcessItem {
  /** Claude Code internal task_id (e.g., "b9d9718") */
  taskId: string;
  /** The tool_use_id from the Bash tool_use block that spawned this process */
  toolUseId: string;
  /** The shell command that was run in the background */
  command: string;
  /** Human-readable description from the Bash tool input */
  description: string;
  /** Path to the output file (from tool_result content) */
  outputFile: string;
  /** Current status */
  status: ProcessStatus;
  /** Timestamp when the process was first detected */
  startedAt: number;
  /** Timestamp when status changed to a terminal state */
  completedAt?: number;
  /** Summary text from task_notification */
  summary?: string;
}

export type BackgroundAgentStatus = "running" | "completed" | "failed";

export interface BackgroundAgentItem {
  /** The tool_use_id of the Agent tool call that spawned this */
  toolUseId: string;
  /** Agent name (from the `name` input field) */
  name: string;
  /** Short description (from the `description` input field) */
  description: string;
  /** Agent type (e.g., "Explore", "general-purpose") */
  agentType: string;
  /** Current status */
  status: BackgroundAgentStatus;
  /** Timestamp when detected */
  startedAt: number;
  /** Timestamp when completed/failed */
  completedAt?: number;
  /** Result summary from task_notification */
  summary?: string;
}

export interface SystemProcess {
  /** OS process ID */
  pid: number;
  /** Short command name (e.g., "node", "bun", "python3") */
  command: string;
  /** Full command line with arguments */
  fullCommand: string;
  /** TCP ports this process is listening on */
  ports: number[];
  /** Process working directory, when available */
  cwd?: string;
  /** Best-effort process start timestamp (ms since epoch) */
  startedAt?: number;
}

export interface SdkSessionInfo {
  sessionId: string;
  cliSessionId?: string;
  pid?: number;
  state: "starting" | "connected" | "running" | "exited";
  exitCode?: number | null;
  model?: string;
  permissionMode?: string;
  cwd: string;
  createdAt: number;
  archived?: boolean;
  /** Pinned to the top of the owner's sidebar */
  pinned?: boolean;
  containerId?: string;
  containerName?: string;
  containerImage?: string;
  name?: string;
  /** Name of the human who created this session (injected into prompts, used for filtering) */
  userName?: string;
  backendType?: BackendType;
  gitBranch?: string;
  gitAhead?: number;
  gitBehind?: number;
  totalLinesAdded?: number;
  totalLinesRemoved?: number;
  /** Epoch ms of the last user_message sent to the session (drives sidebar order) */
  lastUserMessageAt?: number;
  resumeSessionAt?: string;
  forkSession?: boolean;
  /** If this session was spawned by a cron job */
  cronJobId?: string;
  /** Human-readable name of the cron job that spawned this session */
  cronJobName?: string;
  /** If this session was spawned by an agent */
  agentId?: string;
  /** Human-readable name of the agent that spawned this session */
  agentName?: string;
  /** Sandbox profile slug used for this session */
  sandboxSlug?: string;
}
