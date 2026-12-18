# pi-demo

Record polished product demos from inside [pi](https://pi.dev): screen + circular webcam bubble + click-driven auto-zoom, exported small enough for socials. macOS only.

```
/rec dell            ● REC 00:07 · DELL U2724DE · cam · mic      ← footer, live
/stop                ⏹ checks → composes automatically
```

## Install

```bash
pi install ~/pi-demo        # or: pi install git:github.com/<you>/pi-demo
```

Then in pi: `/demo setup` — it checks ffmpeg, compiles the two Swift helpers, and verifies permissions. Needs `brew install ffmpeg` and Xcode command-line tools (`swiftc`). `brew install --cask blackhole-2ch` only if you want system audio.

## Commands

| command | what |
|---|---|
| `/rec [screen] [--no-cam] [--sys] [--mic <name>]` | start. Screen is an index or a name fragment: `dell`, `mac`, `1`. Mic defaults to `auto` (this Mac's built-in mic); `--mic` overrides |
| `/stop` | stop, print duration/sync/level checks, then compose with the saved preset |
| `/compose [preset] [session] [flags]` | (re)compose. Defaults: latest session, saved preset. Flags: `--no-zoom --no-cam --corner bl --ring 4 --zoom 1.8 --max-mb 45 --mirror --lufs -14 --gain 12 --denoise --raw-audio` |
| `/demo` | settings menu: screen, camera, mic, system audio, preset, auto-compose, bubble corner, ring, zoom |
| `/demo setup` | environment checks + build native helpers |
| `/demo status` | recording? latest session? current settings |

Or just talk: *"record the Dell"*, *"stop and make a reel with the bubble bottom-left"* — the model has `demo_record` and `demo_compose` tools.

If pi quits while recording, the recording is stopped and saved.

## Presets

| preset | size | fps | cap | for |
|---|---|---|---|---|
| `x` | 1920x1080 | 30 | 512 MB | X / Twitter |
| `linkedin` | 1920x1080 | 30 | 200 MB | LinkedIn |
| `youtube` | 1920x1080 | 60 | — | YouTube |
| `ig-feed` | 1080x1350 | 30 | 100 MB | Instagram feed 4:5 |
| `reels` | 1080x1920 | 30 | 100 MB | Reels / TikTok / Shorts |
| `square` | 1080x1080 | 30 | 100 MB | 1:1 |
| `web` | 1600x900 | 30 | 50 MB | docs, email |

H.264 High / yuv420p / AAC 128k / faststart. CRF 21 with a bitrate ceiling; if the clip would blow the cap it switches to a 2-pass encode sized to fit. Real UI footage lands around **10–15 MB/min** at 1080p.

## Sessions

`~/Movies/demos/<YYYYMMDD-HHMMSS>/`

| file | from | what |
|---|---|---|
| `screen.mov`, `cam.mov` | ffmpeg | video only, near-lossless |
| `audio.wav`, `mic.sync` | micrec | mic, drop-free, first-sample epoch |
| `sys.wav`, `sys.sync` | micrec | BlackHole, only with `--sys` |
| `mouse.log` | mouselog | clicks (normalised 0..1) for auto-zoom |
| `sync.json` | recorder | first-packet epoch of every stream (rebuilt from the logs if a take was never stopped cleanly) |
| `record.log`, `micrec.log` | | raw process output |
| `demo-<preset>.mp4` | composer | the deliverable |

## Architecture

```
extensions/demo.ts     commands, footer status, tools, shutdown safety
lib/recorder.ts        supervises ffmpeg + micrec + mouselog, writes sync.json
lib/composer.ts        presets, zoom expressions, bubble, size budget
lib/sync.ts            stream alignment maths (pure)
lib/devices.ts         resolve screens / cameras / mics by NAME
lib/setup.ts           checks, builds native/bin/* with swiftc
native/micrec.swift    AVAudioEngine recorder - never drops a sample
native/mouselog.swift  cursor + click logger - no Accessibility permission needed
```

Audio is captured by `micrec`, **not** ffmpeg. ffmpeg's avfoundation audio reader keeps a single buffer and silently lost ~10% of samples in every capture we measured; over 11 minutes that was 73 s of drift.

## Audio loudness

A laptop mic at arm's length lands around **-45 LUFS**. Compose used to pass that through untouched, so the export was technically fine and practically inaudible — the raw file and the MP4 both measured a -50 dB mean.

Compose now normalises the voice track every time:

1. **Explicit downmix.** Built-in mic arrays report 3 channels with *no* layout, and ffmpeg guesses — ours was read as "2.1", so the third channel was discarded as an LFE. `pan=stereo|c0=c0|c1=c1` removes the guess.
2. **`highpass=f=70`** to drop desk rumble before it gets amplified.
3. **Measured two-pass `loudnorm`** to `--lufs` (default **-16 LUFS**, TP -1.5 dB). The analysis pass runs audio-only over the same trims at ~50x realtime, so the gain is measured rather than guessed.
4. **`alimiter` as a safety net only** — `level=disabled:latency=true`.

That turns a -45.7 LUFS take into -16.4 LUFS at -0.8 dBFS peak, with the audio/video offset unchanged (measured lag: 0.06 ms).

| Flag | Use |
|---|---|
| `--lufs -14` | louder target (-14 for X/LinkedIn, -16 default, -18 calmer) |
| `--gain 12` | skip measurement, apply a fixed dB gain |
| `--denoise` | hissy room; costs ~2 dB of the target |
| `--raw-audio` | ship the mic exactly as recorded |

Boost is capped at **+35 dB** (`maxBoostDb`): past that a near-silent take is mostly amplified room noise, so compose stops and says so instead of pretending.

## Rules learned from broken recordings

Each of these cost a real take. They're encoded in the code; listed here so nobody re-learns them.

- **Never put the mic in the ffmpeg command.** Shared capture session starves it (crackle, then silence). Even as a separate input it drops ~10% of samples.
- **Never open a video device after an audio device** in the same process — macOS knocks the earlier audio session offline. (Moot now that audio is a separate process.)
- **Never `aresample=async=1` on wallclock-stamped audio.** It "fixes" timestamp jitter by shredding the signal — 97% zero samples.
- **avfoundation screen capture is VFR** with a 1000k timebase. Force `-fps_mode cfr -r N -video_track_timescale 90000` or you get ~3 fps and drift.
- **Every infinite source needs `shortest=1`** on the filter that consumes it (`-loop 1` PNGs, `color=` sources). Otherwise the encode runs forever. Bitten twice.
- **Device indices shift** whenever a phone, monitor or headset comes or goes. Resolve by name at call time.
- **`volumedetect` logs at info level.** Measuring with `-loglevel error` looks like silence.
- **`alimiter`'s auto-level is ON by default.** `level=true` re-raises the signal after `loudnorm` already hit the true-peak target — it silently added +0.4 dB and pushed peaks from -1.5 to -1.1 dBFS. Always `level=disabled` when something upstream owns the level.
- **A 3-channel mic with no layout gets *guessed*.** ffmpeg read the MacBook array as "2.1" and threw away a channel that had real signal. Downmix explicitly with `pan`.
- **Quiet is not broken.** The mic, the WAV and the MP4 all measured identically (-50.5 vs -50.7 dB mean); the composer was faithful and the *source* was 30 dB down. Measure both ends before changing the filter graph.
- **Devices start late** (0.3–1.8 s each, in sequence). Every stream records its first-sample epoch; compose trims to the latest start. Guessing was ~1 s off and flipped sign between runs.
- **Bash 3.2** (macOS default) treats empty arrays as unbound under `set -u` and expands `$S` before a same-line `local S=… X=$S` assigns it. The supervisor is TypeScript now.
- **The only mic is in the MacBook.** Sit within arm's reach, or plug in a real one and `--mic <name>`.
- **`crop` evaluates `w`/`h` once, at configure time** (t = NaN). A time-varying crop never zooms, so for months every export had zero zoom without any error. Auto-zoom uses `zoompan`, which evaluates per frame.
- **ffmpeg's expression parser stops at ~100 levels of nesting.** Nested `if()`s at 3 per zoom segment broke every take with 30+ clicks (`Failed to configure input pad`, then a 0-byte MP4). The zoom is now a flat sum of `clip()`-based smoothstep envelopes, with no nesting at any segment count.
- **ffmpeg's last stderr lines are noise.** The cause comes first and then a cascade of `Terminating thread` lines. Errors now show the first lines, and expressions are truncated.
- **Never pipe a capture process's stderr into pi.** That ties ffmpeg's life to pi's, and buffering every progress line grew to 40 MB+. stderr goes to `record.log`, with `-nostats`.
- **A capture killed hard is unplayable as a plain MOV** (`moov atom not found`). That cost a 25-minute take, 19 GB. Recording uses fragmented MOV now, so a hard kill loses at most the last ~2 s.
- **Children outlive pi.** One `mouselog` ran for 24 hours after pi went away. Children run in their own process group, get SIGTERM from a process-exit hook, and `mouselog`/`micrec` watch their parent: if pi is SIGKILLed they finish their files, and `mouselog` SIGTERMs ffmpeg. `~/Movies/demos/.active.json` lets the next pi start stop any leftovers and write the missing `sync.json`.
- **`session_shutdown` also fires on `/new`, `/resume`, `/fork` and `/reload`**, not just quit, and it used to end the take. The recorder is now one per process and keeps recording across session switches. It only stops on quit.
