import type { Hono } from "hono";
import { stageAttachment } from "../attachment-staging.js";
import { MAX_ATTACHMENT_BYTES } from "../ws-bridge-browser-ingest.js";
import { log } from "../logger.js";

export interface UploadRouteDeps {
  /** Working directory of a session on this host, or undefined when the session is unknown. */
  getSessionCwd: (sessionId: string) => string | undefined;
}

/**
 * POST /sessions/:id/uploads?name=<file name>   (raw bytes) → { path, size }
 *
 * Takes attachments that are too big to travel inside a WebSocket frame. The
 * file lands in the session's working directory, and the user_message that
 * follows refers to it by the returned `path`.
 */
export function registerUploadRoutes(api: Hono, deps: UploadRouteDeps): void {
  api.post("/sessions/:id/uploads", async (c) => {
    const sessionId = c.req.param("id");
    const cwd = deps.getSessionCwd(sessionId);
    if (!cwd) return c.json({ error: "Session not found" }, 404);
    // Only a type no plain HTML form can send, so another site cannot post files here.
    if (c.req.header("Content-Type") !== "application/octet-stream") {
      return c.json({ error: "Content-Type must be application/octet-stream" }, 415);
    }
    const tooLarge = () => c.json({ error: `File exceeds the limit of ${MAX_ATTACHMENT_BYTES} bytes` }, 413);
    if (Number(c.req.header("Content-Length") || 0) > MAX_ATTACHMENT_BYTES) return tooLarge();
    const bytes = new Uint8Array(await c.req.arrayBuffer());
    if (bytes.byteLength > MAX_ATTACHMENT_BYTES) return tooLarge();
    if (bytes.byteLength === 0) return c.json({ error: "File is empty" }, 400);
    try {
      const path = stageAttachment(cwd, c.req.query("name") || "attachment", bytes);
      log.info("uploads", "Stored uploaded attachment", { sessionId, size: bytes.byteLength, path });
      return c.json({ path, size: bytes.byteLength });
    } catch (err) {
      log.error("uploads", "Failed to store uploaded attachment", { sessionId, cwd, error: String(err) });
      return c.json({ error: "Could not save the file in the session's working directory" }, 500);
    }
  });
}
