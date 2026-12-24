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
    @State private var handoffHeaderHeight: CGFloat?
    @State private var handoffActionsHeight: CGFloat?
    @State private var handoffPanelCollapsed = false

    @ViewBuilder private var handoffPanel: some View {
        if let handoff, showsHandoffPanel {
            VStack(alignment: .leading, spacing: 0) {
                HStack(spacing: Theme.Spacing.md) {
                    ServiceAvatar(service: service, size: 44, shape: .roundedRect(Theme.Radius.sm))
                    VStack(alignment: .leading, spacing: 2) {
                        Text(handoff.title)
                            .font(Theme.Fonts.title)
                            .foregroundStyle(Theme.Colors.onSurface)
                        Text("Finish the step on the page, then tap Done.")
                            .font(Theme.Fonts.bodySm)
                            .foregroundStyle(Theme.Colors.onSurfaceMuted)
                    }
                }
                .padding(.bottom, Theme.Spacing.md)
                .fixedSize(horizontal: false, vertical: true)
                .onGeometryChange(for: CGFloat.self) { $0.size.height.rounded(.up) } action: { handoffHeaderHeight = $0 }
                .frame(height: handoffPanelCollapsed ? 0 : handoffHeaderHeight, alignment: .top)
                .clipped()
                .opacity(handoffPanelCollapsed ? 0 : 1)
                .accessibilityHidden(handoffPanelCollapsed)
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
                .fixedSize(horizontal: false, vertical: true)
                .onGeometryChange(for: CGFloat.self) { $0.size.height.rounded(.up) } action: { handoffActionsHeight = $0 }
                .frame(height: handoffActionsHeight, alignment: .top)
            }
            .padding(.horizontal, Theme.Spacing.md)
            .padding(.top, handoffPanelCollapsed ? Theme.Spacing.sm : Theme.Spacing.lg)
            .padding(.bottom, Theme.Spacing.sm)
            .frame(maxWidth: .infinity, alignment: .topLeading)
            .background {
                UnevenRoundedRectangle(topLeadingRadius: Theme.Radius.lg, topTrailingRadius: Theme.Radius.lg)
                    .fill(Theme.Colors.surface.dynamic)
                    .shadow(color: .black.opacity(0.12), radius: 12, y: -2)
                    .ignoresSafeArea(edges: .bottom)
            }
            .padding(.top, -Theme.Radius.lg)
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
                    panelCollapsed: showsHandoffPanel ? $handoffPanelCollapsed : nil,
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
                .safeAreaPadding(.bottom, showsHandoffPanel ? Theme.Radius.lg : 0)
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
