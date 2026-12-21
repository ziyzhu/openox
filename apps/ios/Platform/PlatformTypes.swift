import MapKit
import QuickLook
import QuickLookThumbnailing
import SwiftUI
import UIKit

typealias PlatformColor = UIColor
typealias PlatformFont = UIFont
typealias PlatformImage = UIImage

nonisolated extension UIColor {
    convenience init(hex: UInt32) {
        let r = CGFloat((hex >> 16) & 0xFF) / 255.0
        let g = CGFloat((hex >> 8) & 0xFF) / 255.0
        let b = CGFloat(hex & 0xFF) / 255.0
        self.init(red: r, green: g, blue: b, alpha: 1.0)
    }

    static func dynamic(light: UInt32, dark: UInt32) -> UIColor {
        UIColor { traits in UIColor(hex: traits.userInterfaceStyle == .dark ? dark : light) }
    }
}

extension Color {
    init(platformColor: PlatformColor) {
        self.init(uiColor: platformColor)
    }
}

extension Image {
    init(platformImage: PlatformImage) {
        self.init(uiImage: platformImage)
    }
}

extension Theme.Appearance {
    var interfaceStyle: UIUserInterfaceStyle {
        switch self {
        case .system: .unspecified
        case .light: .light
        case .dark: .dark
        }
    }

    func apply() {
        for scene in UIApplication.shared.connectedScenes {
            guard let scene = scene as? UIWindowScene else { continue }
            for window in scene.windows {
                window.overrideUserInterfaceStyle = interfaceStyle
            }
        }
    }
}

nonisolated extension UIColor {
    static var platformLabel: UIColor { .label }
    static var platformPlaceholder: UIColor { .placeholderText }
    static var platformBackground: UIColor { .systemBackground }
    static var platformSunkenFill: UIColor { .systemGray6 }
}

nonisolated extension UIFont {
    static func platformPreferred(_ style: UIFont.TextStyle) -> UIFont { preferredFont(forTextStyle: style) }

    var bold: UIFont {
        guard let descriptor = fontDescriptor.withSymbolicTraits(
            fontDescriptor.symbolicTraits.union(.traitBold)) else { return self }
        return UIFont(descriptor: descriptor, size: 0)
    }
}

nonisolated extension UIImage {
    convenience init(platformCGImage image: CGImage) {
        self.init(cgImage: image)
    }

    var platformCGImage: CGImage? { cgImage }
}

@MainActor
enum PlatformPasteboard {
    static var string: String? {
        get { UIPasteboard.general.string }
        set { UIPasteboard.general.string = newValue }
    }
    static var hasImages: Bool { UIPasteboard.general.hasImages }
    static var images: [PlatformImage] { UIPasteboard.general.images ?? [] }
    static var changeCount: Int { UIPasteboard.general.changeCount }
}

@MainActor
enum PlatformInput {
    static var usesSplitLayout: Bool { UIDevice.current.userInterfaceIdiom == .pad }

    static func dismissKeyboard() {
        UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
    }

    static func selectAll() {
        UIApplication.shared.sendAction(#selector(UIResponder.selectAll(_:)), to: nil, from: nil, for: nil)
    }

    static func setIdleTimerDisabled(_ disabled: Bool) {
        UIApplication.shared.isIdleTimerDisabled = disabled
    }

    static func openAppSettings() {
        guard let url = URL(string: UIApplication.openSettingsURLString) else { return }
        UIApplication.shared.open(url)
    }

    static func openNotificationSettings() async {
        guard let url = URL(string: UIApplication.openNotificationSettingsURLString) else { return }
        _ = await UIApplication.shared.open(url)
    }
}

nonisolated extension QLThumbnailRepresentation {
    var platformImage: PlatformImage { uiImage }
}

nonisolated extension UIColor {
    var platformRGBAKey: String {
        var r: CGFloat = 0, g: CGFloat = 0, b: CGFloat = 0, a: CGFloat = 0
        getRed(&r, green: &g, blue: &b, alpha: &a)
        return "\(r),\(g),\(b),\(a)"
    }
}

nonisolated extension UIImage {
    static func platformRender(size: CGSize, draw: () -> Void) -> UIImage {
        UIGraphicsImageRenderer(size: size).image { _ in draw() }
    }
}

@MainActor
enum PlatformDisplayLink {
    static func make(target: Any, selector: Selector) -> CADisplayLink? {
        CADisplayLink(target: target, selector: selector)
    }
}

typealias PlatformTextContentType = UITextContentType

nonisolated extension UIFont {
    static var platformBodyCapHeight: CGFloat {
        preferredFont(forTextStyle: .body, compatibleWith: UITraitCollection(preferredContentSizeCategory: .large)).capHeight
    }
}

nonisolated extension UIImage {
    func platformJPEG(quality: CGFloat, overlay: (CGContext) -> Void) -> Data? {
        UIGraphicsImageRenderer(size: size).image { context in
            draw(at: .zero)
            overlay(context.cgContext)
        }.jpegData(compressionQuality: quality)
    }
}

extension PlatformInput {
    static func announceScreenChange() {
        UIAccessibility.post(notification: .screenChanged, argument: nil)
    }

    static func styleAlertPlaceholder(_ placeholder: String) {
        DispatchQueue.main.async {
            let scene = UIApplication.shared.connectedScenes
                .compactMap { $0 as? UIWindowScene }
                .first { $0.activationState == .foregroundActive }
            var controller = scene?.windows.first(where: \.isKeyWindow)?.rootViewController
            while let presented = controller?.presentedViewController {
                controller = presented
            }
            guard let field = (controller as? UIAlertController)?.textFields?.first else { return }
            field.attributedPlaceholder = NSAttributedString(
                string: placeholder,
                attributes: [.foregroundColor: UIColor.placeholderText]
            )
        }
    }

    static var hasCamera: Bool { UIImagePickerController.isSourceTypeAvailable(.camera) }
}

extension View {
    func onPlatformKeyboardChange(perform log: @escaping (String, String) -> Void) -> some View {
        func detail(_ notification: Notification) -> String {
            let frame = (notification.userInfo?[UIResponder.keyboardFrameEndUserInfoKey] as? NSValue)?.cgRectValue
            let duration = notification.userInfo?[UIResponder.keyboardAnimationDurationUserInfoKey] as? Double ?? -1
            let local = notification.userInfo?[UIResponder.keyboardIsLocalUserInfoKey] as? Bool ?? false
            return "local=\(local) endY=\(frame?.minY ?? -1) height=\(frame?.height ?? -1) duration=\(duration)"
        }
        return onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillChangeFrameNotification)) {
            log("willChangeFrame", detail($0))
        }
        .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardDidHideNotification)) {
            log("didHide", detail($0))
        }
    }

    func onProtectedDataAvailable(perform action: @escaping () -> Void) -> some View {
        onReceive(NotificationCenter.default.publisher(for: UIApplication.protectedDataDidBecomeAvailableNotification)) { _ in action() }
    }
}

extension PlatformInput {
    static func canQuickLook(_ url: URL) -> Bool { QLPreviewController.canPreview(url as NSURL) }
}

extension View {
    func pagedTabs() -> some View { tabViewStyle(.page(indexDisplayMode: .never)) }
}

extension MKMapSnapshotter.Options {
    func usePixelScale() { scale = 1 }
}

extension View {
    func zoomTransition(sourceID: some Hashable, in namespace: Namespace.ID) -> some View {
        navigationTransition(.zoom(sourceID: sourceID, in: namespace))
    }
}

extension PlatformInput {
    static func openExternally(_ url: URL) {
        UIApplication.shared.open(url)
    }
}
