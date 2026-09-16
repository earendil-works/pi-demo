// mouselog - logs normalised mouse position + left-click events for a given display.
// Output CSV: kind,t_seconds,x_norm,y_norm   (kind = click | move)
// Coordinates are normalised 0..1 against the display's bounds so they map onto
// the captured video regardless of Retina scaling.
import CoreGraphics
import Foundation

var displayIndex = 0
let args = CommandLine.arguments
if let i = args.firstIndex(of: "--display"), i + 1 < args.count {
    displayIndex = Int(args[i + 1]) ?? 0
}

var displays = [CGDirectDisplayID](repeating: 0, count: 16)
var count: UInt32 = 0
CGGetActiveDisplayList(16, &displays, &count)
guard displayIndex < Int(count) else {
    FileHandle.standardError.write("mouselog: no display at index \(displayIndex)\n".data(using: .utf8)!)
    exit(1)
}
let bounds = CGDisplayBounds(displays[displayIndex])
let t0 = Date().timeIntervalSince1970

print("# t0=\(t0) display=\(displayIndex) bounds=\(bounds.origin.x),\(bounds.origin.y),\(bounds.width),\(bounds.height)")
fflush(stdout)

var wasDown = false
var lastSample = -1.0

while true {
    let t = Date().timeIntervalSince1970 - t0
    guard let ev = CGEvent(source: nil) else { usleep(8000); continue }
    let p = ev.location                                  // global, top-left origin
    let nx = (p.x - bounds.origin.x) / bounds.width
    let ny = (p.y - bounds.origin.y) / bounds.height
    let inside = nx >= 0 && nx <= 1 && ny >= 0 && ny <= 1

    let down = CGEventSource.buttonState(.combinedSessionState, button: .left)
    if down && !wasDown && inside {
        print(String(format: "click,%.3f,%.4f,%.4f", t, nx, ny))
        fflush(stdout)
    }
    wasDown = down

    if t - lastSample >= 0.1 && inside {
        print(String(format: "move,%.3f,%.4f,%.4f", t, nx, ny))
        fflush(stdout)
        lastSample = t
    }
    usleep(8000)   // ~125 Hz poll
}
