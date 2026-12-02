import AppKit
import CoreGraphics
import Foundation

let args = CommandLine.arguments
guard args.count >= 2 else {
    fputs("Usage: make_icon.swift <output_iconset_dir>\n", stderr)
    exit(1)
}
let iconsetDir = args[1]
let fm = FileManager.default
try? fm.createDirectory(atPath: iconsetDir, withIntermediateDirectories: true)

func renderIcon(px: Int) -> NSImage {
    let size = CGSize(width: px, height: px)
    let rep = NSBitmapImageRep(
        bitmapDataPlanes: nil,
        pixelsWide: px,
        pixelsHigh: px,
        bitsPerSample: 8,
        samplesPerPixel: 4,
        hasAlpha: true,
        isPlanar: false,
        colorSpaceName: .deviceRGB,
        bytesPerRow: 0,
        bitsPerPixel: 0
    )!
    NSGraphicsContext.saveGraphicsState()
    let ctx = NSGraphicsContext(bitmapImageRep: rep)!
    NSGraphicsContext.current = ctx
    let cg = ctx.cgContext
    cg.setAllowsAntialiasing(true)
    cg.setShouldAntialias(true)

    let s = CGFloat(px)
    let pad = s * 0.085
    let rect = CGRect(x: pad, y: pad, width: s - pad * 2, height: s - pad * 2)
    let corner = rect.width * 0.225

    // macOS Big Sur / Sequoia squircle silhouette with soft shadow
    let squircle = CGPath(roundedRect: rect, cornerWidth: corner, cornerHeight: corner, transform: nil)

    cg.saveGState()
    cg.setShadow(offset: CGSize(width: 0, height: -s * 0.025), blur: s * 0.05, color: NSColor(calibratedWhite: 0, alpha: 0.45).cgColor)
    cg.addPath(squircle)
    cg.setFillColor(NSColor(calibratedRed: 0.06, green: 0.075, blue: 0.125, alpha: 1.0).cgColor)
    cg.fillPath()
    cg.restoreGState()

    // Clip to squircle for internal layered gradients
    cg.saveGState()
    cg.addPath(squircle)
    cg.clip()

    let cs = CGColorSpaceCreateDeviceRGB()

    // Base deep obsidian-indigo diagonal gradient
    let bgColors = [
        NSColor(calibratedRed: 0.11, green: 0.13, blue: 0.24, alpha: 1.0).cgColor,
        NSColor(calibratedRed: 0.055, green: 0.068, blue: 0.115, alpha: 1.0).cgColor,
        NSColor(calibratedRed: 0.035, green: 0.042, blue: 0.075, alpha: 1.0).cgColor,
    ] as CFArray
    if let grad = CGGradient(colorsSpace: cs, colors: bgColors, locations: [0.0, 0.55, 1.0]) {
        cg.drawLinearGradient(
            grad,
            start: CGPoint(x: rect.minX, y: rect.maxY),
            end: CGPoint(x: rect.maxX, y: rect.minY),
            options: []
        )
    }

    // Top-right luminous cyan/indigo aura
    let auraColors = [
        NSColor(calibratedRed: 0.36, green: 0.42, blue: 0.98, alpha: 0.55).cgColor,
        NSColor(calibratedRed: 0.18, green: 0.78, blue: 0.95, alpha: 0.22).cgColor,
        NSColor(calibratedRed: 0.10, green: 0.12, blue: 0.25, alpha: 0.0).cgColor,
    ] as CFArray
    if let rGrad = CGGradient(colorsSpace: cs, colors: auraColors, locations: [0.0, 0.48, 1.0]) {
        cg.drawRadialGradient(
            rGrad,
            startCenter: CGPoint(x: rect.maxX - rect.width * 0.22, y: rect.maxY - rect.height * 0.18),
            startRadius: 0,
            endCenter: CGPoint(x: rect.midX, y: rect.midY),
            endRadius: rect.width * 0.78,
            options: [.drawsAfterEndLocation]
        )
    }

    // Bottom-left subtle violet warmth
    let warmColors = [
        NSColor(calibratedRed: 0.58, green: 0.26, blue: 0.96, alpha: 0.38).cgColor,
        NSColor(calibratedRed: 0.58, green: 0.26, blue: 0.96, alpha: 0.0).cgColor,
    ] as CFArray
    if let wGrad = CGGradient(colorsSpace: cs, colors: warmColors, locations: [0.0, 1.0]) {
        cg.drawRadialGradient(
            wGrad,
            startCenter: CGPoint(x: rect.minX + rect.width * 0.2, y: rect.minY + rect.height * 0.2),
            startRadius: 0,
            endCenter: CGPoint(x: rect.minX + rect.width * 0.2, y: rect.minY + rect.height * 0.2),
            endRadius: rect.width * 0.58,
            options: []
        )
    }

    // Translucent frosted center medallion ring
    let ringRadius = rect.width * 0.31
    let ringRect = CGRect(x: rect.midX - ringRadius, y: rect.midY - ringRadius, width: ringRadius * 2, height: ringRadius * 2)
    cg.setFillColor(NSColor(calibratedWhite: 1.0, alpha: 0.075).cgColor)
    cg.fillEllipse(in: ringRect)
    cg.setStrokeColor(NSColor(calibratedRed: 0.56, green: 0.72, blue: 1.0, alpha: 0.38).cgColor)
    cg.setLineWidth(max(1.5, s * 0.012))
    cg.strokeEllipse(in: ringRect)

    // Luminous Indigo -> Cyan inner play prism (rounded triangle)
    let cx = rect.midX + rect.width * 0.025
    let cy = rect.midY
    let triR = rect.width * 0.175
    let p1 = CGPoint(x: cx - triR * 0.72, y: cy + triR * 0.88)
    let p2 = CGPoint(x: cx + triR * 0.98, y: cy)
    let p3 = CGPoint(x: cx - triR * 0.72, y: cy - triR * 0.88)

    let playPath = CGMutablePath()
    let rad = s * 0.036
    playPath.move(to: CGPoint(x: (p1.x + p3.x) / 2, y: (p1.y + p3.y) / 2))
    playPath.addArc(tangent1End: p1, tangent2End: p2, radius: rad)
    playPath.addArc(tangent1End: p2, tangent2End: p3, radius: rad)
    playPath.addArc(tangent1End: p3, tangent2End: p1, radius: rad)
    playPath.closeSubpath()

    cg.saveGState()
    cg.setShadow(offset: CGSize(width: 0, height: -s * 0.015), blur: s * 0.045, color: NSColor(calibratedRed: 0.32, green: 0.56, blue: 1.0, alpha: 0.65).cgColor)
    cg.addPath(playPath)
    cg.clip()

    let playColors = [
        NSColor(calibratedRed: 1.0, green: 1.0, blue: 1.0, alpha: 1.0).cgColor,
        NSColor(calibratedRed: 0.84, green: 0.92, blue: 1.0, alpha: 1.0).cgColor,
    ] as CFArray
    if let pGrad = CGGradient(colorsSpace: cs, colors: playColors, locations: [0.0, 1.0]) {
        cg.drawLinearGradient(
            pGrad,
            start: CGPoint(x: cx - triR, y: cy + triR),
            end: CGPoint(x: cx + triR, y: cy - triR),
            options: []
        )
    }
    cg.restoreGState()

    // Crisp specular inner rim
    cg.addPath(squircle)
    cg.setStrokeColor(NSColor(calibratedWhite: 1.0, alpha: 0.16).cgColor)
    cg.setLineWidth(max(1.0, s * 0.01))
    cg.strokePath()

    cg.restoreGState()
    NSGraphicsContext.restoreGraphicsState()

    let img = NSImage(size: size)
    img.addRepresentation(rep)
    return img
}

let specs: [(String, Int)] = [
    ("icon_16x16.png", 16),
    ("icon_16x16@2x.png", 32),
    ("icon_32x32.png", 32),
    ("icon_32x32@2x.png", 64),
    ("icon_128x128.png", 128),
    ("icon_128x128@2x.png", 256),
    ("icon_256x256.png", 256),
    ("icon_256x256@2x.png", 512),
    ("icon_512x512.png", 512),
    ("icon_512x512@2x.png", 1024),
]

for (name, px) in specs {
    let img = renderIcon(px: px)
    if let tiff = img.tiffRepresentation,
       let rep = NSBitmapImageRep(data: tiff),
       let png = rep.representation(using: .png, properties: [:]) {
        let out = (iconsetDir as NSString).appendingPathComponent(name)
        try png.write(to: URL(fileURLWithPath: out))
    }
}
print("Generated iconset at \(iconsetDir)")
