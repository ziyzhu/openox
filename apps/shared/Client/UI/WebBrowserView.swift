import SwiftUI
import WebKit

struct WebBrowserView: View {
    enum Mode {
        case browse
        case inspection
        case login
        case handoff

        var allowsAddressEditing: Bool { self != .handoff }
        var allowsSharing: Bool { self == .browse || self == .inspection }

        var accessibilityPrefix: String {
            switch self {
            case .browse: "serviceBrowser"
            case .inspection: "serviceInspector"
            case .login, .handoff: "serviceHandoff"
            }
        }
    }

    private enum AddressError {
        case invalid
        case blocked

        var message: String {
            switch self {
            case .invalid: String(localized: "Enter a valid website address.")
            case .blocked: String(localized: "Couldn't open this address in this session.")
            }
        }
    }

    private struct ScrollPosition: Hashable {
        let offset: CGFloat
        let maximum: CGFloat
    }

    private enum ScrollChrome {
        case expanded(anchor: CGFloat)
        case compact(anchor: CGFloat)
        case revealed(anchor: CGFloat)

        var isCompact: Bool {
            if case .compact = self { return true }
            return false
        }

        mutating func update(_ position: ScrollPosition) {
            let offset = position.offset
            if offset < 16 {
                self = .expanded(anchor: offset)
                return
            }
            switch self {
            case .expanded(let anchor):
                let anchor = min(anchor, offset)
                self = offset - anchor >= 48 && position.maximum >= 240 ? .compact(anchor: offset) : .expanded(anchor: anchor)
            case .compact:
                self = .compact(anchor: offset)
            case .revealed:
                self = .revealed(anchor: offset)
            }
        }

        mutating func beginScrolling() {
            if case .revealed(let anchor) = self { self = .expanded(anchor: anchor) }
        }
    }

    let page: WebPage
    let mode: Mode
    let fallbackHost: String
    var initialURL: URL? = nil
    var errorMessage: String? = nil
    var startPage: AnyView? = nil
    var showsBrowserBar = true
    var panelCollapsed: Binding<Bool>? = nil
    var close: (accessibilityIdentifier: String, action: @MainActor () -> Void)? = nil
    let navigate: @MainActor (URL) async -> Bool
    let goBack: @MainActor () -> Void
    let goForward: @MainActor () -> Void
    let reloadOrStop: @MainActor () -> Void
    private static let controlInset: CGFloat = 3
    @State private var address = ""
    @State private var addressError: AddressError?
    @State private var loadingProgress: Double?
    @State private var scrollChrome = ScrollChrome.expanded(anchor: 0)
    @FocusState private var addressFocused: Bool
    @Namespace private var barNamespace
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private var currentURL: URL? { page.url ?? initialURL }

    private var chromeAnimation: Animation? {
        reduceMotion ? nil : .spring(duration: 0.28, bounce: 0)
    }

    private var chromeFade: Animation? {
        reduceMotion ? nil : .easeOut(duration: 0.16)
    }

    var body: some View {
        GeometryReader { geometry in
            websiteContent
                .overlay { errorOverlay }
                .overlay { if currentURL == nil, let startPage { startPage } }
                .safeAreaBar(edge: .bottom, spacing: 0) {
                    if showsBrowserBar {
                        browserBar
                            .padding(.bottom, isCompact && panelCollapsed == nil ? -min(20, geometry.safeAreaInsets.bottom) : 0)
                    }
                }
        }
            .animation(chromeAnimation, value: addressFocused)
            .animation(chromeAnimation, value: scrollChrome.isCompact)
            .onChange(of: isCompact) { _, compact in
                guard let panelCollapsed else { return }
                withAnimation(chromeAnimation) { panelCollapsed.wrappedValue = compact }
                Log.webView.info("WebBrowser.panel collapsed=\(compact) mode=\(mode.accessibilityPrefix)")
            }
            .task {
                guard showsBrowserBar, currentURL == nil, startPage != nil, mode.allowsAddressEditing else { return }
                addressFocused = true
            }
            .onChange(of: currentURL, initial: true) { previous, current in
                if previous == nil, current != nil { addressFocused = false }
                scrollChrome = .expanded(anchor: 0)
                guard !addressFocused else { return }
                syncAddress()
            }
            .onChange(of: page.isLoading, initial: true) { _, loading in
                if loading {
                    loadingProgress = max(0.05, page.estimatedProgress)
                } else if loadingProgress != nil {
                    withAnimation(reduceMotion ? nil : .linear(duration: 0.2), completionCriteria: .logicallyComplete) {
                        loadingProgress = 1
                    } completion: {
                        guard !page.isLoading else { return }
                        withAnimation(reduceMotion ? nil : .easeOut(duration: 0.2)) {
                            loadingProgress = nil
                        }
                    }
                }
            }
            .onChange(of: page.estimatedProgress) { _, progress in
                guard page.isLoading else { return }
                withAnimation(reduceMotion ? nil : .linear(duration: 0.15)) {
                    loadingProgress = max(loadingProgress ?? 0.05, progress)
                }
            }
            .onChange(of: addressFocused) { _, focused in
                syncAddress()
                if focused {
                    scrollChrome = .expanded(anchor: 0)
                    Task { @MainActor in
                        await Task.yield()
                        guard addressFocused else { return }
                        PlatformInput.selectAll()
                    }
                }
            }
            .errorAlert("Couldn't Load Page", message: addressError?.message) { addressError = nil }
            .toolbar(close == nil ? .automatic : .hidden, for: .navigationBar)
            .toolbarBackground(.hidden, for: .navigationBar)
    }

    private var websiteContent: some View {
        WebContentView(page: page)
            .scrollEdgeEffectStyle(.soft, for: [.top, .bottom])
            .overlay(alignment: .top) {
                if let loadingProgress {
                    Rectangle()
                        .fill(Theme.Colors.primary.dynamic)
                        .frame(height: 3)
                        .scaleEffect(x: loadingProgress, y: 1, anchor: .leading)
                        .allowsHitTesting(false)
                        .accessibilityHidden(true)
                        .transition(.opacity)
                }
            }
            .simultaneousGesture(DragGesture().onChanged { _ in scrollChrome.beginScrolling() })
            .webViewOnScrollGeometryChange(for: ScrollPosition.self) { geometry in
                let maximum = max(0, geometry.contentSize.height + geometry.contentInsets.top + geometry.contentInsets.bottom - geometry.containerSize.height)
                let offset = min(maximum, max(0, geometry.contentOffset.y + geometry.contentInsets.top))
                return ScrollPosition(offset: (offset / 8).rounded(.down) * 8, maximum: maximum)
            } action: { _, position in
                guard showsBrowserBar, !addressFocused, !page.isLoading else { return }
                scrollChrome.update(position)
            }
    }

    @ViewBuilder private var errorOverlay: some View {
        if let errorMessage, !page.isLoading {
            ContentUnavailableView {
                Label("Couldn't Load Page", systemImage: "wifi.exclamationmark")
            } description: {
                Text(errorMessage)
            } actions: {
                Button("Try Again", action: reloadOrStop)
            }
        }
    }

    private var isCompact: Bool { scrollChrome.isCompact && !addressFocused }

    private var shareURL: URL? { mode.allowsSharing ? currentURL : nil }

    private var browserBar: some View {
        GlassEffectContainer(spacing: Theme.Spacing.xs) {
            expandedBar
        }
        .padding(.horizontal, Theme.Spacing.md - Self.controlInset)
        .padding(.top, Theme.Spacing.sm)
        .padding(.bottom, Theme.Spacing.xs)
    }

    private var expandedBar: some View {
        HStack(spacing: Theme.Spacing.xs) {
            if !addressFocused {
                HStack(spacing: Theme.Spacing.xs) {
                    if let close {
                        Button(action: close.action) {
                            controlSymbol("xmark")
                        }
                        .accessibilityLabel("Close")
                        .accessibilityIdentifier(close.accessibilityIdentifier)
                        .glassEffect(.regular.interactive(), in: Circle().inset(by: Self.controlInset))
                        .glassEffectID("close", in: barNamespace)
                    }
                    if !page.backForwardList.backList.isEmpty {
                        Button(action: goBack) {
                            controlSymbol("chevron.left")
                        }
                        .accessibilityLabel(A11yLabel.back)
                        .accessibilityIdentifier(identifier("back"))
                        .opacity(isCompact ? 0 : 1)
                        .glassEffect(isCompact ? .identity : .regular.interactive(), in: Circle().inset(by: Self.controlInset))
                        .glassEffectID("navigation", in: barNamespace)
                        .animation(chromeFade, value: isCompact)
                        .allowsHitTesting(!isCompact)
                        .accessibilityHidden(isCompact)
                        .transition(reduceMotion ? .identity : .opacity)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            addressBar
                .layoutPriority(1)
            if addressFocused {
                Button { addressFocused = false } label: {
                    controlSymbol("xmark")
                }
                .accessibilityLabel("Cancel")
                .accessibilityIdentifier(identifier("cancelEditing"))
                .glassEffect(.regular.interactive(), in: Circle().inset(by: Self.controlInset))
                .glassEffectID("cancelEditing", in: barNamespace)
                .glassEffectTransition(reduceMotion ? .identity : .materialize)
                .transition(.identity)
            } else {
                Button(action: reloadOrStop) {
                    controlSymbol(page.isLoading ? "xmark" : "arrow.clockwise")
                }
                .accessibilityLabel(page.isLoading ? A11yLabel.stop : String(localized: "Reload"))
                .accessibilityIdentifier(identifier("reloadOrStop"))
                .disabled(currentURL == nil)
                .opacity(isCompact ? 0 : 1)
                .glassEffect(isCompact ? .identity : .regular.interactive(), in: Circle().inset(by: Self.controlInset))
                .glassEffectID("reload", in: barNamespace)
                .animation(chromeFade, value: isCompact)
                .allowsHitTesting(!isCompact)
                .accessibilityHidden(isCompact)
                .frame(maxWidth: .infinity, alignment: .trailing)
            }
        }
        .frame(maxWidth: .infinity)
        .buttonStyle(.plain)
    }

    @ViewBuilder private var pageMenu: some View {
        if let shareURL {
            Menu {
                ShareLink(item: shareURL) {
                    Label("Share", systemImage: "square.and.arrow.up")
                }
                .accessibilityIdentifier(identifier("share"))
                Button {
                    PlatformInput.openExternally(shareURL)
                } label: {
                    Label("Open in Safari", systemImage: "safari")
                }
                .accessibilityIdentifier(identifier("openInSafari"))
                Button {
                    PlatformPasteboard.string = shareURL.absoluteString
                    Log.webView.info("WebBrowser.copyLink mode=\(mode.accessibilityPrefix) host=\(shareURL.host ?? "?")")
                } label: {
                    Label("Copy Link", systemImage: "square.on.square")
                }
                .accessibilityIdentifier(identifier("copyLink"))
                if !page.backForwardList.forwardList.isEmpty {
                    Divider()
                    Button(action: goForward) {
                        Label("Forward", systemImage: "chevron.right")
                    }
                    .accessibilityIdentifier(identifier("forward"))
                }
            } label: {
                controlSymbol("ellipsis", width: 36, font: .body.weight(.semibold))
                    .rotationEffect(.degrees(90))
            }
            .accessibilityLabel(A11yLabel.more)
            .accessibilityIdentifier(identifier("more"))
        }
    }

    private func controlSymbol(_ name: String, width: CGFloat = 44, font: Font = .body.weight(.medium)) -> some View {
        Image(systemName: name)
            .font(font)
            .dynamicTypeSize(...DynamicTypeSize.xxxLarge)
            .frame(width: width, height: 44)
            .contentShape(Rectangle())
    }

    private var domainLabel: some View {
        let fullHost = currentURL?.host(percentEncoded: false) ?? fallbackHost
        let host = fullHost.hasPrefix("www.") ? String(fullHost.dropFirst(4)) : fullHost
        return Text(host.isEmpty ? String(localized: "Website address") : host)
            .foregroundStyle(host.isEmpty ? Theme.Colors.onSurfaceMuted : Theme.Colors.onSurface)
            .lineLimit(1)
    }

    private var addressBar: some View {
        HStack(spacing: 0) {
            Button {
                if case .compact(let anchor) = scrollChrome {
                    scrollChrome = .revealed(anchor: anchor)
                    Log.webView.info("WebBrowser.chrome reveal mode=\(mode.accessibilityPrefix)")
                } else if mode.allowsAddressEditing {
                    addressFocused = true
                }
            } label: {
                domainLabel
                    .font(isCompact ? Font.footnote.weight(.medium) : Font.callout.weight(.medium))
                    .padding(.leading, isCompact ? 24 : addressFocused ? 0 : 24)
                    .padding(.trailing, isCompact ? 24 : shareURL == nil ? 24 : 0)
                    .frame(maxWidth: addressFocused ? .infinity : nil, minHeight: 44)
                    .contentShape(Rectangle())
            }
            .disabled(!isCompact && !mode.allowsAddressEditing)
            .accessibilityLabel("Website address")
            .accessibilityValue(address)
            .accessibilityIdentifier(identifier(isCompact ? "collapsedAddress" : "address"))
            .opacity(addressFocused ? 0 : 1)
            .animation(nil, value: addressFocused)
            .accessibilityHidden(addressFocused)
            .overlay {
                TextField("Website address", text: $address)
                    .textFieldStyle(.plain)
                    .textInputAutocapitalization(.never)
                    .keyboardType(.URL)
                    .autocorrectionDisabled()
                    .submitLabel(.go)
                    .focused($addressFocused)
                    .onSubmit(submitAddress)
                    .accessibilityLabel("Website address")
                    .accessibilityIdentifier(identifier("address"))
                    .frame(minHeight: 44)
                    .opacity(addressFocused ? 1 : 0)
                    .animation(nil, value: addressFocused)
                    .accessibilityHidden(!addressFocused)
                    .allowsHitTesting(addressFocused)
            }
            if addressFocused {
                Button {
                    address = ""
                } label: {
                    controlSymbol("xmark.circle.fill", width: 40, font: .body)
                        .foregroundStyle(Theme.Colors.onSurfaceMuted)
                }
                .accessibilityLabel("Clear address")
                .accessibilityIdentifier(identifier("clearAddress"))
                .opacity(address.isEmpty ? 0 : 1)
                .allowsHitTesting(!address.isEmpty)
                .accessibilityHidden(address.isEmpty)
            } else if !isCompact {
                pageMenu
            }
        }
        .padding(.leading, addressFocused ? 16 : 0)
        .padding(.trailing, isCompact ? 0 : addressFocused ? 4 : shareURL == nil ? 0 : 8)
        .frame(minHeight: 44)
        .clipShape(Capsule().inset(by: isCompact ? 8 : Self.controlInset))
        .glassEffect(.regular.interactive(), in: Capsule().inset(by: isCompact ? 8 : Self.controlInset))
        .glassEffectID("address", in: barNamespace)
        .glassEffectTransition(reduceMotion ? .identity : .matchedGeometry)
    }

    private func submitAddress() {
        guard let url = Self.url(from: address) else {
            Log.webView.warning("WebBrowser.address rejected mode=\(mode.accessibilityPrefix) reason=invalid")
            addressError = .invalid
            return
        }
        addressFocused = false
        Log.webView.info("WebBrowser.address navigate mode=\(mode.accessibilityPrefix) host=\(url.host ?? "?")")
        Task {
            guard await navigate(url) else {
                addressError = .blocked
                return
            }
        }
    }

    private func syncAddress() {
        address = addressFocused
            ? currentURL?.absoluteString ?? ""
            : currentURL?.host(percentEncoded: false) ?? fallbackHost
    }

    private func identifier(_ control: String) -> String {
        "\(mode.accessibilityPrefix).\(control)"
    }

    static func url(from address: String) -> URL? {
        let value = address.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !value.isEmpty, !value.contains(where: { $0.isWhitespace }) else { return nil }
        let candidate = value.contains("://") ? value : "https://\(value)"
        guard let components = URLComponents(string: candidate),
              let scheme = components.scheme?.lowercased(),
              scheme == "http" || scheme == "https",
              components.host?.isEmpty == false,
              components.user == nil, components.password == nil else { return nil }
        return components.url
    }
}

struct WebContentView: View {
    enum Mode {
        case browser
        case canvas
    }

    let page: WebPage
    var mode: Mode = .browser
    @Environment(\.webPageOverlay) private var pageOverlay

    var body: some View {
        WebView(page)
            .excludesCompactPageSwitch()
            .webViewBackForwardNavigationGestures(mode == .browser ? .enabled : .disabled)
            .webViewLinkPreviews(.enabled)
            .webViewMagnificationGestures(.enabled)
            .webViewTextSelection(.enabled)
            .webViewElementFullscreenBehavior(.enabled)
            .overlay(alignment: .top) {
                if mode == .browser, let pageOverlay {
                    pageOverlay(page)
                }
            }
    }
}

private struct WebPageOverlayKey: EnvironmentKey {
    static let defaultValue: (@MainActor (WebPage) -> AnyView)? = nil
}

extension EnvironmentValues {
    var webPageOverlay: (@MainActor (WebPage) -> AnyView)? {
        get { self[WebPageOverlayKey.self] }
        set { self[WebPageOverlayKey.self] = newValue }
    }
}
