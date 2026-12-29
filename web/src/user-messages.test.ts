// @vitest-environment jsdom
import type { MessageAttachmentData } from "./types.js";

// Small messages must keep going out at once; large files are uploaded first
// and the message follows, with its state visible in the chat.
const uploadAttachment = vi.hoisted(() => vi.fn());
const sendToSession = vi.hoisted(() => vi.fn());
vi.mock("./api.js", () => ({ api: {}, uploadAttachment }));
vi.mock("./ws.js", () => {
  let n = 0;
  return { sendToSession, createClientMessageId: () => `id-${++n}` };
});

import { useStore } from "./store.js";
import { MAX_INLINE_ATTACHMENT_BYTES, needsUpload, retryUserMessage, sendUserMessage } from "./user-messages.js";

const MB = 1024 * 1024;
const file = (size: number, name = "f.eml"): MessageAttachmentData => ({
  name,
  media_type: "message/rfc822",
  data: "QUJD",
  size,
});
const messages = () => useStore.getState().messages.get("s1") ?? [];
const settle = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => {
  uploadAttachment.mockReset();
  sendToSession.mockReset();
  useStore.getState().reset();
});

describe("sendUserMessage", () => {
  it("sends text and small attachments immediately, inside the message", () => {
    const small = file(3 * MB);
    sendUserMessage("s1", "hi", [small]);
    // Synchronous: nothing awaited before this line.
    expect(sendToSession).toHaveBeenCalledWith(
      "s1",
      expect.objectContaining({ type: "user_message", content: "hi", attachments: [small], client_msg_id: messages()[0].id }),
    );
    expect(uploadAttachment).not.toHaveBeenCalled();
    expect(messages()[0].delivery).toBeUndefined();
    expect(useStore.getState().sessionStatus.get("s1")).toBe("running");
  });

  it("uploads a large file with progress, then sends its path instead of the data", async () => {
    let finish!: (v: { path: string; size: number }) => void;
    uploadAttachment.mockImplementation((_s, att, onProgress) => {
      onProgress(att.size / 2);
      return new Promise((r) => (finish = r));
    });
    sendUserMessage("s1", "read this", [file(14 * MB)]);
    await settle();
    expect(messages()[0]).toMatchObject({ content: "read this", delivery: { state: "uploading", progress: 50 } });
    expect(sendToSession).not.toHaveBeenCalled();

    finish({ path: "./.companion-uploads/abcdef12-f.eml", size: 14 * MB });
    await settle();
    expect(sendToSession.mock.calls[0][1].attachments).toEqual([
      expect.objectContaining({ data: "", path: "./.companion-uploads/abcdef12-f.eml" }),
    ]);
    expect(messages()[0].delivery).toBeUndefined();
  });

  it("does not let a later message overtake one that is still uploading, or hold up other sessions", async () => {
    let finish!: (v: { path: string; size: number }) => void;
    uploadAttachment.mockReturnValue(new Promise((r) => (finish = r)));
    sendUserMessage("s1", "first", [file(14 * MB)]);
    sendUserMessage("s1", "second");
    sendUserMessage("s2", "elsewhere");
    await settle();
    expect(messages()[1].delivery).toEqual({ state: "waiting" });
    expect(sendToSession.mock.calls.map((c) => c[1].content)).toEqual(["elsewhere"]);
    finish({ path: "./.companion-uploads/abcdef12-f.eml", size: 1 });
    await settle();
    expect(sendToSession.mock.calls.map((c) => c[1].content)).toEqual(["elsewhere", "first", "second"]);
  });

  it("keeps a message whose upload failed, and retries it under the same id", async () => {
    uploadAttachment.mockRejectedValueOnce(new Error("offline"));
    sendUserMessage("s1", "read this", [file(14 * MB)]);
    await settle();
    const { id, delivery } = messages()[0];
    expect(delivery).toEqual({ state: "failed", error: "offline" });
    expect(sendToSession).not.toHaveBeenCalled();

    uploadAttachment.mockResolvedValueOnce({ path: "./.companion-uploads/abcdef12-f.eml", size: 1 });
    retryUserMessage(id);
    await settle();
    expect(sendToSession.mock.calls[0][1]).toMatchObject({ content: "read this", client_msg_id: id });
    expect(messages()).toHaveLength(1);
    expect(messages()[0].delivery).toBeUndefined();
  });
});

describe("needsUpload", () => {
  it("uploads only what does not fit into the message", () => {
    expect(needsUpload([file(5 * MB), file(5 * MB), file(2 * MB)])).toEqual([false, true, false]);
    expect(needsUpload([file(MAX_INLINE_ATTACHMENT_BYTES)])).toEqual([false]);
    // Base64 of the largest inline total must stay below Bun's 16 MB default frame.
    expect((MAX_INLINE_ATTACHMENT_BYTES * 4) / 3).toBeLessThan(16 * MB);
  });
});
