import SwiftUI

struct OxWorkingText: View {
    static var accessibilityLabel: String { L10n.string("Plowing") }

    private static let interval: Duration = .seconds(2.4)

    private static var words: [String] {
        [
            L10n.string("Plowing"),
            L10n.string("Ruminating"),
            L10n.string("Mulling"),
            L10n.string("Grazing"),
            L10n.string("Hauling"),
            L10n.string("Tilling"),
            L10n.string("Furrowing"),
            L10n.string("Chewing on it"),
        ]
    }

    @State private var queue = Self.words.shuffled()
    @State private var word = ""

    var body: some View {
        ShimmerText(text: AttributedString(word.isEmpty ? queue[0] : word), lineLimit: 1)
            .task {
                if word.isEmpty { word = queue.removeFirst() }
                while !Task.isCancelled {
                    try? await Task.sleep(for: Self.interval)
                    guard !Task.isCancelled else { return }
                    withAnimation(Theme.Animation.quick) { word = nextWord() }
                }
            }
    }

    private func nextWord() -> String {
        if queue.isEmpty {
            queue = Self.words.shuffled()
            if queue.first == word, queue.count > 1 { queue.swapAt(0, queue.count - 1) }
        }
        return queue.removeFirst()
    }
}
