/**
 * Environment checks and native helper builds. Used by `/demo setup`, and
 * lazily by the recorder so a fresh install works on the first `/rec`.
 */
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { audioDevice, isAutoMic, listDevices } from "./devices.ts";
import { NATIVE_BIN, NATIVE_SRC, ensureDir, which } from "./paths.ts";
import { run } from "./proc.ts";

export interface Check { ok: boolean; label: string; detail?: string; fix?: string }

const NATIVES = ["micrec", "mouselog"] as const;

/** Compile a Swift helper if its binary is missing or older than its source. */
export async function buildNative(name: (typeof NATIVES)[number]): Promise<Check> {
  const src = join(NATIVE_SRC, `${name}.swift`);
  const bin = join(ensureDir(NATIVE_BIN), name);
  if (existsSync(bin) && statSync(bin).mtimeMs >= statSync(src).mtimeMs) {
    return { ok: true, label: name, detail: "built" };
  }
  const swiftc = which("swiftc");
  if (!swiftc) return { ok: false, label: name, detail: "swiftc missing", fix: "xcode-select --install" };
  const r = await run(swiftc, ["-O", src, "-o", bin], { timeoutMs: 300_000 });
  return r.code === 0
    ? { ok: true, label: name, detail: "compiled" }
    : { ok: false, label: name, detail: r.stderr.split("\n").find((l) => /error/.test(l)) ?? "compile failed" };
}

/** Make sure both helpers exist and are not older than their source; throws with the first failure. */
export async function ensureNatives(): Promise<void> {
  for (const n of NATIVES) {
    const c = await buildNative(n);              // no-op when the binary is current
    if (!c.ok) throw new Error(`${n}: ${c.detail}${c.fix ? ` (${c.fix})` : ""}`);
  }
}

/** Full environment report. */
export async function runSetup(mic: string): Promise<Check[]> {
  const checks: Check[] = [];
  for (const tool of ["ffmpeg", "ffprobe"]) {
    const p = which(tool);
    checks.push(p ? { ok: true, label: tool, detail: p } : { ok: false, label: tool, detail: "missing", fix: "brew install ffmpeg" });
  }
  for (const n of NATIVES) checks.push(await buildNative(n));

  const blackhole = existsSync("/Library/Audio/Plug-Ins/HAL/BlackHole2ch.driver");
  checks.push({ ok: true, label: "BlackHole 2ch", detail: blackhole ? "installed (system audio available)" : "not installed - optional, only for --sys", fix: blackhole ? undefined : "brew install --cask blackhole-2ch" });

  if (which("ffmpeg")) {
    const d = await listDevices();
    const screens = d.video.filter((v) => v.name.startsWith("Capture screen"));
    checks.push(screens.length
      ? { ok: true, label: "screen capture", detail: screens.map((s) => s.name).join(", ") }
      : { ok: false, label: "screen capture", detail: "no Capture screen devices", fix: "System Settings > Privacy & Security > Screen Recording: allow your terminal" });
    const cams = d.video.filter((v) => /camera/i.test(v.name));
    checks.push({ ok: cams.length > 0, label: "camera", detail: cams.map((c) => c.name).join(", ") || "none", fix: cams.length ? undefined : "Privacy & Security > Camera" });
    const m = audioDevice(d, mic);
    checks.push(m
      ? { ok: true, label: "mic", detail: isAutoMic(mic) ? `${m.name} (auto)` : m.name }
      : { ok: false, label: "mic", detail: `"${mic}" not found; have: ${d.audio.map((a) => a.name).join(", ")}`, fix: "/demo -> Mic, or --mic <name>" });
    checks.push(await inputVolumeCheck());
  }
  return checks;
}

/**
 * Every dB lost here has to be clawed back in post, where it also lifts the
 * room noise. Compose normalises to -16 LUFS regardless, so this is a warning
 * about quality, not a blocker.
 */
async function inputVolumeCheck(): Promise<Check> {
  const osascript = which("osascript");
  if (!osascript) return { ok: true, label: "mic level", detail: "unknown (no osascript)" };
  const r = await run(osascript, ["-e", "input volume of (get volume settings)"], { timeoutMs: 5000 });
  const v = Number(r.stdout.trim());
  if (!Number.isFinite(v) || v < 0) return { ok: true, label: "mic level", detail: "unknown" };
  return v >= 85
    ? { ok: true, label: "mic level", detail: `input volume ${v}/100` }
    : { ok: false, label: "mic level", detail: `input volume only ${v}/100 - quiet source, post gain will lift room noise too`,
        fix: `osascript -e 'set volume input volume 95'` };
}

export const formatChecks = (checks: Check[]) =>
  checks.map((c) => `${c.ok ? "✓" : "✗"} ${c.label.padEnd(15)} ${c.detail ?? ""}${!c.ok && c.fix ? `\n      → ${c.fix}` : ""}`).join("\n");
