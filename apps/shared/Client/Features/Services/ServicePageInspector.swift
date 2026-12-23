import SwiftUI
import WebKit

struct ServicePageInspector: View {
    let service: Service
    var browserSessionID: UUID? = nil
    var pageID: UUID? = nil
    var handoff: ServiceHandoffSession? = nil
    @Environment(\.dismiss) private var dismiss
    @State private var page: WebPage?
    @State private var servicePage: BrowserSession?
    @State private var handoffPanelHeight: CGFloat?

    @ViewBuilder private var handoffPanel: some View {
        if let handoff, showsHandoffPanel {
            VStack(alignment: .leading, spacing: Theme.Spacing.md) {
                HStack(spacing: Theme.Spacing.md) {
                    ServiceAvatar(service: service, size: 40, shape: .roundedRect(Theme.Radius.sm))
                    VStack(alignment: .leading, spacing: 2) {
                        Text(handoff.title)
                            .font(Theme.Fonts.title)
                            .foregroundStyle(Theme.Colors.onSurface)
                        Text("Finish the step on the page, then tap Done.")
                            .font(Theme.Fonts.bodySm)
                            .foregroundStyle(Theme.Colors.onSurfaceMuted)
                    }
                }
                ServiceHandoffActions(
                    cancelAccessibilityIdentifier: "serviceHandoff.cancel",
                    doneAccessibilityIdentifier: A11yID.ServiceHandoff.done,
                    cancel: {
                        handoff.cancel()
                        dismiss()
                    },
                    done: {
                        handoff.dismissPresentation()
                        dismiss()
                    }
                )
            }
            .padding(.horizontal, Theme.Spacing.lg)
            .padding(.top, Theme.Spacing.lg)
            .padding(.bottom, Theme.Spacing.sm)
            .frame(maxWidth: .infinity, alignment: .topLeading)
            .fixedSize(horizontal: false, vertical: true)
            .onGeometryChange(for: CGFloat.self) { $0.size.height.rounded(.up) } action: { handoffPanelHeight = $0 }
            .frame(height: handoffPanelHeight, alignment: .top)
            .background {
                UnevenRoundedRectangle(topLeadingRadius: Theme.Radius.xl, topTrailingRadius: Theme.Radius.xl)
                    .fill(Theme.Colors.surface.dynamic)
                    .shadow(color: .black.opacity(0.12), radius: 12, y: -2)
                    .ignoresSafeArea(edges: .bottom)
            }
            .padding(.top, -Theme.Radius.xl)
        }
    }

    private var showsHandoffPanel: Bool { handoff?.phase == .running }

    var body: some View {
        VStack(spacing: 0) {
            if let page {
                WebBrowserView(
                    page: page,
                    mode: .inspection,
                    fallbackHost: service.domain,
                    sitsAbovePanel: showsHandoffPanel,
                    close: (A11yID.ServiceInspector.close, { dismiss() }),
                    navigate: { url in
                        guard let servicePage else { return false }
                        return await service.navigate(url, in: servicePage) != nil
                    },
                    goBack: {
                        guard let servicePage else { return }
                        Task { await service.goBack(servicePage) }
                    },
                    goForward: {
                        guard let servicePage else { return }
                        Task { await service.goForward(servicePage) }
                    },
                    reloadOrStop: {
                        guard let servicePage else { return }
                        if page.isLoading {
                            page.stopLoading()
                        } else {
                            Task { await service.reload(servicePage) }
                        }
                    }
                )
                .safeAreaPadding(.bottom, showsHandoffPanel ? Theme.Radius.xl : 0)
            } else {
                CellularAutomatonLoader()
            }
            handoffPanel
        }
        .navigationTitle("")
        .navigationBarTitleDisplayMode(.inline)
        .navigationBarBackButtonHidden()
        .toolbar {
            ToolbarItem(placement: .topBarLeading) {
                SheetDismissToolbarButton(accessibilityIdentifier: A11yID.ServiceInspector.close) { dismiss() }
            }
        }
        .task {
            do {
                let inspectionPage = pageID == nil
                    ? try await service.openInspectionPage(browserSessionID: browserSessionID)
                    : nil
                guard let openedPage = pageID.flatMap({ service.servicePage(id: $0) }) ?? inspectionPage?.page else {
                    throw Service.EvalError.notActive
                }
                defer {
                    if let inspectionPage { service.closeInspectionPage(inspectionPage) }
                    self.servicePage = nil
                    page = nil
                    Log.webView.info("ServicePageInspector.close domain=\(service.domain)")
                }
                servicePage = openedPage
                page = openedPage.page
                Log.webView.info("ServicePageInspector.show domain=\(service.domain) session=\(openedPage.logLabel)")
                try await Task.sleep(for: .seconds(31_536_000))
            } catch is CancellationError {
            } catch {
                Log.webView.error("ServicePageInspector.attach failed domain=\(service.domain)", error: error)
            }
        }
    }
}
