import { uploadAttachment } from "./api.js";
import { useStore } from "./store.js";
import type { MessageAttachmentData } from "./types.js";
import { createClientMessageId, sendToSession } from "./ws.js";

/**
 * Attachments travel inside the WebSocket message up to this total. Base64
 * adds a third, so this stays well under Bun's default 16 MB frame limit,
 * above which the server drops the connection together with the message.
 */
export const MAX_INLINE_ATTACHMENT_BYTES = 8 * 1024 * 1024;

/** Sends still running per session, so a message never overtakes one that is uploading. */
const queues = new Map<string, Promise<void>>();

function warnBeforeUnload(e: BeforeUnloadEvent) {
  e.preventDefault();
}

/** Which attachments fit into the message itself, in order; the others are uploaded first. */
export function needsUpload(attachments: MessageAttachmentData[]): boolean[] {
  let inline = 0;
  return attachments.map(({ size }) => {
    if (inline + size > MAX_INLINE_ATTACHMENT_BYTES) return true;
    inline += size;
    return false;
  });
}

function dispatch(sessionId: string, id: string, content: string, attachments?: MessageAttachmentData[]) {
  sendToSession(sessionId, {
    type: "user_message",
    content,
    session_id: sessionId,
    attachments,
    client_msg_id: id,
  });
  // Optimistically show the "Generating" indicator immediately so the user
  // gets feedback during the wait before the first token/event arrives — the
  // window where it's otherwise unclear whether the agent is working or died.
  // Incoming events (result / session_phase / cli_disconnected) reconcile this.
  const store = useStore.getState();
  store.setSessionStatus(sessionId, "running");
  store.setLastActivity(sessionId, Date.now());
  if (!store.streamingStartedAt.has(sessionId)) {
    store.setStreamingStats(sessionId, { startedAt: Date.now() });
  }
}

async function uploadAndDispatch(sessionId: string, id: string, content: string, attachments?: MessageAttachmentData[]) {
  const { setMessageDelivery } = useStore.getState();
  try {
    const upload = needsUpload(attachments ?? []);
    const total = (attachments ?? []).reduce((sum, a, i) => sum + (upload[i] ? a.size : 0), 0);
    const ready: MessageAttachmentData[] = [];
    let done = 0;
    let shown = -1;
    for (const [i, att] of (attachments ?? []).entries()) {
      if (!upload[i]) {
        ready.push(att);
        continue;
      }
      const report = (loaded: number) => {
        const progress = Math.min(100, Math.round(((done + Math.min(loaded, att.size)) / total) * 100));
        if (progress === shown) return;
        shown = progress;
        setMessageDelivery(sessionId, id, { state: "uploading", progress });
      };
      report(0);
      const { path } = await uploadAttachment(sessionId, att, report);
      ready.push({ ...att, data: "", path });
      done += att.size;
    }
    setMessageDelivery(sessionId, id, undefined);
    dispatch(sessionId, id, content, attachments && ready);
  } catch (err) {
    setMessageDelivery(sessionId, id, {
      state: "failed",
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

function deliver(sessionId: string, id: string, content: string, attachments?: MessageAttachmentData[]) {
  const ahead = queues.get(sessionId);
  if (!ahead && !needsUpload(attachments ?? []).includes(true)) {
    dispatch(sessionId, id, content, attachments);
    return;
  }
  useStore.getState().setMessageDelivery(sessionId, id, { state: "waiting" });
  if (queues.size === 0) window.addEventListener("beforeunload", warnBeforeUnload);
  const run = (ahead ?? Promise.resolve())
    .then(() => uploadAndDispatch(sessionId, id, content, attachments))
    .finally(() => {
      if (queues.get(sessionId) !== run) return;
      queues.delete(sessionId);
      if (queues.size === 0) window.removeEventListener("beforeunload", warnBeforeUnload);
    });
  queues.set(sessionId, run);
}

/** Show the user's message in the chat and send it, uploading large attachments first. */
export function sendUserMessage(sessionId: string, content: string, attachments?: MessageAttachmentData[]) {
  const id = createClientMessageId();
  useStore.getState().appendMessage(sessionId, {
    id,
    role: "user",
    content,
    attachments,
    timestamp: Date.now(),
  });
  deliver(sessionId, id, content, attachments);
}

/** Send a failed message again under its old id, so the server drops it if it did arrive after all. */
export function retryUserMessage(messageId: string) {
  for (const [sessionId, messages] of useStore.getState().messages) {
    const message = messages.find((m) => m.id === messageId);
    if (!message) continue;
    if (message.delivery?.state !== "failed") return;
    useStore.getState().setMessageDelivery(sessionId, messageId, undefined);
    deliver(sessionId, messageId, message.content, message.attachments);
    return;
  }
}
