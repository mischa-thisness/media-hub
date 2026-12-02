import AppKit
import CoreGraphics
import Foundation

// Generates native Apple TV 4K layered 3D parallax App Icon (.imagestack) + Top Shelf (.imageset)
// inside tvos/MediaHubTV/Resources/Assets.xcassets/App Icon & Top Shelf Image.brandassets/
// Matches MediaHub's desktop obsidian-indigo-cyan cinema brand.

let args = CommandLine.arguments
guard args.count >= 2 else {
    fputs("Usage: make_tvos_assets.swift <Assets.xcassets path>\n", stderr)
    exit(1)
}

let assetsRoot = args[1]
let brandRoot = (assetsRoot as NSString).appendingPathComponent("App Icon & Top Shelf Image.brandassets")
let fm = FileManager.default

func ensureDir(_ path: String) throws {
    try fm.createDirectory(atPath: path, withIntermediateDirectories: true)
}

func writeJSON(_ obj: Any, to path: String) throws {
    let data = try JSONSerialization.data(withJSONObject: obj, options: [.prettyPrinted, .sortedKeys])
    try data.write(to: URL(fileURLWithPath: path))
}

func savePNG(width: Int, height: Int, opaque: Bool, to path: String, draw: (CGContext, CGRect) -> Void) throws {
    let cs = CGColorSpaceCreateDeviceRGB()
    let bitmapInfo: UInt32 = opaque
        ? CGImageAlphaInfo.noneSkipLast.rawValue
        : CGImageAlphaInfo.premultipliedLast.rawValue
    guard let cg = CGContext(
        data: nil,
        width: width,
        height: height,
        bitsPerComponent: 8,
        bytesPerRow: width * 4,
        space: cs,
        bitmapInfo: bitmapInfo
    ) else {
        throw NSError(domain: "MediaHubTVAssets", code: 2, userInfo: [NSLocalizedDescriptionKey: "CGContext init failed"])
    }

    cg.setAllowsAntialiasing(true)
    cg.setShouldAntialias(true)
    cg.interpolationQuality = .high

    let rect = CGRect(x: 0, y: 0, width: CGFloat(width), height: CGFloat(height))
    if opaque {
        cg.setFillColor(NSColor(calibratedRed: 0.03, green: 0.04, blue: 0.08, alpha: 1.0).cgColor)
        cg.fill(rect)
    } else {
        cg.clear(rect)
    }

    let nsCtx = NSGraphicsContext(cgContext: cg, flipped: false)
    NSGraphicsContext.saveGraphicsState()
    NSGraphicsContext.current = nsCtx
    draw(cg, rect)
    NSGraphicsContext.restoreGraphicsState()

    guard let cgImg = cg.makeImage() else {
        throw NSError(domain: "MediaHubTVAssets", code: 3, userInfo: [NSLocalizedDescriptionKey: "makeImage failed"])
    }
    let rep = NSBitmapImageRep(cgImage: cgImg)
    guard let png = rep.representation(using: .png, properties: [:]) else {
        throw NSError(domain: "MediaHubTVAssets", code: 1, userInfo: [NSLocalizedDescriptionKey: "PNG encode failed"])
    }
    try png.write(to: URL(fileURLWithPath: path))
}

func drawBackLayer(cg: CGContext, rect: CGRect, isWideBanner: Bool) {
    let cs = CGColorSpaceCreateDeviceRGB()
    // Deep obsidian-indigo cinema gradient
    let bgColors = [
        NSColor(calibratedRed: 0.085, green: 0.105, blue: 0.215, alpha: 1.0).cgColor,
        NSColor(calibratedRed: 0.042, green: 0.055, blue: 0.115, alpha: 1.0).cgColor,
        NSColor(calibratedRed: 0.022, green: 0.028, blue: 0.058, alpha: 1.0).cgColor,
    ] as CFArray
    if let grad = CGGradient(colorsSpace: cs, colors: bgColors, locations: [0.0, 0.52, 1.0]) {
        cg.drawLinearGradient(
            grad,
            start: CGPoint(x: rect.minX, y: rect.maxY),
            end: CGPoint(x: rect.maxX, y: rect.minY),
            options: []
        )
    }

    // Luminous top-right electric indigo -> cyan aura
    let auraColors = [
        NSColor(calibratedRed: 0.34, green: 0.42, blue: 0.98, alpha: 0.62).cgColor,
        NSColor(calibratedRed: 0.14, green: 0.76, blue: 0.96, alpha: 0.26).cgColor,
        NSColor(calibratedRed: 0.06, green: 0.08, blue: 0.18, alpha: 0.0).cgColor,
    ] as CFArray
    if let rGrad = CGGradient(colorsSpace: cs, colors: auraColors, locations: [0.0, 0.46, 1.0]) {
        let center = CGPoint(x: rect.maxX - rect.width * (isWideBanner ? 0.28 : 0.22), y: rect.maxY - rect.height * 0.16)
        cg.drawRadialGradient(
            rGrad,
            startCenter: center,
            startRadius: 0,
            endCenter: center,
            endRadius: max(rect.width, rect.height) * 0.68,
            options: [.drawsAfterEndLocation]
        )
    }

    // Bottom-left violet theater warmth
    let violetColors = [
        NSColor(calibratedRed: 0.54, green: 0.24, blue: 0.96, alpha: 0.44).cgColor,
        NSColor(calibratedRed: 0.54, green: 0.24, blue: 0.96, alpha: 0.0).cgColor,
    ] as CFArray
    if let vGrad = CGGradient(colorsSpace: cs, colors: violetColors, locations: [0.0, 1.0]) {
        let center = CGPoint(x: rect.minX + rect.width * 0.22, y: rect.minY + rect.height * 0.18)
        cg.drawRadialGradient(
            vGrad,
            startCenter: center,
            startRadius: 0,
            endCenter: center,
            endRadius: max(rect.width, rect.height) * 0.58,
            options: []
        )
    }

    // Subtle horizontal cinema light sweep
    let sweepColors = [
        NSColor(calibratedWhite: 1.0, alpha: 0.0).cgColor,
        NSColor(calibratedRed: 0.55, green: 0.72, blue: 1.0, alpha: 0.08).cgColor,
        NSColor(calibratedWhite: 1.0, alpha: 0.0).cgColor,
    ] as CFArray
    if let sGrad = CGGradient(colorsSpace: cs, colors: sweepColors, locations: [0.0, 0.5, 1.0]) {
        cg.drawLinearGradient(
            sGrad,
            start: CGPoint(x: rect.midX, y: rect.maxY),
            end: CGPoint(x: rect.midX, y: rect.minY),
            options: []
        )
    }
}

func drawMiddleMedallionLayer(cg: CGContext, rect: CGRect, center: CGPoint, radius: CGFloat) {
    let cs = CGColorSpaceCreateDeviceRGB()

    // Soft outer indigo-cyan bloom behind ring
    let glowColors = [
        NSColor(calibratedRed: 0.35, green: 0.52, blue: 1.0, alpha: 0.42).cgColor,
        NSColor(calibratedRed: 0.16, green: 0.78, blue: 0.96, alpha: 0.16).cgColor,
        NSColor(calibratedRed: 0.10, green: 0.14, blue: 0.30, alpha: 0.0).cgColor,
    ] as CFArray
    if let gGrad = CGGradient(colorsSpace: cs, colors: glowColors, locations: [0.0, 0.55, 1.0]) {
        cg.drawRadialGradient(
            gGrad,
            startCenter: center,
            startRadius: radius * 0.3,
            endCenter: center,
            endRadius: radius * 1.9,
            options: []
        )
    }

    // Frosted glass medallion circle
    let ringRect = CGRect(x: center.x - radius, y: center.y - radius, width: radius * 2, height: radius * 2)
    cg.saveGState()
    cg.setShadow(offset: CGSize(width: 0, height: -radius * 0.08), blur: radius * 0.25, color: NSColor(calibratedWhite: 0, alpha: 0.45).cgColor)
    cg.setFillColor(NSColor(calibratedRed: 0.14, green: 0.18, blue: 0.34, alpha: 0.58).cgColor)
    cg.fillEllipse(in: ringRect)
    cg.restoreGState()

    // Crisp luminous ring border
    cg.setStrokeColor(NSColor(calibratedRed: 0.56, green: 0.78, blue: 1.0, alpha: 0.62).cgColor)
    cg.setLineWidth(max(2.0, radius * 0.048))
    cg.strokeEllipse(in: ringRect)

    // Subtle inner specular highlight ring
    let innerRect = ringRect.insetBy(dx: radius * 0.08, dy: radius * 0.08)
    cg.setStrokeColor(NSColor(calibratedWhite: 1.0, alpha: 0.14).cgColor)
    cg.setLineWidth(max(1.0, radius * 0.018))
    cg.strokeEllipse(in: innerRect)
}

func drawPlayPrism(cg: CGContext, center: CGPoint, triR: CGFloat) {
    let cs = CGColorSpaceCreateDeviceRGB()
    let cx = center.x + triR * 0.10
    let cy = center.y
    let p1 = CGPoint(x: cx - triR * 0.72, y: cy + triR * 0.88)
    let p2 = CGPoint(x: cx + triR * 0.98, y: cy)
    let p3 = CGPoint(x: cx - triR * 0.72, y: cy - triR * 0.88)

    let path = CGMutablePath()
    let rad = triR * 0.22
    path.move(to: CGPoint(x: (p1.x + p3.x) / 2, y: (p1.y + p3.y) / 2))
    path.addArc(tangent1End: p1, tangent2End: p2, radius: rad)
    path.addArc(tangent1End: p2, tangent2End: p3, radius: rad)
    path.addArc(tangent1End: p3, tangent2End: p1, radius: rad)
    path.closeSubpath()

    cg.saveGState()
    cg.setShadow(
        offset: CGSize(width: 0, height: -triR * 0.09),
        blur: triR * 0.28,
        color: NSColor(calibratedRed: 0.26, green: 0.62, blue: 1.0, alpha: 0.78).cgColor
    )
    cg.addPath(path)
    cg.clip()

    let playColors = [
        NSColor(calibratedRed: 1.0, green: 1.0, blue: 1.0, alpha: 1.0).cgColor,
        NSColor(calibratedRed: 0.82, green: 0.94, blue: 1.0, alpha: 1.0).cgColor,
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
}

func drawWordmark(text: String, subtitle: String?, fontSize: CGFloat, center: CGPoint) {
    let titleAttr: [NSAttributedString.Key: Any] = [
        .font: NSFont.systemFont(ofSize: fontSize, weight: .heavy),
        .foregroundColor: NSColor(calibratedWhite: 0.98, alpha: 0.98),
        .kern: fontSize * 0.02,
    ]
    let titleStr = NSAttributedString(string: text, attributes: titleAttr)
    let titleSize = titleStr.size()
    let titleOrigin = CGPoint(x: center.x - titleSize.width / 2, y: center.y - titleSize.height / 2)
    titleStr.draw(at: titleOrigin)

    if let subtitle {
        let subSizeFont = fontSize * 0.34
        let subAttr: [NSAttributedString.Key: Any] = [
            .font: NSFont.systemFont(ofSize: subSizeFont, weight: .semibold),
            .foregroundColor: NSColor(calibratedRed: 0.64, green: 0.84, blue: 1.0, alpha: 0.88),
            .kern: subSizeFont * 0.14,
        ]
        let subStr = NSAttributedString(string: subtitle.uppercased(), attributes: subAttr)
        let subSize = subStr.size()
        let subOrigin = CGPoint(x: center.x - subSize.width / 2, y: titleOrigin.y - subSize.height - fontSize * 0.18)
        subStr.draw(at: subOrigin)
    }
}

func buildImageStack(name: String, specs: [(scale: String, w: Int, h: Int)]) throws {
    let stackDir = (brandRoot as NSString).appendingPathComponent("\(name).imagestack")
    try ensureDir(stackDir)

    let layerOrder = ["Front", "Middle", "Back"]
    try writeJSON([
        "info": ["author": "xcode", "version": 1],
        "layers": layerOrder.map { ["filename": "\($0).imagestacklayer"] },
    ], to: (stackDir as NSString).appendingPathComponent("Contents.json"))

    for layer in layerOrder {
        let layerDir = (stackDir as NSString).appendingPathComponent("\(layer).imagestacklayer")
        let imgSetDir = (layerDir as NSString).appendingPathComponent("Content.imageset")
        try ensureDir(imgSetDir)
        try writeJSON(["info": ["author": "xcode", "version": 1]], to: (layerDir as NSString).appendingPathComponent("Contents.json"))

        var imagesJSON: [[String: Any]] = []
        for spec in specs {
            let fname = "\(layer.lowercased())_\(spec.scale).png"
            let outPath = (imgSetDir as NSString).appendingPathComponent(fname)
            let isOpaque = (layer == "Back")
            try savePNG(width: spec.w, height: spec.h, opaque: isOpaque, to: outPath) { cg, rect in
                let h = rect.height
                let iconCenter = CGPoint(x: rect.midX, y: rect.midY + h * 0.085)
                let ringR = h * 0.275

                switch layer {
                case "Back":
                    drawBackLayer(cg: cg, rect: rect, isWideBanner: false)
                case "Middle":
                    drawMiddleMedallionLayer(cg: cg, rect: rect, center: iconCenter, radius: ringR)
                case "Front":
                    drawPlayPrism(cg: cg, center: iconCenter, triR: ringR * 0.56)
                    drawWordmark(
                        text: "MediaHub",
                        subtitle: nil,
                        fontSize: h * 0.145,
                        center: CGPoint(x: rect.midX, y: rect.minY + h * 0.165)
                    )
                default:
                    break
                }
            }
            imagesJSON.append([
                "filename": fname,
                "idiom": "tv",
                "scale": spec.scale,
            ])
        }

        try writeJSON([
            "images": imagesJSON,
            "info": ["author": "xcode", "version": 1],
        ], to: (imgSetDir as NSString).appendingPathComponent("Contents.json"))
    }
}

func buildTopShelfImageSet(name: String, specs: [(scale: String, w: Int, h: Int)]) throws {
    let dir = (brandRoot as NSString).appendingPathComponent("\(name).imageset")
    try ensureDir(dir)
    var imagesJSON: [[String: Any]] = []

    for spec in specs {
        let fname = "\(name.replacingOccurrences(of: " ", with: "_").lowercased())_\(spec.scale).png"
        let outPath = (dir as NSString).appendingPathComponent(fname)
        try savePNG(width: spec.w, height: spec.h, opaque: true, to: outPath) { cg, rect in
            drawBackLayer(cg: cg, rect: rect, isWideBanner: true)
            let h = rect.height
            let ringR = h * 0.245
            let iconCenter = CGPoint(x: rect.midX - h * 0.72, y: rect.midY)
            drawMiddleMedallionLayer(cg: cg, rect: rect, center: iconCenter, radius: ringR)
            drawPlayPrism(cg: cg, center: iconCenter, triR: ringR * 0.56)

            // Wordmark & tagline to the right of the medallion
            let textX = rect.midX + h * 0.34
            drawWordmark(
                text: "MediaHub",
                subtitle: "Home Cinema · 4K HDR",
                fontSize: h * 0.195,
                center: CGPoint(x: textX, y: rect.midY + h * 0.04)
            )
        }
        imagesJSON.append([
            "filename": fname,
            "idiom": "tv",
            "scale": spec.scale,
        ])
    }

    try writeJSON([
        "images": imagesJSON,
        "info": ["author": "xcode", "version": 1],
    ], to: (dir as NSString).appendingPathComponent("Contents.json"))
}

// Create Assets.xcassets root & brandassets bundle
try ensureDir(assetsRoot)
try ensureDir(brandRoot)

try writeJSON(["info": ["author": "xcode", "version": 1]], to: (assetsRoot as NSString).appendingPathComponent("Contents.json"))
try writeJSON([
    "assets": [
        [
            "filename": "App Icon - App Store.imagestack",
            "idiom": "tv",
            "role": "primary-app-icon",
            "size": "1280x768",
        ],
        [
            "filename": "App Icon.imagestack",
            "idiom": "tv",
            "role": "primary-app-icon",
            "size": "400x240",
        ],
        [
            "filename": "Top Shelf Image.imageset",
            "idiom": "tv",
            "role": "top-shelf-image",
            "size": "1920x720",
        ],
        [
            "filename": "Top Shelf Image Wide.imageset",
            "idiom": "tv",
            "role": "top-shelf-image-wide",
            "size": "2320x720",
        ],
    ],
    "info": ["author": "xcode", "version": 1],
], to: (brandRoot as NSString).appendingPathComponent("Contents.json"))

try buildImageStack(name: "App Icon", specs: [
    ("1x", 400, 240),
    ("2x", 800, 480),
])
try buildImageStack(name: "App Icon - App Store", specs: [
    ("1x", 1280, 768),
])
try buildTopShelfImageSet(name: "Top Shelf Image", specs: [
    ("1x", 1920, 720),
    ("2x", 3840, 1440),
])
try buildTopShelfImageSet(name: "Top Shelf Image Wide", specs: [
    ("1x", 2320, 720),
    ("2x", 4640, 1440),
])

print("Generated tvOS layered 3D App Icon & Top Shelf assets at \(brandRoot)")
