import { mkdirSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { randomUUID } from "node:crypto";

export const STAGING_DIR = ".companion-uploads";

/**
 * Shape of every path `stageAttachment` hands out. Paths come back from the
 * browser and end up in the prompt, so anything else is refused (no "..", no
 * absolute paths, no line breaks).
 */
const STAGED_PATH_RE = /^\.\/\.companion-uploads\/[0-9a-f]{8}-[A-Za-z0-9._-]+$/;

export function isStagedAttachmentPath(path: unknown): path is string {
  return typeof path === "string" && path.length < 512 && STAGED_PATH_RE.test(path);
}

/**
 * Write an attachment under <cwd>/.companion-uploads/ and return the relative
 * path the model should read, e.g. "./.companion-uploads/abc12345-report.csv".
 * Throws when the file cannot be written.
 */
export function stageAttachment(cwd: string, name: string, bytes: Uint8Array): string {
  const stagingDir = join(cwd, STAGING_DIR);
  mkdirSync(stagingDir, { recursive: true });
  // Keep the end of an over-long name: that is where the extension is.
  const safeName = basename(name || "attachment").replace(/[^a-zA-Z0-9._-]/g, "_").slice(-150) || "attachment";
  const finalName = `${randomUUID().slice(0, 8)}-${safeName}`;
  writeFileSync(join(stagingDir, finalName), bytes);
  return `./${STAGING_DIR}/${finalName}`;
}
