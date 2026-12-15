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
                .presentationBackground(Theme.Colors.conversationSurface)
        }
    }

    private var accessibilityLabel: String { String(localized: "\(jobs.count) executions") }
}

private struct BackgroundExecutionsSheet: View {
    let executions: BackgroundExecutions

    var body: some View {
        NavigationStack {
            List(executions.activeJobs) { job in
                BackgroundExecutionRow(job: job, onCancel: executions.cancel)
                    .listRowBackground(Color.clear)
            }
            .listStyle(.plain)
            .navigationTitle("Executions")
            .navigationBarTitleDisplayMode(.inline)
        }
        .accessibilityIdentifier(A11yID.ConversationControls.BackgroundExecutions.sheet)
    }
}

private struct BackgroundExecutionRow: View {
    let job: BackgroundJob
    let onCancel: (BackgroundJob) -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: Theme.Spacing.xs) {
            HStack(alignment: .firstTextBaseline, spacing: Theme.Spacing.sm) {
                Image(systemName: Self.symbol(job.status))
                    .foregroundStyle(Theme.Colors.onSurfaceMuted)
                    .accessibilityHidden(true)
                Text(verbatim: job.purpose)
                    .font(Theme.Fonts.bodyMd)
                    .foregroundStyle(Theme.Colors.onSurface)
                    .lineLimit(2)
                Spacer(minLength: Theme.Spacing.sm)
                if job.isCancellable {
                    Button(role: .destructive) {
                        Log.ui.info("BackgroundExecutions.cancel job=\(job.id) status=\(job.status.rawValue)")
                        onCancel(job)
                    } label: {
                        Text("Cancel")
                    }
                    .buttonStyle(.borderless)
                    .accessibilityIdentifier(A11yID.ConversationControls.BackgroundExecutions.cancel(job.id))
                }
            }
            Text(statusText)
                .font(Theme.Fonts.caption)
                .foregroundStyle(Theme.Colors.onSurfaceMuted)
            if let error = job.error, ![.succeeded, .cancelled].contains(job.status) {
                Text(verbatim: error)
                    .font(Theme.Fonts.caption)
                    .foregroundStyle(Theme.Colors.onSurfaceMuted)
                    .textSelection(.enabled)
            }
            if let output = job.output, !output.isEmpty {
                Text(verbatim: output)
                    .font(.system(.footnote, design: .monospaced))
                    .foregroundStyle(Theme.Colors.onSurface)
                    .lineLimit(12)
                    .textSelection(.enabled)
                    .padding(Theme.Spacing.sm)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(Theme.Colors.onSurface.opacity(0.05), in: RoundedRectangle(cornerRadius: Theme.Radius.md, style: .continuous))
                if job.truncated {
                    Text("Output truncated")
                        .font(Theme.Fonts.caption)
                        .foregroundStyle(Theme.Colors.onSurfaceMuted)
                }
            }
        }
        .padding(.vertical, Theme.Spacing.xs)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier(A11yID.ConversationControls.BackgroundExecutions.item(job.id))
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
}
