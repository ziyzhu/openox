import SwiftUI

enum NavigationBarTitleDisplayMode {
    case automatic
    case inline
    case large
}

enum TextInputAutocapitalization {
    case never
    case words
    case sentences
    case characters
}

enum KeyboardType {
    case `default`
    case asciiCapable
    case numbersAndPunctuation
    case URL
    case numberPad
    case phonePad
    case emailAddress
    case decimalPad
    case webSearch
}

extension View {
    func navigationBarTitleDisplayMode(_ mode: NavigationBarTitleDisplayMode) -> some View { self }
    func textInputAutocapitalization(_ autocapitalization: TextInputAutocapitalization?) -> some View { self }
    func keyboardType(_ type: KeyboardType) -> some View { self }
    func navigationBarBackButtonHidden() -> some View { navigationBarBackButtonHidden(true) }

    func fullScreenCover<Content: View>(
        isPresented: Binding<Bool>,
        onDismiss: (() -> Void)? = nil,
        @ViewBuilder content: @escaping () -> Content
    ) -> some View {
        sheet(isPresented: isPresented, onDismiss: onDismiss, content: content)
    }

    func fullScreenCover<Item: Identifiable, Content: View>(
        item: Binding<Item?>,
        onDismiss: (() -> Void)? = nil,
        @ViewBuilder content: @escaping (Item) -> Content
    ) -> some View {
        sheet(item: item, onDismiss: onDismiss, content: content)
    }
}

extension ToolbarItemPlacement {
    static var topBarLeading: ToolbarItemPlacement { .cancellationAction }
    static var topBarTrailing: ToolbarItemPlacement { .primaryAction }
}

extension View {
    func listRowSpacing(_ spacing: CGFloat?) -> some View { self }
}

extension ToolbarPlacement {
    static var navigationBar: ToolbarPlacement { .accessoryBar(id: "ai.openox.unused.navigation") }
    static var bottomBar: ToolbarPlacement { .accessoryBar(id: "ai.openox.unused.bottom") }
}

extension ContentShapeKinds {
    static var contextMenuPreview: ContentShapeKinds { .interaction }
}

extension View {
    func statusBarHidden(_ hidden: Bool = true) -> some View { self }
}

extension ToolbarItemPlacement {
    static var bottomBar: ToolbarItemPlacement { .automatic }
}

extension ContainerBackgroundPlacement {
    static var navigation: ContainerBackgroundPlacement { .window }
}

extension View {
    func pagedTabs() -> some View { tabViewStyle(.automatic) }
}

extension View {
    func zoomTransition(sourceID: some Hashable, in namespace: Namespace.ID) -> some View { self }
}
