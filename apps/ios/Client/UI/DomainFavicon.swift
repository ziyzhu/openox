import SwiftUI
import UIKit

struct DomainFavicon: View {
    let domain: String
    let size: CGFloat
    var overrideURL: URL? = nil
    @Environment(\.localDomainArtwork) private var localArtwork
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.loadFavicon) private var loadFavicon
    @State private var loaded: UIImage?
    private static let decodedFavicons = NSCache<NSString, UIImage>()

    var body: some View {
        Group {
            if let data = localArtwork[domain], let image = UIImage(data: data) {
                Image(uiImage: image).resizable().scaledToFit()
            } else if let image = loaded ?? cached {
                Image(uiImage: image)
                    .resizable()
                    .scaledToFit()
                    .transition(.opacity)
            } else {
                Image(systemName: "globe")
                    .resizable()
                    .scaledToFit()
                    .foregroundStyle(Theme.Colors.onSurfaceMuted)
                    .padding(2)
            }
        }
        .frame(width: size, height: size)
        .clipShape(RoundedRectangle(cornerRadius: 3, style: .continuous))
        .accessibilityHidden(true)
        .task(id: url) {
            guard localArtwork[domain] == nil, let url else { return }
            if let cached {
                loaded = cached
                return
            }
            loaded = nil
            let image = await loadFavicon(url).flatMap(UIImage.init)
            guard !Task.isCancelled, let image else { return }
            Self.decodedFavicons.setObject(image, forKey: url.absoluteString as NSString)
            withAnimation(reduceMotion ? nil : Theme.Animation.quick) {
                loaded = image
            }
        }
    }

    private var cached: UIImage? {
        url.flatMap { Self.decodedFavicons.object(forKey: $0.absoluteString as NSString) }
    }

    private var url: URL? {
        overrideURL ?? faviconURL
    }

    private var faviconURL: URL? {
        var components = URLComponents()
        components.scheme = "https"
        components.host = domain
        components.path = "/favicon.ico"
        return components.url
    }
}

private struct LoadFaviconKey: EnvironmentKey {
    static let defaultValue: @Sendable (URL) async -> Data? = { _ in nil }
}

extension EnvironmentValues {
    var loadFavicon: @Sendable (URL) async -> Data? {
        get { self[LoadFaviconKey.self] }
        set { self[LoadFaviconKey.self] = newValue }
    }
}
