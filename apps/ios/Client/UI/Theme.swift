import SwiftUI
import UIKit

enum Theme {
    enum Appearance: String, CaseIterable {
        case system
        case light
        case dark

        static let storageKey = "appearance"

        var title: LocalizedStringKey {
            switch self {
            case .system: "System"
            case .light: "Light"
            case .dark: "Dark"
            }
        }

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

    enum Colors {
        static let primary         = DynamicColor(light: 0xFFA500, dark: 0xF5A030)
        static let primaryPressed  = DynamicColor(light: 0xD87A0A, dark: 0xC77410)
        static let surface         = DynamicColor(light: 0xFFFFFF, dark: 0x1C1C1E)
        static let surfaceSunken   = DynamicColor(light: 0xF2F2F7, dark: 0x2C2C2E)
        static let conversationSurface     = DynamicColor(light: 0xFFFFFF, dark: 0x0A0A0A)
        static let conversationCodeSurface = DynamicColor(light: 0xF8F8F8, dark: surface.dark)
        static let conversationCodeBorder = DynamicColor(light: 0xE6E6E6, dark: surface.dark)
        static let conversationInlineCode = DynamicColor(light: 0x909090, dark: 0x9A9A9A)
        static let bubble          = DynamicColor(light: 0xF3F3F3, dark: 0x1C1C1E)
        static let background      = DynamicColor(light: 0xF2F2F7, dark: 0x0A0A0A)
        static let onSurface       = DynamicColor(light: 0x000000, dark: 0xECECEC)
        static let onSurfaceMuted  = DynamicColor(light: 0x666666, dark: 0x9A9A9A)
        static let onPrimary       = DynamicColor(light: 0xFFFFFF, dark: 0xFFFFFF)
        static let error           = DynamicColor(light: 0xB8422E, dark: 0xE25A45)
        static let success         = DynamicColor(light: 0x2E9E4F, dark: 0x3CC468)
        static let attention       = DynamicColor(light: 0xF2B705, dark: 0xFFD60A)
        static let indicator       = DynamicColor(light: 0x1A7CF5, dark: 0x3D9BFF)
        static let route           = DynamicColor(light: 0x1A7CF5, dark: 0x3D9BFF)
        static let routeOutline    = DynamicColor(light: 0x0B4FB3, dark: 0x0A3D8F)
        static let routeAlternate  = DynamicColor(light: 0xA9CBF7, dark: 0x5B7FB0)
        static let routeAlternateOutline = DynamicColor(light: 0x6E9BD8, dark: 0x34507A)
    }

    enum Spacing {
        static let xs: CGFloat = 4
        static let sm: CGFloat = 8
        static let md: CGFloat = 12
        static let lg: CGFloat = 16
        static let xl: CGFloat = 24
        static let xxl: CGFloat = 32
    }

    enum Radius {
        static let sm: CGFloat = 8
        static let md: CGFloat = 12
        static let lg: CGFloat = 18
        static let xl: CGFloat = 24
        static let full: CGFloat = 9999
    }

    enum Size {
        static let chipHeight: CGFloat = 32
        static let minimumTouchTarget: CGFloat = 44
    }

    enum Fonts {
        static let display   = Font.system(.largeTitle,  design: .rounded).weight(.bold)
        static let headline  = Font.system(.title2,      design: .rounded).weight(.semibold)
        static let title     = Font.headline
        static let bodyMd    = Font.body
        static let bodySm    = Font.subheadline
        static let caption   = Font.caption
        static let captionMd = Font.caption.weight(.semibold)
        static let captionSm = Font.caption2.weight(.semibold)
        static let labelMd   = Font.system(.subheadline, design: .rounded).weight(.semibold)
    }

    enum Icons {
        static let xs: Font = .caption2.weight(.semibold)
        static let sm: Font = .caption.weight(.bold)
        static let md: Font = .title3
        static let lg: Font = .title2
        static let xl: Font = .largeTitle
    }

    enum ContainerWidth {
        static let readable: CGFloat = 700
    }

    enum Scale {
        static let pressed: CGFloat = 0.97
    }

    enum Animation {
        static let press = SwiftUI.Animation.smooth(duration: 0.12)
        static let quick = SwiftUI.Animation.smooth(duration: 0.15)
        static let standard = SwiftUI.Animation.smooth(duration: 0.2)
        static let handoff = SwiftUI.Animation.smooth(duration: 0.24)
        static let page = SwiftUI.Animation.interpolatingSpring(duration: 0.22, bounce: 0, initialVelocity: 10)
        static let ride = SwiftUI.Animation.smooth(duration: 0.5)
        static let disclosure = SwiftUI.Animation.spring(duration: 0.22, bounce: 0)
        static let reflow = SwiftUI.Animation.spring(duration: 0.28, bounce: 0)
        static let dock = SwiftUI.Animation.spring(duration: 0.35, bounce: 0)
        static let streamFade: Double = 0.2
        static let thinkingHold: Double = 1.2
        static let sequenceHold: Double = 1.5
    }
}

struct DynamicColor: ShapeStyle {
    let light: UInt32
    let dark: UInt32
    let uiColor: UIColor

    init(light: UInt32, dark: UInt32) {
        self.light = light
        self.dark = dark
        uiColor = UIColor { traits in UIColor(hex: traits.userInterfaceStyle == .dark ? dark : light) }
    }

    func resolve(in environment: EnvironmentValues) -> Color {
        color(for: environment.colorScheme)
    }

    func hex(for colorScheme: ColorScheme) -> UInt32 {
        colorScheme == .dark ? dark : light
    }

    func color(for colorScheme: ColorScheme) -> Color {
        Color(uiColor: UIColor(hex: hex(for: colorScheme)))
    }

    var dynamic: Color {
        Color(uiColor: uiColor)
    }
}

extension UIColor {
    convenience init(hex: UInt32) {
        let r = CGFloat((hex >> 16) & 0xFF) / 255.0
        let g = CGFloat((hex >> 8) & 0xFF) / 255.0
        let b = CGFloat(hex & 0xFF) / 255.0
        self.init(red: r, green: g, blue: b, alpha: 1.0)
    }
}
