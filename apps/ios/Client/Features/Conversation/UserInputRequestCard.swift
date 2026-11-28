import SafariServices
import SwiftUI

struct UserInputForm: View {
    let request: UserInputRequest
    let onSubmit: ([String: String]) -> Void
    let onCancel: () -> Void

    @State private var values: [String: String]
    @State private var showsLink = false

    init(request: UserInputRequest, onSubmit: @escaping ([String: String]) -> Void, onCancel: @escaping () -> Void) {
        self.request = request
        self.onSubmit = onSubmit
        self.onCancel = onCancel
        _values = State(initialValue: request.initialValues)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: Theme.Spacing.md) {
            Text(request.body)
                .font(Theme.Fonts.bodyMd)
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
            if let link = request.link {
                Button(link.label) { showsLink = true }
                    .font(Theme.Fonts.bodyMd)
                    .accessibilityIdentifier("user-input-link")
            }
            if request.isSensitive, let domain = request.serviceDomain {
                Text(String(localized: "Ox sends protected fields only to \(domain), and never shows them to the conversation."))
                    .font(Theme.Fonts.caption)
                    .foregroundStyle(Theme.Colors.onSurfaceMuted)
            }
            HStack(spacing: Theme.Spacing.sm) {
                RequestPillButton(title: String(localized: "Cancel"), isPrimary: false, fillsWidth: true) {
                    values.removeAll()
                    onCancel()
                }
                .accessibilityIdentifier("user-input-cancel")
                RequestPillButton(title: request.savesSecrets ? String(localized: "Save") : String(localized: "Submit"),
                                  isPrimary: true, fillsWidth: true) {
                    let submitted = values
                    values.removeAll()
                    onSubmit(submitted)
                }
                .disabled(!request.isComplete(values))
                .accessibilityIdentifier("user-input-submit")
            }
        }
        .sheet(isPresented: $showsLink) {
            if let url = request.link?.url {
                SafariView(url: url).ignoresSafeArea()
            }
        }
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
