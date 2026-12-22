import AppKit

let canvas: CGFloat = 1024
let forest = "#23654e", paper = "#fafaf6", live = "#8fe3b5", white = "#ffffff"

struct Mark {
  let radius, spread, stroke, dot, gap: CGFloat
  static let regular = Mark(radius: 150, spread: 206, stroke: 74, dot: 50, gap: 47)
  static let small = Mark(radius: 172, spread: 236, stroke: 104, dot: 74, gap: 57)

  func point(_ side: CGFloat, _ angle: CGFloat) -> CGPoint {
    CGPoint(x: canvas / 2 + side * spread + radius * cos(angle), y: canvas / 2 + radius * sin(angle))
  }
  var tangent: CGFloat { asin(radius / spread) }
  var dotAngle: CGFloat { -.pi / 4 }
  var start: CGFloat { dotAngle + gap * .pi / 180 }
  var end: CGFloat { dotAngle - gap * .pi / 180 }
  var dotCenter: CGPoint { point(1, dotAngle) }

  var path: CGPath {
    let path = CGMutablePath()
    let right = CGPoint(x: canvas / 2 + spread, y: canvas / 2), left = CGPoint(x: canvas / 2 - spread, y: canvas / 2)
    let near = .pi / 2 + tangent, far = .pi / 2 - tangent
    path.move(to: point(1, start))
    path.addArc(center: right, radius: radius, startAngle: start, endAngle: near, clockwise: false)
    path.addLine(to: point(-1, -far))
    path.addArc(center: left, radius: radius, startAngle: -far, endAngle: far, clockwise: true)
    path.addLine(to: point(1, -near))
    path.addArc(center: right, radius: radius, startAngle: -near, endAngle: end, clockwise: false)
    return path
  }

  var svgPath: String {
    func xy(_ p: CGPoint) -> String { String(format: "%.1f %.1f", p.x, p.y) }
    let near = .pi / 2 + tangent, far = .pi / 2 - tangent, r = Int(radius)
    return "M\(xy(point(1, start)))A\(r) \(r) 0 0 1 \(xy(point(1, near)))L\(xy(point(-1, -far)))"
      + "A\(r) \(r) 0 1 0 \(xy(point(-1, far)))L\(xy(point(1, -near)))A\(r) \(r) 0 0 1 \(xy(point(1, end)))"
  }
}

func color(_ hex: String) -> CGColor {
  let value = Int(hex.dropFirst(), radix: 16)!
  return CGColor(srgbRed: CGFloat(value >> 16) / 255, green: CGFloat(value >> 8 & 255) / 255, blue: CGFloat(value & 255) / 255, alpha: 1)
}

func png(_ file: String, size: Int, mark: Mark, scale: CGFloat = 1, tile: (inset: CGFloat, corner: CGFloat)? = nil,
         line: String = paper, dot: String = live) throws {
  let opaque = tile.map { $0.inset == 0 && $0.corner == 0 } ?? false
  let context = CGContext(data: nil, width: size, height: size, bitsPerComponent: 8, bytesPerRow: 0,
    space: CGColorSpace(name: CGColorSpace.sRGB)!,
    bitmapInfo: (opaque ? CGImageAlphaInfo.noneSkipLast : .premultipliedLast).rawValue)!
  context.translateBy(x: 0, y: CGFloat(size))
  context.scaleBy(x: CGFloat(size) / canvas, y: -CGFloat(size) / canvas)
  if let tile {
    let rect = CGRect(x: 0, y: 0, width: canvas, height: canvas).insetBy(dx: tile.inset, dy: tile.inset)
    context.setFillColor(color(forest))
    context.addPath(CGPath(roundedRect: rect, cornerWidth: tile.corner, cornerHeight: tile.corner, transform: nil))
    context.fillPath()
  }
  context.translateBy(x: canvas / 2, y: canvas / 2)
  context.scaleBy(x: scale, y: scale)
  context.translateBy(x: -canvas / 2, y: -canvas / 2)
  context.setStrokeColor(color(line))
  context.setLineWidth(mark.stroke)
  context.setLineCap(.round)
  context.setLineJoin(.round)
  context.addPath(mark.path)
  context.strokePath()
  context.setFillColor(color(dot))
  context.fillEllipse(in: CGRect(x: mark.dotCenter.x - mark.dot, y: mark.dotCenter.y - mark.dot, width: mark.dot * 2, height: mark.dot * 2))
  let data = NSBitmapImageRep(cgImage: context.makeImage()!).representation(using: .png, properties: [:])!
  try data.write(to: URL(fileURLWithPath: file))
}

func favicon(_ file: String) throws {
  let mark = Mark.small
  let svg = """
  <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024"><rect width="1024" height="1024" rx="230" fill="\(forest)"/>\
  <path d="\(mark.svgPath)" fill="none" stroke="\(paper)" stroke-width="\(Int(mark.stroke))" stroke-linecap="round" stroke-linejoin="round"/>\
  <circle cx="\(String(format: "%.1f", mark.dotCenter.x))" cy="\(String(format: "%.1f", mark.dotCenter.y))" r="\(Int(mark.dot))" fill="\(live)"/></svg>

  """
  try svg.write(toFile: file, atomically: true, encoding: .utf8)
}

let arguments = CommandLine.arguments
if arguments.count == 3, arguments[1] == "--iconset" {
  for size in [16, 32, 128, 256, 512] {
    for scale in [1, 2] {
      try png("\(arguments[2])/icon_\(size)x\(size)\(scale == 2 ? "@2x" : "").png", size: size * scale,
              mark: size <= 32 ? .small : .regular, scale: 0.8, tile: (100, 185))
    }
  }
} else if arguments.count == 1 {
  let phone = "apps/mobile/assets", web = "apps/web/public"
  try png("\(phone)/icon.png", size: 1024, mark: .regular, tile: (0, 0))
  try png("\(phone)/android-icon-foreground.png", size: 1024, mark: .regular, scale: 0.62)
  try png("\(phone)/android-icon-monochrome.png", size: 1024, mark: .regular, scale: 0.62, line: white, dot: white)
  try png("\(phone)/notification-icon.png", size: 96, mark: .small, line: white, dot: white)
  try png("\(phone)/splash-icon.png", size: 1024, mark: .regular, scale: 0.62, line: forest, dot: "#5ac98f")
  try png("\(phone)/favicon.png", size: 48, mark: .small, tile: (0, 230))
  try png("\(web)/apple-touch-icon.png", size: 180, mark: .regular, tile: (0, 0))
  try favicon("\(web)/favicon.svg")
} else {
  FileHandle.standardError.write(Data("Usage: swift scripts/brand-icons.swift [--iconset DIR]\n".utf8))
  exit(2)
}
