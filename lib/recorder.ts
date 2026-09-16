/**
 * The capture supervisor. Three independent processes, one session folder:
 *
 *   ffmpeg   -> screen.mov, cam.mov     video only (avfoundation)
 *   micrec   -> audio.wav, mic.sync     mic, via AVAudioEngine (never drops)
 *   micrec   -> sys.wav,   sys.sync     BlackHole 2ch, only with systemAudio
 *   mouselog -> mouse.log               click timestamps for auto-zoom
 *
 * Rules, each learned from a broken recording:
 *   - never put the mic in the ffmpeg command: its avfoundation audio reader
 *     holds one buffer and drops ~10% of samples; and opening a video device
 *     after an audio device kills the audio session outright
 *   - never use aresample=async on wallclock-stamped audio - it shreds it
 *   - avfoundation screen capture is VFR with a 1000k timebase; force CFR
 *   - start audio AFTER ffmpeg has opened its devices
 *   - resolve devices by name; indices shift when hardware comes and goes
 */
import { type ChildProcess, spawn } from "node:child_process";
import { closeSync, createWriteStream, existsSync, mkdirSync, openSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { audioDevice, cameraDevice, listDevices, screenDevice } from "./devices.ts";
import { SESSIONS_ROOT, nativeBin, need } from "./paths.ts";
import { run, sleep, stopGracefully } from "./proc.ts";
import { ensureNatives } from "./setup.ts";
import { type SyncInfo, mouseT0, parseInputStarts, parseKeyValues, writeSync } from "./sync.ts";

export interface RecordOptions {
  screen: number;
  cam: boolean;
  mic: string;
  systemAudio: boolean;
  fps?: number;
}

export interface StopReport {
  session: string;
  videoSec: number;
  audioSec: number;
  micLate: number;          // seconds the mic started after the screen
  meanDb?: number;
  peakDb?: number;
  warnings: string[];
  sync: SyncInfo;
}

const SYSTEM_AUDIO_DEVICE = "BlackHole 2ch";

export class Recorder {
  private ffmpeg?: ChildProcess;
  private mic?: ChildProcess;
  private sys?: ChildProcess;
  private mouse?: ChildProcess;
  private log = "";
  session?: string;
  opts?: RecordOptions;
  startedAt?: number;

  get running(): boolean { return !!this.ffmpeg && this.ffmpeg.exitCode === null; }
  get elapsed(): number { return this.startedAt ? (Date.now() - this.startedAt) / 1000 : 0; }

  async start(opts: RecordOptions): Promise<string> {
    if (this.running) throw new Error(`already recording: ${this.session}`);
    await ensureNatives();
    const ffmpeg = need("ffmpeg");
    const devices = await listDevices();

    const screen = screenDevice(devices, opts.screen);
    if (!screen) throw new Error(`no "Capture screen ${opts.screen}" device - is that display connected? (Screen Recording permission?)`);
    const cam = opts.cam ? cameraDevice(devices) : undefined;
    if (opts.cam && !cam) throw new Error("no camera found");
    if (!audioDevice(devices, opts.mic)) throw new Error(`mic "${opts.mic}" not found; have: ${devices.audio.map((a) => a.name).join(", ")}`);
    if (opts.systemAudio && !audioDevice(devices, SYSTEM_AUDIO_DEVICE)) throw new Error(`${SYSTEM_AUDIO_DEVICE} not found (brew install --cask blackhole-2ch)`);

    const session = join(SESSIONS_ROOT, stamp());
    mkdirSync(session, { recursive: true });
    const fps = String(opts.fps ?? 30);
    this.opts = opts; this.session = session; this.log = "";

    // 1. mouse logger - no device, start it first
    this.mouse = spawnTo(nativeBin("mouselog")!, ["--display", String(opts.screen)], join(session, "mouse.log"));

    // 2. ffmpeg, video only
    const tq = ["-thread_queue_size", "8192", "-use_wallclock_as_timestamps", "1"];
    const cfr = ["-fps_mode", "cfr", "-r", fps, "-video_track_timescale", "90000"];
    const args = ["-hide_banner", "-y", "-nostdin",
      ...tq, "-f", "avfoundation", "-capture_cursor", "1", "-framerate", fps, "-i", `${screen.index}:none`];
    if (cam) args.push(...tq, "-f", "avfoundation", "-framerate", fps, "-video_size", "1280x720", "-pixel_format", "nv12", "-i", `${cam.index}:none`);
    args.push("-map", "0:v", ...cfr, "-c:v", "h264_videotoolbox", "-b:v", "30M", join(session, "screen.mov"));
    if (cam) args.push("-map", "1:v", ...cfr, "-c:v", "h264_videotoolbox", "-b:v", "8M", join(session, "cam.mov"));

    this.ffmpeg = spawn(ffmpeg, args, { stdio: ["ignore", "ignore", "pipe"] });
    const logStream = createWriteStream(join(session, "record.log"));
    this.ffmpeg.stderr!.on("data", (d: Buffer) => { this.log += d.toString(); logStream.write(d); });
    this.ffmpeg.on("close", () => logStream.end());

    // wait until ffmpeg has opened every input (it logs "Input #N ... start:")
    const inputs = cam ? 2 : 1;
    const deadline = Date.now() + 6000;
    while (parseInputStarts(this.log).size < inputs && Date.now() < deadline && this.running) await sleep(100);
    if (!this.running) { await this.abort(); throw new Error(`ffmpeg failed:\n${tail(this.log)}`); }

    // 3. audio LAST, in its own process
    const micrec = nativeBin("micrec")!;
    this.mic = spawnTo(micrec, ["--device", opts.mic, "--out", join(session, "audio.wav"), "--sync", join(session, "mic.sync")], join(session, "micrec.log"), true);
    if (opts.systemAudio) {
      this.sys = spawnTo(micrec, ["--device", SYSTEM_AUDIO_DEVICE, "--out", join(session, "sys.wav"), "--sync", join(session, "sys.sync")], join(session, "sysrec.log"), true);
    }
    await sleep(800);
    if (this.mic.exitCode !== null) { const err = readText(join(session, "micrec.log")); await this.abort(); throw new Error(`micrec failed: ${err.trim()}`); }

    this.startedAt = Date.now();
    return session;
  }

  /** Stop everything, write sync.json, measure what we got. `quick` skips the measurements (pi is shutting down). */
  async stop(quick = false): Promise<StopReport> {
    const session = this.session;
    if (!session) throw new Error("not recording");
    const opts = this.opts!;
    await stopGracefully(this.ffmpeg);
    await stopGracefully(this.mic);
    await stopGracefully(this.sys);
    this.mouse?.kill("SIGKILL");

    const starts = parseInputStarts(this.log);
    const mic = parseKeyValues(readText(join(session, "mic.sync")));
    const sys = parseKeyValues(readText(join(session, "sys.sync")));
    const sync: SyncInfo = {
      screenStart: starts.get(0),
      camStart: opts.cam ? starts.get(1) : undefined,
      micStart: mic.MIC_START,
      micSeconds: mic.MIC_SECONDS,
      sysStart: sys.MIC_START,
      mouseT0: mouseT0(readText(join(session, "mouse.log"))),
    };
    writeSync(session, sync);

    const micLate = sync.screenStart && sync.micStart ? sync.micStart - sync.screenStart : 0;
    if (quick) { this.reset(); return { session, videoSec: 0, audioSec: sync.micSeconds ?? 0, micLate, warnings: [], sync }; }
    const videoSec = await duration(join(session, "screen.mov"));
    const audioSec = await duration(join(session, "audio.wav"));
    const levels = await measureLevels(join(session, "audio.wav"));

    const warnings: string[] = [];
    if (Math.abs(videoSec - micLate - audioSec) > 1.0) warnings.push(`audio short by ${(videoSec - micLate - audioSec).toFixed(1)}s - samples were lost`);
    if (levels.peak !== undefined && levels.peak < -35) warnings.push("near-silent: the mic heard almost nothing (wrong mic? too far away?)");
    else if (levels.mean !== undefined && levels.mean < -45) warnings.push("quiet source - compose will lift it to -16 LUFS, but room noise comes up with it (closer mic / higher input volume is better)");
    else if (levels.peak !== undefined && levels.peak > -1.0) warnings.push("hot: clipping - lower input gain (osascript -e 'set volume input volume 70')");

    this.reset();
    return { session, videoSec, audioSec, micLate, meanDb: levels.mean, peakDb: levels.peak, warnings, sync };
  }

  /** Best-effort teardown without a report (startup failure, pi shutting down). */
  async abort(): Promise<void> {
    await Promise.all([stopGracefully(this.ffmpeg, 5000), stopGracefully(this.mic, 5000), stopGracefully(this.sys, 5000)]);
    this.mouse?.kill("SIGKILL");
    this.reset();
  }

  private reset() {
    this.ffmpeg = this.mic = this.sys = this.mouse = undefined;
    this.session = undefined; this.opts = undefined; this.startedAt = undefined;
  }
}

// ---------------------------------------------------------------- helpers

/** Spawn with stdout (or stderr) redirected to a file; nothing inherited. */
function spawnTo(cmd: string, args: string[], outFile: string, stderrToFile = false): ChildProcess {
  const fd = openSync(outFile, "a");
  const child = spawn(cmd, args, { stdio: ["ignore", stderrToFile ? "ignore" : fd, stderrToFile ? fd : "ignore"] });
  closeSync(fd);                       // the child holds its own copy
  return child;
}

const stamp = () => {
  const d = new Date(), p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
};

const readText = (p: string) => (existsSync(p) ? readFileSync(p, "utf8") : "");
const tail = (s: string, n = 8) => s.split("\n").filter((l) => l && !/NSKVO/.test(l)).slice(-n).join("\n");

export async function duration(file: string): Promise<number> {
  if (!existsSync(file)) return 0;
  const r = await run(need("ffprobe"), ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", file]);
  return Number(r.stdout.trim()) || 0;
}

/** volumedetect logs at INFO level - measuring with -v error reads as silence. */
export async function measureLevels(file: string): Promise<{ mean?: number; peak?: number }> {
  if (!existsSync(file)) return {};
  const r = await run(need("ffmpeg"), ["-hide_banner", "-loglevel", "info", "-i", file, "-af", "volumedetect", "-f", "null", "-"], { timeoutMs: 120_000 });
  const mean = r.stderr.match(/mean_volume: (-?[0-9.]+)/), peak = r.stderr.match(/max_volume: (-?[0-9.]+)/);
  return { mean: mean ? Number(mean[1]) : undefined, peak: peak ? Number(peak[1]) : undefined };
}

/** Newest session folder that has a screen recording. */
export function latestSession(): string | undefined {
  if (!existsSync(SESSIONS_ROOT)) return undefined;
  return readdirSync(SESSIONS_ROOT)
    .filter((n) => /^\d{8}-\d{6}$/.test(n) && existsSync(join(SESSIONS_ROOT, n, "screen.mov")))
    .sort().reverse()
    .map((n) => join(SESSIONS_ROOT, n))[0];
}
