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

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(spacing: Theme.Spacing.sm) {
                    ForEach(executions.activeJobs) { job in
                        BackgroundExecutionRow(job: job, onCancel: executions.cancel)
                    }
                }
                .settingsPagePadding()
                .animation(Theme.Animation.standard, value: executions.activeJobs)
            }
            .scrollIndicators(.hidden)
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
    }
}

private struct BackgroundExecutionRow: View {
    let job: BackgroundJob
    let onCancel: (BackgroundJob) -> Void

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
                if job.isCancellable {
                    Button {
                        Log.ui.info("BackgroundExecutions.cancel job=\(job.id) status=\(job.status.rawValue)")
                        onCancel(job)
                    } label: {
                        Text("Cancel")
                            .font(Theme.Fonts.labelMd)
                            .foregroundStyle(Theme.Colors.error)
                            .padding(.horizontal, Theme.Spacing.md)
                            .padding(.vertical, Theme.Spacing.xs)
                            .background(Theme.Colors.error.opacity(0.12), in: Capsule())
                            .minimumTouchTarget()
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier(A11yID.ConversationControls.BackgroundExecutions.cancel(job.id))
                }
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
