import Foundation

extension OxClient {
    static let shared = OxClient(runtime: MacProfileRuntime.shared)
}
