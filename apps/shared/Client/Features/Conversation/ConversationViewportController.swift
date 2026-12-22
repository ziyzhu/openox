import QuartzCore
import SwiftUI

@MainActor
@Observable
final class ConversationViewportController {
    enum Target: Equatable {
        case turnTop(UUID)
        case bottom
        case viewportClearance

        var label: String {
            switch self {
            case .turnTop(let id): "turnTop(\(id.uuidString.prefix(8)))"
            case .bottom: "bottom"
            case .viewportClearance: "viewportClearance"
            }
        }
    }

    private struct TailHold: Equatable {
        let floorTop: CGFloat
        let slack: CGFloat
        let restingInset: CGFloat
        var lifted = false

        func rests(in frame: Frame) -> Bool {
            frame.insetBottom <= restingInset + 0.5
        }

        func expectedTop(in frame: Frame) -> CGFloat {
            let endTop = max(0, frame.visualTop + frame.distanceFromEnd)
            guard lifted else { return min(floorTop, endTop) }
            return min(max(floorTop, endTop - slack), endTop)
        }

        var label: String {
            "floor=\(Int(floorTop)) slack=\(Int(slack)) lifted=\(lifted)"
        }
    }

    private enum ViewportHold: Equatable {
        case tail(TailHold)
        case reader(top: CGFloat)
        case promptReader(UUID?, top: CGFloat)
        case promptBottom(UUID?)

        func expectedTop(in frame: Frame) -> CGFloat {
            switch self {
            case .tail(let hold): hold.expectedTop(in: frame)
            case .reader(let top), .promptReader(_, let top): min(top, frame.endTop)
            case .promptBottom: frame.endTop
            }
        }

        func settles(in frame: Frame) -> Bool {
            switch self {
            case .tail(let hold): hold.rests(in: frame) && abs(frame.visualTop - hold.expectedTop(in: frame)) <= 1
            case .reader(let top): abs(frame.visualTop - top) <= 1
            case .promptReader, .promptBottom: false
            }
        }

        mutating func observe(_ frame: Frame) {
            guard case .tail(var hold) = self, !hold.lifted, !hold.rests(in: frame) else { return }
            hold.lifted = true
            self = .tail(hold)
        }

        var label: String {
            switch self {
            case .tail(let hold): "tail \(hold.label)"
            case .reader(let top): "reader top=\(Int(top))"
            case .promptReader(_, let top): "promptReader top=\(Int(top))"
            case .promptBottom: "promptBottom"
            }
        }
    }

    struct Frame: Equatable {
        let visualTop: CGFloat
        let content: CGFloat
        let container: CGFloat
        let insetTop: CGFloat
        let insetBottom: CGFloat
        let distanceFromEnd: CGFloat

        init(_ geometry: ScrollGeometry) {
            visualTop = geometry.contentOffset.y + geometry.contentInsets.top
            content = geometry.contentSize.height
            container = geometry.containerSize.height
            insetTop = geometry.contentInsets.top
            insetBottom = geometry.contentInsets.bottom
            distanceFromEnd = geometry.contentSize.height + geometry.contentInsets.bottom - geometry.visibleRect.maxY
        }

        var summary: String {
            "top=\(Int(visualTop)) content=\(Int(content)) container=\(Int(container)) insets=\(Int(insetTop))/\(Int(insetBottom)) fromEnd=\(Int(distanceFromEnd))"
        }

        var jumpDistance: CGFloat {
            max(0, distanceFromEnd - insetBottom)
        }

        var endTop: CGFloat {
            max(0, visualTop + distanceFromEnd)
        }
    }

    nonisolated struct BlockFrame: Equatable, Sendable {
        let rect: CGRect
        let windowStart: Int
    }

    private enum Motion: Equatable {
        case stationary
        case user(ScrollPhase)
        case programmatic(Target)

        var label: String {
            switch self {
            case .stationary: "stationary"
            case .user(let phase): "user(\(String(describing: phase)))"
            case .programmatic(let target): "programmatic(\(target.label))"
            }
        }
    }

    private enum Presentation {
        case opening(onSettled: () -> Void, retries: Int)
        case pinnedToBottom
        case revealingEarlier(id: UUID, offset: CGFloat, windowStart: Int)
        case sending(UUID)
        case holdingTurn(UUID)
        case reading
    }

    private static let jumpThreshold: CGFloat = 24
    private static let keyboardAnimation = Theme.Animation.reflow

    private(set) var showsJumpButton = false
    private(set) var sizeChangeAnchor: UnitPoint?
    var position = ScrollPosition(edge: .bottom)

    var isUserScrolling: Bool {
        if case .user = motion { return true }
        return false
    }

    var visibleBlockID: UUID? { position.viewID(type: UUID.self) }

    @ObservationIgnored private var conversationID = ""
    @ObservationIgnored private var frame: Frame?
    @ObservationIgnored private var motion = Motion.stationary
    @ObservationIgnored private var viewportHold: ViewportHold? {
        didSet { updateSizeChangeAnchor() }
    }
    @ObservationIgnored private var inputFocused = false
    @ObservationIgnored private var visibleTargetID: UUID?
    @ObservationIgnored private var visibleBlockFrames: [UUID: BlockFrame] = [:]
    @ObservationIgnored private var pendingFrame: Frame?
    @ObservationIgnored private var animatingCorrectionTop: CGFloat?
    @ObservationIgnored private var contentResizeTarget: CGFloat?
    private var presentation = Presentation.reading {
        didSet { updateSizeChangeAnchor() }
    }
    @ObservationIgnored private var layoutLogStart: Frame?
    @ObservationIgnored private var layoutLogEnd: Frame?
    @ObservationIgnored private var layoutLogTask: Task<Void, Never>?
    @ObservationIgnored private lazy var geometryFrameDriver = ConversationViewportFrameDriver { [weak self] in
        self?.commitPendingGeometry()
    }

    func openAtBottom(conversationID: String, onSettled: @escaping () -> Void) {
        endEarlierReveal(reason: "opened")
        self.conversationID = conversationID
        pendingFrame = pendingFrame ?? frame
        frame = nil
        viewportHold = nil
        inputFocused = false
        visibleTargetID = nil
        visibleBlockFrames.removeAll()
        contentResizeTarget = nil
        presentation = .opening(onSettled: onSettled, retries: 0)
        resetLayoutLog()
        showsJumpButton = false
        motion = .stationary
        position = ScrollPosition(edge: .bottom)
        if pendingFrame != nil { geometryFrameDriver.schedule() }
    }

    func close() {
        endEarlierReveal(reason: "closed")
        presentation = .reading
        visibleBlockFrames.removeAll()
        frame = nil
        pendingFrame = nil
        contentResizeTarget = nil
        geometryFrameDriver.cancel()
        resetLayoutLog()
    }

    func holdForSend(_ id: UUID) {
        endEarlierReveal(reason: "send")
        presentation = .sending(id)
        showsJumpButton = false
        viewportHold = nil
    }

    func beginSendHandoff(_ id: UUID) {
        holdForSend(id)
        move(to: .turnTop(id))
        withoutAnimation {
            position.scrollTo(id: id, anchor: .top)
        }
        Log.ui.info("ConversationUX.intent conversation=\(conversationID) kind=sendPlacement target=\(id) \(logSnapshot)")
    }

    func endBottomPin(reason: String) {
        guard case .pinnedToBottom = presentation else { return }
        presentation = .reading
        if let frame = pendingFrame ?? frame { position.scrollTo(y: frame.visualTop) }
        Log.ui.info("ConversationUX.lifecycle conversation=\(conversationID) phase=bottomPinEnded reason=\(reason) \(logSnapshot)")
    }

    func cancelSendHandoff() {
        if case .sending = presentation { presentation = .reading }
    }

    func endSendHandoff(holdsTurn: Bool) {
        guard case .sending(let id) = presentation else { return }
        let frame = pendingFrame ?? frame
        if holdsTurn {
            presentation = .holdingTurn(id)
            position.scrollTo(edge: .bottom)
        } else {
            presentation = .reading
            if let frame { position.scrollTo(y: frame.visualTop) }
        }
        if let frame { updateJumpButton(frame) }
        motion = .stationary
        Log.ui.info("ConversationUX.intent conversation=\(conversationID) kind=sendAnchored target=\(id) \(logSnapshot)")
    }

    func endTurnHold() {
        guard case .holdingTurn(let id) = presentation else { return }
        presentation = .reading
        if let frame = pendingFrame ?? frame { position.scrollTo(y: frame.visualTop) }
        Log.ui.info("ConversationUX.intent conversation=\(conversationID) kind=turnHoldEnded target=\(id) \(logSnapshot)")
    }

    func preserveTurn(_ id: UUID) {
        switch presentation {
        case .sending(let targetID):
            guard targetID == id else { return }
        case .opening, .pinnedToBottom, .revealingEarlier, .holdingTurn, .reading:
            return
        }
        withoutAnimation {
            position.scrollTo(id: id, anchor: .top)
        }
        Log.ui.info("ConversationUX.intent conversation=\(conversationID) kind=preserveSubmission target=\(id) \(logSnapshot)")
    }

    func rideToBottom() {
        endEarlierReveal(reason: "bottom")
        presentation = .reading
        guard frame?.jumpDistance ?? .infinity > 1 else {
            motion = .stationary
            if let frame { position.scrollTo(y: frame.visualTop) }
            Log.ui.info("ConversationUX.intent conversation=\(conversationID) kind=scroll target=bottom disposition=alreadyAtBottom \(logSnapshot)")
            return
        }
        move(to: .bottom)
        withoutAnimation {
            showsJumpButton = false
        }
        Log.ui.info("ConversationUX.intent conversation=\(conversationID) kind=scroll target=bottom disposition=animated \(logSnapshot)")
        withAnimation(Theme.Animation.ride) {
            position.scrollTo(edge: .bottom)
        }
    }

    func beginEarlierReveal(after phase: ScrollPhase, windowStart: Int) -> Bool {
        guard phase.isUserDriven,
              case .reading = presentation,
              let frame = pendingFrame ?? frame,
              frame.visualTop < frame.container * 2,
              let anchor = visibleBlockFrames.filter({
                  $0.value.rect.maxY > frame.insetTop && $0.value.rect.minY < frame.insetTop + frame.container
              }).min(by: { $0.value.rect.minY < $1.value.rect.minY }) else { return false }
        viewportHold = nil
        presentation = .revealingEarlier(id: anchor.key, offset: anchor.value.rect.minY, windowStart: windowStart)
        Log.ui.info("ConversationUX.intent conversation=\(conversationID) kind=revealEarlier phase=begin anchor=\(anchor.key) expectedOffset=\(anchor.value.rect.minY) windowStart=\(windowStart) \(logSnapshot)")
        return true
    }

    var earlierRevealAnchorID: UUID? {
        if case .revealingEarlier(let id, _, _) = presentation { id } else { nil }
    }

    func measureBlock(_ id: UUID, frame: BlockFrame?) {
        visibleBlockFrames[id] = frame
        if id == earlierRevealAnchorID {
            keepEarlierRevealInPlace()
        }
    }

    func blocksChanged(_ ids: [UUID]) {
        let renderedIDs = Set(ids)
        if case .revealingEarlier(let id, _, _) = presentation, !renderedIDs.contains(id) {
            endEarlierReveal(reason: "anchorRemoved")
        }
        visibleBlockFrames = visibleBlockFrames.filter { renderedIDs.contains($0.key) }
    }

    func focusChanged(_ focused: Bool, slack: CGFloat) {
        guard inputFocused != focused else { return }
        inputFocused = focused
        if case .revealingEarlier = presentation {
            Log.ui.info("ConversationUX.intent conversation=\(conversationID) kind=focus focused=\(focused) hold=historyAnchor \(logSnapshot)")
            geometryFrameDriver.schedule()
            return
        }
        if focused {
            endBottomPin(reason: "focus")
            guard let frame else {
                viewportHold = nil
                Log.ui.info("ConversationUX.intent conversation=\(conversationID) kind=focus focused=true hold=none \(logSnapshot)")
                return
            }
            let consumableSlack = max(0, slack - ConversationViewportLayout.responseComposerSpacing)
            viewportHold = if frame.jumpDistance - slack <= Self.jumpThreshold {
.tail(TailHold(floorTop: frame.visualTop, slack: consumableSlack, restingInset: frame.insetBottom))
            } else {
                .reader(top: frame.visualTop)
            }
        }
        let label = viewportHold?.label ?? "none"
        applyViewportHold()
        Log.ui.info("ConversationUX.intent conversation=\(conversationID) kind=focus focused=\(focused) slack=\(Int(slack)) hold=\(label) \(logSnapshot)")
    }

    func visibleTargetsChanged(_ ids: [UUID]) {
        visibleTargetID = ids.first
    }

    func promptWillChange(to id: UUID?) {
        guard let frame, !isUserScrolling else { return }
        endBottomPin(reason: "prompt")
        if frame.distanceFromEnd <= Self.jumpThreshold {
            viewportHold = .promptBottom(id)
            withoutAnimation { position.scrollTo(edge: .bottom) }
        } else {
            viewportHold = .promptReader(id, top: frame.visualTop)
        }
        Log.ui.info("ConversationUX.intent conversation=\(conversationID) kind=promptViewport phase=begin hold=\(viewportHold?.label ?? "none") \(logSnapshot)")
    }

    func promptDidChange(to id: UUID?) {
        switch viewportHold {
        case .promptReader(let target, _), .promptBottom(let target):
            guard target == id else { return }
        default: return
        }
        commitPendingGeometry()
        applyViewportHold()
        if case .promptBottom = viewportHold, case .reading = presentation, let frame {
            position.scrollTo(y: frame.endTop)
        }
        viewportHold = nil
        Log.ui.info("ConversationUX.intent conversation=\(conversationID) kind=promptViewport phase=end \(logSnapshot)")
    }

    func viewportResized() {
        guard viewportHold != nil else { return }
        applyViewportHold()
    }

    func phaseChanged(from old: ScrollPhase, to new: ScrollPhase) {
        guard old != new else { return }
        if new.isUserDriven {
            contentResizeTarget = nil
            endEarlierReveal(reason: "gesture")
            switch presentation {
            case .opening(let onSettled, _):
                presentation = .reading
                onSettled()
            case .pinnedToBottom, .revealingEarlier, .sending, .holdingTurn: presentation = .reading
            case .reading: break
            }
            viewportHold = nil
            motion = .user(new)
        } else if new == .idle {
            motion = .stationary
        }
        Log.ui.info("ConversationUX.motion conversation=\(conversationID) phase=\(String(describing: old))->\(String(describing: new)) \(logSnapshot)")
    }

    func geometryChanged(_ new: Frame) {
        pendingFrame = new
        if let contentResizeTarget, abs(new.visualTop - contentResizeTarget) <= 1 {
            self.contentResizeTarget = nil
        }
        geometryFrameDriver.schedule()
    }

    func contentResized(from old: CGRect, to new: CGRect) {
        guard case .reading = presentation,
              !isUserScrolling,
              let frame = pendingFrame ?? frame,
              old.height > 0,
              abs(new.width - old.width) <= 0.5,
              old.maxY <= frame.insetTop + 0.5 else { return }
        let delta = new.height - old.height
        guard abs(delta) > 0.5 else { return }
        switch motion {
        case .stationary, .programmatic(.viewportClearance): break
        case .user, .programmatic: return
        }
        let target = max(0, (contentResizeTarget ?? frame.visualTop) + delta)
        switch viewportHold {
        case .reader:
            viewportHold = .reader(top: target)
        case .promptReader(let id, _):
            viewportHold = .promptReader(id, top: target)
        case .tail, .promptBottom: return
        case nil: break
        }
        contentResizeTarget = target
        move(to: .viewportClearance)
        withoutAnimation {
            position.scrollTo(y: target)
        }
        Log.ui.info("ConversationUX.intent conversation=\(conversationID) kind=contentResize correction=\(delta) targetTop=\(target) \(logSnapshot)")
    }

    private func keepEarlierRevealInPlace() {
        guard case .revealingEarlier(let id, let offset, let windowStart) = presentation,
              let frame = pendingFrame ?? frame else { return }
        guard let block = visibleBlockFrames[id] else {
            endEarlierReveal(reason: "anchorUnavailable")
            return
        }
        guard block.windowStart == windowStart else { return }
        let displacement = block.rect.minY - offset
        guard abs(displacement) > 1 else {
            endEarlierReveal(reason: "restored", actualOffset: block.rect.minY)
            return
        }
        let target = min(max(0, frame.visualTop + displacement), frame.endTop)
        guard abs(target - frame.visualTop) > 0.5 else {
            endEarlierReveal(reason: "boundary", actualOffset: block.rect.minY)
            return
        }
        withoutAnimation {
            position.scrollTo(y: target)
        }
        Log.ui.info("ConversationUX.intent conversation=\(conversationID) kind=revealEarlier phase=correct anchor=\(id) expectedOffset=\(offset) actualOffset=\(block.rect.minY) correction=\(displacement) targetTop=\(target) \(logSnapshot)")
    }

    private func endEarlierReveal(reason: String, actualOffset: CGFloat? = nil) {
        guard case .revealingEarlier(let id, let offset, _) = presentation else { return }
        presentation = .reading
        if inputFocused, let frame { viewportHold = .reader(top: frame.visualTop) }
        Log.ui.info("ConversationUX.intent conversation=\(conversationID) kind=revealEarlier phase=end reason=\(reason) anchor=\(id) expectedOffset=\(offset) actualOffset=\(actualOffset ?? visibleBlockFrames[id]?.rect.minY ?? offset) \(logSnapshot)")
    }

    private func commitPendingGeometry() {
        if let pendingFrame {
            self.pendingFrame = nil
            commitGeometry(pendingFrame)
        }
    }

    private func commitGeometry(_ new: Frame) {
        let old = frame
        frame = new
        if old == nil {
            Log.ui.info("ConversationUX.geometry conversation=\(conversationID) source=scroll \(new.summary) owner=\(motion.label)")
        }
        stageLayoutLog(from: old, to: new)
        if case .opening(let onSettled, let retries) = presentation {
            guard new.container > 0 else { return }
            guard new.distanceFromEnd <= 1 else {
                guard PlatformChrome.reassertsOpeningScroll, retries < 4 else { return }
                presentation = .opening(onSettled: onSettled, retries: retries + 1)
                Log.ui.info("ConversationUX.lifecycle conversation=\(conversationID) phase=viewportOpening retry=\(retries + 1) \(new.summary)")
                withoutAnimation { position.scrollTo(y: new.endTop) }
                return
            }
            presentation = .pinnedToBottom
            motion = .stationary
            showsJumpButton = false
            Log.ui.info("ConversationUX.lifecycle conversation=\(conversationID) phase=viewportSettled \(logSnapshot)")
            onSettled()
            if inputFocused { endBottomPin(reason: "focus") }
            return
        }
        updateJumpButton(new)
        let keyboardMoved = old.map { abs($0.insetBottom - new.insetBottom) > 0.5 } ?? false
        let viewportChanged = old.map { abs($0.container - new.container) > 0.5 || abs($0.insetTop - new.insetTop) > 0.5 } ?? false
        viewportHold?.observe(new)
        if keyboardMoved || viewportChanged {
            applyViewportHold(animation: keyboardMoved ? Self.keyboardAnimation : nil)
        }
        if case .programmatic(.bottom) = motion, new.distanceFromEnd <= 1 {
            position.scrollTo(y: new.visualTop)
            motion = .stationary
        } else if case .programmatic(.viewportClearance) = motion {
            motion = .stationary
        }
        if !inputFocused,
           viewportHold?.settles(in: new) == true {
            self.viewportHold = nil
        }
    }

    private func stageLayoutLog(from old: Frame?, to new: Frame) {
        guard let old else { return }
        let contentChanged = abs(new.content - old.content) > 0.5
        let containerChanged = abs(new.container - old.container) > 0.5
        let insetsChanged = abs(new.insetTop - old.insetTop) > 0.5
            || abs(new.insetBottom - old.insetBottom) > 0.5
        guard contentChanged || containerChanged || insetsChanged else { return }
        if layoutLogStart == nil {
            layoutLogStart = old
        }
        layoutLogEnd = new
        layoutLogTask?.cancel()
        layoutLogTask = Task { [weak self] in
            do {
                try await Task.sleep(for: .milliseconds(250))
            } catch {
                return
            }
            self?.flushLayoutLog()
        }
    }

    private func flushLayoutLog() {
        layoutLogTask = nil
        guard let start = layoutLogStart, let end = layoutLogEnd else { return }
        let message = "ConversationUX.layout conversation=\(conversationID) region=scrollGeometry top=\(Int(start.visualTop.rounded()))->\(Int(end.visualTop.rounded())) fromEnd=\(Int(start.distanceFromEnd.rounded()))->\(Int(end.distanceFromEnd.rounded())) content=\(Int(start.content.rounded()))->\(Int(end.content.rounded())) container=\(Int(start.container.rounded()))->\(Int(end.container.rounded())) insets=\(Int(start.insetTop.rounded()))/\(Int(start.insetBottom.rounded()))->\(Int(end.insetTop.rounded()))/\(Int(end.insetBottom.rounded())) visible=\(visibleTargetID?.uuidString ?? visibleBlockID?.uuidString ?? "none") owner=\(motion.label) focused=\(inputFocused)"
        layoutLogStart = nil
        layoutLogEnd = nil
        Log.ui.info(message)
    }

    private func resetLayoutLog() {
        layoutLogTask?.cancel()
        layoutLogTask = nil
        layoutLogStart = nil
        layoutLogEnd = nil
    }

    private func applyViewportHold(animation: Animation? = nil) {
        switch presentation {
        case .opening, .revealingEarlier, .sending: return
        case .pinnedToBottom, .holdingTurn, .reading: break
        }
        guard let frame, let viewportHold else { return }
        let top = viewportHold.expectedTop(in: frame)
        guard abs(top - frame.visualTop) > 0.5 else {
            animatingCorrectionTop = nil
            return
        }
        if let animatingCorrectionTop, abs(animatingCorrectionTop - top) <= 0.5 { return }
        animatingCorrectionTop = animation == nil ? nil : top
        move(to: .viewportClearance)
        withAnimation(animation) {
            position.scrollTo(y: top)
        }
        Log.ui.info("ConversationUX.intent conversation=\(conversationID) kind=viewportCorrection targetTop=\(Int(top)) hold=\(viewportHold.label) \(logSnapshot)")
    }

    private func move(to target: Target) {
        if target != .viewportClearance {
            contentResizeTarget = nil
            viewportHold = nil
        }
        motion = .programmatic(target)
    }

    private func withoutAnimation(_ body: () -> Void) {
        var transaction = Transaction(animation: nil)
        transaction.disablesAnimations = true
        withTransaction(transaction, body)
    }

    private func updateSizeChangeAnchor() {
        let anchor: UnitPoint? = pinsEnd ? .bottom : nil
        guard anchor != sizeChangeAnchor else { return }
        sizeChangeAnchor = anchor
    }

    private var pinsEnd: Bool {
        switch presentation {
        case .opening, .pinnedToBottom, .holdingTurn: return true
        case .revealingEarlier, .sending, .reading: break
        }
        if case .promptBottom = viewportHold { return true }
        return false
    }

    private func updateJumpButton(_ frame: Frame) {
        if case .sending = presentation { return }
        if case .programmatic(.bottom) = motion { return }
        let shows = frame.jumpDistance > Self.jumpThreshold
        guard shows != showsJumpButton else { return }
        showsJumpButton = shows
    }

    private var logSnapshot: String {
        let visible = visibleTargetID?.uuidString ?? visibleBlockID?.uuidString ?? "none"
        return "frame=\(frame?.summary ?? "none") visible=\(visible) owner=\(motion.label) focused=\(inputFocused)"
    }

}

@MainActor
private final class ConversationViewportFrameDriver {
    private var link: CADisplayLink?
    private let handler: @MainActor () -> Void

    init(handler: @escaping @MainActor () -> Void) {
        self.handler = handler
    }

    func schedule() {
        if let link {
            link.isPaused = false
            return
        }
        let proxy = ConversationViewportFrameProxy { [weak self] in
            self?.fire()
        }
        guard let link = PlatformDisplayLink.make(target: proxy, selector: #selector(ConversationViewportFrameProxy.fire)) else {
            handler()
            return
        }
        link.add(to: .main, forMode: .common)
        self.link = link
    }

    func cancel() {
        link?.invalidate()
        link = nil
    }

    private func fire() {
        link?.isPaused = true
        handler()
    }

    isolated deinit {
        link?.invalidate()
    }
}

@MainActor
private final class ConversationViewportFrameProxy: NSObject {
    private let handler: @MainActor () -> Void

    init(handler: @escaping @MainActor () -> Void) {
        self.handler = handler
    }

    @objc func fire() {
        handler()
    }
}

extension ScrollPhase {
    var isUserDriven: Bool {
        switch self {
        case .tracking, .interacting, .decelerating: true
        case .idle, .animating: false
        }
    }
}
