import SwiftUI

struct ConversationUsageSheet: View {
    private enum Load: Equatable {
        case loading
        case loaded(ConversationUsage, complete: Bool)
    }

    private enum LayoutLoad: Equatable {
        case loading
        case loaded(ContextLayout)
        case unavailable
    }

    let conversation: Conversation

    @State private var load = Load.loading
    @State private var layout: LayoutLoad = .loading
    @State private var expanded: Set<ContextLayout.Category> = []
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: SettingsLayout.sectionSpacing) {
                    switch load {
                    case .loading:
                        ProgressView().frame(maxWidth: .infinity)
                    case .loaded(let usage, let complete):
                        if !complete {
                            SettingsNoticeMessage(message: String(localized: "Earlier messages couldn't be loaded, so totals cover recent messages only."),
                                                  systemImage: "exclamationmark.circle")
                        }
                        if usage.total.calls == 0 {
                            SettingsNoticeMessage(message: String(localized: "No model calls yet."), systemImage: "chart.bar")
                        } else if usage.total.reported == 0 {
                            SettingsNoticeMessage(message: String(localized: "\(agentName) didn't report usage for this conversation."),
                                                  systemImage: "chart.bar")
                        } else {
                            contextSection(conversation.latestContextFill)
                            layoutSection
                            totalsSection(usage)
                            if usage.models.count > 1 { modelsSection(usage) }
                        }
                    }
                }
                .settingsPagePadding()
            }
            .scrollIndicators(.hidden)
            .background(Theme.Colors.background)
            .navigationTitle("Usage")
            .navigationBarTitleDisplayMode(.inline)
            .accessibilityIdentifier(A11yID.ConversationControls.Usage.sheet)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    SheetDismissToolbarButton(accessibilityIdentifier: A11yID.ConversationControls.Usage.close) { dismiss() }
                }
            }
        }
        .task(id: conversation.transcriptRevision) { await refresh() }
    }

    private var agentName: String { conversation.remoteAgentName ?? Device.localAgentName }

    private func refresh() async {
        async let layoutResult = Result { try await conversation.contextLayout() }
        let complete = (try? await conversation.loadCompleteHistory()) != nil
        let usage = ConversationUsage(turns: conversation.turns)
        load = .loaded(usage, complete: complete)
        switch await layoutResult {
        case .success(let value): layout = value.categories.isEmpty ? .unavailable : .loaded(value)
        case .failure(let error):
            layout = .unavailable
            Log.ui.info("ConversationUsageSheet.layout unavailable conversation=\(conversation.id) error=\(LogPrivacy.text(error.localizedDescription, limit: 200))")
        }
        Log.ui.info("ConversationUsageSheet.load conversation=\(conversation.id) complete=\(complete) calls=\(usage.total.calls) unreported=\(usage.total.unreported) models=\(usage.models.count)")
    }

    @ViewBuilder
    private func contextSection(_ fill: ConversationUsage.ContextFill?) -> some View {
        if let fill {
            SettingsSection("Context") {
                VStack(alignment: .leading, spacing: Theme.Spacing.sm) {
                    ProgressView(value: fill.fraction)
                        .tint(fill.fraction > 0.8 ? Theme.Colors.primary : Theme.Colors.onSurfaceMuted)
                    Text(verbatim: "\(Self.tokens(fill.used)) / \(Self.tokens(fill.limit)) · \(fill.fraction.formatted(.percent.precision(.fractionLength(0))))")
                        .font(Theme.Fonts.bodySm)
                        .foregroundStyle(Theme.Colors.onSurfaceMuted)
                        .monospacedDigit()
                }
                .accessibilityElement(children: .combine)
                .accessibilityIdentifier(A11yID.ConversationControls.Usage.context)
            }
        }
    }

    @ViewBuilder
    private var layoutSection: some View {
        switch layout {
        case .loading:
            EmptyView()
        case .unavailable:
            SettingsNoticeMessage(message: String(localized: "Context breakdown isn't available for this conversation yet."), systemImage: "square.stack.3d.up")
                .accessibilityIdentifier(A11yID.ConversationControls.Usage.layoutUnavailable)
        case .loaded(let value):
            SettingsSection("What's in context", footer: "Estimated from text length.", layout: .group) {
                VStack(spacing: 0) {
                    layoutBar(value)
                        .settingsRowPadding()
                        .accessibilityIdentifier(A11yID.ConversationControls.Usage.layout)
                    ForEach(value.categories, id: \.id) { entry in
                        Divider().settingsContentInset()
                        layoutRow(entry)
                    }
                }
            }
        }
    }

    private func layoutBar(_ value: ContextLayout) -> some View {
        let limit = max(value.estimatedTotal, conversation.latestContextFill?.limit ?? 0)
        return GeometryReader { proxy in
            HStack(spacing: 1) {
                ForEach(value.categories, id: \.id) { entry in
                    Self.color(entry.id)
                        .frame(width: max(2, proxy.size.width * CGFloat(entry.tokens) / CGFloat(max(1, limit))))
                }
                Spacer(minLength: 0)
            }
            .background(Theme.Colors.surfaceSunken)
            .clipShape(Capsule())
        }
        .frame(height: 10)
        .accessibilityElement()
        .accessibilityLabel(Text("Context breakdown"))
    }

    @ViewBuilder
    private func layoutRow(_ entry: ContextLayout.Entry) -> some View {
        let parts = entry.parts ?? []
        Button {
            guard !parts.isEmpty else { return }
            withAnimation(.snappy) {
                if expanded.contains(entry.id) { expanded.remove(entry.id) } else { expanded.insert(entry.id) }
            }
        } label: {
            HStack(spacing: Theme.Spacing.sm) {
                Circle().fill(Self.color(entry.id)).frame(width: 8, height: 8)
                Text(Self.title(entry.id))
                    .font(Theme.Fonts.bodyMd)
                    .foregroundStyle(Theme.Colors.onSurface)
                Spacer(minLength: 0)
                Text(verbatim: Self.tokens(entry.tokens))
                    .font(Theme.Fonts.bodySm)
                    .foregroundStyle(Theme.Colors.onSurfaceMuted)
                    .monospacedDigit()
                if !parts.isEmpty {
                    Image(systemName: "chevron.right")
                        .font(Theme.Icons.xs)
                        .foregroundStyle(Theme.Colors.onSurfaceMuted)
                        .rotationEffect(.degrees(expanded.contains(entry.id) ? 90 : 0))
                }
            }
            .settingsRowPadding()
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier(A11yID.ConversationControls.Usage.layoutCategory(entry.id.rawValue))
        if expanded.contains(entry.id) {
            ForEach(Array(parts.enumerated()), id: \.offset) { _, part in
                HStack(spacing: Theme.Spacing.md) {
                    Text(verbatim: part.label)
                        .lineLimit(1)
                        .truncationMode(.middle)
                    Spacer(minLength: 0)
                    Text(verbatim: Self.tokens(part.tokens)).monospacedDigit()
                }
                .font(Theme.Fonts.bodySm)
                .foregroundStyle(Theme.Colors.onSurfaceMuted)
                .padding(.leading, Theme.Spacing.lg)
                .settingsRowPadding()
            }
        }
    }

    private static func title(_ category: ContextLayout.Category) -> LocalizedStringKey {
        switch category {
        case .system: "System prompt"
        case .tools: "Tool definitions"
        case .user: "Your messages"
        case .assistant: "Replies"
        case .thinking: "Thinking"
        case .toolResults: "Tool results"
        case .attachments: "Images"
        case .summary: "Summary of earlier"
        }
    }

    private static func color(_ category: ContextLayout.Category) -> Color {
        switch category {
        case .system: .orange
        case .tools: .yellow
        case .user: .blue
        case .assistant: .green
        case .thinking: .mint
        case .toolResults: .purple
        case .attachments: .pink
        case .summary: .gray
        }
    }

    private func totalsSection(_ usage: ConversationUsage) -> some View {
        SettingsSection("This conversation", layout: .group) {
            VStack(spacing: 0) {
                rows(usage.total, compactions: usage.compactions)
            }
        }
        .accessibilityIdentifier(A11yID.ConversationControls.Usage.totals)
    }

    private func modelsSection(_ usage: ConversationUsage) -> some View {
        SettingsSection("By model", layout: .group) {
            VStack(spacing: 0) {
                ForEach(Array(usage.models.enumerated()), id: \.offset) { index, entry in
                    if index > 0 { Divider().settingsContentInset() }
                    row(LocalizedStringKey(entry.model), value: summary(entry.tally))
                }
            }
        }
    }

    @ViewBuilder
    private func rows(_ tally: ConversationUsage.Tally, compactions: Int) -> some View {
        row("Input", value: Self.tokens(tally.input))
        Divider().settingsContentInset()
        row("Cached", value: tally.cacheHitRate.map { "\(Self.tokens(tally.cachedInput)) · \($0.formatted(.percent.precision(.fractionLength(0))))" } ?? "—")
        Divider().settingsContentInset()
        row("Cache writes", value: tally.cacheWriteInput.map { Self.tokens($0) } ?? "—")
        Divider().settingsContentInset()
        row("Output", value: Self.tokens(tally.output))
        Divider().settingsContentInset()
        row("Cost", value: Self.cost(tally.costCoverage))
        Divider().settingsContentInset()
        row("Model calls", value: calls(tally))
        if compactions > 0 {
            Divider().settingsContentInset()
            row("Summarized", value: compactions.formatted())
        }
    }

    private func row(_ title: LocalizedStringKey, value: String) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: Theme.Spacing.md) {
            Text(title)
                .font(Theme.Fonts.bodyMd)
                .foregroundStyle(Theme.Colors.onSurface)
                .lineLimit(1)
            Spacer(minLength: 0)
            Text(verbatim: value)
                .font(Theme.Fonts.bodySm)
                .foregroundStyle(Theme.Colors.onSurfaceMuted)
                .monospacedDigit()
                .lineLimit(1)
        }
        .settingsRowPadding()
        .accessibilityElement(children: .combine)
    }

    private func summary(_ tally: ConversationUsage.Tally) -> String {
        let tokens = "\(Self.tokens(tally.input)) in · \(Self.tokens(tally.output)) out"
        guard case .unknown = tally.costCoverage else { return "\(tokens) · \(Self.cost(tally.costCoverage))" }
        return tokens
    }

    private func calls(_ tally: ConversationUsage.Tally) -> String {
        var parts = [tally.calls.formatted()]
        if tally.failed > 0 { parts.append(String(localized: "\(tally.failed) failed")) }
        if tally.unreported > 0 { parts.append(String(localized: "\(tally.unreported) unreported")) }
        return parts.joined(separator: " · ")
    }

    nonisolated static func tokens(_ value: Int) -> String {
        value.formatted(.number.notation(.compactName).precision(.significantDigits(1...3)))
    }

    static func cost(_ coverage: ConversationUsage.CostCoverage) -> String {
        switch coverage {
        case .unknown:
            return "—"
        case .partial(let total, _):
            return String(localized: "≥ \(dollars(total))")
        case .complete(let total, .billed):
            return String(localized: "\(dollars(total)) billed")
        case .complete(let total, .estimated):
            return "≈ \(dollars(total))"
        }
    }

    private static func dollars(_ value: Double) -> String {
        value.formatted(.currency(code: "USD").precision(.fractionLength(value < 1 ? 3 : 2)))
    }
}
