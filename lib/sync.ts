/**
 * Stream alignment. Each capture process starts at a slightly different
 * moment (devices take 0.3-1.8 s to spin up), so every stream carries the
 * epoch of its first sample and compose trims them to a common start.
 *
 * Sources of truth:
 *   ffmpeg   - with -use_wallclock_as_timestamps it logs each input's first
 *              packet as "start: <epoch>"; we parse that from stderr
 *   micrec   - writes MIC_START=<epoch> from the first AVAudioEngine buffer
 *   mouselog - writes "# t0=<epoch>" as its header line
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface SyncInfo {
  screenStart?: number;
  camStart?: number;
  micStart?: number;
  sysStart?: number;
  mouseT0?: number;
  micSeconds?: number;
}

export interface Trims { screen: number; cam: number; audio: number; sys: number; clickShift: number }

/** `Input #N ... start: <epoch>` pairs from an ffmpeg log. */
export function parseInputStarts(log: string): Map<number, number> {
  const starts = new Map<number, number>();
  let current: number | undefined;
  for (const line of log.split("\n")) {
    const inp = line.match(/^Input #(\d+)/);
    if (inp) { current = Number(inp[1]); continue; }
    const st = line.match(/start: ([0-9]+\.[0-9]+)/);
    if (st && current !== undefined) { starts.set(current, Number(st[1])); current = undefined; }
  }
  return starts;
}

/** KEY=value files written by micrec. */
export function parseKeyValues(text: string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const line of text.split("\n")) {
    const m = line.match(/^([A-Z_]+)=([0-9.]+)/);
    if (m) out[m[1]] = Number(m[2]);
  }
  return out;
}

export function mouseT0(log: string): number | undefined {
  const m = log.match(/^# t0=([0-9.]+)/m);
  return m ? Number(m[1]) : undefined;
}

/** Trim each stream so they all begin when the LAST one came alive. */
export function computeTrims(s: SyncInfo, useCam: boolean, useSys: boolean): Trims {
  const none: Trims = { screen: 0, cam: 0, audio: 0, sys: 0, clickShift: 0 };
  if (s.screenStart === undefined || s.micStart === undefined) return none;
  const starts = [s.screenStart, s.micStart];
  if (useCam && s.camStart !== undefined) starts.push(s.camStart);
  if (useSys && s.sysStart !== undefined) starts.push(s.sysStart);
  const base = Math.max(...starts);
  return {
    screen: base - s.screenStart,
    cam: useCam && s.camStart !== undefined ? base - s.camStart : 0,
    audio: base - s.micStart,
    sys: useSys && s.sysStart !== undefined ? base - s.sysStart : 0,
    clickShift: s.mouseT0 !== undefined ? s.mouseT0 - base : 0,
  };
}

export const syncFile = (session: string) => join(session, "sync.json");

export function writeSync(session: string, info: SyncInfo): void {
  writeFileSync(syncFile(session), JSON.stringify(info, null, 2) + "\n");
}

export function readSync(session: string): SyncInfo {
  const p = syncFile(session);
  if (existsSync(p)) {
    try { return JSON.parse(readFileSync(p, "utf8")); } catch { /* rebuild below */ }
  }
  return recoverSync(session);
}

const readText = (p: string) => (existsSync(p) ? readFileSync(p, "utf8") : "");

/**
 * Rebuild sync info from the raw logs every capture process leaves behind.
 * Used by stop(), and by compose for sessions that never got a clean stop
 * (pi crashed or was killed mid-recording), which have no sync.json.
 */
export function recoverSync(session: string, hasCam = existsSync(join(session, "cam.mov"))): SyncInfo {
  const starts = parseInputStarts(readText(join(session, "record.log")));
  const mic = parseKeyValues(readText(join(session, "mic.sync")));
  const sys = parseKeyValues(readText(join(session, "sys.sync")));
  return {
    screenStart: starts.get(0),
    camStart: hasCam ? starts.get(1) : undefined,
    micStart: mic.MIC_START,
    micSeconds: mic.MIC_SECONDS,
    sysStart: sys.MIC_START,
    mouseT0: mouseT0(readText(join(session, "mouse.log"))),
  };
}
