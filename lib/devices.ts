/**
 * Device discovery. Everything is resolved by NAME at call time - avfoundation
 * indices shift whenever a phone, monitor or headset comes or goes.
 */
import { need } from "./paths.ts";
import { run } from "./proc.ts";

export interface Device { index: number; name: string }
export interface Devices { video: Device[]; audio: Device[] }
export interface Display { index: number; name: string; width: number; height: number; builtin: boolean; main: boolean }

/** Parse `ffmpeg -f avfoundation -list_devices true`. */
export async function listDevices(): Promise<Devices> {
  const { stderr } = await run(need("ffmpeg"), ["-hide_banner", "-f", "avfoundation", "-list_devices", "true", "-i", ""], { timeoutMs: 15_000 });
  const devices: Devices = { video: [], audio: [] };
  let section: keyof Devices | undefined;
  for (const line of stderr.split("\n")) {
    if (/AVFoundation video devices/.test(line)) section = "video";
    else if (/AVFoundation audio devices/.test(line)) section = "audio";
    else if (section) {
      const m = line.match(/\]\s+\[(\d+)\]\s+(.+?)\s*$/);
      if (m) devices[section].push({ index: Number(m[1]), name: m[2] });
    }
  }
  return devices;
}

export const screenDevice = (d: Devices, n: number) => d.video.find((v) => v.name === `Capture screen ${n}`);
export const cameraDevice = (d: Devices, name?: string) =>
  name ? d.video.find((v) => v.name.toLowerCase().includes(name.toLowerCase()))
       : d.video.find((v) => /camera/i.test(v.name) && !/desk view/i.test(v.name));
export const audioDevice = (d: Devices, name: string) =>
  isAutoMic(name) ? localMic(d) : d.audio.find((a) => a.name.toLowerCase().includes(name.toLowerCase()));

/** "auto" (or empty) means: use this Mac's own microphone, whatever it's called. */
export const isAutoMic = (name?: string) => !name || /^(auto|local|built-?in|default)$/i.test(name.trim());

const VIRTUAL_MIC = /blackhole|soundflower|loopback|zoomaudio|teams audio|aggregate|virtual|iphone|ipad/i;

/**
 * The Mac's built-in mic ("MacBook Pro Microphone", "MacBook Air Microphone",
 * "Built-in Microphone", ...). Falls back to the first real (non-virtual,
 * non-Continuity) input so recording still works on desktops with a USB mic.
 */
export function localMic(d: Devices): Device | undefined {
  return d.audio.find((a) => /(macbook|imac|mac mini|mac studio|built-?in).*microphone/i.test(a.name))
      ?? d.audio.find((a) => !VIRTUAL_MIC.test(a.name));
}

/**
 * Displays in CoreGraphics order, which is also avfoundation's
 * "Capture screen N" order and mouselog's --display order.
 */
export async function listDisplays(): Promise<Display[]> {
  const { stdout } = await run("/usr/sbin/system_profiler", ["SPDisplaysDataType", "-json"], { timeoutMs: 20_000 });
  const out: Display[] = [];
  try {
    const json = JSON.parse(stdout);
    for (const gpu of json.SPDisplaysDataType ?? []) {
      for (const d of gpu.spdisplays_ndrvs ?? []) {
        const res = String(d._spdisplays_pixels ?? d._spdisplays_resolution ?? "");
        const m = res.match(/(\d+)\s*x\s*(\d+)/);
        out.push({
          index: out.length,
          name: String(d._name ?? "Display"),
          width: m ? Number(m[1]) : 0,
          height: m ? Number(m[2]) : 0,
          builtin: /internal/i.test(String(d.spdisplays_connection_type ?? "")) || /color lcd|built-in/i.test(String(d._name)),
          main: String(d.spdisplays_main ?? "") === "spdisplays_yes",
        });
      }
    }
  } catch { /* fall through to empty */ }
  return out;
}

/**
 * Turn what the user typed into a display index.
 *   "1"            -> 1
 *   "dell"         -> the display whose name contains "dell"
 *   "mac"/"laptop"/"builtin"/"internal" -> the built-in display
 */
export function resolveScreen(arg: string | number | undefined, displays: Display[]): number {
  if (arg === undefined || arg === "") return displays.find((d) => d.main)?.index ?? 0;
  if (typeof arg === "number") return arg;
  if (/^\d+$/.test(arg)) return Number(arg);
  const q = arg.toLowerCase();
  if (/^(mac|macbook|laptop|builtin|built-in|internal)$/.test(q)) {
    const b = displays.find((d) => d.builtin);
    if (b) return b.index;
  }
  const hit = displays.find((d) => d.name.toLowerCase().includes(q));
  if (hit) return hit.index;
  throw new Error(`no display matching "${arg}". Available: ${displays.map((d) => `${d.index}=${d.name}`).join(", ") || "none"}`);
}

export const describeDisplay = (d: Display) => `${d.index}: ${d.name}${d.width ? ` (${d.width}x${d.height})` : ""}${d.builtin ? " built-in" : ""}`;
