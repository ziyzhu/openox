import SwiftUI

extension View {
    func oxSearchable(
        text: Binding<String>,
        isPresented: Binding<Bool>? = nil,
        placement: SearchFieldPlacement = .automatic,
        prompt: Text = Text("Search"),
        accessibilityIdentifier: String
    ) -> some View {
        modifier(SearchableModifier(
            text: text,
            isPresented: isPresented,
            placement: placement,
            prompt: prompt,
            accessibilityIdentifier: accessibilityIdentifier
        ))
    }
}

private struct SearchableModifier: ViewModifier {
    @Binding var text: String
    let isPresented: Binding<Bool>?
    let placement: SearchFieldPlacement
    let prompt: Text
    let accessibilityIdentifier: String
    @State private var presented = false

    func body(content: Content) -> some View {
        content
            .searchable(text: $text, isPresented: isPresented ?? $presented, placement: placement, prompt: prompt)
            .background(SearchFieldIdentifier(identifier: accessibilityIdentifier).frame(width: 0, height: 0))
    }
}
