#if DEBUG
import AppKit

@MainActor
enum MacWindowSnapshot {
    private static var sources: [DispatchSourceSignal] = []
    private static var meter: FrameMeter?
    private typealias CreateImage = @convention(c) (CGRect, UInt32, UInt32, UInt32) -> Unmanaged<CGImage>?

    static func install() {
        guard let directory = ProcessInfo.processInfo.environment["OX_WINDOW_SNAPSHOT_DIR"] else { return }
        for (number, action) in [(SIGUSR1, capture), (SIGUSR2, perform)] as [(Int32, (String) -> Void)] {
            signal(number, SIG_IGN)
            let source = DispatchSource.makeSignalSource(signal: number, queue: .main)
            source.setEventHandler { MainActor.assumeIsolated { action(directory) } }
            source.resume()
            sources.append(source)
        }
    }

    private static var windows: [NSWindow] {
        NSApplication.shared.windows.filter { $0.isVisible && $0.frame.width > 200 && $0.alphaValue > 0.5 }
    }

    private static func capture(into directory: String) {
        let create = dlsym(dlopen(nil, RTLD_NOW), "CGWindowListCreateImage").map { unsafeBitCast($0, to: CreateImage.self) }
        for (index, window) in windows.enumerated() {
            var lines = ["window \(index) frame=\(window.frame) key=\(window.isKeyWindow) sheet=\(window.isSheet) title=\(window.title) first=\(String(describing: window.firstResponder.map { type(of: $0) }))"]
            lines.append("class=\(type(of: window)) level=\(window.level.rawValue) parent=\(String(describing: window.parent.map { type(of: $0) })) children=\(window.childWindows?.count ?? 0) controller=\(String(describing: window.contentViewController.map { type(of: $0) })) delegate=\(String(describing: window.delegate.map { type(of: $0) }))")
            if let root = window.contentView { tree(root, depth: 0, into: &lines) }
            if let root = window.contentView?.superview ?? window.contentView { describe(root, depth: 0, into: &lines) }
            try? lines.joined(separator: "\n").write(toFile: "\(directory)/window-\(index).txt", atomically: true, encoding: .utf8)
            guard let image = create?(.null, 8, UInt32(window.windowNumber), 1)?.takeRetainedValue(),
                  let data = NSBitmapImageRep(cgImage: image).representation(using: .png, properties: [:]) else { continue }
            try? data.write(to: URL(fileURLWithPath: "\(directory)/window-\(index).png"))
        }
        try? Data().write(to: URL(fileURLWithPath: "\(directory)/done"))
    }

    private static func tree(_ view: NSView, depth: Int, into lines: inout [String]) {
        guard depth < 7, lines.count < 60 else { return }
        lines.append("\(String(repeating: "  ", count: depth))\(type(of: view)) \(Int(view.frame.width))x\(Int(view.frame.height))")
        for subview in view.subviews { tree(subview, depth: depth + 1, into: &lines) }
    }

    private static func describe(_ view: NSView, depth: Int, into lines: inout [String]) {
        guard depth < 60, lines.count < 400 else { return }
        let text: String? = switch view {
        case let field as NSTextField: field.stringValue
        case let button as NSButton: "button:" + button.title
        case let textView as NSTextView: "text:" + String(textView.string.prefix(80))
        default: nil
        }
        if let text, !text.isEmpty {
            let frame = view.convert(view.bounds, to: nil)
            let top = (view.window?.frame.height ?? 0) - frame.maxY
            lines.append("\(type(of: view)) at=\(Int(frame.minX)),\(Int(top)) \(Int(frame.width))x\(Int(frame.height)) \(text.prefix(160))")
        }
        for subview in view.subviews { describe(subview, depth: depth + 1, into: &lines) }
    }

    private static func editors(in view: NSView?) -> [NSTextView] {
        guard let view else { return [] }
        let current = (view as? NSTextView).flatMap { $0.isEditable ? [$0] : nil } ?? []
        return current + view.subviews.flatMap { editors(in: $0) }
    }

    private static func perform(from directory: String) {
        guard let script = try? String(contentsOfFile: "\(directory)/cmd", encoding: .utf8),
              let main = windows.max(by: { $0.frame.width * $0.frame.height < $1.frame.width * $1.frame.height }) else { return }
        let target = main.attachedSheet ?? main
        for line in script.split(separator: "\n") {
            let parts = line.split(separator: " ", maxSplits: 1).map(String.init)
            let argument = parts.count > 1 ? parts[1] : ""
            let numbers = argument.split(separator: " ").compactMap { Double($0) }
            switch parts[0] {
            case "resize" where numbers.count == 2:
                main.setContentSize(NSSize(width: numbers[0], height: numbers[1]))
            case "click" where numbers.count == 2:
                let location = CGPoint(x: numbers[0], y: target.frame.height - numbers[1])
                for (type, pressure) in [(NSEvent.EventType.leftMouseDown, Float(1)), (.leftMouseUp, 0)] {
                    guard let event = NSEvent.mouseEvent(
                        with: type, location: location, modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime,
                        windowNumber: target.windowNumber, context: nil, eventNumber: 0, clickCount: 1, pressure: pressure
                    ) else { continue }
                    target.sendEvent(event)
                }
            case "focus":
                if let editor = editors(in: target.contentView).first { target.makeFirstResponder(editor) }
            case "type":
                (target.firstResponder as? NSTextView)?.insertText(argument, replacementRange: NSRange(location: NSNotFound, length: 0))
            case "key":
                let (characters, code): (String, UInt16) = argument == "escape" ? ("\u{1B}", 53) : ("\r", 36)
                for type in [NSEvent.EventType.keyDown, .keyUp] {
                    guard let event = NSEvent.keyEvent(
                        with: type, location: .zero, modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime,
                        windowNumber: target.windowNumber, context: nil, characters: characters,
                        charactersIgnoringModifiers: characters, isARepeat: false, keyCode: code
                    ) else { continue }
                    target.sendEvent(event)
                }
            case "activate":
                NSApplication.shared.activate()
                target.makeKeyAndOrderFront(nil)
            case "frames" where argument == "start":
                meter = FrameMeter(window: main)
            case "frames":
                meter?.finish(into: directory)
                meter = nil
            case "scroll" where numbers.count == 2:
                meter?.scroll(by: numbers[0], frames: Int(numbers[1]), in: main)
            case "command":
                ClientCommand(rawValue: argument)?.post()
            case "appearance":
                NSApplication.shared.appearance = NSAppearance(named: argument == "light" ? .aqua : .darkAqua)
            default:
                break
            }
        }
        try? Data().write(to: URL(fileURLWithPath: "\(directory)/acted"))
    }
}

@MainActor
private final class FrameMeter: NSObject {
    private var link: CADisplayLink?
    private var last: CFTimeInterval = 0
    private var gaps: [Double] = []
    private var expected = 1.0 / 60
    private var scrollStep: CGFloat = 0
    private var scrollFrames = 0
    private weak var scrollView: NSScrollView?

    init(window: NSWindow) {
        super.init()
        let link = window.displayLink(target: self, selector: #selector(tick(_:)))
        link.add(to: .main, forMode: .common)
        self.link = link
    }

    func scroll(by step: Double, frames: Int, in window: NSWindow) {
        scrollView = Self.scrollViews(in: window.contentView).max { $0.frame.width * $0.frame.height < $1.frame.width * $1.frame.height }
        scrollStep = step
        scrollFrames = frames
    }

    private static func scrollViews(in view: NSView?) -> [NSScrollView] {
        guard let view else { return [] }
        return ((view as? NSScrollView).map { [$0] } ?? []) + view.subviews.flatMap { scrollViews(in: $0) }
    }

    @objc private func tick(_ link: CADisplayLink) {
        expected = link.targetTimestamp - link.timestamp
        let now = CACurrentMediaTime()
        if last > 0 { gaps.append(now - last) }
        last = now
        guard scrollFrames > 0, let scrollView else { return }
        scrollFrames -= 1
        let clip = scrollView.contentView
        let limit = max(0, (scrollView.documentView?.frame.height ?? 0) - clip.bounds.height)
        clip.scroll(to: NSPoint(x: clip.bounds.minX, y: min(max(0, clip.bounds.minY + scrollStep), limit)))
        scrollView.reflectScrolledClipView(clip)
    }

    func finish(into directory: String) {
        link?.invalidate()
        let sorted = gaps.sorted()
        func percentile(_ p: Double) -> Double { sorted.isEmpty ? 0 : sorted[min(sorted.count - 1, Int(Double(sorted.count) * p))] * 1000 }
        let dropped = gaps.filter { $0 > expected * 1.5 }
        let hitch = dropped.reduce(0) { $0 + $1 - expected } * 1000
        let total = gaps.reduce(0, +)
        let line = String(format: "frames=%d seconds=%.1f fps=%.0f target=%.0f dropped=%d hitchMs=%.0f hitchPerSec=%.0f p50=%.1f p95=%.1f p99=%.1f longest=%.0f",
                          gaps.count, total, total > 0 ? Double(gaps.count) / total : 0, 1 / expected, dropped.count, hitch,
                          total > 0 ? hitch / total : 0, percentile(0.5), percentile(0.95), percentile(0.99), (sorted.last ?? 0) * 1000)
        try? line.write(toFile: "\(directory)/frames", atomically: true, encoding: .utf8)
    }
}
#endif
