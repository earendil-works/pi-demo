/**
 * Turn a session into a small, shareable video:
 *   - all streams trimmed to a common start (see sync.ts)
 *   - click-driven auto-zoom with smoothstep easing
 *   - circular webcam bubble (mask rendered ONCE to a PNG, then alphamerge -
 *     not a per-pixel geq every frame)
 *
 * Infinite sources (-loop 1 PNGs) MUST be tied to a finite stream with
 * shortest=1 on the filter that consumes them, or the encode never ends.
 *   - social presets with hard size caps; falls back to 2-pass to hit them
 */
import { existsSync, mkdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { spawn } from "node:child_process";
import { need } from "./paths.ts";
import { run } from "./proc.ts";
import { duration } from "./recorder.ts";
import type { Corner } from "./settings.ts";
import { type Trims, computeTrims, readSync } from "./sync.ts";

export interface Preset { w: number; h: number; fps: number; kbps: number; capMb?: number; note: string }

export const PRESETS: Record<string, Preset> = {
  x:        { w: 1920, h: 1080, fps: 30, kbps: 6000,  capMb: 512, note: "X / Twitter 16:9" },
  linkedin: { w: 1920, h: 1080, fps: 30, kbps: 8000,  capMb: 200, note: "LinkedIn 16:9" },
  youtube:  { w: 1920, h: 1080, fps: 60, kbps: 16000,             note: "YouTube 16:9, 60fps" },
  "ig-feed":{ w: 1080, h: 1350, fps: 30, kbps: 6000,  capMb: 100, note: "Instagram feed 4:5" },
  reels:    { w: 1080, h: 1920, fps: 30, kbps: 6000,  capMb: 100, note: "Reels / TikTok / Shorts 9:16" },
  square:   { w: 1080, h: 1080, fps: 30, kbps: 6000,  capMb: 100, note: "Square 1:1" },
  web:      { w: 1600, h: 900,  fps: 30, kbps: 4000,  capMb: 50,  note: "Docs / email embeds" },
};

export interface ComposeOptions {
  preset: string;
  out?: string;
  zoom: number; ramp: number; hold: number; mergeGap: number; maxSegments: number; noZoom: boolean;
  noCam: boolean; bubble: number; corner: Corner; margin: number; mirror: boolean; feather: number;
  ring: number; ringColor: string;
  camOffset: number; audioOffset: number;
  maxMb?: number; crf: number;
  /** Loudness target in LUFS. -16 is the sweet spot for X/LinkedIn/phone speakers. */
  targetLufs: number;
  /** Hard ceiling on auto boost, so a near-silent take does not become a wall of hiss. */
  maxBoostDb: number;
  /** Fixed gain in dB instead of loudness normalisation. */
  audioGain?: number;
  /** Ship the mic exactly as recorded (old behaviour). */
  noNormalize: boolean;
  /** Gentle broadband denoise before the boost. */
  denoise: boolean;
}

export const COMPOSE_DEFAULTS: ComposeOptions = {
  preset: "x", zoom: 1.6, ramp: 0.55, hold: 1.4, mergeGap: 2.5, maxSegments: 40, noZoom: false,
  noCam: false, bubble: 0.30, corner: "br", margin: 0.035, mirror: false, feather: 1.5,
  ring: 3, ringColor: "white", camOffset: 0, audioOffset: 0, crf: 21,
  targetLufs: -16, maxBoostDb: 35, noNormalize: false, denoise: false,
};

export interface ComposeResult {
  out: string; mb: number; durationSec: number; segments: number;
  twoPass: boolean; vkbps: number; capMb?: number;
  /** The cap was unreachable even at the minimum bitrate (very long take, tiny cap). */
  overCap?: boolean;
  trims: { screen: number; cam: number; audio: number; clickShift: number };
  audio?: AudioReport;
}

export interface AudioReport {
  mode: "loudnorm" | "loudnorm-1pass" | "gain" | "as-recorded";
  inputLufs?: number;
  inputPeakDb?: number;
  targetLufs?: number;
  gainDb?: number;
  capped?: boolean;
  channels: number;
  mixedSystemAudio: boolean;
  /** measured_* args handed to loudnorm's second pass. */
  measured?: string;
}

type Click = [t: number, x: number, y: number];
type Segment = [a: number, b: number, c: number, d: number, cx: number, cy: number];

export async function compose(session: string, o: ComposeOptions, onProgress?: (pct: number) => void): Promise<ComposeResult> {
  const preset = PRESETS[o.preset];
  if (!preset) throw new Error(`unknown preset "${o.preset}"; have: ${Object.keys(PRESETS).join(", ")}`);
  const ffmpeg = need("ffmpeg"), ffprobe = need("ffprobe");

  const screen = join(session, "screen.mov"), cam = join(session, "cam.mov");
  const wav = join(session, "audio.wav"), sysWav = join(session, "sys.wav");
  if (!existsSync(screen)) throw new Error(`no screen.mov in ${session}`);
  const useCam = !o.noCam && existsSync(cam);
  const useSys = existsSync(sysWav);
  const out = o.out ?? join(session, `demo-${o.preset}.mp4`);

  // ---- source + sync
  const { width: sw, height: sh, duration: fullDur } = await probeVideo(ffprobe, screen);
  const sync = readSync(session);
  const trims = computeTrims(sync, useCam, useSys);
  const dur = fullDur - trims.screen;

  // ---- zoom segments from clicks
  const clicks: Click[] = o.noZoom ? [] : parseClicks(join(session, "mouse.log"))
    .map(([t, x, y]) => [t + trims.clickShift, x, y] as Click)
    .filter(([t]) => t >= 0);
  const segs = buildSegments(clicks, o.mergeGap, o.hold, o.ramp, dur, o.maxSegments);

  // ---- filter graph
  const { w: W, h: H, fps: F } = preset;
  const graph: string[] = [];
  const pad = `pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2:color=0x0d0d0f,setsar=1`;
  if (segs.length) {
    // zoompan, not crop: crop evaluates w/h ONCE at configure time (t=NaN),
    // so a time-varying crop never zooms at all.
    const [fw, fh] = fitEven(sw, sh, W, H);
    const [z, cx, cy] = zoomExprs(segs, o.zoom, o.ramp);
    graph.push(`[0:v]fps=${F},setsar=1,zoompan=z='${z}'` +
               `:x='clip((${cx})*iw-iw/zoom/2,0,iw-iw/zoom)'` +
               `:y='clip((${cy})*ih-ih/zoom/2,0,ih-ih/zoom)'` +
               `:d=1:fps=${F}:s=${fw}x${fh},${pad}[scr]`);
  } else {
    graph.push(`[0:v]fps=${F},scale=${W}:${H}:force_original_aspect_ratio=decrease:flags=lanczos,${pad}[scr]`);
  }

  const inputs: string[] = ["-ss", trims.screen.toFixed(3), "-i", screen];
  let next = 1;
  let camIn = -1, audioIn = -1, maskIn = -1, ringIn = -1, sysIn = -1;
  if (useCam) { camIn = next++; if (o.camOffset) inputs.push("-itsoffset", String(o.camOffset)); inputs.push("-ss", trims.cam.toFixed(3), "-i", cam); }
  if (existsSync(wav)) { audioIn = next++; if (o.audioOffset) inputs.push("-itsoffset", String(o.audioOffset)); inputs.push("-ss", trims.audio.toFixed(3), "-i", wav); }
  if (useSys) { sysIn = next++; inputs.push("-ss", trims.sys.toFixed(3), "-i", sysWav); }

  if (useCam) {
    const S = Math.max(2, Math.floor((H * o.bubble) / 2) * 2);
    const m = Math.floor(Math.min(W, H) * o.margin);
    const pos = { br: [`W-w-${m}`, `H-h-${m}`], bl: [`${m}`, `H-h-${m}`], tr: [`W-w-${m}`, `${m}`], tl: [`${m}`, `${m}`] }[o.corner];
    const art = await renderBubbleArt(ffmpeg, session, S, o.ring, o.ringColor, o.feather);
    maskIn = next++; inputs.push("-framerate", String(F), "-loop", "1", "-i", art.mask);
    graph.push(`[${camIn}:v]${o.mirror ? "hflip," : ""}crop='min(iw,ih)':'min(iw,ih)',scale=${S}:${S}:flags=lanczos,fps=${F},format=rgba[cb]`);
    graph.push(`[${maskIn}:v]format=gray[mk]`);
    graph.push(`[cb][mk]alphamerge=shortest=1[bub]`);                 // mask is infinite (-loop 1): end with the cam
    let bub = "[bub]";
    if (art.ring) {
      ringIn = next++; inputs.push("-framerate", String(F), "-loop", "1", "-i", art.ring);
      graph.push(`[${ringIn}:v]format=rgba[rg]`);
      graph.push(`[rg][bub]overlay=${o.ring}:${o.ring}:shortest=1:format=auto[bubr]`);   // ring is infinite: shortest=1
      bub = "[bubr]";
    }
    graph.push(`[scr]${bub}overlay=${pos[0]}:${pos[1]}:format=auto[v]`);
  } else {
    graph.push(`[scr]null[v]`);
  }

  const maps = ["-map", "[v]"];
  const akbps = 128;
  const hasAudio = audioIn >= 0;
  let audioReport: AudioReport | undefined;
  if (hasAudio) {
    const micCh = await probeChannels(ffprobe, wav);
    const sysCh = useSys ? await probeChannels(ffprobe, sysWav) : 0;

    // Measure the mic through the exact pre-chain the encode will use, then
    // normalise with those numbers. Guessing a static gain either leaves the
    // take inaudible or clips it; measuring costs one audio-only pass (~50x).
    audioReport = await planAudio(ffmpeg, o, {
      wav, sysWav, useSys, micCh, sysCh, trims, dur,
    });
    graph.push(audioFilter(audioIn, useSys ? sysIn : undefined, micCh, sysCh, o, audioReport));
    maps.push("-map", "[a]", "-c:a", "aac", "-b:a", `${akbps}k`, "-ac", "2", "-ar", "48000");
  }

  // ---- rate control: respect the preset cap, or solve for a hard size target
  const capMb = o.maxMb ?? preset.capMb;
  let vkbps = preset.kbps, twoPass = false;
  if (capMb) {
    const budget = ((capMb * 8192) / dur - (hasAudio ? akbps : 0)) * 0.97;
    if (budget < vkbps) { vkbps = Math.max(150, Math.floor(budget)); twoPass = true; }
  }

  const base = ["-hide_banner", "-y", "-nostdin", "-loglevel", "error", "-nostats", "-progress", "pipe:1",
    ...inputs, "-filter_complex", graph.join(";"), ...maps,
    "-c:v", "libx264", "-profile:v", "high", "-level", "4.2", "-pix_fmt", "yuv420p", "-r", String(F),
    "-movflags", "+faststart", "-g", String(F * 2)];
  const rate = ["-b:v", `${vkbps}k`, "-maxrate", `${Math.floor(vkbps * 1.5)}k`, "-bufsize", `${vkbps * 2}k`];
  const passlog = join(artDir(session), "2pass");
  const cmds: string[][] = twoPass
    ? [[...base, ...rate, "-preset", "medium", "-pass", "1", "-passlogfile", passlog, "-an", "-f", "mp4", "/dev/null"],
       [...base, ...rate, "-preset", "slow", "-pass", "2", "-passlogfile", passlog, out]]
    : [[...base, "-crf", String(o.crf), "-preset", "slow", "-maxrate", `${vkbps}k`, "-bufsize", `${vkbps * 2}k`, out]];

  try {
    for (let i = 0; i < cmds.length; i++) {
      await runWithProgress(ffmpeg, cmds[i], dur, (p) => onProgress?.((i + p) / cmds.length));
    }
  } catch (e) {
    rmSync(out, { force: true });     // never leave a 0-byte "result" behind
    throw e;
  }
  const mb = statSync(out).size / 1048576;
  const overCap = capMb !== undefined && mb > capMb;
  return { out, mb, overCap, durationSec: dur, segments: segs.length, twoPass, vkbps, capMb, trims, audio: audioReport };
}

// ---------------------------------------------------------------- audio levels

/**
 * Built-in mic arrays report 3+ channels with no layout, and ffmpeg then
 * *guesses* the layout (it read ours as "2.1" and threw the third channel away
 * as an LFE). Always downmix explicitly so the result never depends on that
 * guess: take the first two channels, or duplicate a mono channel.
 */
const downmix = (idx: number, ch: number) =>
  ch > 2 ? `[${idx}:a]pan=stereo|c0=c0|c1=c1` : `[${idx}:a]aformat=channel_layouts=stereo`;

/** Everything before the gain stage: layout, rumble filter, optional denoise, system-audio mix. */
function audioPreChain(micIdx: number, sysIdx: number | undefined, micCh: number, sysCh: number, o: ComposeOptions): { parts: string[]; last: string } {
  const parts: string[] = [];
  parts.push(`${downmix(micIdx, micCh)},highpass=f=70${o.denoise ? ",afftdn=nr=12:nf=-45" : ""}[mn]`);
  let last = "[mn]";
  if (sysIdx !== undefined) {
    parts.push(`${downmix(sysIdx, sysCh)}[sn]`);
    parts.push(`[mn][sn]amix=inputs=2:duration=first:normalize=0[am]`);
    last = "[am]";
  }
  return { parts, last };
}

/** Full audio graph for the encode, ending in [a]. */
function audioFilter(micIdx: number, sysIdx: number | undefined, micCh: number, sysCh: number, o: ComposeOptions, r: AudioReport): string {
  const { parts, last } = audioPreChain(micIdx, sysIdx, micCh, sysCh, o);
  const out = `aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo`;
  // level=disabled matters: alimiter's auto-level is ON by default and would
  // re-raise the signal past the true-peak target we just asked loudnorm for.
  const guard = `alimiter=limit=0.95:level=disabled:latency=true`;
  let tail: string;
  if (r.mode === "as-recorded") tail = out;
  else if (r.mode === "gain") tail = `volume=${(r.gainDb ?? 0).toFixed(2)}dB,${guard},${out}`;
  else if (r.mode === "loudnorm-1pass") tail = `loudnorm=I=${r.targetLufs}:TP=-1.5:LRA=11,${guard},${out}`;
  else tail = `loudnorm=I=${r.targetLufs}:TP=-1.5:LRA=11:${r.measured},${guard},${out}`;
  parts.push(`${last}${tail}[a]`);
  return parts.join(";");
}

interface AudioPlanInput {
  wav: string; sysWav: string; useSys: boolean;
  micCh: number; sysCh: number; trims: Trims; dur: number;
}

/** Decide how to treat the audio: measure loudness, then pick target and mode. */
async function planAudio(ffmpeg: string, o: ComposeOptions, i: AudioPlanInput): Promise<AudioReport> {
  const base: AudioReport = { mode: "as-recorded", channels: i.micCh, mixedSystemAudio: i.useSys };
  if (o.noNormalize) return base;
  if (o.audioGain !== undefined) return { ...base, mode: "gain", gainDb: o.audioGain };

  const stats = await measureLoudness(ffmpeg, o, i);
  if (!stats) return { ...base, mode: "loudnorm-1pass", targetLufs: o.targetLufs };

  // A near-silent take needs +40 dB to hit -16 LUFS; that is mostly hiss.
  // Boost as far as maxBoostDb and report honestly instead.
  const wanted = o.targetLufs - stats.i;
  const capped = wanted > o.maxBoostDb;
  const target = capped ? Number((stats.i + o.maxBoostDb).toFixed(1)) : o.targetLufs;
  return {
    ...base, mode: "loudnorm", targetLufs: target, inputLufs: stats.i, inputPeakDb: stats.tp,
    gainDb: Number((target - stats.i).toFixed(1)), capped,
    measured: `measured_I=${stats.i}:measured_TP=${stats.tp}:measured_LRA=${stats.lra}:measured_thresh=${stats.thresh}:offset=${stats.offset}`,
  };
}

/** loudnorm's analysis pass: audio only, same trims and pre-chain as the encode. */
async function measureLoudness(ffmpeg: string, o: ComposeOptions, i: AudioPlanInput) {
  const inputs = ["-ss", i.trims.audio.toFixed(3), "-i", i.wav];
  if (i.useSys) inputs.push("-ss", i.trims.sys.toFixed(3), "-i", i.sysWav);
  const { parts, last } = audioPreChain(0, i.useSys ? 1 : undefined, i.micCh, i.sysCh, o);
  parts.push(`${last}loudnorm=I=${o.targetLufs}:TP=-1.5:print_format=json[a]`);
  const r = await run(ffmpeg, ["-hide_banner", "-nostdin", "-loglevel", "info", "-nostats",
    ...inputs, "-t", Math.max(0.1, i.dur).toFixed(3), "-vn",
    "-filter_complex", parts.join(";"), "-map", "[a]", "-f", "null", "-"], { timeoutMs: 180_000 });
  const json = r.stderr.match(/\{[^{}]*"input_i"[\s\S]*?\}/);
  if (!json) return undefined;
  try {
    const p = JSON.parse(json[0]) as Record<string, string>;
    const nums = {
      i: Number(p.input_i), tp: Number(p.input_tp), lra: Number(p.input_lra),
      thresh: Number(p.input_thresh), offset: Number(p.target_offset),
    };
    // -inf / nan on a silent track: nothing to normalise against.
    return Object.values(nums).every(Number.isFinite) ? nums : undefined;
  } catch { return undefined; }
}

// ---------------------------------------------------------------- zoom maths

function parseClicks(logPath: string): Click[] {
  if (!existsSync(logPath)) return [];
  return readFileSync(logPath, "utf8").split("\n")
    .map((l) => l.split(","))
    .filter((p) => p.length === 4 && p[0] === "click")
    .map((p) => [Number(p[1]), Number(p[2]), Number(p[3])] as Click)
    .filter(([t, x, y]) => [t, x, y].every(Number.isFinite));
}

/** Group nearby clicks into zoom segments, merge overlapping ramps, cap the count. */
function buildSegments(clicks: Click[], mergeGap: number, hold: number, ramp: number, dur: number, max: number): Segment[] {
  if (!clicks.length) return [];
  for (let attempt = 0; attempt < 12; attempt++) {
    const groups: Click[][] = [[clicks[0]]];
    for (const c of clicks.slice(1)) {
      if (c[0] - groups[groups.length - 1].slice(-1)[0][0] <= mergeGap) groups[groups.length - 1].push(c);
      else groups.push([c]);
    }
    const segs: Segment[] = groups.map((g) => {
      const s = Math.max(0, g[0][0] - 0.25), e = Math.min(dur, g[g.length - 1][0] + hold);
      const cx = g.reduce((a, c) => a + c[1], 0) / g.length, cy = g.reduce((a, c) => a + c[2], 0) / g.length;
      return [s - ramp, s, e, e + ramp, cx, cy];
    });
    const merged: Segment[] = [segs[0]];
    for (const s of segs.slice(1)) {
      const p = merged[merged.length - 1];
      if (s[0] <= p[3]) { p[2] = s[2]; p[3] = s[3]; p[4] = (p[4] + s[4]) / 2; p[5] = (p[5] + s[5]) / 2; }
      else merged.push(s);
    }
    if (merged.length <= max) return merged;
    mergeGap *= 1.7; hold *= 1.15;
  }
  return [];
}

const f3 = (n: number) => n.toFixed(3);
/** smoothstep of a 0..1-clamped ramp starting at `t0`. */
const step = (t0: number, ramp: number) => {
  const u = `clip((it-${f3(t0)})/${f3(ramp)},0,1)`;
  return `${u}*${u}*(3-2*${u})`;
};

/**
 * z(t), cx(t), cy(t) for zoompan (`it` = input time in seconds).
 *
 * FLAT sums, never nested if()s: ffmpeg's expression parser gives up at ~100
 * levels of nesting, and the old 3-ifs-per-segment form failed outright on
 * any take with ~30+ zoom segments. Segments never overlap (buildSegments
 * merges them), so each envelope is 0 outside its own [a,d] and they add.
 *   envelope = step(a) - step(c): 0 -> ease up -> 1 (hold) -> ease down -> 0
 */
function zoomExprs(segs: Segment[], Z: number, ramp: number): [string, string, string] {
  const env = segs.map(([a, , c]) => `(${step(a, ramp)}-${step(c, ramp)})`);
  const inside = segs.map(([a, , , d]) => `gte(it,${f3(a)})*lt(it,${f3(d)})`);
  const z = `1+${(Z - 1).toFixed(4)}*(${env.join("+")})`;
  // jump the centre at segment start: zoom is still 1 there, so it is invisible
  const cx = `0.5+${segs.map((s, i) => `${inside[i]}*${(s[4] - 0.5).toFixed(4)}`).join("+")}`;
  const cy = `0.5+${segs.map((s, i) => `${inside[i]}*${(s[5] - 0.5).toFixed(4)}`).join("+")}`;
  return [z, cx, cy];
}

/** Largest even WxH with the source aspect that fits inside the frame. */
function fitEven(sw: number, sh: number, W: number, H: number): [number, number] {
  if (!sw || !sh) return [W, H];
  const k = Math.min(W / sw, H / sh);
  return [Math.max(2, Math.floor((sw * k) / 2) * 2), Math.max(2, Math.floor((sh * k) / 2) * 2)];
}

// ---------------------------------------------------------------- bubble art

const artDir = (session: string) => { const d = join(session, ".compose"); mkdirSync(d, { recursive: true }); return d; };

/**
 * Render the circular mask (and optional ring) once as PNGs. A gray mask +
 * alphamerge costs nothing per frame; the old per-frame geq did the same
 * hypot() for every pixel of every frame.
 */
async function renderBubbleArt(ffmpeg: string, session: string, S: number, ring: number, ringColor: string, feather: number) {
  const dir = artDir(session);
  const k = (255 / Math.max(0.25, feather)).toFixed(1);
  const circle = (D: number) => `clip((${(D / 2).toFixed(1)}-hypot(X-${(D / 2).toFixed(1)},Y-${(D / 2).toFixed(1)}))*${k},0,255)`;

  const mask = join(dir, `mask-${S}.png`);
  if (!existsSync(mask)) {
    const r = await run(ffmpeg, ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi",
      "-i", `color=c=black:s=${S}x${S}:d=1,format=gray,geq=lum='${circle(S)}'`, "-frames:v", "1", mask]);
    if (r.code !== 0) throw new Error(`mask render failed: ${r.stderr}`);
  }
  let ringPng: string | undefined;
  if (ring > 0) {
    const D = S + 2 * ring;
    ringPng = join(dir, `ring-${D}-${ringColor}.png`);
    if (!existsSync(ringPng)) {
      const r = await run(ffmpeg, ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi",
        "-i", `color=c=${ringColor}:s=${D}x${D}:d=1,format=rgba,geq=r='r(X,Y)':g='g(X,Y)':b='b(X,Y)':a='${circle(D)}'`, "-frames:v", "1", ringPng]);
      if (r.code !== 0) throw new Error(`ring render failed: ${r.stderr}`);
    }
  }
  return { mask, ring: ringPng };
}

// ---------------------------------------------------------------- ffmpeg plumbing

async function probeChannels(ffprobe: string, file: string): Promise<number> {
  const r = await run(ffprobe, ["-v", "error", "-select_streams", "a:0", "-show_entries", "stream=channels", "-of", "csv=p=0", file]);
  return Number(r.stdout.trim()) || 2;
}

async function probeVideo(ffprobe: string, file: string) {
  const r = await run(ffprobe, ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height", "-of", "csv=p=0", file]);
  const [w, h] = r.stdout.trim().split(",").map(Number);
  return { width: w, height: h, duration: await duration(file) };
}

function runWithProgress(ffmpeg: string, args: string[], totalSec: number, onProgress?: (p: number) => void): Promise<void> {
  if (process.env.PI_DEMO_DEBUG) console.error(`[pi-demo] ${ffmpeg} ${args.map((a) => (/[\s;'\[\]()]/.test(a) ? `'${a}'` : a)).join(" ")}`);
  return new Promise((resolve, reject) => {
    const child = spawn(ffmpeg, args, { stdio: ["ignore", "pipe", "pipe"] });
    let err = "";
    child.stdout.on("data", (d: Buffer) => {
      const m = d.toString().match(/out_time_us=(\d+)/g);
      if (m && totalSec > 0) {
        const us = Number(m[m.length - 1].split("=")[1]);
        onProgress?.(Math.min(1, us / 1e6 / totalSec));
      }
    });
    child.stderr.on("data", (d: Buffer) => (err += d));
    child.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`ffmpeg exited ${code}:\n${summarizeFfmpegError(err)}`))));
    child.on("error", reject);
  });
}

/**
 * ffmpeg reports the root cause FIRST and then a cascade of "Terminating
 * thread" / "Could not open encoder" noise; lines can also embed a 40 KB
 * filter expression. Keep the causes, drop the cascade, cap line length.
 */
export function summarizeFfmpegError(stderr: string): string {
  const noise = /Terminating thread|Task finished with error|Could not open encoder before EOF|Nothing was written into output|Error reinitializing filters|Conversion failed/;
  const lines = stderr.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const causes = lines.filter((l) => !noise.test(l));
  const pick = (causes.length ? causes : lines).slice(0, 6);
  return pick.map((l) => (l.length > 240 ? `${l.slice(0, 200)} … ${l.slice(-30)}` : l)).join("\n");
}

export const shortSession = (session: string) => basename(session);
