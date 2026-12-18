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
 *   - ffmpeg stderr goes to a FILE, never a pipe into pi: a pipe ties ffmpeg's
 *     life to pi's, and buffering every progress line in memory grew to 40 MB+
 *   - fragmented MOV: a capture that is killed hard (pi crash, power loss)
 *     is still playable up to the last fragment, instead of "moov atom not found"
 *   - children run in their own process group (a terminal SIGHUP would kill
 *     ffmpeg without finalising) and are stopped by us: on stop, on pi exit,
 *     and - if pi is SIGKILLed - by mouselog/micrec noticing their parent died
 */
import { type ChildProcess, spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { audioDevice, cameraDevice, listDevices, screenDevice } from "./devices.ts";
import { SESSIONS_ROOT, nativeBin, need } from "./paths.ts";
import { run, sleep, stopGracefully } from "./proc.ts";
import { ensureNatives } from "./setup.ts";
import { type SyncInfo, parseInputStarts, recoverSync, writeSync } from "./sync.ts";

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
/** Marker for the recording in progress; lets the next pi start clean up after a crash. */
const ACTIVE_FILE = join(SESSIONS_ROOT, ".active.json");
interface ActiveMarker { session: string; pids: number[]; owner: number }

export class Recorder {
  private ffmpeg?: ChildProcess;
  private mic?: ChildProcess;
  private sys?: ChildProcess;
  private mouse?: ChildProcess;
  session?: string;
  opts?: RecordOptions;
  startedAt?: number;
  /** Set when ffmpeg exits on its own mid-recording (device unplugged, disk full, ...). */
  crashed?: string;
  onCrash?: (message: string) => void;
  private exitHookInstalled = false;

  /** A session is open (even if ffmpeg died - /stop must still collect what we have). */
  get running(): boolean { return !!this.session; }
  get elapsed(): number { return this.startedAt ? (Date.now() - this.startedAt) / 1000 : 0; }

  async start(opts: RecordOptions): Promise<string> {
    if (this.running) throw new Error(`already recording: ${this.session}`);
    await ensureNatives();
    const ffmpeg = need("ffmpeg");
    this.installExitHook();
    const devices = await listDevices();

    const screen = screenDevice(devices, opts.screen);
    if (!screen) throw new Error(`no "Capture screen ${opts.screen}" device - is that display connected? (Screen Recording permission?)`);
    const cam = opts.cam ? cameraDevice(devices) : undefined;
    if (opts.cam && !cam) throw new Error("no camera found");
    const mic = audioDevice(devices, opts.mic);
    if (!mic) throw new Error(`mic "${opts.mic}" not found; have: ${devices.audio.map((a) => a.name).join(", ")}`);
    if (opts.systemAudio && !audioDevice(devices, SYSTEM_AUDIO_DEVICE)) throw new Error(`${SYSTEM_AUDIO_DEVICE} not found (brew install --cask blackhole-2ch)`);

    const session = join(SESSIONS_ROOT, stamp());
    mkdirSync(session, { recursive: true });
    const fps = String(opts.fps ?? 30);
    this.opts = opts; this.session = session; this.crashed = undefined;
    const recordLog = join(session, "record.log");

    // 1. ffmpeg, video only
    const tq = ["-thread_queue_size", "8192", "-use_wallclock_as_timestamps", "1"];
    const frag = ["-g", String(Number(fps) * 2), "-movflags", "+frag_keyframe+empty_moov+default_base_moof"];
    const cfr = ["-fps_mode", "cfr", "-r", fps, "-video_track_timescale", "90000", ...frag];
    const args = ["-hide_banner", "-y", "-nostdin", "-nostats",
      ...tq, "-f", "avfoundation", "-capture_cursor", "1", "-framerate", fps, "-i", `${screen.index}:none`];
    if (cam) args.push(...tq, "-f", "avfoundation", "-framerate", fps, "-video_size", "1280x720", "-pixel_format", "nv12", "-i", `${cam.index}:none`);
    args.push("-map", "0:v", ...cfr, "-c:v", "h264_videotoolbox", "-b:v", "30M", join(session, "screen.mov"));
    if (cam) args.push("-map", "1:v", ...cfr, "-c:v", "h264_videotoolbox", "-b:v", "8M", join(session, "cam.mov"));

    const ff = spawnTo(ffmpeg, args, recordLog, true);
    this.ffmpeg = ff;
    const alive = () => ff.exitCode === null && ff.signalCode === null;

    // wait until ffmpeg has opened every input (it logs "Input #N ... start:")
    const inputs = cam ? 2 : 1;
    const deadline = Date.now() + 8000;
    while (parseInputStarts(readText(recordLog)).size < inputs && Date.now() < deadline && alive()) await sleep(100);
    if (!alive()) { await this.abort(); throw new Error(`ffmpeg failed:\n${tail(readText(recordLog))}`); }
    if (parseInputStarts(readText(recordLog)).size < inputs) {
      await this.abort();
      throw new Error(`ffmpeg did not open its inputs within 8s (Screen Recording / Camera permission?):\n${tail(readText(recordLog))}`);
    }

    // 2. mouse logger - guards ffmpeg: if pi is killed hard it SIGTERMs ffmpeg so the file is finalised
    const parent = ["--parent", String(process.pid)];
    this.mouse = spawnTo(nativeBin("mouselog")!, ["--display", String(opts.screen), ...parent, "--guard", String(ff.pid)], join(session, "mouse.log"));

    // 3. audio LAST, in its own process
    const micrec = nativeBin("micrec")!;
    this.mic = spawnTo(micrec, ["--device", mic.name, "--out", join(session, "audio.wav"), "--sync", join(session, "mic.sync"), ...parent], join(session, "micrec.log"), true);
    if (opts.systemAudio) {
      this.sys = spawnTo(micrec, ["--device", SYSTEM_AUDIO_DEVICE, "--out", join(session, "sys.wav"), "--sync", join(session, "sys.sync"), ...parent], join(session, "sysrec.log"), true);
    }
    await sleep(800);
    for (const [p, log] of [[this.mic, "micrec.log"], [this.sys, "sysrec.log"]] as const) {
      if (p && p.exitCode !== null) { const err = readText(join(session, log)); await this.abort(); throw new Error(`micrec failed: ${err.trim()}`); }
    }

    // ffmpeg dying from here on is a crash: keep the session open so /stop still collects it
    ff.once("exit", (code, sig) => {
      if (this.ffmpeg !== ff || this.stopping) return;
      this.crashed = `ffmpeg exited mid-recording (${sig ?? `code ${code}`}): ${tail(readText(recordLog), 3)}`;
      this.onCrash?.(this.crashed);
    });

    this.writeActive();
    this.startedAt = Date.now();
    return session;
  }

  private stopping = false;

  /** Stop everything, write sync.json, measure what we got. `quick` skips the measurements (pi is shutting down). */
  async stop(quick = false): Promise<StopReport> {
    const session = this.session;
    if (!session) throw new Error("not recording");
    const opts = this.opts!;
    const crashed = this.crashed;
    this.stopping = true;
    try {
      // ffmpeg and the mics in parallel: each finalises its own file independently
      await Promise.all([stopGracefully(this.ffmpeg), stopGracefully(this.mic), stopGracefully(this.sys)]);
    } finally {
      this.mouse?.kill("SIGKILL");
      this.stopping = false;
    }

    const sync: SyncInfo = recoverSync(session, opts.cam);
    writeSync(session, sync);
    clearActive();

    const micLate = sync.screenStart && sync.micStart ? sync.micStart - sync.screenStart : 0;
    if (quick) { this.reset(); return { session, videoSec: 0, audioSec: sync.micSeconds ?? 0, micLate, warnings: [], sync }; }
    const videoSec = await duration(join(session, "screen.mov"));
    const audioSec = await duration(join(session, "audio.wav"));
    const levels = await measureLevels(join(session, "audio.wav"));

    const warnings: string[] = [];
    if (crashed) warnings.push(crashed);
    if (Math.abs(videoSec - micLate - audioSec) > 1.0) warnings.push(`audio short by ${(videoSec - micLate - audioSec).toFixed(1)}s - samples were lost`);
    if (levels.peak !== undefined && levels.peak < -35) warnings.push("near-silent: the mic heard almost nothing (wrong mic? too far away?)");
    else if (levels.mean !== undefined && levels.mean < -45) warnings.push("quiet source - compose will lift it to -16 LUFS, but room noise comes up with it (closer mic / higher input volume is better)");
    else if (levels.peak !== undefined && levels.peak > -1.0) warnings.push("hot: clipping - lower input gain (osascript -e 'set volume input volume 70')");

    this.reset();
    return { session, videoSec, audioSec, micLate, meanDb: levels.mean, peakDb: levels.peak, warnings, sync };
  }

  /** Best-effort teardown without a report (startup failure, pi shutting down). */
  async abort(): Promise<void> {
    this.stopping = true;
    await Promise.all([stopGracefully(this.ffmpeg, 5000), stopGracefully(this.mic, 5000), stopGracefully(this.sys, 5000)]);
    this.mouse?.kill("SIGKILL");
    this.stopping = false;
    clearActive();
    this.reset();
  }

  private reset() {
    this.ffmpeg = this.mic = this.sys = this.mouse = undefined;
    this.session = undefined; this.opts = undefined; this.startedAt = undefined; this.crashed = undefined;
  }

  private children(): ChildProcess[] {
    return [this.ffmpeg, this.mic, this.sys, this.mouse].filter((c): c is ChildProcess => !!c && c.exitCode === null && c.signalCode === null);
  }

  private writeActive() {
    const marker: ActiveMarker = { session: this.session!, pids: this.children().map((c) => c.pid!).filter(Boolean), owner: process.pid };
    try { writeFileSync(ACTIVE_FILE, JSON.stringify(marker)); } catch { /* best effort */ }
  }

  /**
   * Last line of defence when pi exits without session_shutdown (SIGHUP from a
   * closed terminal, uncaught error, process.exit): SIGTERM every child so
   * ffmpeg finalises and micrec closes its WAV. Synchronous by necessity.
   */
  private installExitHook() {
    if (this.exitHookInstalled) return;
    this.exitHookInstalled = true;
    process.once("exit", () => { for (const c of this.children()) { try { c.kill("SIGTERM"); } catch { /* gone */ } } });
  }
}

function clearActive() { rmSync(ACTIVE_FILE, { force: true }); }

const isAlive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

/**
 * A previous pi died mid-recording: stop any capture processes it left
 * behind (gracefully, so files are finalised) and write the session's
 * sync.json so it composes normally. Returns the recovered session, if any.
 */
export async function reapOrphans(): Promise<{ session: string; killed: number } | undefined> {
  if (!existsSync(ACTIVE_FILE)) return undefined;
  let marker: ActiveMarker;
  try { marker = JSON.parse(readFileSync(ACTIVE_FILE, "utf8")); } catch { clearActive(); return undefined; }
  if (marker.owner !== process.pid && isAlive(marker.owner)) return undefined;     // another live pi owns it
  let killed = 0;
  for (const pid of marker.pids ?? []) {
    if (!isAlive(pid)) continue;
    const comm = (await run("/bin/ps", ["-p", String(pid), "-o", "comm="])).stdout.trim();
    if (!/ffmpeg|micrec|mouselog/.test(comm)) continue;                            // pid was recycled
    try { process.kill(pid, "SIGTERM"); killed++; } catch { /* gone */ }
  }
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline && (marker.pids ?? []).some(isAlive)) await sleep(200);
  for (const pid of marker.pids ?? []) if (isAlive(pid)) try { process.kill(pid, "SIGKILL"); } catch { /* gone */ }
  if (marker.session && existsSync(marker.session) && !existsSync(join(marker.session, "sync.json"))) {
    writeSync(marker.session, recoverSync(marker.session));
  }
  clearActive();
  return { session: marker.session, killed };
}

// ---------------------------------------------------------------- helpers

/** Spawn with stdout (or stderr) redirected to a file; nothing inherited. */
function spawnTo(cmd: string, args: string[], outFile: string, stderrToFile = false): ChildProcess {
  const fd = openSync(outFile, "a");
  // detached = own process group: a terminal SIGHUP aimed at pi must not hit ffmpeg
  const child = spawn(cmd, args, { stdio: ["ignore", stderrToFile ? "ignore" : fd, stderrToFile ? fd : "ignore"], detached: true });
  child.on("error", () => { /* surfaced via exitCode / logs */ });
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
