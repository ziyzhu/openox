import SwiftUI
import UIKit

struct MarkdownFileScreen: View {
    @State private var file: FileItem
    let scope: ProfileScope?

    init(file: FileItem, scope: ProfileScope?) {
        _file = State(initialValue: file)
        self.scope = scope
    }

    var body: some View {
        MarkdownFileView(file: $file, scope: scope)
            .navigationTitle(file.userFacingName)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar(.visible, for: .navigationBar)
    }
}

struct MarkdownFileView: View {
    @Binding var file: FileItem
    let scope: ProfileScope?

    private enum Phase {
        case loading
        case ready(MarkdownFileDocument)
        case failed(String)
    }

    private enum Mode {
        case viewing
        case editing
    }

    @State private var phase: Phase = .loading
    @State private var mode: Mode = .viewing
    @State private var draft = ""
    @State private var isSaving = false
    @State private var saveError: String?
    @State private var changes = 0

    private var isDirty: Bool {
        guard case .ready(let document) = phase else { return false }
        return draft != document.source
    }

    var body: some View {
        ZStack {
            switch phase {
            case .loading:
                CellularAutomatonLoader()
                    .accessibilityLabel("Loading file…")
            case .ready(let document):
                switch mode {
                case .viewing:
                    ScrollView {
                        VStack(alignment: .leading, spacing: Theme.Spacing.lg) {
                            MarkdownText(document.source, accessibilityIdentifier: "file.\(file.id)")
                        }
                        .frame(maxWidth: Theme.ContainerWidth.readable, alignment: .leading)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(.horizontal, Theme.Spacing.lg)
                        .padding(.top, Theme.Spacing.md)
                        .padding(.bottom, Theme.Spacing.xl)
                    }
                    .scrollIndicators(.hidden)
                    .contentShape(Rectangle())
                    .dismissesSelectableTextSelection {
                        Log.ui.info("MarkdownFileView.dismissTextSelection filename=\(file.fileName)")
                    }
                case .editing:
                    TextEditor(text: $draft)
                        .font(Theme.Fonts.bodyMd)
                        .foregroundStyle(Theme.Colors.onSurface)
                        .scrollContentBackground(.hidden)
                        .frame(maxWidth: Theme.ContainerWidth.readable)
                        .padding(.horizontal, Theme.Spacing.lg)
                        .padding(.vertical, Theme.Spacing.md)
                        .accessibilityLabel(file.userFacingName)
                        .accessibilityIdentifier(A11yID.ConversationControls.MarkdownFile.editor)
                }
            case .failed(let message):
                ContentUnavailableView(
                    "File unavailable",
                    systemImage: file.exists ? "exclamationmark.triangle" : "questionmark.folder",
                    description: Text(message)
                )
            }
        }
        .interactiveDismissDisabled(mode == .editing)
        .navigationBarBackButtonHidden(mode == .editing)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Theme.Colors.conversationSurface)
        .toolbar {
            if mode == .editing {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel", action: cancelEditing)
                        .disabled(isSaving)
                        .accessibilityIdentifier(A11yID.ConversationControls.MarkdownFile.cancel)
                }
            }
            if mode == .viewing {
                ToolbarItem(placement: .topBarTrailing) {
                    FileShareToolbarButton(file: file, scope: scope)
                }
            }
            ToolbarItem(placement: .topBarTrailing) {
                if case .ready(let document) = phase {
                    switch mode {
                    case .viewing:
                        Button("Edit") { edit(document) }
                            .accessibilityIdentifier(A11yID.ConversationControls.MarkdownFile.edit)
                    case .editing:
                        Button("Save") { save() }
                            .disabled(isSaving)
                            .accessibilityIdentifier(A11yID.ConversationControls.MarkdownFile.save)
                    }
                }
            }
        }
        .task(id: changes) { await load() }
        .onPresentedFileChange(file.fileURL) {
            guard mode == .viewing else { return }
            changes += 1
            Log.ui.info("MarkdownFileView.fileChanged filename=\(file.fileName) changes=\(changes)")
        }
        .errorAlert("Couldn't Save Markdown", message: $saveError)
    }

    private func load() async {
        phase = .loading
        do {
            let document = try await FilePreviewSource(file: file, scope: scope).readMarkdown()
            guard !Task.isCancelled else { return }
            draft = document.source
            mode = .viewing
            phase = .ready(document)
            Log.ui.info("MarkdownFileView.load filename=\(file.fileName) bytes=\(document.byteCount)")
        } catch {
            guard !Task.isCancelled else { return }
            phase = .failed(error.localizedDescription)
            Log.ui.error("MarkdownFileView.load filename=\(file.fileName) error=\(error.localizedDescription)")
        }
    }

    private func edit(_ document: MarkdownFileDocument) {
        draft = document.source
        mode = .editing
        Log.ui.info("MarkdownFileView.edit filename=\(file.fileName)")
    }

    private func cancelEditing() {
        guard case .ready(let document) = phase else { return }
        draft = document.source
        mode = .viewing
        Log.ui.info("MarkdownFileView.cancelEdit filename=\(file.fileName)")
    }

    private func save() {
        guard !isSaving else { return }
        guard isDirty, case .ready(let previous) = phase else {
            mode = .viewing
            return
        }
        let source = draft
        isSaving = true
        Task {
            do {
                let published = try await FilePreviewSource(file: file, scope: scope).writeMarkdown(source, replacing: previous.source)
                guard !Task.isCancelled else { return }
                file = published
                isSaving = false
                draft = source
                mode = .viewing
                let document = MarkdownFileDocument(source: source, byteCount: source.utf8.count)
                phase = .ready(document)
                Log.ui.info("MarkdownFileView.save filename=\(published.fileName) bytes=\(document.byteCount)")
                Haptics.success(.fileSaved)
            } catch {
                guard !Task.isCancelled else { return }
                isSaving = false
                saveError = error.localizedDescription
                Haptics.error(.fileSaveFailed)
                Log.ui.error("MarkdownFileView.save filename=\(file.fileName) error=\(error.localizedDescription)")
            }
        }
    }
}
