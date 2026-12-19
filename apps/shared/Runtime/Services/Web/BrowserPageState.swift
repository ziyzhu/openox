import Foundation

nonisolated enum BrowserPageState {
    private static let source: String = {
        guard let url = Bundle.main.url(forResource: "BrowserPageState", withExtension: "js"),
              let script = try? String(contentsOf: url, encoding: .utf8) else {
            fatalError("Missing BrowserPageState.js")
        }
        return script
    }()

    static func script(selector: String?) -> String {
        let data = try! JSONEncoder().encode(selector)
        let scope = String(decoding: data, as: UTF8.self)
        return "return \(source)(\(scope));"
    }
}
