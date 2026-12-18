/**
 * pi-demo - record product demos from inside pi.
 *
 *   /rec [screen] [--no-cam] [--sys] [--mic name]   start (footer shows ● REC mm:ss)
 *   /stop                                          stop → checks → auto-compose
 *   /compose [preset] [session] [flags]            compose (defaults: latest session, saved preset)
 *   /demo                                          settings menu   · /demo setup · /demo status
 *
 * Tools for the model: demo_record, demo_compose.
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { basename } from "node:path";
import { COMPOSE_DEFAULTS, PRESETS, compose, type ComposeOptions, type ComposeResult } from "../lib/composer.ts";
import { describeDisplay, listDevices, listDisplays, localMic, resolveScreen, type Display } from "../lib/devices.ts";
import { Recorder, latestSession, reapOrphans, type StopReport } from "../lib/recorder.ts";
import { type Corner, type Settings, loadSettings, saveSettings } from "../lib/settings.ts";
import { formatChecks, runSetup } from "../lib/setup.ts";

const CORNERS: Corner[] = ["br", "bl", "tr", "tl"];
const PRESET_NAMES = Object.keys(PRESETS);

/**
 * One recorder per pi PROCESS, not per extension instance: /new, /resume,
 * /fork and /reload tear the extension down and build a fresh one, and a
 * recording must survive that instead of being cut off mid-take.
 */
const g = globalThis as typeof globalThis & { __piDemoRecorder?: Recorder; __piDemoReaped?: boolean };
const recorder = (g.__piDemoRecorder ??= new Recorder());

export default function (pi: ExtensionAPI) {
  let settings: Settings = loadSettings();
  let ticker: ReturnType<typeof setInterval> | undefined;
  let displayCache: Display[] = [];

  // ---------------------------------------------------------------- status line
  const status = (ctx: ExtensionContext, text?: string) => { if (ctx.hasUI) ctx.ui.setStatus("demo", text); };
  const stopTicker = () => { if (ticker) clearInterval(ticker); ticker = undefined; };
  const startTicker = (ctx: ExtensionContext, label: string) => {
    stopTicker();
    const tick = () => status(ctx, `● REC ${mmss(recorder.elapsed)} ${label}`);
    tick(); ticker = setInterval(tick, 1000);
  };

  // ---------------------------------------------------------------- core actions
  interface StartOverrides { screen?: string; cam?: boolean; mic?: string; systemAudio?: boolean }

  const recLabel = () => {
    const o = recorder.opts;
    if (!o) return "";
    const where = displayCache[o.screen]?.name ?? `screen ${o.screen}`;
    return `· ${where}${o.cam ? " · cam" : ""} · mic${o.systemAudio ? "+sys" : ""}`;
  };
  const bindCrash = (ctx: ExtensionContext) => {
    recorder.onCrash = (msg) => {
      stopTicker(); status(ctx, "⚠ REC stopped - /stop to save");
      if (ctx.hasUI) ctx.ui.notify(`demo: ${msg}\nRun /stop to save what was captured.`, "error");
    };
  };

  async function doStart(ctx: ExtensionContext, ov: StartOverrides): Promise<string> {
    if (recorder.running) throw new Error(`already recording ${basename(recorder.session!)} - /stop first`);
    status(ctx, "● starting…");
    bindCrash(ctx);
    try {
      displayCache = await listDisplays();
      const screen = resolveScreen(ov.screen ?? settings.screen, displayCache);
      const opts = { screen, cam: ov.cam ?? settings.cam, mic: ov.mic ?? settings.mic, systemAudio: ov.systemAudio ?? settings.systemAudio };
      const session = await recorder.start(opts);
      startTicker(ctx, recLabel());
      return session;
    } catch (e) { status(ctx, undefined); throw e; }
  }

  async function doStop(ctx: ExtensionContext, autoCompose = settings.autoCompose): Promise<{ report: StopReport; result?: ComposeResult }> {
    if (!recorder.running) throw new Error("not recording");
    stopTicker(); status(ctx, "⏹ finishing…");
    const report = await recorder.stop();
    if (ctx.hasUI) ctx.ui.notify(formatReport(report), report.warnings.length ? "warning" : "info");
    if (!autoCompose) { status(ctx, undefined); return { report }; }
    const result = await doCompose(ctx, report.session, {});
    return { report, result };
  }

  async function doCompose(ctx: ExtensionContext, session: string, ov: Partial<ComposeOptions>): Promise<ComposeResult> {
    const opts: ComposeOptions = { ...COMPOSE_DEFAULTS, preset: settings.preset, corner: settings.corner, ring: settings.ring, zoom: settings.zoom, ...ov };
    const tag = `⏳ composing ${opts.preset}`;
    status(ctx, `${tag} 0%`);
    try {
      const r = await compose(session, opts, (p) => status(ctx, `${tag} ${Math.round(p * 100)}%`));
      status(ctx, `✓ ${basename(r.out)} · ${r.mb.toFixed(1)} MB`);
      setTimeout(() => status(ctx, undefined), 20_000);
      if (ctx.hasUI) ctx.ui.notify(formatCompose(r), "info");
      return r;
    } catch (e) { status(ctx, undefined); throw e; }
  }

  const notifyError = (ctx: ExtensionContext, e: unknown) => { if (ctx.hasUI) ctx.ui.notify(`demo: ${(e as Error).message}`, "error"); };

  // ---------------------------------------------------------------- /rec
  pi.registerCommand("rec", {
    description: "Start recording a demo: /rec [screen] [--no-cam] [--sys] [--mic <name>]",
    getArgumentCompletions: (prefix) => {
      const opts = [...displayCache.map((d) => d.name.split(" ")[0].toLowerCase()), "mac", "--no-cam", "--cam", "--sys", "--mic"];
      const hits = [...new Set(opts)].filter((o) => o.startsWith(prefix.toLowerCase()));
      return hits.length ? hits.map((v) => ({ value: v, label: v })) : null;
    },
    handler: async (args, ctx) => {
      try {
        const ov = parseRecArgs(args);
        const session = await doStart(ctx, ov);
        ctx.ui.notify(`recording → ${basename(session)}   (/stop when done)`, "info");
      } catch (e) { notifyError(ctx, e); }
    },
  });

  // ---------------------------------------------------------------- /stop
  pi.registerCommand("stop", {
    description: "Stop the recording, run checks, and compose with the saved preset",
    handler: async (_args, ctx) => {
      try { await doStop(ctx); } catch (e) { notifyError(ctx, e); }
    },
  });

  // ---------------------------------------------------------------- /compose
  pi.registerCommand("compose", {
    description: "Compose a session: /compose [preset] [session|latest] [--no-zoom] [--no-cam] [--corner bl] [--ring N] [--zoom N] [--max-mb N] [--mirror] [--lufs N] [--gain dB] [--denoise] [--raw-audio]",
    getArgumentCompletions: (prefix) => {
      const hits = [...PRESET_NAMES, "latest", "--no-zoom", "--no-cam", "--corner", "--ring", "--zoom", "--max-mb", "--mirror", "--lufs", "--gain", "--denoise", "--raw-audio"].filter((o) => o.startsWith(prefix));
      return hits.length ? hits.map((v) => ({ value: v, label: v === "latest" ? v : (PRESETS[v] ? `${v} — ${PRESETS[v].note}` : v) })) : null;
    },
    handler: async (args, ctx) => {
      try {
        const { session, ov } = parseComposeArgs(args);
        const target = session ?? latestSession();
        if (!target) throw new Error("no sessions yet - /rec first");
        await doCompose(ctx, target, ov);
      } catch (e) { notifyError(ctx, e); }
    },
  });

  // ---------------------------------------------------------------- /demo
  pi.registerCommand("demo", {
    description: "Demo recorder settings menu · /demo setup · /demo status",
    getArgumentCompletions: (prefix) => ["setup", "status"].filter((o) => o.startsWith(prefix)).map((v) => ({ value: v, label: v })),
    handler: async (args, ctx) => {
      const sub = args.trim();
      try {
        if (sub === "setup") {
          status(ctx, "⏳ checking…");
          const checks = await runSetup(settings.mic);
          status(ctx, undefined);
          ctx.ui.notify(formatChecks(checks), checks.every((c) => c.ok) ? "info" : "warning");
        } else if (sub === "status") {
          ctx.ui.notify(recorder.running
            ? `● recording ${basename(recorder.session!)} · ${mmss(recorder.elapsed)}`
            : `idle · latest: ${latestSession() ? basename(latestSession()!) : "none"}\n${summarize(settings)}`, "info");
        } else {
          await settingsMenu(ctx);
        }
      } catch (e) { notifyError(ctx, e); }
    },
  });

  async function settingsMenu(ctx: ExtensionContext) {
    for (;;) {
      const items = [
        `Screen        ${settings.screen}`,
        `Camera        ${settings.cam ? "on" : "off"}`,
        `Mic           ${settings.mic}`,
        `System audio  ${settings.systemAudio ? "on (BlackHole)" : "off"}`,
        `Preset        ${settings.preset} — ${PRESETS[settings.preset]?.note ?? ""}`,
        `Auto-compose  ${settings.autoCompose ? "on" : "off"}`,
        `Bubble corner ${settings.corner}`,
        `Ring          ${settings.ring}px`,
        `Zoom          x${settings.zoom}`,
        "Run setup checks",
        "Done",
      ];
      const pick = await ctx.ui.select("pi-demo settings", items);
      if (!pick || pick === "Done") break;
      const key = pick.split(/\s{2,}/)[0];
      switch (key) {
        case "Screen": {
          displayCache = await listDisplays();
          const c = await ctx.ui.select("Record which display?", displayCache.map(describeDisplay));
          if (c) settings.screen = displayCache[Number(c.split(":")[0])].name;
          break;
        }
        case "Camera": settings.cam = !settings.cam; break;
        case "Mic": {
          const d = await listDevices();
          const auto = `auto (local mic: ${localMic(d)?.name ?? "none found"})`;
          const c = await ctx.ui.select("Microphone", [auto, ...d.audio.map((a) => a.name)]);
          if (c) settings.mic = c === auto ? "auto" : c;
          break;
        }
        case "System audio": settings.systemAudio = !settings.systemAudio; break;
        case "Preset": {
          const c = await ctx.ui.select("Export preset", PRESET_NAMES.map((p) => `${p} — ${PRESETS[p].note}`));
          if (c) settings.preset = c.split(" ")[0];
          break;
        }
        case "Auto-compose": settings.autoCompose = !settings.autoCompose; break;
        case "Bubble corner": { const c = await ctx.ui.select("Webcam bubble corner", CORNERS); if (c) settings.corner = c as Corner; break; }
        case "Ring": { const v = await ctx.ui.input("Ring thickness in px (0 = none)", String(settings.ring)); if (v !== undefined && /^\d+$/.test(v)) settings.ring = Number(v); break; }
        case "Zoom": { const v = await ctx.ui.input("Zoom factor on clicks", String(settings.zoom)); const n = Number(v); if (v && n >= 1 && n <= 4) settings.zoom = n; break; }
        case "Run setup checks": ctx.ui.notify(formatChecks(await runSetup(settings.mic)), "info"); break;
      }
      saveSettings(settings);
    }
  }

  // ---------------------------------------------------------------- tools for the model
  pi.registerTool({
    name: "demo_record",
    label: "Demo Record",
    description: "Start or stop a screen+webcam+mic demo recording on this Mac, or report status. Screens can be named ('dell', 'mac') or indexed. Stopping runs quality checks and, by default, composes the shareable video.",
    promptSnippet: "Start/stop a screen+webcam demo recording (demo_record), then export it with demo_compose",
    promptGuidelines: ["Use demo_record when the user asks to record their screen, a demo, or a walkthrough; use demo_compose to export or re-export a recording."],
    parameters: Type.Object({
      action: StringEnum(["start", "stop", "status"] as const),
      screen: Type.Optional(Type.String({ description: "display name fragment or index, e.g. 'dell', 'mac', '1'" })),
      cam: Type.Optional(Type.Boolean({ description: "include webcam bubble (default from settings)" })),
      mic: Type.Optional(Type.String({ description: "microphone name fragment; omit to use the Mac's local built-in mic" })),
      systemAudio: Type.Optional(Type.Boolean({ description: "also capture system audio via BlackHole" })),
      compose: Type.Optional(Type.Boolean({ description: "on stop: compose immediately (default from settings)" })),
    }),
    async execute(_id, p, _signal, _onUpdate, ctx) {
      if (p.action === "status") {
        return text(recorder.running ? `recording ${recorder.session} for ${mmss(recorder.elapsed)}` : `idle; latest session: ${latestSession() ?? "none"}`);
      }
      if (p.action === "start") {
        const session = await doStart(ctx, { screen: p.screen, cam: p.cam, mic: p.mic, systemAudio: p.systemAudio });
        return text(`recording started → ${session}. Call demo_record with action "stop" when the user is done.`);
      }
      const { report, result } = await doStop(ctx, p.compose ?? settings.autoCompose);
      return text(formatReport(report) + (result ? `\n\n${formatCompose(result)}` : ""));
    },
  });

  pi.registerTool({
    name: "demo_compose",
    label: "Demo Compose",
    description: `Export a recorded demo session to a small shareable MP4 with auto-zoom and a webcam bubble. Presets: ${PRESET_NAMES.map((p) => `${p} (${PRESETS[p].note})`).join(", ")}. Session defaults to the latest.`,
    promptSnippet: "Export a demo recording to MP4 for a social preset (demo_compose)",
    parameters: Type.Object({
      session: Type.Optional(Type.String({ description: "session folder path, or omit for the latest" })),
      preset: Type.Optional(StringEnum(PRESET_NAMES as [string, ...string[]])),
      zoom: Type.Optional(Type.Number({ description: "zoom factor on clicks, 1 = none, default 1.6" })),
      noZoom: Type.Optional(Type.Boolean()),
      noCam: Type.Optional(Type.Boolean({ description: "omit the webcam bubble" })),
      corner: Type.Optional(StringEnum(CORNERS)),
      bubble: Type.Optional(Type.Number({ description: "bubble diameter as fraction of frame height, default 0.3" })),
      ring: Type.Optional(Type.Number({ description: "ring thickness px, 0 = none" })),
      mirror: Type.Optional(Type.Boolean()),
      maxMb: Type.Optional(Type.Number({ description: "hard file-size cap in MB (forces 2-pass)" })),
      targetLufs: Type.Optional(Type.Number({ description: "loudness target in LUFS, default -16 (louder = closer to 0)" })),
      audioGain: Type.Optional(Type.Number({ description: "fixed gain in dB instead of loudness normalisation" })),
      denoise: Type.Optional(Type.Boolean({ description: "gentle denoise before the boost, for hissy rooms" })),
      noNormalize: Type.Optional(Type.Boolean({ description: "ship the mic exactly as recorded" })),
    }),
    async execute(_id, p, _signal, _onUpdate, ctx) {
      const session = p.session ?? latestSession();
      if (!session) throw new Error("no sessions recorded yet");
      const { session: _s, ...ov } = p;
      const r = await doCompose(ctx, session, ov as Partial<ComposeOptions>);
      return text(formatCompose(r));
    },
  });

  // ---------------------------------------------------------------- lifecycle
  pi.on("session_start", async (_event, ctx) => {
    if (recorder.running) {                              // carried over from before /new, /resume, /reload
      bindCrash(ctx);
      if (recorder.crashed) status(ctx, "⚠ REC stopped - /stop to save");
      else startTicker(ctx, recLabel());
      return;
    }
    if (g.__piDemoReaped) return;
    g.__piDemoReaped = true;
    // a previous pi died mid-recording: stop its leftovers so the files are finalised
    reapOrphans().then((r) => {
      if (r && ctx.hasUI) ctx.ui.notify(`demo: recovered interrupted recording ${basename(r.session)}${r.killed ? ` (stopped ${r.killed} leftover process${r.killed === 1 ? "" : "es"})` : ""} - /compose ${basename(r.session)}`, "warning");
    }).catch(() => { /* best effort */ });
  });

  pi.on("session_shutdown", async (event) => {
    stopTicker();
    if (event.reason !== "quit") return;                 // session switch / reload: keep recording
    if (recorder.running) await recorder.stop(true);     // pi is exiting: save what we have, skip measurements
  });
}

// ------------------------------------------------------------------ arg parsing

function parseRecArgs(args: string): { screen?: string; cam?: boolean; mic?: string; systemAudio?: boolean } {
  const ov: ReturnType<typeof parseRecArgs> = {};
  const toks = args.trim().split(/\s+/).filter(Boolean);
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    if (t === "--no-cam") ov.cam = false;
    else if (t === "--cam") ov.cam = true;
    else if (t === "--sys" || t === "--system-audio") ov.systemAudio = true;
    else if (t.startsWith("--mic=")) ov.mic = t.slice(6);
    else if (t === "--mic") { const rest: string[] = []; while (toks[i + 1] && !toks[i + 1].startsWith("--")) rest.push(toks[++i]); ov.mic = rest.join(" "); }
    else if (!t.startsWith("--")) ov.screen = t;
    else throw new Error(`unknown flag ${t}`);
  }
  return ov;
}

function parseComposeArgs(args: string): { session?: string; ov: Partial<ComposeOptions> } {
  const ov: Partial<ComposeOptions> = {};
  let session: string | undefined;
  const toks = args.trim().split(/\s+/).filter(Boolean);
  const num = (i: number, name: string) => { const v = Number(toks[i]); if (!Number.isFinite(v)) throw new Error(`${name} needs a number`); return v; };
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    if (PRESETS[t]) ov.preset = t;
    else if (t === "latest") session = undefined;
    else if (t === "--no-zoom") ov.noZoom = true;
    else if (t === "--no-cam") ov.noCam = true;
    else if (t === "--mirror") ov.mirror = true;
    else if (t === "--corner") { const c = toks[++i] as Corner; if (!CORNERS.includes(c)) throw new Error("--corner br|bl|tr|tl"); ov.corner = c; }
    else if (t === "--ring") ov.ring = num(++i, "--ring");
    else if (t === "--zoom") ov.zoom = num(++i, "--zoom");
    else if (t === "--max-mb") ov.maxMb = num(++i, "--max-mb");
    else if (t === "--bubble") ov.bubble = num(++i, "--bubble");
    else if (t === "--lufs") ov.targetLufs = num(++i, "--lufs");
    else if (t === "--gain") ov.audioGain = num(++i, "--gain");
    else if (t === "--denoise") ov.denoise = true;
    else if (t === "--raw-audio") ov.noNormalize = true;
    else if (t.startsWith("--")) throw new Error(`unknown flag ${t}`);
    else session = t.startsWith("/") || t.startsWith("~") ? t.replace(/^~/, process.env.HOME ?? "~") : `${process.env.HOME}/Movies/demos/${t}`;
  }
  return { session, ov };
}

// ------------------------------------------------------------------ formatting

const mmss = (s: number) => `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(Math.floor(s % 60)).padStart(2, "0")}`;
const text = (t: string) => ({ content: [{ type: "text" as const, text: t }], details: {} });

function formatReport(r: StopReport): string {
  const lvl = r.meanDb !== undefined ? ` · audio mean ${r.meanDb.toFixed(0)} dB peak ${r.peakDb?.toFixed(1)} dB` : "";
  const head = `⏹ ${basename(r.session)} · video ${r.videoSec.toFixed(1)}s · audio ${r.audioSec.toFixed(1)}s (mic +${r.micLate.toFixed(2)}s)${lvl}`;
  return r.warnings.length ? `${head}\n${r.warnings.map((w) => `!! ${w}`).join("\n")}` : `${head} · ok`;
}

function formatCompose(r: ComposeResult): string {
  const rate = r.twoPass ? `2-pass ${r.vkbps}k to fit ${r.capMb} MB` : `CRF`;
  const head = `${r.out}\n${r.mb.toFixed(1)} MB · ${r.durationSec.toFixed(0)}s · ${r.segments} zoom${r.segments === 1 ? "" : "s"} · ${rate} · trimmed screen ${r.trims.screen.toFixed(2)}s / cam ${r.trims.cam.toFixed(2)}s / audio ${r.trims.audio.toFixed(2)}s`;
  const cap = r.overCap ? `\n!! ${r.mb.toFixed(1)} MB is over the ${r.capMb} MB cap even at the minimum bitrate - trim the take or pick a larger --max-mb` : "";
  return (r.audio ? `${head}\naudio: ${formatAudio(r.audio)}` : head) + cap;
}

function formatAudio(a: NonNullable<ComposeResult["audio"]>): string {
  const src = `${a.channels}ch${a.mixedSystemAudio ? "+sys" : ""}`;
  if (a.mode === "as-recorded") return `${src} · as recorded (no normalisation)`;
  if (a.mode === "gain") return `${src} · fixed ${a.gainDb!.toFixed(1)} dB`;
  if (a.mode === "loudnorm-1pass") return `${src} · normalised to ${a.targetLufs} LUFS (single pass - measurement failed)`;
  const cap = a.capped ? ` · boost capped, source is very quiet` : "";
  return `${src} · ${a.inputLufs!.toFixed(1)} → ${a.targetLufs} LUFS (+${a.gainDb!.toFixed(1)} dB)${cap}`;
}

const summarize = (s: Settings) =>
  `screen ${s.screen} · cam ${s.cam ? "on" : "off"} · mic ${s.mic} · sys ${s.systemAudio ? "on" : "off"} · preset ${s.preset} · auto-compose ${s.autoCompose ? "on" : "off"}`;
