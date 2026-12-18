// micrec - drop-free microphone recorder with an exact first-sample epoch.
//
//   micrec --out audio.wav --sync mic.sync [--device "MacBook Air Microphone"] [--parent PID]
//
// Uses AVAudioEngine (the system audio graph), which never drops buffers -
// unlike ffmpeg's avfoundation reader, which keeps a single buffer slot and
// silently lost ~10% of samples in every capture we measured.
// Writes 16-bit PCM WAV at the device's native rate. Stop with SIGTERM/SIGINT.
// The sync file gets MIC_START=<epoch seconds of the first sample>.
import AVFoundation
import CoreAudio
import Foundation

var outPath = "audio.wav"
var syncPath = ""
var deviceName = ""
var parentPid: pid_t = 0
var args = Array(CommandLine.arguments.dropFirst())
while !args.isEmpty {
    let a = args.removeFirst()
    switch a {
    case "--out": outPath = args.removeFirst()
    case "--sync": syncPath = args.removeFirst()
    case "--device": deviceName = args.removeFirst()
    case "--parent": parentPid = pid_t(args.removeFirst()) ?? 0
    default:
        FileHandle.standardError.write("micrec: unknown arg \(a)\n".data(using: .utf8)!)
        exit(2)
    }
}

func fail(_ msg: String) -> Never {
    FileHandle.standardError.write("micrec: \(msg)\n".data(using: .utf8)!)
    exit(1)
}

// ---- optional: pick input device by name substring
func findDevice(named needle: String) -> AudioDeviceID? {
    var addr = AudioObjectPropertyAddress(mSelector: kAudioHardwarePropertyDevices,
                                          mScope: kAudioObjectPropertyScopeGlobal,
                                          mElement: kAudioObjectPropertyElementMain)
    var size: UInt32 = 0
    guard AudioObjectGetPropertyDataSize(AudioObjectID(kAudioObjectSystemObject), &addr, 0, nil, &size) == noErr else { return nil }
    var ids = [AudioDeviceID](repeating: 0, count: Int(size) / MemoryLayout<AudioDeviceID>.size)
    guard AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &addr, 0, nil, &size, &ids) == noErr else { return nil }
    for id in ids {
        var nameAddr = AudioObjectPropertyAddress(mSelector: kAudioObjectPropertyName,
                                                  mScope: kAudioObjectPropertyScopeGlobal,
                                                  mElement: kAudioObjectPropertyElementMain)
        var nameRef: Unmanaged<CFString>?
        var nsize = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
        guard AudioObjectGetPropertyData(id, &nameAddr, 0, nil, &nsize, &nameRef) == noErr,
              let cf = nameRef?.takeRetainedValue() else { continue }
        let name = cf as String
        // must have input streams
        var inAddr = AudioObjectPropertyAddress(mSelector: kAudioDevicePropertyStreams,
                                                mScope: kAudioDevicePropertyScopeInput,
                                                mElement: kAudioObjectPropertyElementMain)
        var isize: UInt32 = 0
        AudioObjectGetPropertyDataSize(id, &inAddr, 0, nil, &isize)
        if isize > 0 && name.localizedCaseInsensitiveContains(needle) { return id }
    }
    return nil
}

let engine = AVAudioEngine()
let input = engine.inputNode

if !deviceName.isEmpty {
    guard var dev = findDevice(named: deviceName) else { fail("no input device matching '\(deviceName)'") }
    guard let au = input.audioUnit else { fail("no input audio unit") }
    let st = AudioUnitSetProperty(au, kAudioOutputUnitProperty_CurrentDevice, kAudioUnitScope_Global, 0,
                                  &dev, UInt32(MemoryLayout<AudioDeviceID>.size))
    if st != noErr { fail("could not select device (\(st))") }
}

let fmt = input.outputFormat(forBus: 0)
guard fmt.sampleRate > 0, fmt.channelCount > 0 else { fail("input has no format - is a mic connected / permitted?") }

let url = URL(fileURLWithPath: outPath)
let settings: [String: Any] = [
    AVFormatIDKey: kAudioFormatLinearPCM,
    AVSampleRateKey: fmt.sampleRate,
    AVNumberOfChannelsKey: fmt.channelCount,
    AVLinearPCMBitDepthKey: 16,
    AVLinearPCMIsFloatKey: false,
    AVLinearPCMIsBigEndianKey: false,
    AVLinearPCMIsNonInterleaved: false,
]
var file: AVAudioFile? = try? AVAudioFile(forWriting: url, settings: settings,
                                         commonFormat: fmt.commonFormat, interleaved: fmt.isInterleaved)
guard file != nil else { fail("cannot open \(outPath) for writing") }

// host-time -> epoch conversion
var tb = mach_timebase_info()
mach_timebase_info(&tb)
func hostToSeconds(_ h: UInt64) -> Double { Double(h) * Double(tb.numer) / Double(tb.denom) / 1e9 }
let epochAtStart = Date().timeIntervalSince1970
let hostAtStart = hostToSeconds(mach_absolute_time())

var firstEpoch: Double = 0
var frames: Int64 = 0
let lock = NSLock()

input.installTap(onBus: 0, bufferSize: 4096, format: fmt) { buffer, when in
    lock.lock(); defer { lock.unlock() }
    guard let f = file else { return }
    if frames == 0 {
        // when.hostTime is the host time of the first frame in this buffer
        firstEpoch = epochAtStart + (hostToSeconds(when.hostTime) - hostAtStart)
        // write the start NOW: if we are ever killed hard, compose can still sync
        if !syncPath.isEmpty {
            try? String(format: "MIC_START=%.6f\nMIC_RATE=%.0f\n", firstEpoch, fmt.sampleRate)
                .write(toFile: syncPath, atomically: true, encoding: .utf8)
        }
    }
    do { try f.write(from: buffer); frames += Int64(buffer.frameLength) } catch { }
}

func finish() {
    lock.lock()
    engine.stop()
    input.removeTap(onBus: 0)
    file = nil                         // closes and finalises the WAV header
    let dur = Double(frames) / fmt.sampleRate
    if !syncPath.isEmpty {
        let s = String(format: "MIC_START=%.6f\nMIC_RATE=%.0f\nMIC_FRAMES=%lld\nMIC_SECONDS=%.3f\n",
                       firstEpoch, fmt.sampleRate, frames, dur)
        try? s.write(toFile: syncPath, atomically: true, encoding: .utf8)
    }
    FileHandle.standardError.write(String(format: "micrec: %.1fs written to %@\n", dur, outPath).data(using: .utf8)!)
    lock.unlock()
    exit(0)
}

for sig in [SIGTERM, SIGINT, SIGHUP] {
    signal(sig, SIG_IGN)
    let src = DispatchSource.makeSignalSource(signal: sig, queue: .main)
    src.setEventHandler { finish() }
    src.resume()
    _ = Unmanaged.passRetained(src as AnyObject)   // keep alive
}

// Orphan guard: if pi dies without stopping us we get re-parented to launchd.
// Finish the file cleanly instead of recording forever.
if parentPid > 0 {
    let timer = DispatchSource.makeTimerSource(queue: .main)
    timer.schedule(deadline: .now() + 1, repeating: 1)
    timer.setEventHandler { if getppid() != parentPid || kill(parentPid, 0) != 0 { finish() } }
    timer.resume()
    _ = Unmanaged.passRetained(timer as AnyObject)
}

do { try engine.start() } catch { fail("engine start failed: \(error)") }
FileHandle.standardError.write(String(format: "micrec: recording %.0f Hz x%d -> %@\n",
                                      fmt.sampleRate, fmt.channelCount, outPath).data(using: .utf8)!)
RunLoop.main.run()
