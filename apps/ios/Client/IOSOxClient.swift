import Foundation

extension OxClient {
    static let shared = OxClient(runtime: IOSProfileRuntime.shared)
}
