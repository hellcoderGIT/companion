import { vi, describe, it, expect, beforeEach, afterEach, afterAll } from "vitest";

// ─── Isolated files root ────────────────────────────────────────────────────
// session-files.ts reads COMPANION_SESSION_FILES_ROOT at import time, so point
// it at a temp dir before anything imports it. Never touches ~/.companion.
const filesRoot = await vi.hoisted(async () => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "session-files-routes-test-")));
  process.env.COMPANION_SESSION_FILES_ROOT = root;
  return root;
});

// deleteSessionFile is wrapped (real implementation by default) so a test can
// make it throw and exercise the route's 500 path.
const deleteOverride = vi.hoisted(() => ({ impl: null as null | (() => Promise<boolean>) }));
vi.mock("../session-files.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../session-files.js")>();
  return {
    ...actual,
    deleteSessionFile: (sessionId: string, relPath: string) =>
      deleteOverride.impl ? deleteOverride.impl() : actual.deleteSessionFile(sessionId, relPath),
  };
});

import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { contentDisposition, parseRange, registerSessionFilesRoutes } from "./session-files-routes.js";
import type { SessionFileEntry } from "../session-files.js";
import { WrittenFilesIndex } from "../session-written-files.js";

// ─── Bun.file stub ──────────────────────────────────────────────────────────
// Vitest runs under Node, where the Bun global doesn't exist. The raw route
// only needs Bun.file(path) → a Blob it can slice() and hand to Response.
vi.stubGlobal("Bun", {
  file: (path: string) => new Blob([readFileSync(path)]),
});

// ─── Helpers ────────────────────────────────────────────────────────────────

const LIVE = "live-session";

function put(sessionId: string, rel: string, content: string | Buffer = "x", mtimeMs?: number): string {
  const abs = join(filesRoot, sessionId, rel);
  mkdirSync(join(abs, ".."), { recursive: true });
  writeFileSync(abs, content);
  if (mtimeMs !== undefined) utimesSync(abs, new Date(mtimeMs), new Date(mtimeMs));
  return abs;
}

let app: Hono;
let sessionExists: ReturnType<typeof vi.fn<(id: string) => boolean>>;
let onChanged: ReturnType<typeof vi.fn<(id: string, files: SessionFileEntry[]) => void>>;

beforeEach(() => {
  sessionExists = vi.fn((id: string) => id === LIVE);
  onChanged = vi.fn();
  app = new Hono();
  registerSessionFilesRoutes(app, { sessionExists, onChanged });
});

afterEach(() => {
  vi.unstubAllEnvs();
  deleteOverride.impl = null;
  for (const name of readdirSync(filesRoot)) {
    rmSync(join(filesRoot, name), { recursive: true, force: true });
  }
});

afterAll(() => {
  rmSync(filesRoot, { recursive: true, force: true });
  delete process.env.COMPANION_SESSION_FILES_ROOT;
  vi.unstubAllGlobals();
});

// ─── contentDisposition ─────────────────────────────────────────────────────

describe("contentDisposition", () => {
  it("emits both a plain filename and an RFC 5987 filename* for ASCII names", () => {
    expect(contentDisposition("inline", "report.pdf")).toBe(
      `inline; filename="report.pdf"; filename*=UTF-8''report.pdf`,
    );
    expect(contentDisposition("attachment", "my report.csv")).toBe(
      `attachment; filename="my report.csv"; filename*=UTF-8''my%20report.csv`,
    );
  });

  it("replaces non-ASCII, quotes and backslashes in the fallback but keeps them in filename*", () => {
    // The quoted fallback must not let a model-chosen name break out of the
    // quotes; the UTF-8 form carries the real name for modern browsers.
    expect(contentDisposition("inline", 'Grüße "q"\\x.txt')).toBe(
      `inline; filename="Gr__e _q__x.txt"; filename*=UTF-8''${encodeURIComponent('Grüße "q"\\x.txt')}`,
    );
  });
});

describe("contentDisposition RFC 5987 encoding", () => {
  it("percent-encodes ' ( ) * in filename*, which encodeURIComponent leaves raw", () => {
    // Those characters aren't valid attr-chars, and a browser may then ignore
    // filename* and fall back to the underscored ASCII name.
    expect(contentDisposition("attachment", "don't (final)*.txt")).toBe(
      `attachment; filename="don't (final)*.txt"; filename*=UTF-8''don%27t%20%28final%29%2A.txt`,
    );
  });
});

// ─── parseRange ─────────────────────────────────────────────────────────────

describe("parseRange", () => {
  it("returns null when no header is sent", () => {
    expect(parseRange(undefined, 100)).toBeNull();
    expect(parseRange("", 100)).toBeNull();
  });

  it("returns null for unsupported forms so the full body is served", () => {
    // Multi-range and non-byte units are legal HTTP but deliberately unsupported.
    expect(parseRange("bytes=0-1,5-6", 100)).toBeNull();
    expect(parseRange("items=0-1", 100)).toBeNull();
    expect(parseRange("bytes=abc", 100)).toBeNull();
  });

  it("parses closed, open-ended and suffix ranges", () => {
    expect(parseRange("bytes=0-9", 100)).toEqual({ start: 0, end: 9 });
    expect(parseRange(" bytes=10- ", 100)).toEqual({ start: 10, end: 99 });
    expect(parseRange("bytes=-10", 100)).toEqual({ start: 90, end: 99 });
  });

  it("clamps an end past EOF and a suffix longer than the file", () => {
    expect(parseRange("bytes=50-1000", 100)).toEqual({ start: 50, end: 99 });
    expect(parseRange("bytes=-500", 100)).toEqual({ start: 0, end: 99 });
  });

  it("flags unsatisfiable ranges as invalid", () => {
    expect(parseRange("bytes=-", 100)).toBe("invalid");
    expect(parseRange("bytes=-0", 100)).toBe("invalid");
    expect(parseRange("bytes=20-10", 100)).toBe("invalid");
    expect(parseRange("bytes=100-", 100)).toBe("invalid");
    // Any range on an empty file is unsatisfiable.
    expect(parseRange("bytes=0-", 0)).toBe("invalid");
    expect(parseRange("bytes=-5", 0)).toBe("invalid");
  });
});

// ─── GET /sessions/:id/files ────────────────────────────────────────────────

describe("GET /sessions/:id/files", () => {
  it("404s for an unknown session with no files folder", async () => {
    const res = await app.request("/sessions/unknown/files");
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "Session not found" });
  });

  it("404s for an invalid session id without consulting sessionExists", async () => {
    // The id regex is the first gate, so a path-like id never reaches the fs.
    const res = await app.request("/sessions/bad.id/files");
    expect(res.status).toBe(404);
    expect(sessionExists).not.toHaveBeenCalled();
  });

  it("returns an empty listing for a live session whose folder doesn't exist yet", async () => {
    const res = await app.request(`/sessions/${LIVE}/files`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ enabled: true, files: [] });
  });

  it("lists files newest first", async () => {
    put(LIVE, "old.txt", "old", 1_000_000);
    put(LIVE, "charts/new.png", Buffer.from([1, 2]), 2_000_000);
    const res = await app.request(`/sessions/${LIVE}/files`);
    const body = (await res.json()) as { enabled: boolean; files: SessionFileEntry[] };
    expect(body.enabled).toBe(true);
    expect(body.files.map((f) => f.path)).toEqual(["charts/new.png", "old.txt"]);
    expect(body.files[0]).toMatchObject({ name: "new.png", dir: "charts", size: 2, kind: "image" });
  });

  it("treats a session as known when only its files folder exists (e.g. after restart)", async () => {
    // sessionExists() is false, but the folder on disk proves the session existed.
    put("persisted-only", "a.txt");
    const res = await app.request("/sessions/persisted-only/files");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { files: SessionFileEntry[] };
    expect(body.files.map((f) => f.path)).toEqual(["a.txt"]);
  });

  it("reports enabled:false with no files when the feature is disabled", async () => {
    put(LIVE, "a.txt");
    vi.stubEnv("COMPANION_SESSION_FILES", "0");
    const res = await app.request(`/sessions/${LIVE}/files`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ enabled: false, files: [] });
  });
});

// ─── GET /sessions/:id/files/raw/<path> ─────────────────────────────────────

describe("GET /sessions/:id/files/raw/*", () => {
  it("404s for an unknown session", async () => {
    const res = await app.request("/sessions/unknown/files/raw/a.txt");
    expect(res.status).toBe(404);
  });

  it("serves a text file inline with charset, sandbox CSP, nosniff and no-store", async () => {
    put(LIVE, "notes.txt", "hello world", 1_700_000_000_000);
    const res = await app.request(`/sessions/${LIVE}/files/raw/notes.txt`);
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("text/plain; charset=utf-8");
    expect(res.headers.get("Content-Security-Policy")).toBe("sandbox");
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    // Models rewrite files in place, so caching would show stale bytes.
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(res.headers.get("Accept-Ranges")).toBe("bytes");
    expect(res.headers.get("Content-Length")).toBe("11");
    expect(res.headers.get("Last-Modified")).toBe(new Date(1_700_000_000_000).toUTCString());
    expect(res.headers.get("Content-Disposition")).toBe(`inline; filename="notes.txt"; filename*=UTF-8''notes.txt`);
    expect(await res.text()).toBe("hello world");
  });

  it.each([
    ["data.json", "application/json; charset=utf-8"],
    ["events.jsonl", "application/x-ndjson; charset=utf-8"],
    ["map.geojson", "application/geo+json; charset=utf-8"],
    ["table.csv", "text/csv; charset=utf-8"],
    ["chart.png", "image/png"],
    ["blob.bin", "application/octet-stream"],
  ])("sets Content-Type for %s to %s", async (name, contentType) => {
    // Text-like kinds (including JSON flavours) get an explicit UTF-8 charset;
    // binary types never do.
    put(LIVE, name, "{}");
    const res = await app.request(`/sessions/${LIVE}/files/raw/${name}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe(contentType);
  });

  it("serves HTML with a script-enabled opaque-origin sandbox", async () => {
    put(LIVE, "report.html", "<h1>hi</h1>");
    const res = await app.request(`/sessions/${LIVE}/files/raw/report.html`);
    expect(res.headers.get("Content-Type")).toBe("text/html; charset=utf-8");
    const csp = res.headers.get("Content-Security-Policy")!;
    expect(csp).toContain("allow-scripts");
    expect(csp).not.toContain("allow-same-origin");
  });

  it("serves SVG with the strict default-src 'none' policy and PDF with no CSP", async () => {
    put(LIVE, "logo.svg", "<svg/>");
    put(LIVE, "doc.pdf", "%PDF-1.4");
    const svg = await app.request(`/sessions/${LIVE}/files/raw/logo.svg`);
    expect(svg.headers.get("Content-Security-Policy")).toContain("default-src 'none'");
    const pdf = await app.request(`/sessions/${LIVE}/files/raw/doc.pdf`);
    expect(pdf.headers.get("Content-Type")).toBe("application/pdf");
    // Chrome's PDF viewer refuses sandboxed documents.
    expect(pdf.headers.get("Content-Security-Policy")).toBeNull();
    expect(pdf.headers.get("X-Content-Type-Options")).toBe("nosniff");
  });

  it("uses Content-Disposition: attachment with ?download=1", async () => {
    put(LIVE, "export.csv", "a,b");
    const res = await app.request(`/sessions/${LIVE}/files/raw/export.csv?download=1`);
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Disposition")).toMatch(/^attachment; filename="export.csv"/);
  });

  it("serves nested paths so relative links in HTML reports resolve", async () => {
    put(LIVE, "report/img/chart.png", Buffer.from([9, 8, 7]));
    const res = await app.request(`/sessions/${LIVE}/files/raw/report/img/chart.png`);
    expect(res.status).toBe(200);
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(new Uint8Array([9, 8, 7]));
    expect(res.headers.get("Content-Disposition")).toContain(`filename="chart.png"`);
  });

  it("decodes percent-encoded and Unicode segments", async () => {
    put(LIVE, "my report.txt", "spaces");
    put(LIVE, "Grüße.txt", "umlauts");
    put(LIVE, "100%.txt", "percent");
    const spaced = await app.request(`/sessions/${LIVE}/files/raw/my%20report.txt`);
    expect(await spaced.text()).toBe("spaces");
    const unicode = await app.request(`/sessions/${LIVE}/files/raw/${encodeURIComponent("Grüße.txt")}`);
    expect(unicode.status).toBe(200);
    expect(await unicode.text()).toBe("umlauts");
    expect(unicode.headers.get("Content-Disposition")).toContain(`filename*=UTF-8''Gr%C3%BC%C3%9Fe.txt`);
    // A literal "%" in a name must not be double-decoded.
    const percent = await app.request(`/sessions/${LIVE}/files/raw/100%25.txt`);
    expect(percent.status).toBe(200);
    expect(await percent.text()).toBe("percent");
  });

  it("returns 400 for a malformed percent-encoding", async () => {
    put(LIVE, "a.txt");
    const res = await app.request(`/sessions/${LIVE}/files/raw/%E0%A4%A`);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "Bad path" });
  });

  it("returns 206 with Content-Range for a partial byte range", async () => {
    // Media elements seek with Range requests.
    put(LIVE, "clip.mp4", "0123456789");
    const res = await app.request(`/sessions/${LIVE}/files/raw/clip.mp4`, { headers: { Range: "bytes=2-5" } });
    expect(res.status).toBe(206);
    expect(res.headers.get("Content-Range")).toBe("bytes 2-5/10");
    expect(res.headers.get("Content-Length")).toBe("4");
    expect(await res.text()).toBe("2345");
  });

  it("supports suffix ranges (last N bytes)", async () => {
    put(LIVE, "clip.mp4", "0123456789");
    const res = await app.request(`/sessions/${LIVE}/files/raw/clip.mp4`, { headers: { Range: "bytes=-3" } });
    expect(res.status).toBe(206);
    expect(res.headers.get("Content-Range")).toBe("bytes 7-9/10");
    expect(await res.text()).toBe("789");
  });

  it("answers a range covering the whole file with a plain 200", async () => {
    put(LIVE, "clip.mp4", "0123456789");
    const res = await app.request(`/sessions/${LIVE}/files/raw/clip.mp4`, { headers: { Range: "bytes=0-" } });
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Range")).toBeNull();
    expect(res.headers.get("Content-Length")).toBe("10");
    expect(await res.text()).toBe("0123456789");
  });

  it("returns 416 with bytes */size for an unsatisfiable range", async () => {
    put(LIVE, "clip.mp4", "0123456789");
    const res = await app.request(`/sessions/${LIVE}/files/raw/clip.mp4`, { headers: { Range: "bytes=50-" } });
    expect(res.status).toBe(416);
    expect(res.headers.get("Content-Range")).toBe("bytes */10");
    // Security headers still apply to the error response.
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
  });

  it("ignores multi-range requests and serves the full body", async () => {
    put(LIVE, "clip.mp4", "0123456789");
    const res = await app.request(`/sessions/${LIVE}/files/raw/clip.mp4`, { headers: { Range: "bytes=0-1,4-5" } });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("0123456789");
  });

  it.each([
    ["encoded traversal", "..%2F..%2Fetc%2Fpasswd"],
    ["encoded traversal in a later segment", "sub/..%2F..%2Fsecret.txt"],
    ["encoded backslash", "sub%5Ca.txt"],
    ["encoded NUL", "a.txt%00"],
    ["hidden file", ".env"],
    ["hidden folder", ".git/config"],
    ["missing file", "missing.txt"],
    ["directory", "sub"],
  ])("404s for %s", async (_label, rawPath) => {
    // Every rejected path looks the same to the client: not found.
    put(LIVE, "a.txt");
    put(LIVE, "sub/a.txt");
    put(LIVE, ".env", "SECRET=1");
    put(LIVE, ".git/config");
    put("other-session", "secret.txt", "other");
    const res = await app.request(`/sessions/${LIVE}/files/raw/${rawPath}`);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "File not found" });
  });
});

// ─── DELETE /sessions/:id/files?path= ───────────────────────────────────────

describe("DELETE /sessions/:id/files", () => {
  it("404s for an unknown session", async () => {
    const res = await app.request("/sessions/unknown/files?path=a.txt", { method: "DELETE" });
    expect(res.status).toBe(404);
    expect(onChanged).not.toHaveBeenCalled();
  });

  it("deletes the file, returns the new listing and notifies onChanged", async () => {
    // onChanged lets the server push the fresh listing to every open browser.
    put(LIVE, "gone.txt");
    put(LIVE, "kept.txt");
    const res = await app.request(`/sessions/${LIVE}/files?path=gone.txt`, { method: "DELETE" });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; files: SessionFileEntry[] };
    expect(body.ok).toBe(true);
    expect(body.files.map((f) => f.path)).toEqual(["kept.txt"]);
    expect(existsSync(join(filesRoot, LIVE, "gone.txt"))).toBe(false);
    expect(onChanged).toHaveBeenCalledTimes(1);
    expect(onChanged.mock.calls[0][0]).toBe(LIVE);
    expect(onChanged.mock.calls[0][1].map((f) => f.path)).toEqual(["kept.txt"]);
  });

  it("deletes nested files (URL-encoded path query)", async () => {
    put(LIVE, "a/b/c.txt");
    const res = await app.request(`/sessions/${LIVE}/files?path=${encodeURIComponent("a/b/c.txt")}`, { method: "DELETE" });
    expect(res.status).toBe(200);
    expect(existsSync(join(filesRoot, LIVE, "a"))).toBe(false);
  });

  it.each([
    ["missing path param", ""],
    ["missing file", "?path=nope.txt"],
    ["traversal", `?path=${encodeURIComponent("../other-session/secret.txt")}`],
    ["hidden file", "?path=.env"],
  ])("404s for %s and leaves files alone", async (_label, query) => {
    put(LIVE, ".env");
    put("other-session", "secret.txt");
    const res = await app.request(`/sessions/${LIVE}/files${query}`, { method: "DELETE" });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "File not found" });
    expect(onChanged).not.toHaveBeenCalled();
    expect(existsSync(join(filesRoot, LIVE, ".env"))).toBe(true);
    expect(existsSync(join(filesRoot, "other-session", "secret.txt"))).toBe(true);
  });

  it("returns 500 with the error message when the delete throws", async () => {
    put(LIVE, "a.txt");
    deleteOverride.impl = () => Promise.reject(new Error("EBUSY: resource busy"));
    const res = await app.request(`/sessions/${LIVE}/files?path=a.txt`, { method: "DELETE" });
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "EBUSY: resource busy" });
    expect(onChanged).not.toHaveBeenCalled();
  });

  it("returns a generic 500 message for non-Error throws", async () => {
    put(LIVE, "a.txt");
    deleteOverride.impl = () => Promise.reject("boom");
    const res = await app.request(`/sessions/${LIVE}/files?path=a.txt`, { method: "DELETE" });
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "Delete failed" });
  });

  it("works without an onChanged callback", async () => {
    // onChanged is optional in the deps.
    const bare = new Hono();
    registerSessionFilesRoutes(bare, { sessionExists: () => true });
    put("any-session", "a.txt");
    const res = await bare.request("/sessions/any-session/files?path=a.txt", { method: "DELETE" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, files: [] });
  });
});

// ─── Files written elsewhere ────────────────────────────────────────────────
// The session's tools wrote these outside its folder (session-written-files.ts).
// They're listed after the folder files with an absolute path, served by
// their own raw route, and DELETE only drops them from the list.

describe("files written elsewhere", () => {
  let outDir: string;
  let writtenApp: Hono;
  let index: WrittenFilesIndex;

  beforeEach(() => {
    outDir = realpathSync(mkdtempSync(join(tmpdir(), "session-files-routes-out-")));
    // Accept temp-dir paths (the default filter skips /tmp) and show all.
    index = new WrittenFilesIndex({
      storeDir: join(outDir, ".index"),
      classify: async () => "show",
      isCandidate: () => true,
    });
    writtenApp = new Hono();
    registerSessionFilesRoutes(writtenApp, { sessionExists, onChanged, writtenIndex: index });
  });

  afterEach(() => {
    rmSync(outDir, { recursive: true, force: true });
  });

  function writeOut(rel: string, content = "x"): string {
    const abs = join(outDir, rel);
    mkdirSync(join(abs, ".."), { recursive: true });
    writeFileSync(abs, content);
    return abs;
  }

  it("lists written files after the session folder files", async () => {
    put(LIVE, "own.md");
    const report = writeOut("playground/report.csv", "a,b\n");
    await index.record(LIVE, [report], Date.now() - 5_000);
    const res = await writtenApp.request(`/sessions/${LIVE}/files`);
    const body = (await res.json()) as { files: SessionFileEntry[] };
    expect(body.files.map((f) => [f.path, f.origin])).toEqual([
      ["own.md", undefined],
      [report, "written"],
    ]);
  });

  it("serves an indexed file with the same safe headers as folder files", async () => {
    const page = writeOut("playground/My Report.html", "<h1>hi</h1>");
    await index.record(LIVE, [page], Date.now() - 5_000);
    const url = `/sessions/${LIVE}/files/written/raw/${page.slice(1).split("/").map(encodeURIComponent).join("/")}`;
    const res = await writtenApp.request(url);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("<h1>hi</h1>");
    expect(res.headers.get("Content-Type")).toBe("text/html; charset=utf-8");
    expect(res.headers.get("Content-Security-Policy")).toMatch(/^sandbox allow-scripts/);
    expect(res.headers.get("Content-Disposition")).toContain(`filename*=UTF-8''My%20Report.html`);

    const dl = await writtenApp.request(`${url}?download=1`, { headers: { Range: "bytes=0-3" } });
    expect(dl.status).toBe(206);
    expect(await dl.text()).toBe("<h1>");
    expect(dl.headers.get("Content-Disposition")).toMatch(/^attachment;/);
  });

  it("never serves paths the session didn't write", async () => {
    // The route must not become a read-anything endpoint.
    const tracked = writeOut("a.md");
    const other = writeOut("secret.txt", "nope");
    await index.record(LIVE, [tracked], Date.now() - 5_000);
    for (const path of [other, `${outDir}/sub/../secret.txt`, "/etc/passwd"]) {
      const res = await writtenApp.request(`/sessions/${LIVE}/files/written/raw${path}`);
      expect(res.status).toBe(404);
    }
    // Another session can't read this session's written file either.
    sessionExists.mockImplementation(() => true);
    expect((await writtenApp.request(`/sessions/other/files/written/raw${tracked}`)).status).toBe(404);
  });

  it("404s for unknown sessions and 400s for malformed encodings", async () => {
    expect((await writtenApp.request("/sessions/unknown/files/written/raw/x/a.md")).status).toBe(404);
    const res = await writtenApp.request(`/sessions/${LIVE}/files/written/raw/x/%E0%A4%A.md`);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "Bad path" });
  });

  it("DELETE with an absolute path only removes the entry from the list", async () => {
    const report = writeOut("playground/report.csv");
    await index.record(LIVE, [report], Date.now() - 5_000);
    const res = await writtenApp.request(`/sessions/${LIVE}/files?path=${encodeURIComponent(report)}`, { method: "DELETE" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, files: [] });
    // The user's file stays where it is.
    expect(existsSync(report)).toBe(true);
    expect(onChanged).toHaveBeenCalledWith(LIVE, []);
    // A second remove finds nothing.
    const again = await writtenApp.request(`/sessions/${LIVE}/files?path=${encodeURIComponent(report)}`, { method: "DELETE" });
    expect(again.status).toBe(404);
  });
});
