import SwiftUI

struct BackgroundExecutionsChip: View {
    let executions: BackgroundExecutions

    @State private var isPresented = false

    private var jobs: [BackgroundJob] { executions.activeJobs }

    var body: some View {
        Button {
            Log.ui.info("BackgroundExecutions.open active=\(jobs.count)")
            isPresented = true
        } label: {
            HStack(spacing: 6) {
                Image(systemName: "timer")
                    .font(Theme.Fonts.captionMd)
                    .accessibilityHidden(true)
                Text("Executions")
                Text(jobs.count, format: .number)
                    .font(Theme.Fonts.captionMd.monospacedDigit())
                    .padding(.horizontal, 6)
                    .frame(minWidth: 20)
                    .frame(height: Theme.Size.chipHeight - 12)
                    .background(Theme.Colors.onSurface.opacity(0.10), in: Capsule())
                    .accessibilityHidden(true)
            }
            .font(Theme.Fonts.labelMd)
            .foregroundStyle(Theme.Colors.onSurface)
            .padding(.leading, Theme.Spacing.md)
            .padding(.trailing, 6)
            .frame(height: Theme.Size.chipHeight)
            .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .glassEffect(.regular.interactive(), in: Capsule())
        .minimumTouchTarget()
        .accessibilityLabel(Text(accessibilityLabel))
        .accessibilityIdentifier(A11yID.ConversationControls.BackgroundExecutions.chip)
        .sheet(isPresented: $isPresented) {
            BackgroundExecutionsSheet(executions: executions)
                .presentationDetents([.medium, .large])
                .presentationDragIndicator(.visible)
                .presentationBackground(Theme.Colors.background)
        }
    }

    private var accessibilityLabel: String { String(localized: "\(jobs.count) executions") }
}

private struct BackgroundExecutionsSheet: View {
    let executions: BackgroundExecutions

    @Environment(\.dismiss) private var dismiss
    @State private var pendingDeletion: BackgroundJob?

    var body: some View {
        NavigationStack {
            List(executions.activeJobs) { job in
                BackgroundExecutionRow(job: job)
                    .listRowBackground(Color.clear)
                    .listRowSeparator(.hidden)
                    .listRowInsets(EdgeInsets(top: 0, leading: SettingsLayout.horizontalInset, bottom: 0, trailing: SettingsLayout.horizontalInset))
                    .swipeActions(edge: .trailing) {
                        if job.isCancellable {
                            Button {
                                pendingDeletion = job
                            } label: {
                                Label("Delete", systemImage: "trash")
                            }
                            .tint(Theme.Colors.error)
                            .accessibilityIdentifier(A11yID.ConversationControls.BackgroundExecutions.delete(job.id))
                        }
                    }
            }
            .listStyle(.plain)
            .listRowSpacing(Theme.Spacing.sm)
            .contentMargins(.vertical, SettingsLayout.pageVerticalInset, for: .scrollContent)
            .scrollContentBackground(.hidden)
            .scrollIndicators(.hidden)
            .animation(Theme.Animation.standard, value: executions.activeJobs)
            .background(Theme.Colors.background)
            .navigationTitle("Executions")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    SheetDismissToolbarButton(accessibilityIdentifier: A11yID.ConversationControls.BackgroundExecutions.close) { dismiss() }
                }
            }
        }
        .accessibilityIdentifier(A11yID.ConversationControls.BackgroundExecutions.sheet)
        .alert(
            "Delete this execution?",
            isPresented: Binding(get: { pendingDeletion != nil }, set: { if !$0 { pendingDeletion = nil } }),
            presenting: pendingDeletion
        ) { job in
            Button("Cancel", role: .cancel) {}
            Button("Delete", role: .destructive) {
                Log.ui.info("BackgroundExecutions.delete job=\(job.id) status=\(job.status.rawValue)")
                executions.cancel(job)
            }
            .accessibilityIdentifier(A11yID.ConversationControls.BackgroundExecutions.confirmDelete)
        } message: { _ in
            Text("It stops now and won't run again. This can't be undone.")
        }
    }
}

private struct BackgroundExecutionRow: View {
    let job: BackgroundJob

    var body: some View {
        VStack(alignment: .leading, spacing: Theme.Spacing.md) {
            HStack(alignment: .center, spacing: Theme.Spacing.md) {
                statusIcon
                    .frame(width: 24, height: 24)
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 2) {
                    Text(verbatim: job.purpose)
                        .font(Theme.Fonts.bodyMd)
                        .foregroundStyle(Theme.Colors.onSurface)
                        .lineLimit(2)
                    Text(statusText)
                        .font(Theme.Fonts.bodySm)
                        .foregroundStyle(Theme.Colors.onSurfaceMuted)
                        .lineLimit(2)
                }
                Spacer(minLength: 0)
            }
            if let error = job.error, ![.succeeded, .cancelled].contains(job.status) {
                Text(verbatim: error)
                    .font(Theme.Fonts.bodySm)
                    .foregroundStyle(Theme.Colors.error)
                    .textSelection(.enabled)
            }
            if let output = job.output, !output.isEmpty {
                VStack(alignment: .leading, spacing: Theme.Spacing.xs) {
                    Text(verbatim: output)
                        .font(.system(.footnote, design: .monospaced))
                        .foregroundStyle(Theme.Colors.onSurface)
                        .lineLimit(12)
                        .textSelection(.enabled)
                    if job.truncated {
                        Text("Output truncated")
                            .font(Theme.Fonts.caption)
                            .foregroundStyle(Theme.Colors.onSurfaceMuted)
                    }
                }
                .padding(Theme.Spacing.md)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(Theme.Colors.surfaceSunken, in: RoundedRectangle(cornerRadius: Theme.Radius.md, style: .continuous))
            }
        }
        .settingsRowPadding()
        .frame(maxWidth: .infinity, alignment: .leading)
        .settingsSurface()
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier(A11yID.ConversationControls.BackgroundExecutions.item(job.id))
    }

    @ViewBuilder
    private var statusIcon: some View {
        if job.status == .running {
            CellularAutomatonLoader.mini
        } else {
            Image(systemName: Self.symbol(job.status))
                .font(Theme.Icons.md)
                .foregroundStyle(Self.tint(job.status))
        }
    }

    private var statusText: String {
        let status = phaseText
        guard let schedule = job.repeatSchedule else { return status }
        return String(localized: "Repeats \(schedule) · \(status)")
    }

    private var phaseText: String {
        switch job.status {
        case .scheduled: String(localized: "Scheduled for \(job.runAt.formatted(date: .abbreviated, time: .shortened))")
        case .running: String(localized: "Running…")
        case .delivering: String(localized: "Waiting to report back")
        case .succeeded: String(localized: "Done")
        case .failed: String(localized: "Failed")
        case .interrupted: String(localized: "Interrupted; not retried")
        case .cancelled: String(localized: "Cancelled")
        }
    }

    private static func symbol(_ status: BackgroundJob.Status) -> String {
        switch status {
        case .scheduled: "clock"
        case .running: "ellipsis.circle.fill"
        case .delivering: "tray.and.arrow.down.fill"
        case .succeeded: "checkmark.circle.fill"
        case .failed: "xmark.circle.fill"
        case .interrupted: "exclamationmark.circle.fill"
        case .cancelled: "stop.circle.fill"
        }
    }

    private static func tint(_ status: BackgroundJob.Status) -> Color {
        switch status {
        case .scheduled, .cancelled, .running: Theme.Colors.onSurfaceMuted.dynamic
        case .delivering: Theme.Colors.primary.dynamic
        case .succeeded: Theme.Colors.success.dynamic
        case .failed, .interrupted: Theme.Colors.error.dynamic
        }
    }
}
