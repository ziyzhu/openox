import SwiftUI

struct PlainTextEditor: View {
    @Binding var text: String

    var body: some View {
        TextEditor(text: $text)
            .font(Theme.Fonts.bodyMd)
            .foregroundStyle(Theme.Colors.onSurface)
            .scrollContentBackground(.hidden)
    }
}
