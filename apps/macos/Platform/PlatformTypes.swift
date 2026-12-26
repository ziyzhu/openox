import AppKit
import MapKit
import QuickLookThumbnailing
import SwiftUI

typealias PlatformColor = NSColor
typealias PlatformFont = NSFont
typealias PlatformImage = NSImage

nonisolated extension NSColor {
    convenience init(hex: UInt32) {
        let r = CGFloat((hex >> 16) & 0xFF) / 255.0
        let g = CGFloat((hex >> 8) & 0xFF) / 255.0
        let b = CGFloat(hex & 0xFF) / 255.0
        self.init(srgbRed: r, green: g, blue: b, alpha: 1.0)
    }

    static func dynamic(light: UInt32, dark: UInt32) -> NSColor {
        NSColor(name: nil) { appearance in
            NSColor(hex: appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua ? dark : light)
        }
    }
}

extension Color {
    init(platformColor: PlatformColor) {
        self.init(nsColor: platformColor)
    }
}

extension Image {
    init(platformImage: PlatformImage) {
        self.init(nsImage: platformImage)
    }
}

extension Theme.Appearance {
    func apply() {
        NSApplication.shared.appearance = switch self {
        case .system: nil
        case .light: NSAppearance(named: .aqua)
        case .dark: NSAppearance(named: .darkAqua)
        }
    }
}

nonisolated extension NSColor {
    static var platformLabel: NSColor { .labelColor }
    static var platformPlaceholder: NSColor { .placeholderTextColor }
    static var platformBackground: NSColor { .windowBackgroundColor }
    static var platformSunkenFill: NSColor { .quaternarySystemFill }
}

nonisolated extension NSFont {
    static func platformPreferred(_ style: NSFont.TextStyle) -> NSFont { preferredFont(forTextStyle: style) }

    var bold: NSFont {
        NSFontManager.shared.convert(self, toHaveTrait: .boldFontMask)
    }

    var lineHeight: CGFloat { ceil(ascender - descender + leading) }
}

nonisolated extension NSImage {
    convenience init(platformCGImage image: CGImage) {
        self.init(cgImage: image, size: NSSize(width: image.width, height: image.height))
    }

    var platformCGImage: CGImage? { cgImage(forProposedRect: nil, context: nil, hints: nil) }
}

@MainActor
enum PlatformPasteboard {
    static var string: String? {
        get { NSPasteboard.general.string(forType: .string) }
        set {
            NSPasteboard.general.clearContents()
            if let newValue { NSPasteboard.general.setString(newValue, forType: .string) }
        }
    }
    static var hasImages: Bool { NSPasteboard.general.canReadObject(forClasses: [NSImage.self]) }
    static var images: [PlatformImage] {
        NSPasteboard.general.readObjects(forClasses: [NSImage.self]) as? [NSImage] ?? []
    }
    static var changeCount: Int { NSPasteboard.general.changeCount }
}

@MainActor
enum PlatformInput {
    static let usesSplitLayout = true

    static func dismissKeyboard() {
        NSApplication.shared.keyWindow?.makeFirstResponder(nil)
    }

    static func selectAll() {
        NSApplication.shared.sendAction(#selector(NSText.selectAll(_:)), to: nil, from: nil)
    }

    static func setIdleTimerDisabled(_ disabled: Bool) {}

    static func openAppSettings() {
        guard let url = URL(string: "x-apple.systempreferences:com.apple.preference.security") else { return }
        NSWorkspace.shared.open(url)
    }

    static func openNotificationSettings() async {
        guard let url = URL(string: "x-apple.systempreferences:com.apple.Notifications-Settings.extension") else { return }
        NSWorkspace.shared.open(url)
    }
}

nonisolated extension QLThumbnailRepresentation {
    var platformImage: PlatformImage { nsImage }
}

nonisolated extension NSColor {
    var platformRGBAKey: String {
        guard let color = usingColorSpace(.sRGB) else { return description }
        return "\(color.redComponent),\(color.greenComponent),\(color.blueComponent),\(color.alphaComponent)"
    }
}

nonisolated extension NSImage {
    static func platformRender(size: CGSize, draw: @escaping () -> Void) -> NSImage {
        NSImage(size: size, flipped: true) { _ in
            draw()
            return true
        }
    }
}

@MainActor
enum PlatformDisplayLink {
    static func make(target: Any, selector: Selector) -> CADisplayLink? {
        (NSApplication.shared.keyWindow?.screen ?? NSScreen.main)?.displayLink(target: target, selector: selector)
    }
}

typealias PlatformTextContentType = NSTextContentType

nonisolated extension NSFont {
    static var platformBodyCapHeight: CGFloat { preferredFont(forTextStyle: .body).capHeight }
}

nonisolated extension NSImage {
    func platformJPEG(quality: CGFloat, overlay: (CGContext) -> Void) -> Data? {
        guard let image = platformCGImage,
              let context = CGContext(
                data: nil, width: image.width, height: image.height, bitsPerComponent: 8, bytesPerRow: 0,
                space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue
              ) else { return nil }
        context.draw(image, in: CGRect(x: 0, y: 0, width: image.width, height: image.height))
        context.translateBy(x: 0, y: CGFloat(image.height))
        context.scaleBy(x: CGFloat(image.width) / size.width, y: -CGFloat(image.height) / size.height)
        overlay(context)
        guard let rendered = context.makeImage() else { return nil }
        return NSBitmapImageRep(cgImage: rendered).representation(using: .jpeg, properties: [.compressionFactor: quality])
    }
}

extension PlatformInput {
    static func announceScreenChange() {}
    static func styleAlertPlaceholder(_ placeholder: String) {}
    static let hasCamera = false
}

extension View {
    func onPlatformKeyboardChange(perform log: @escaping (String, String) -> Void) -> some View { self }
    func onProtectedDataAvailable(perform action: @escaping () -> Void) -> some View { self }
}

extension PlatformInput {
    static func canQuickLook(_ url: URL) -> Bool { true }
}

extension MKMapSnapshotter.Options {
    func usePixelScale() {}
}

extension PlatformInput {
    static func openExternally(_ url: URL) {
        NSWorkspace.shared.open(url)
    }
}
