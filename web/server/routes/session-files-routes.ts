import type { Hono } from "hono";
import { existsSync } from "node:fs";
import {
  deleteSessionFile,
  isSessionFilesEnabled,
  isValidSessionId,
  listSessionFiles,
  resolveSessionFile,
  securityHeadersFor,
  sessionFilesDir,
  typeInfoForPath,
  type SessionFileEntry,
} from "../session-files.js";

export interface SessionFilesRouteDeps {
  /** True when the Companion session exists (live or persisted). */
  sessionExists: (sessionId: string) => boolean;
  /** Called after a delete so open browsers refresh immediately. */
  onChanged?: (sessionId: string, files: SessionFileEntry[]) => void;
}

const RAW_MARKER = "/files/raw/";

/** RFC 6266 / 5987 Content-Disposition with a safe ASCII fallback. */
export function contentDisposition(type: "inline" | "attachment", filename: string): string {
  const ascii = filename.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
  // RFC 5987 attr-chars exclude ' ( ) * which encodeURIComponent leaves raw;
  // a browser may drop a filename* that contains them.
  const encoded = encodeURIComponent(filename).replace(
    /['()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `${type}; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

/** Parse a single-range "bytes=a-b" header. Returns null for absent/unsupported. */
export function parseRange(header: string | undefined, size: number): { start: number; end: number } | "invalid" | null {
  if (!header) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m) return null; // multi-range or other units: serve the full body
  const [, startStr, endStr] = m;
  if (!startStr && !endStr) return "invalid";
  let start: number;
  let end: number;
  if (!startStr) {
    // Suffix range: last N bytes
    const n = Number(endStr);
    if (n === 0) return "invalid";
    start = Math.max(0, size - n);
    end = size - 1;
  } else {
    start = Number(startStr);
    end = endStr ? Math.min(Number(endStr), size - 1) : size - 1;
  }
  if (start > end || start >= size) return "invalid";
  return { start, end };
}

/**
 * Per-session file "outbox" (see session-files.ts):
 *   GET    /sessions/:id/files              → { files: SessionFileEntry[] }
 *   GET    /sessions/:id/files/raw/<path>   → file bytes (?download=1 → attachment)
 *   DELETE /sessions/:id/files?path=<path>  → { ok, files }
 *
 * The raw route uses a path (not a query param) so relative links inside an
 * HTML report (<img src="chart.png">) resolve to sibling files.
 */
export function registerSessionFilesRoutes(api: Hono, deps: SessionFilesRouteDeps): void {
  const knownSession = (id: string): boolean =>
    isValidSessionId(id) && (deps.sessionExists(id) || existsSync(sessionFilesDir(id)));

  api.get("/sessions/:id/files", async (c) => {
    const id = c.req.param("id");
    if (!knownSession(id)) return c.json({ error: "Session not found" }, 404);
    if (!isSessionFilesEnabled()) return c.json({ enabled: false, files: [] });
    const files = await listSessionFiles(id);
    return c.json({ enabled: true, files });
  });

  api.get("/sessions/:id/files/raw/*", async (c) => {
    const id = c.req.param("id");
    if (!knownSession(id)) return c.json({ error: "Session not found" }, 404);

    const reqPath = c.req.path;
    const idx = reqPath.indexOf(RAW_MARKER);
    if (idx < 0) return c.json({ error: "Not found" }, 404);
    let relPath: string;
    try {
      relPath = reqPath
        .slice(idx + RAW_MARKER.length)
        .split("/")
        .map((s) => decodeURIComponent(s))
        .join("/");
    } catch {
      return c.json({ error: "Bad path" }, 400);
    }

    const resolved = await resolveSessionFile(id, relPath);
    if (!resolved) return c.json({ error: "File not found" }, 404);

    const { mime } = typeInfoForPath(relPath);
    const isText = mime.startsWith("text/") || mime === "application/json" || mime === "application/x-ndjson" || mime === "application/geo+json";
    const name = relPath.split("/").pop() || "file";
    const download = c.req.query("download") === "1";

    const headers: Record<string, string> = {
      ...securityHeadersFor(relPath),
      "Content-Type": isText ? `${mime}; charset=utf-8` : mime,
      "Content-Disposition": contentDisposition(download ? "attachment" : "inline", name),
      // Files are rewritten in place by the model, so never serve stale bytes.
      "Cache-Control": "no-store",
      "Accept-Ranges": "bytes",
      "Last-Modified": new Date(resolved.mtime).toUTCString(),
    };

    const file = Bun.file(resolved.abs);
    const range = parseRange(c.req.header("Range"), resolved.size);
    if (range === "invalid") {
      return new Response(null, { status: 416, headers: { ...headers, "Content-Range": `bytes */${resolved.size}` } });
    }
    // A range covering the whole file is just a normal 200.
    if (range && !(range.start === 0 && range.end === resolved.size - 1)) {
      return new Response(file.slice(range.start, range.end + 1), {
        status: 206,
        headers: {
          ...headers,
          "Content-Range": `bytes ${range.start}-${range.end}/${resolved.size}`,
          "Content-Length": String(range.end - range.start + 1),
        },
      });
    }
    return new Response(file, { status: 200, headers: { ...headers, "Content-Length": String(resolved.size) } });
  });

  api.delete("/sessions/:id/files", async (c) => {
    const id = c.req.param("id");
    if (!knownSession(id)) return c.json({ error: "Session not found" }, 404);
    const relPath = c.req.query("path") ?? "";
    let deleted = false;
    try {
      deleted = await deleteSessionFile(id, relPath);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : "Delete failed" }, 500);
    }
    if (!deleted) return c.json({ error: "File not found" }, 404);
    const files = await listSessionFiles(id);
    deps.onChanged?.(id, files);
    return c.json({ ok: true, files });
  });
}
