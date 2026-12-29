import { useState, useMemo, type ComponentProps } from "react";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import type { ChatMessage, ContentBlock, MessageDelivery } from "../types.js";
import { ToolBlock, getToolIcon, getToolLabel, getPreview, ToolIcon } from "./ToolBlock.js";
import { CopyButton } from "./CopyButton.js";
import { InlineCode } from "./InlineCode.js";
import { MessageAttachment } from "./AttachmentChip.js";
import { retryUserMessage } from "../user-messages.js";
import { childrenToPlainText } from "../utils/children-text.js";
import { CompactDisclosure, useIsCompact } from "./density.js";

/**
 * A divider-style system line (compaction, hooks, task notifications…).
 *
 * When the message carries a long `detail` body — today that is a subagent's
 * full task report — it is never rendered inline: at standard density it sits
 * behind a "show report" disclosure, and in compact density it is dropped
 * entirely so the feed keeps only the terse one-liner.
 *
 * Split out of MessageBubble so it can own hooks (MessageBubble returns early
 * per role and must stay hook-free).
 */
function SystemMessageLine({ message }: { message: ChatMessage }) {
  const compact = useIsCompact();
  const [open, setOpen] = useState(false);
  const hasDetail = !compact && Boolean(message.detail);

  return (
    <div className="py-1 min-w-0">
      <div className="flex items-center gap-3 min-w-0">
        <div className="shrink-0 flex-1 h-px bg-cc-border" />
        <span className="text-[11px] text-cc-muted italic font-mono-code px-1 min-w-0 break-words text-center">
          {message.content}
        </span>
        {hasDetail && (
          <button
            type="button"
            onClick={() => setOpen((prev) => !prev)}
            aria-expanded={open}
            className="shrink-0 text-[11px] text-cc-muted/60 hover:text-cc-muted underline decoration-dotted cursor-pointer"
          >
            {open ? "hide report" : "show report"}
          </button>
        )}
        <div className="shrink-0 flex-1 h-px bg-cc-border" />
      </div>
      {hasDetail && open && (
        <pre className="mt-1.5 mx-3 text-[11px] text-cc-muted font-mono-code whitespace-pre-wrap break-words max-h-80 overflow-auto rounded-md bg-cc-hover/40 p-2">
          {message.detail}
        </pre>
      )}
    </div>
  );
}

/** Shown under an own message until the server has it: upload progress, or why it was not sent. */
function DeliveryStatus({ messageId, delivery }: { messageId: string; delivery: MessageDelivery }) {
  if (delivery.state === "failed") {
    return (
      <div role="alert" className="mt-1 flex items-center justify-end gap-2 text-[11px] text-cc-error">
        <span className="min-w-0 break-words">Not sent{delivery.error ? `: ${delivery.error}` : ""}</span>
        <button
          type="button"
          onClick={() => retryUserMessage(messageId)}
          className="shrink-0 font-medium underline cursor-pointer"
        >
          Retry
        </button>
      </div>
    );
  }
  return (
    <div className="mt-1 text-right text-[11px] text-cc-muted tabular-nums">
      {delivery.state === "uploading" ? `Uploading… ${delivery.progress}%` : "Waiting to send…"}
    </div>
  );
}

export function MessageBubble({ message }: { message: ChatMessage }) {
  if (message.role === "system") {
    return <SystemMessageLine message={message} />;
  }

  if (message.role === "user") {
    return (
      <div className="animate-[userSlideIn_0.3s_ease-out]">
        <div className="flex justify-end">
          <div className="max-w-[85%] sm:max-w-[80%] px-3.5 sm:px-4 py-2.5 rounded-[16px] rounded-br-[6px] user-bubble-gradient text-cc-fg shadow-[0_1px_3px_rgba(0,0,0,0.04)]">
            {message.attachments && message.attachments.length > 0 && (
              <div className="flex gap-2 flex-wrap mb-2">
                {message.attachments.map((att, i) => (
                  <MessageAttachment
                    key={i}
                    name={att.name}
                    mediaType={att.media_type}
                    data={att.data}
                    size={att.size}
                  />
                ))}
              </div>
            )}
            <div className="text-[13px] sm:text-[14px] leading-relaxed break-words">
              <MarkdownContent text={message.content} />
            </div>
          </div>
        </div>
        {message.delivery && <DeliveryStatus messageId={message.id} delivery={message.delivery} />}
      </div>
    );
  }

  // Assistant message
  return (
    <div className="animate-[fadeSlideIn_0.3s_ease-out]">
      <AssistantMessage message={message} />
    </div>
  );
}

interface ToolGroupItem {
  id: string;
  name: string;
  input: Record<string, unknown>;
}
interface ToolUseInfo {
  name: string;
  input: Record<string, unknown>;
}

type GroupedBlock =
  | { kind: "content"; block: ContentBlock }
  | { kind: "tool_group"; name: string; items: ToolGroupItem[] };

function groupContentBlocks(blocks: ContentBlock[]): GroupedBlock[] {
  const groups: GroupedBlock[] = [];

  for (const block of blocks) {
    if (block.type === "tool_use") {
      const last = groups[groups.length - 1];
      if (last?.kind === "tool_group" && last.name === block.name) {
        last.items.push({ id: block.id, name: block.name, input: block.input });
      } else {
        groups.push({
          kind: "tool_group",
          name: block.name,
          items: [{ id: block.id, name: block.name, input: block.input }],
        });
      }
    } else {
      groups.push({ kind: "content", block });
    }
  }

  return groups;
}

function mapToolUsesById(blocks: ContentBlock[]): Map<string, ToolUseInfo> {
  const map = new Map<string, ToolUseInfo>();
  for (const block of blocks) {
    if (block.type === "tool_use") {
      map.set(block.id, { name: block.name, input: block.input });
    }
  }
  return map;
}

/** A thinking block the model emitted with no readable text in it. */
function isEmptyThinking(group: GroupedBlock): boolean {
  return (
    group.kind === "content" &&
    group.block.type === "thinking" &&
    !group.block.thinking.trim()
  );
}

/**
 * Compact mode drops the "No thinking text captured." placeholder — but a
 * message whose *only* block was that empty thinking step would then render as
 * a bare avatar and read as a stalled turn. This keeps one quiet line so the
 * activity stays visible.
 */
function CompactActivityLine({ streaming }: { streaming?: boolean }) {
  return (
    <div
      role="status"
      className="flex items-center gap-1.5 py-0.5 text-[11px] text-cc-muted/50 italic"
    >
      <span
        aria-hidden="true"
        className={`w-1.5 h-1.5 rounded-full bg-cc-muted/40 shrink-0 ${streaming ? "animate-pulse" : ""}`}
      />
      <span>{streaming ? "Thinking…" : "Thought"}</span>
    </div>
  );
}

function AssistantMessage({ message }: { message: ChatMessage }) {
  const blocks = message.contentBlocks || [];
  const compact = useIsCompact();

  const grouped = useMemo(() => groupContentBlocks(blocks), [blocks]);
  const toolUseById = useMemo(() => mapToolUsesById(blocks), [blocks]);
  // In compact mode empty thinking steps are hidden; everything else renders
  // exactly as it does in standard mode.
  const visible = useMemo(
    () => (compact ? grouped.filter((g) => !isEmptyThinking(g)) : grouped),
    [grouped, compact],
  );

  // Trimmed, not just falsy: a streaming draft whose thinking text is only
  // whitespace still has truthy `content`, and compact renders nothing for it —
  // without this the turn would show as a bare avatar.
  if (compact && visible.length === 0 && !message.content?.trim()) {
    return (
      <div className="flex items-start gap-3">
        <AssistantAvatar />
        <div className="flex-1 min-w-0">
          <CompactActivityLine streaming={message.isStreaming} />
        </div>
      </div>
    );
  }

  if (blocks.length === 0 && message.content) {
    // During streaming thinking phase, render as faded italic inline text
    const isThinkingPhase = message.isStreaming && message.streamingPhase === "thinking";
    return (
      <div className="flex items-start gap-3">
        <AssistantAvatar />
        <div className="flex-1 min-w-0">
          {isThinkingPhase ? (
            <ThinkingBlock text={message.content} />
          ) : (
            <MarkdownContent text={message.content} showCursor={!!message.isStreaming} />
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="flex items-start gap-3">
      <AssistantAvatar />
      <div className={`flex-1 min-w-0 ${compact ? "space-y-1.5" : "space-y-3"}`}>
        {visible.map((group, i) => {
          if (group.kind === "content") {
            return <ContentBlockRenderer key={i} block={group.block} toolUseById={toolUseById} />;
          }
          // Single tool_use renders as before
          if (group.items.length === 1) {
            const item = group.items[0];
            return <ToolBlock key={i} name={item.name} input={item.input} toolUseId={item.id} />;
          }
          // Grouped tool_uses
          return <ToolGroupBlock key={i} name={group.name} items={group.items} />;
        })}
      </div>
    </div>
  );
}

export function AssistantAvatar() {
  return (
    <div className="w-6 h-6 rounded-full avatar-ring flex items-center justify-center shrink-0 mt-0.5">
      <div className="avatar-inner w-full h-full rounded-full flex items-center justify-center">
        <svg viewBox="0 0 16 16" fill="currentColor" className="w-3 h-3 text-cc-primary">
          <path d="M8 2L10.5 6.5L15 8L10.5 9.5L8 14L5.5 9.5L1 8L5.5 6.5L8 2Z" />
        </svg>
      </div>
    </div>
  );
}

export function MarkdownContent({ text, showCursor = false }: { text: string; showCursor?: boolean }) {
  return (
    <div className="markdown-body text-[14px] sm:text-[15px] text-cc-fg leading-relaxed overflow-hidden">
      <Markdown
        remarkPlugins={[remarkGfm]}
        components={{
          p: ({ children }) => (
            <p className="mb-3 last:mb-0">{children}</p>
          ),
          strong: ({ children }) => (
            <strong className="font-semibold text-cc-fg">{children}</strong>
          ),
          em: ({ children }) => (
            <em className="italic">{children}</em>
          ),
          h1: ({ children }) => (
            <h1 className="text-xl font-bold text-cc-fg mt-4 mb-2">{children}</h1>
          ),
          h2: ({ children }) => (
            <h2 className="text-lg font-bold text-cc-fg mt-3 mb-2">{children}</h2>
          ),
          h3: ({ children }) => (
            <h3 className="text-base font-semibold text-cc-fg mt-3 mb-1">{children}</h3>
          ),
          ul: ({ children }) => (
            <ul className="list-disc pl-5 mb-3 space-y-1">{children}</ul>
          ),
          ol: ({ children }) => (
            <ol className="list-decimal pl-5 mb-3 space-y-1">{children}</ol>
          ),
          li: ({ children }) => (
            <li className="text-cc-fg">{children}</li>
          ),
          a: ({ href, children }) => (
            <a href={href} target="_blank" rel="noopener noreferrer" className="text-cc-primary hover:underline">
              {children}
            </a>
          ),
          blockquote: ({ children }) => (
            <blockquote className="border-l-2 border-cc-primary/30 pl-3 my-2 text-cc-muted italic">
              {children}
            </blockquote>
          ),
          hr: () => (
            <hr className="border-cc-border my-4" />
          ),
          code: (props: ComponentProps<"code">) => {
            const { children, className } = props;
            const match = /language-(\w+)/.exec(className || "");
            const isBlock = match || (typeof children === "string" && children.includes("\n"));

            if (isBlock) {
              const lang = match?.[1] || "";
              // Always render the chrome header so the copy button has a
              // stable spot in the top-right regardless of language presence.
              const copyText = childrenToPlainText(children);
              return (
                <div className="my-2.5 rounded-xl overflow-hidden border border-cc-border shadow-[0_2px_8px_rgba(0,0,0,0.04)]">
                  <div className="px-3 py-1.5 bg-cc-code-bg border-b border-cc-border flex items-center gap-2">
                    <div className="flex gap-1">
                      <span className="w-2 h-2 rounded-full bg-cc-muted/20" />
                      <span className="w-2 h-2 rounded-full bg-cc-muted/20" />
                      <span className="w-2 h-2 rounded-full bg-cc-muted/20" />
                    </div>
                    {lang && (
                      <span className="text-[10px] text-cc-muted/70 font-mono-code uppercase tracking-wider">
                        {lang}
                      </span>
                    )}
                    <CopyButton
                      text={copyText}
                      label="Copy code"
                      className="ml-auto -mr-1"
                    />
                  </div>
                  <pre className="px-3 sm:px-4 py-2.5 sm:py-3 bg-cc-code-bg text-cc-code-fg text-[12px] sm:text-[13px] font-mono-code leading-relaxed overflow-x-auto">
                    <code>{children}</code>
                  </pre>
                </div>
              );
            }

            return <InlineCode>{children}</InlineCode>;
          },
          pre: ({ children }) => <>{children}</>,
          table: ({ children }) => (
            <div className="overflow-x-auto my-2">
              <table className="min-w-full text-sm border border-cc-border rounded-lg overflow-hidden">
                {children}
              </table>
            </div>
          ),
          thead: ({ children }) => (
            <thead className="bg-cc-code-bg/50">{children}</thead>
          ),
          th: ({ children }) => (
            <th className="px-3 py-1.5 text-left text-xs font-semibold text-cc-fg border-b border-cc-border">
              {children}
            </th>
          ),
          td: ({ children }) => (
            <td className="px-3 py-1.5 text-xs text-cc-fg border-b border-cc-border">
              {children}
            </td>
          ),
        }}
      >
        {text}
      </Markdown>
      {showCursor && (
        <span
          data-testid="assistant-stream-cursor"
          className="inline-block w-[3px] h-[18px] bg-cc-primary rounded-full ml-0.5 align-middle animate-[pulse-dot_1s_ease-in-out_infinite]"
        />
      )}
    </div>
  );
}

function ContentBlockRenderer({
  block,
  toolUseById,
}: {
  block: ContentBlock;
  toolUseById: Map<string, ToolUseInfo>;
}) {
  if (block.type === "text") {
    return <MarkdownContent text={block.text} />;
  }

  if (block.type === "thinking") {
    return <ThinkingBlock text={block.thinking} />;
  }

  if (block.type === "tool_use") {
    return <ToolBlock name={block.name} input={block.input} toolUseId={block.id} />;
  }

  if (block.type === "tool_result") {
    const content = typeof block.content === "string" ? block.content : JSON.stringify(block.content);
    const linkedTool = toolUseById.get(block.tool_use_id);
    const toolName = linkedTool?.name;
    const isError = block.is_error ?? false;
    if (toolName === "Bash") {
      return <BashResultBlock text={content} isError={isError} />;
    }
    return <GenericResultBlock content={content} isError={isError} />;
  }

  return null;
}

/** Shared count label for collapsed output rows: "34 lines" / "1 line". */
function lineCountLabel(count: number): string {
  return `${count} ${count === 1 ? "line" : "lines"}`;
}

function BashResultBlock({ text, isError }: { text: string; isError: boolean }) {
  const lines = text.split(/\r?\n/);
  const hasMore = lines.length > 20;
  const [showFull, setShowFull] = useState(false);
  const compact = useIsCompact();
  const [compactOpen, setCompactOpen] = useState(false);
  const rendered = showFull || !hasMore ? text : lines.slice(-20).join("\n");

  const body = (
    <div className="relative rounded-lg bg-cc-code-bg overflow-hidden">
      {/* Copy always grabs the full output, not just the truncated tail. */}
      <CopyButton
        text={text}
        label="Copy output"
        className="absolute top-1 right-1 z-10 bg-cc-code-bg/80 backdrop-blur-sm"
      />
      <pre className={`text-[12px] font-mono-code px-3 py-2 whitespace-pre-wrap leading-relaxed ${
        isError ? "text-cc-error" : "text-cc-code-fg/60"
      }`}>
        {rendered}
      </pre>
      {hasMore && (
        <div className="px-3 pb-1.5 flex items-center justify-between">
          <span className={`text-[10px] ${isError ? "text-cc-error/50" : "text-cc-muted/40"}`}>
            {showFull ? `${lines.length} lines` : `last 20 of ${lines.length}`}
          </span>
          <button
            onClick={() => setShowFull(!showFull)}
            className="text-[10px] text-cc-muted/40 hover:text-cc-muted/70 transition-colors cursor-pointer"
          >
            {showFull ? "Show tail" : "Show all"}
          </button>
        </div>
      )}
    </div>
  );

  if (compact) {
    return (
      <div>
        <CompactDisclosure
          open={compactOpen}
          onToggle={() => setCompactOpen(!compactOpen)}
          marker="›"
          label={isError ? "Error output" : "Output"}
          meta={lineCountLabel(lines.length)}
          labelClassName={isError ? "text-cc-error/70" : ""}
        />
        {compactOpen && <div className="mt-1">{body}</div>}
      </div>
    );
  }

  return body;
}

/** Non-Bash tool output — same compact collapse treatment as Bash output. */
function GenericResultBlock({ content, isError }: { content: string; isError: boolean }) {
  const compact = useIsCompact();
  const [compactOpen, setCompactOpen] = useState(false);

  const body = (
    <div className="relative rounded-lg bg-cc-code-bg overflow-hidden">
      <CopyButton
        text={content}
        label="Copy output"
        className="absolute top-1 right-1 z-10 bg-cc-code-bg/80 backdrop-blur-sm"
      />
      <pre className={`text-[12px] font-mono-code px-3 py-2 whitespace-pre-wrap leading-relaxed max-h-60 overflow-y-auto ${
        isError ? "text-cc-error" : "text-cc-code-fg/60"
      }`}>
        {content}
      </pre>
    </div>
  );

  if (compact) {
    return (
      <div>
        <CompactDisclosure
          open={compactOpen}
          onToggle={() => setCompactOpen(!compactOpen)}
          marker="›"
          label={isError ? "Error result" : "Result"}
          meta={lineCountLabel(content.split(/\r?\n/).length)}
          labelClassName={isError ? "text-cc-error/70" : ""}
        />
        {compactOpen && <div className="mt-1">{body}</div>}
      </div>
    );
  }

  return body;
}

function ToolGroupBlock({ name, items }: { name: string; items: ToolGroupItem[] }) {
  const [open, setOpen] = useState(false);
  const iconType = getToolIcon(name);
  const label = getToolLabel(name);

  return (
    <div className="border border-cc-border rounded-[10px] overflow-hidden bg-cc-card tool-card">
      <button
        onClick={() => setOpen(!open)}
        className="w-full flex items-center gap-2.5 px-3 py-2 text-left hover:bg-cc-hover transition-colors cursor-pointer"
      >
        <svg
          viewBox="0 0 16 16"
          fill="currentColor"
          className={`w-3 h-3 text-cc-muted transition-transform shrink-0 ${open ? "rotate-90" : ""}`}
        >
          <path d="M6 4l4 4-4 4" />
        </svg>
        <ToolIcon type={iconType} />
        <span className="text-xs font-medium text-cc-fg">{label}</span>
        <span className="text-[10px] text-cc-muted bg-cc-hover rounded-full px-1.5 py-0.5 tabular-nums">
          {items.length}
        </span>
      </button>

      {open && (
        <div className="border-t border-cc-border px-3 py-1.5">
          {items.map((item, i) => {
            const preview = getPreview(item.name, item.input);
            return (
              <div key={item.id || i} className="flex items-center gap-2 py-1 text-xs text-cc-muted font-mono-code truncate">
                <span className="w-1 h-1 rounded-full bg-cc-muted/40 shrink-0" />
                <span className="truncate">{preview || JSON.stringify(item.input).slice(0, 80)}</span>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

function ThinkingBlock({ text }: { text: string }) {
  const normalized = text.trim();
  const compact = useIsCompact();
  const [expanded, setExpanded] = useState(false);
  const lines = normalized.split("\n");
  // Compact clamps thinking to a two-line teaser; standard keeps the original
  // eight-line preview.
  const maxLines = compact ? 2 : 8;
  const maxChars = compact ? 200 : 600;
  const isLong = lines.length > maxLines || normalized.length > maxChars;
  const displayed = isLong && !expanded
    ? lines.slice(0, maxLines).join("\n")
    : normalized;

  // Compact hides the "No thinking text captured." placeholder entirely.
  // AssistantMessage keeps a visible activity line when that leaves a message
  // with nothing else to show.
  if (compact && !normalized) return null;

  return (
    <div>
      <div className="markdown-body text-[13px] text-cc-fg/40 leading-relaxed italic">
        <Markdown
          remarkPlugins={[remarkGfm]}
          components={{
            p: ({ children }) => <p className="mb-2 last:mb-0">{children}</p>,
            ul: ({ children }) => <ul className="list-disc pl-4 mb-2 space-y-0.5">{children}</ul>,
            ol: ({ children }) => <ol className="list-decimal pl-4 mb-2 space-y-0.5">{children}</ol>,
            li: ({ children }) => <li>{children}</li>,
            code: ({ children }) => (
              <code className="px-1 py-0.5 rounded bg-cc-fg/[0.03] text-cc-fg/40 font-mono-code text-[12px] not-italic">
                {children}
              </code>
            ),
          }}
        >
          {displayed || "No thinking text captured."}
        </Markdown>
      </div>
      {isLong && !expanded && (
        <button
          onClick={() => setExpanded(true)}
          className="text-[11px] text-cc-muted/40 hover:text-cc-muted/70 cursor-pointer transition-colors"
        >
          Show more
        </button>
      )}
    </div>
  );
}
