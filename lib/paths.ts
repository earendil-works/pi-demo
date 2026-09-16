/**
 * Where things live: external binaries (ffmpeg, swiftc), our compiled native
 * helpers, and the sessions root. pi may be launched from a shell whose PATH
 * predates Homebrew, so we search the usual suspects explicitly.
 */
import { accessSync, constants, existsSync, mkdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const PACKAGE_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
export const NATIVE_SRC = join(PACKAGE_ROOT, "native");
export const NATIVE_BIN = join(NATIVE_SRC, "bin");
export const SESSIONS_ROOT = join(homedir(), "Movies", "demos");
export const SETTINGS_FILE = join(homedir(), ".pi", "agent", "pi-demo.json");

const SEARCH_DIRS = [
  ...(process.env.PATH ?? "").split(":"),
  "/opt/homebrew/bin",
  "/usr/local/bin",
  join(homedir(), ".local", "bin"),
  "/usr/bin",
];

const cache = new Map<string, string | undefined>();

/** Find an executable by name; undefined if absent. Cached per process. */
export function which(name: string): string | undefined {
  if (cache.has(name)) return cache.get(name);
  let found: string | undefined;
  for (const dir of SEARCH_DIRS) {
    if (!dir) continue;
    const p = join(dir, name);
    try {
      accessSync(p, constants.X_OK);
      if (statSync(p).isFile()) { found = p; break; }
    } catch { /* keep looking */ }
  }
  cache.set(name, found);
  return found;
}

/** Like which(), but throws with a helpful hint. */
export function need(name: string, hint = `brew install ${name}`): string {
  const p = which(name);
  if (!p) throw new Error(`${name} not found. Install it with: ${hint}`);
  return p;
}

/** Path to a compiled native helper (micrec, mouselog); undefined if not built. */
export function nativeBin(name: string): string | undefined {
  const p = join(NATIVE_BIN, name);
  return existsSync(p) ? p : undefined;
}

export function ensureDir(p: string): string {
  mkdirSync(p, { recursive: true });
  return p;
}
