import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { builtinModules } from "node:module";
import { join, relative } from "node:path";

// ─── Runtime dependency guard ───────────────────────────────────────────────
// `bun install -g @hellcoder/companion` installs only `dependencies`, so every
// package the server or CLI loads at runtime must be listed there. A missing
// one passes CI (devDependencies are installed for tests) but breaks the
// published package, as happened when `ws` was dropped as "unused": it is only
// required by server/codex-ws-proxy.cjs, which runs in a separate Node
// process, so nothing in the TypeScript graph pointed at it and Codex
// sessions failed with "Cannot find module 'ws'".
//
// This scans every non-test file under server/ and bin/ (including .cjs/.mjs
// helpers spawned as child processes) for bare module specifiers and checks
// each one is a builtin or a declared runtime dependency.

const WEB_ROOT = join(import.meta.dirname, "..");
const SCANNED_DIRS = ["server", "bin"];
const SOURCE_RE = /\.(?:ts|cts|mts|js|cjs|mjs)$/;
const TEST_RE = /\.(?:test|spec)\.[cm]?[jt]s$|(?:^|\/)(?:__tests__|__fixtures__|fixtures|test-utils?)(?:\/|$)/;

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const abs = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
      out.push(...sourceFiles(abs));
    } else if (SOURCE_RE.test(entry.name) && !entry.name.endsWith(".d.ts")) {
      out.push(abs);
    }
  }
  return out;
}

/** Package name of a bare specifier ("@scope/pkg/sub" → "@scope/pkg"), or null for relative/builtin ones. */
function packageOf(specifier: string): string | null {
  if (!specifier || specifier.startsWith(".") || specifier.startsWith("/")) return null;
  if (specifier.startsWith("node:") || specifier.startsWith("bun:") || specifier === "bun") return null;
  const parts = specifier.split("/");
  const name = specifier.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
  if (builtinModules.includes(name)) return null;
  return name;
}

/**
 * Bare specifiers a file loads at runtime: static imports/exports (not
 * `import type` / `export type`), side-effect imports, dynamic import() and
 * require(). Comments are stripped first so prose mentioning a module
 * doesn't count.
 */
function runtimeSpecifiers(source: string): string[] {
  const code = source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:"'`\\])\/\/.*$/gm, "$1");
  const found = new Set<string>();
  const staticRe = /^\s*(?:import|export)\s+(type\s+)?(?:[^;"'`]*?\bfrom\s*)?["']([^"']+)["']/gm;
  for (const m of code.matchAll(staticRe)) {
    if (!m[1]) found.add(m[2]);
  }
  const dynamicRe = /\b(?:require|import)\s*\(\s*["']([^"']+)["']\s*\)/g;
  for (const m of code.matchAll(dynamicRe)) found.add(m[1]);
  return [...found];
}

describe("runtimeSpecifiers", () => {
  it("finds static, side-effect, dynamic and require() loads but skips type-only imports and comments", () => {
    const src = [
      'import { Hono } from "hono";',
      'import type { Foo } from "types-only";',
      "import {",
      "  a,",
      '} from "multi-line";',
      'export { b } from "re-export";',
      'export type { C } from "type-re-export";',
      'import "side-effect";',
      'const ws = require("ws");',
      'const lazy = await import("lazy-pkg");',
      '// require("commented-out")',
      '/* import x from "block-comment"; */',
      'import { readFile } from "node:fs/promises";',
      'const url = "https://example.com"; import y from "after-url";',
    ].join("\n");
    expect(runtimeSpecifiers(src).sort()).toEqual(
      ["hono", "lazy-pkg", "multi-line", "node:fs/promises", "re-export", "side-effect", "ws"].sort(),
    );
  });

  it("maps specifiers to package names and ignores builtins and relative paths", () => {
    expect(packageOf("hono/cookie")).toBe("hono");
    expect(packageOf("@anthropic-ai/claude-agent-sdk/sub")).toBe("@anthropic-ai/claude-agent-sdk");
    expect(packageOf("fs")).toBeNull();
    expect(packageOf("node:path")).toBeNull();
    expect(packageOf("bun:sqlite")).toBeNull();
    expect(packageOf("./local.js")).toBeNull();
  });
});

describe("published runtime dependencies", () => {
  it("declares every package the server and CLI load at runtime", () => {
    const pkg = JSON.parse(readFileSync(join(WEB_ROOT, "package.json"), "utf-8")) as {
      dependencies?: Record<string, string>;
      optionalDependencies?: Record<string, string>;
      peerDependencies?: Record<string, string>;
    };
    const declared = new Set([
      ...Object.keys(pkg.dependencies ?? {}),
      ...Object.keys(pkg.optionalDependencies ?? {}),
      ...Object.keys(pkg.peerDependencies ?? {}),
    ]);

    const missing: string[] = [];
    for (const dir of SCANNED_DIRS) {
      for (const file of sourceFiles(join(WEB_ROOT, dir))) {
        const rel = relative(WEB_ROOT, file).split("\\").join("/");
        if (TEST_RE.test(rel)) continue;
        for (const spec of runtimeSpecifiers(readFileSync(file, "utf-8"))) {
          const name = packageOf(spec);
          if (name && !declared.has(name)) missing.push(`${rel} loads "${spec}"`);
        }
      }
    }
    expect(missing).toEqual([]);
  });

  it("covers the Codex WebSocket proxy, which runs outside the TypeScript graph", () => {
    // The regression this guards against: the proxy's require("ws") must be
    // seen by the scan above.
    const proxy = readFileSync(join(WEB_ROOT, "server", "codex-ws-proxy.cjs"), "utf-8");
    expect(runtimeSpecifiers(proxy)).toContain("ws");
  });
});
