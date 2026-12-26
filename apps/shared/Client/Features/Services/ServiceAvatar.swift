import SwiftUI

enum ServiceAvatarShape { case roundedRect(CGFloat), circle }

struct ServiceAvatar: View {
    private enum FaviconState {
        case loading
        case loaded(PlatformImage)
        case unavailable
    }

    let service: Service
    let size: CGFloat
    let shape: ServiceAvatarShape
    @Environment(ServiceManager.self) private var serviceManager
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    @Environment(\.localDomainArtwork) private var localArtwork
    @State private var faviconState = FaviconState.loading
    private static let decodedFavicons = NSCache<NSString, PlatformImage>()

    var body: some View {
        ZStack {
            if isLoadingFavicon {
                FaviconShimmer(size: size, shape: shape)
            } else {
                if favicon == nil {
                    background
                }
                content
                    .frame(width: size, height: size)
                    .clipShape(clipShape)
            }
        }
        .frame(width: size, height: size)
        .task(id: faviconKey) {
            guard localArtwork[service.domain] == nil, loadsFavicon else {
                faviconState = .unavailable
                return
            }
            let key = faviconKey
            if let cached = Self.decodedFavicons.object(forKey: key) {
                faviconState = .loaded(cached)
                return
            }
            let theme = colorScheme == .dark ? "dark" : "light"
            faviconState = .loading
            let revision = serviceManager.faviconRevision
            let image = await serviceManager.faviconImage(for: service.domain, preferredTheme: theme).flatMap { PlatformImage(data: $0) }
            guard !Task.isCancelled, serviceManager.faviconRevision == revision else { return }
            guard let image else {
                faviconState = .unavailable
                return
            }
            Self.decodedFavicons.setObject(image, forKey: key)
            withAnimation(reduceMotion ? nil : Theme.Animation.quick) {
                faviconState = .loaded(image)
            }
        }
    }

    private var faviconKey: NSString {
        "\(service.domain):\(colorScheme):\(serviceManager.faviconRevision)" as NSString
    }

    private var favicon: PlatformImage? {
        if let data = localArtwork[service.domain], let image = PlatformImage(data: data) { return image }
        guard loadsFavicon else { return nil }
        if case .loaded(let image) = faviconState { return image }
        return Self.decodedFavicons.object(forKey: faviconKey)
    }

    private var isLoadingFavicon: Bool {
        guard localArtwork[service.domain] == nil, loadsFavicon, case .loading = faviconState else { return false }
        return Self.decodedFavicons.object(forKey: faviconKey) == nil
    }

    private var loadsFavicon: Bool {
        service.definition.faviconURL != nil || service.isMCPService
    }

    @ViewBuilder
    private var background: some View {
        switch shape {
        case .roundedRect(let r):
            RoundedRectangle(cornerRadius: r, style: .continuous).fill(service.tint)
        case .circle:
            Circle().fill(service.tint)
        }
    }

    private var clipShape: AnyShape {
        switch shape {
        case .roundedRect(let r): AnyShape(RoundedRectangle(cornerRadius: r, style: .continuous))
        case .circle: AnyShape(Circle())
        }
    }

    @ViewBuilder
    private var content: some View {
        if let favicon {
            Image(platformImage: favicon).resizable().scaledToFill()
        } else {
            let icon = service.icon ?? .fallback
            switch icon {
            case .asset(let name):
                Image(name)
                    .resizable()
                    .scaledToFill()
            case .system(let name):
                Image(systemName: name)
                    .resizable()
                    .scaledToFit()
                    .symbolRenderingMode(.monochrome)
                    .foregroundStyle(.white)
                    .padding(size * 0.12)
            }
        }
    }
}

private struct FaviconShimmer: View {
    nonisolated private static let travel: CGFloat = 1.6

    let size: CGFloat
    let shape: ServiceAvatarShape
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        let clipShape = clipShape
        let shimmerGradient = shimmerGradient
        clipShape
            .fill(Color(platformColor: .platformSunkenFill))
            .keyframeAnimator(initialValue: -Self.travel, repeating: !reduceMotion) { content, position in
                content
                    .overlay {
                        Rectangle()
                            .fill(shimmerGradient)
                            .frame(width: size * 0.7)
                            .rotationEffect(.degrees(18))
                            .offset(x: size * position)
                    }
                    .clipShape(clipShape)
            } keyframes: { _ in
                LinearKeyframe(Self.travel, duration: 1.2)
                LinearKeyframe(Self.travel, duration: 0.35)
            }
    }

    private var shimmerGradient: LinearGradient {
        LinearGradient(
            colors: [
                .clear,
                .white.opacity(colorScheme == .dark ? 0.12 : 0.65),
                .clear,
            ],
            startPoint: .leading,
            endPoint: .trailing
        )
    }

    private var clipShape: AnyShape {
        switch shape {
        case .roundedRect(let radius): AnyShape(RoundedRectangle(cornerRadius: radius, style: .continuous))
        case .circle: AnyShape(Circle())
        }
    }
}

struct ServiceChip: View {
    private enum AuthStatus {
        case signedIn
        case signedOut
        case loading
    }

    let service: Service?
    let title: String
    var onOpen: (() -> Void)? = nil
    var showsAuthStatus = false
    var onRemove: (() -> Void)? = nil
    var removeAccessibilityIdentifier: String? = nil
    var fill = Theme.Colors.surfaceSunken
    var surfaceOpacity = 1.0

    var body: some View {
        chipContent
    }

    @ViewBuilder
    private var chipContent: some View {
        if showsAuthStatus, let onOpen {
            Button(action: onOpen) {
                statusChip
                    .contentShape(Capsule(style: .continuous))
            }
            .buttonStyle(OxPressedSurfaceButtonStyle())
            .accessibilityLabel(title)
            .accessibilityValue(accessibilityValue)
            .accessibilityIdentifier(service.map { A11yID.ConversationControls.servicePill($0.domain) } ?? "")
        } else {
            chip
        }
    }

    private var statusChip: some View {
        HStack(spacing: 6) {
            label
            loginStatusIcon
        }
        .padding(.leading, 8)
        .padding(.trailing, 10)
        .chipSurface(fill.opacity(surfaceOpacity))
    }

    private var chip: some View {
        HStack(spacing: 6) {
            if let onOpen {
                Button(action: onOpen) {
                    label
                }
                .buttonStyle(OxPressedSurfaceButtonStyle())
                .accessibilityLabel(title)
                .accessibilityValue(accessibilityValue)
                .accessibilityIdentifier(service.map { A11yID.ConversationControls.servicePill($0.domain) } ?? "")
            } else {
                label
                    .accessibilityElement(children: .combine)
                    .accessibilityLabel(title)
                    .accessibilityValue(accessibilityValue)
            }

            if showsAuthStatus {
                loginStatusIcon
            } else if let onRemove {
                Button(action: onRemove) {
                    Image(systemName: "xmark")
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(Theme.Colors.onSurfaceMuted)
                }
                .buttonStyle(.plain)
                .accessibilityLabel(A11yLabel.remove(title))
                .accessibilityIdentifier(removeAccessibilityIdentifier ?? "")
            }
        }
        .padding(.leading, 8)
        .padding(.trailing, 10)
        .chipSurface(fill.opacity(surfaceOpacity))
    }

    private var label: some View {
        HStack(spacing: 6) {
            if let service {
                ServiceAvatar(service: service, size: 20, shape: .roundedRect(4))
            }
            Text(title)
                .font(Theme.Fonts.labelMd)
                .foregroundStyle(Theme.Colors.onSurface)
        }
    }

    private var loginStatus: AuthStatus? {
        guard let service else { return .signedOut }
        guard !service.isWebService else { return nil }
        switch service.auth {
        case .checking, .loggingIn:
            return .loading
        case .observed(let observation) where observation.value == .signedIn:
            return .signedIn
        case .authorized:
            return .signedIn
        case .notRequired:
            return nil
        case .unknown, .authorizationRequired, .notAuthorized, .observed, .unavailable:
            return .signedOut
        }
    }

    @ViewBuilder
    private var loginStatusIcon: some View {
        if let loginStatus {
            Group {
                switch loginStatus {
                case .signedIn:
                    Image(systemName: "checkmark.circle.fill")
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(Theme.Colors.onSurfaceMuted)
                case .signedOut:
                    Image(systemName: "circle")
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(Theme.Colors.onSurfaceMuted)
                case .loading:
                    CellularAutomatonLoader(size: 14)
                }
            }
            .frame(width: 12, height: 12)
            .accessibilityHidden(true)
        }
    }

    private var accessibilityValue: String {
        guard let service else { return String(localized: "Login unavailable") }
        switch service.auth {
        case .unknown:
            return String(localized: "Login status unknown")
        case .checking:
            return String(localized: "Checking login…")
        case .loggingIn:
            return String(localized: "Logging in…")
        case .notRequired:
            return String(localized: "Login not required")
        case .authorized:
            return service.detailCapabilities.authentication == .systemPermission
                ? String(localized: "Permission granted")
                : String(localized: "Authorized")
        case .authorizationRequired, .notAuthorized:
            return service.detailCapabilities.authentication == .systemPermission
                ? String(localized: "Permission not granted")
                : String(localized: "Not authorized")
        case .observed(let observation):
            switch observation.value {
            case .signedIn:
                return String(localized: "Logged in")
            case .signedOut:
                return String(localized: "Signed out")
            }
        case .unavailable:
            return String(localized: "Login unavailable")
        }
    }
}
