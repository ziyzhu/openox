import SafariServices
import SwiftUI

struct UserInputForm: View {
    let request: UserInputRequest
    let onSubmit: ([String: String]) -> Void
    let onCancel: () -> Void

    @State private var values: [String: String]
    @State private var showsLink = false
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    init(request: UserInputRequest, onSubmit: @escaping ([String: String]) -> Void, onCancel: @escaping () -> Void) {
        self.request = request
        self.onSubmit = onSubmit
        self.onCancel = onCancel
        _values = State(initialValue: request.initialValues)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: Theme.Spacing.md) {
            Text(request.body)
                .font(Theme.Fonts.bodySm)
                .foregroundStyle(Theme.Colors.onSurface)
                .frame(maxWidth: .infinity, alignment: .leading)
                .fixedSize(horizontal: false, vertical: true)
            VStack(spacing: 0) {
                ForEach(Array(request.fields.enumerated()), id: \.element.id) { index, field in
                    if index > 0 { Divider() }
                    input(field)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .frame(minHeight: 44)
                        .accessibilityIdentifier("user-input-field-\(field.name)")
                }
            }
            .padding(.horizontal, Theme.Spacing.md)
            .background(Theme.Colors.surfaceSunken, in: RoundedRectangle(cornerRadius: Theme.Radius.md, style: .continuous))
            if request.isSensitive, let domain = request.serviceDomain {
                Text(String(localized: "Ox sends protected fields only to \(domain), and never shows them to the conversation."))
                    .font(Theme.Fonts.caption)
                    .foregroundStyle(Theme.Colors.onSurfaceMuted)
            }
            VStack(spacing: Theme.Spacing.sm) {
                actionButton(request.savesSecrets ? String(localized: "Save") : String(localized: "Submit"), isPrimary: true) {
                    let submitted = values
                    values.removeAll()
                    onSubmit(submitted)
                }
                .disabled(!request.isComplete(values))
                .opacity(request.isComplete(values) ? 1 : 0.45)
                .accessibilityIdentifier("user-input-submit")
                if dynamicTypeSize.isAccessibilitySize {
                    secondaryActions
                } else {
                    HStack(spacing: Theme.Spacing.sm) { secondaryActions }
                }
            }
        }
        .sheet(isPresented: $showsLink) {
            if let url = request.link?.url {
                SafariView(url: url).ignoresSafeArea()
            }
        }
    }

    @ViewBuilder
    private var secondaryActions: some View {
        if let link = request.link {
            actionButton(link.label, isPrimary: false) { showsLink = true }
                .accessibilityIdentifier("user-input-link")
        }
        if let refusal = request.refusal {
            actionButton(refusal, isPrimary: false) {
                values.removeAll()
                request.refuse()
                onCancel()
            }
            .accessibilityIdentifier("user-input-refuse")
        }
        actionButton(request.refusal == nil ? String(localized: "Cancel") : String(localized: "Not Now"), isPrimary: false) {
            values.removeAll()
            onCancel()
        }
        .accessibilityIdentifier("user-input-cancel")
    }

    private func actionButton(_ title: String, isPrimary: Bool, action: @escaping () -> Void) -> some View {
        RequestActionButton(
            title: title,
            isPrimary: isPrimary,
            secondaryFill: colorScheme == .light
                ? AnyShapeStyle(Theme.Colors.primary.opacity(0.12))
                : AnyShapeStyle(Theme.Colors.surfaceSunken),
            cornerRadius: Theme.Radius.full,
            action: action
        )
    }

    @ViewBuilder
    private func input(_ field: UserInputField) -> some View {
        let binding = Binding(get: { values[field.name] ?? "" }, set: { values[field.name] = $0 })
        switch field.kind {
        case .secure:
            SecureField(field.label, text: binding)
                .textContentType(field.contentType.map(Self.contentType))
                .privacySensitive()
        case .code:
            TextField(field.label, text: binding)
                .textContentType(.oneTimeCode)
                .privacySensitive(field.storage != .plain)
        case .text:
            TextField(field.label, text: binding)
                .textContentType(field.contentType.map(Self.contentType))
                .privacySensitive(field.storage != .plain)
        }
    }

    nonisolated private static func contentType(_ type: UserInputField.ContentType) -> UITextContentType {
        switch type {
        case .username: .username
        case .password: .password
        case .oneTimeCode: .oneTimeCode
        }
    }
}

struct UserInputRequestCard: View {
    let request: UserInputRequest
    let onSubmit: () -> Void
    let onCancel: () -> Void

    var body: some View {
        UserInputForm(request: request, onSubmit: { values in
            request.submit(values)
            onSubmit()
        }, onCancel: onCancel)
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(Theme.Spacing.lg)
        .conversationCardOutline()
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("user-input-card")
    }
}

struct SafariView: UIViewControllerRepresentable {
    let url: URL

    func makeUIViewController(context: Context) -> SFSafariViewController {
        SFSafariViewController(url: url)
    }

    func updateUIViewController(_ controller: SFSafariViewController, context: Context) {}
}
