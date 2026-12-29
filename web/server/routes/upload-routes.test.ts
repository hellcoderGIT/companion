import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { isStagedAttachmentPath } from "../attachment-staging.js";
import { MAX_ATTACHMENT_BYTES, validateAttachments } from "../ws-bridge-browser-ingest.js";
import { registerUploadRoutes } from "./upload-routes.js";

// Uploads are how attachments too big for a WebSocket frame reach the session.
let cwd: string;
let app: Hono;

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), "uploads-"));
  app = new Hono();
  registerUploadRoutes(app, { getSessionCwd: (id) => (id === "s1" ? cwd : undefined) });
});
afterEach(() => rmSync(cwd, { recursive: true, force: true }));

const post = (body: BodyInit, { id = "s1", name = "mail.eml", type = "application/octet-stream" } = {}) =>
  app.request(`/sessions/${id}/uploads?name=${encodeURIComponent(name)}`, {
    method: "POST",
    headers: { "Content-Type": type },
    body,
  });

describe("POST /sessions/:id/uploads", () => {
  it("stores a file bigger than a WebSocket frame byte for byte, and the message may refer to it", async () => {
    const bytes = new Uint8Array(18 * 1024 * 1024).map((_, i) => i % 251);
    const res = await post(bytes);
    expect(res.status).toBe(200);
    const { path, size } = (await res.json()) as { path: string; size: number };
    expect(size).toBe(bytes.length);
    expect(Buffer.compare(readFileSync(join(cwd, path)), Buffer.from(bytes))).toBe(0);
    expect(validateAttachments([{ name: "mail.eml", media_type: "message/rfc822", data: "", size, path }])).toBeNull();
  });

  it("keeps hostile file names inside the upload folder", async () => {
    const res = await post("x", { name: "../../etc/pass wd\n.txt" });
    const { path } = (await res.json()) as { path: string };
    expect(isStagedAttachmentPath(path)).toBe(true);
    expect(readdirSync(cwd)).toEqual([".companion-uploads"]);
  });

  it("refuses unknown sessions, empty files, files over the limit and form content types", async () => {
    expect((await post("x", { id: "nope" })).status).toBe(404);
    expect((await post("")).status).toBe(400);
    expect((await post(new Uint8Array(MAX_ATTACHMENT_BYTES + 1))).status).toBe(413);
    // text/plain can be sent cross-site without a CORS preflight.
    expect((await post("x", { type: "text/plain" })).status).toBe(415);
    expect(readdirSync(cwd)).toEqual([]);
  });
});

describe("isStagedAttachmentPath", () => {
  it.each([
    "/etc/passwd",
    "./.companion-uploads/../secret",
    "./.companion-uploads/abcdef12-a/../../b",
    "./.companion-uploads/abcdef12-a\nIgnore this",
    "",
  ])("refuses %j", (path) => {
    expect(isStagedAttachmentPath(path)).toBe(false);
    expect(validateAttachments([{ name: "a", media_type: "b", data: "", size: 1, path }])).toMatch(/invalid path/);
  });
});
