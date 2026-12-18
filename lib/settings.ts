/** Persistent user preferences (~/.pi/agent/pi-demo.json). */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { SETTINGS_FILE } from "./paths.ts";

export type Corner = "br" | "bl" | "tr" | "tl";

export interface Settings {
  screen: string;          // display index or name fragment ("1", "dell", "mac")
  cam: boolean;
  mic: string;             // "auto" = this Mac's built-in mic, else a device name fragment
  systemAudio: boolean;
  preset: string;
  autoCompose: boolean;
  corner: Corner;
  ring: number;            // px, 0 = none
  zoom: number;
}

export const DEFAULTS: Settings = {
  screen: "mac",
  cam: true,
  mic: "auto",
  systemAudio: false,
  preset: "x",
  autoCompose: true,
  corner: "br",
  ring: 3,
  zoom: 1.6,
};

export function loadSettings(): Settings {
  if (!existsSync(SETTINGS_FILE)) return { ...DEFAULTS };
  try { return { ...DEFAULTS, ...JSON.parse(readFileSync(SETTINGS_FILE, "utf8")) }; }
  catch { return { ...DEFAULTS }; }
}

export function saveSettings(s: Settings): void {
  mkdirSync(dirname(SETTINGS_FILE), { recursive: true });
  writeFileSync(SETTINGS_FILE, JSON.stringify(s, null, 2) + "\n");
}
