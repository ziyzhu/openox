import SwiftUI

struct HoldToTalkArea: View {
    let canBegin: Bool
    let onPress: () -> Void
    let onMove: (CGPoint, CGFloat) -> Void
    let onLift: () -> Void
    let onCancel: () -> Void

    @GestureState private var origin: CGPoint?

    var body: some View {
        Color.clear
            .contentShape(Rectangle())
            .gesture(
                DragGesture(minimumDistance: 0, coordinateSpace: .global)
                    .updating($origin) { value, origin, _ in
                        if origin == nil { origin = value.startLocation }
                    }
                    .onChanged { value in
                        if value.translation == .zero { onPress() }
                        onMove(value.location, hypot(value.translation.width, value.translation.height))
                    }
                    .onEnded { value in
                        onMove(value.location, hypot(value.translation.width, value.translation.height))
                        onLift()
                    },
                isEnabled: canBegin
            )
    }
}
