// Draws the app icon for every system: swift packaging/icon.swift
// → packaging/hedit.icns (Mac), packaging/windows/hedit.ico, packaging/linux/icon-{256,512}.png
import AppKit

func draw(_ size: Int) -> Data {
  let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: size, pixelsHigh: size, bitsPerSample: 8, samplesPerPixel: 4,
                             hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
  NSGraphicsContext.saveGraphicsState()
  NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)
  let s = CGFloat(size) / 1024
  // Apple's grid: an 824-point tile in a 1024-point canvas.
  let tile = NSBezierPath(roundedRect: NSRect(x: 100 * s, y: 100 * s, width: 824 * s, height: 824 * s), xRadius: 185 * s, yRadius: 185 * s)
  NSGradient(starting: NSColor(srgbRed: 0.16, green: 0.20, blue: 0.29, alpha: 1), ending: NSColor(srgbRed: 0.08, green: 0.10, blue: 0.16, alpha: 1))!.draw(in: tile, angle: -90)
  func stroke(_ points: [(CGFloat, CGFloat)], _ color: NSColor, _ width: CGFloat) {
    let path = NSBezierPath()
    path.lineWidth = width * s; path.lineCapStyle = .round; path.lineJoinStyle = .round
    for (i, p) in points.enumerated() {
      let at = NSPoint(x: p.0 * s, y: p.1 * s)
      if i == 0 { path.move(to: at) } else { path.line(to: at) }
    }
    color.setStroke(); path.stroke()
  }
  let ink = NSColor(srgbRed: 0.93, green: 0.95, blue: 0.98, alpha: 1)
  stroke([(400, 680), (250, 512), (400, 344)], ink, 62)
  stroke([(624, 680), (774, 512), (624, 344)], ink, 62)
  // The text cursor between the brackets.
  stroke([(512, 720), (512, 304)], NSColor(srgbRed: 0.29, green: 0.80, blue: 0.47, alpha: 1), 54)
  NSGraphicsContext.restoreGraphicsState()
  return rep.representation(using: .png, properties: [:])!
}

let packaging = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
let fm = FileManager.default

// Linux: the launcher's icons.
try! fm.createDirectory(at: packaging.appendingPathComponent("linux"), withIntermediateDirectories: true)
for size in [256, 512] {
  try! draw(size).write(to: packaging.appendingPathComponent("linux/icon-\(size).png"))
}

// Windows: an .ico of PNGs, as Windows Vista and later read them.
let sizes = [16, 24, 32, 48, 64, 128, 256]
var ico = Data([0, 0, 1, 0, UInt8(sizes.count), 0])
var images = Data()
for size in sizes {
  let png = draw(size)
  let offset = 6 + 16 * sizes.count + images.count
  var entry = Data([UInt8(size & 0xFF), UInt8(size & 0xFF), 0, 0, 1, 0, 32, 0])
  withUnsafeBytes(of: UInt32(png.count).littleEndian) { entry.append(contentsOf: $0) }
  withUnsafeBytes(of: UInt32(offset).littleEndian) { entry.append(contentsOf: $0) }
  ico.append(entry)
  images.append(png)
}
ico.append(images)
try! fm.createDirectory(at: packaging.appendingPathComponent("windows"), withIntermediateDirectories: true)
try! ico.write(to: packaging.appendingPathComponent("windows/hedit.ico"))

// The Mac: an .icns from an iconset.
let set = fm.temporaryDirectory.appendingPathComponent("hedit-\(ProcessInfo.processInfo.processIdentifier).iconset")
try! fm.createDirectory(at: set, withIntermediateDirectories: true)
for points in [16, 32, 128, 256, 512] {
  try! draw(points).write(to: set.appendingPathComponent("icon_\(points)x\(points).png"))
  try! draw(points * 2).write(to: set.appendingPathComponent("icon_\(points)x\(points)@2x.png"))
}
let tool = Process()
tool.executableURL = URL(fileURLWithPath: "/usr/bin/iconutil")
tool.arguments = ["-c", "icns", set.path, "-o", packaging.appendingPathComponent("hedit.icns").path]
try! tool.run(); tool.waitUntilExit()
try? fm.removeItem(at: set)
exit(tool.terminationStatus)
