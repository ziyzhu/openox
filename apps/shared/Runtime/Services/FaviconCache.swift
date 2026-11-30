import CryptoKit
import Foundation

actor FaviconCache {
    private enum Stored {
        case missing
        case stale(Data)
        case fresh(Data)
    }

    static let shared = FaviconCache()
    private static let maxAge: TimeInterval = 7 * 24 * 60 * 60

    private let directory: URL
    private var memory: [String: Data] = [:]

    init(directory: URL = AppStoragePaths.favicons) {
        self.directory = directory
    }

    func data(for key: String, load: @Sendable () async -> Data?) async -> Data? {
        if let data = memory[key] { return data }
        let file = directory.appendingPathComponent(Self.fileName(for: key), isDirectory: false)
        switch stored(at: file) {
        case .fresh(let data):
            memory[key] = data
            return data
        case .stale(let data):
            let data = await load().map { store($0, at: file) } ?? data
            memory[key] = data
            return data
        case .missing:
            guard let data = await load() else { return nil }
            memory[key] = store(data, at: file)
            return data
        }
    }

    private func stored(at file: URL) -> Stored {
        guard let data = try? Data(contentsOf: file) else { return .missing }
        let modified = (try? file.resourceValues(forKeys: [.contentModificationDateKey]))?.contentModificationDate
        let age = modified.map { Date().timeIntervalSince($0) } ?? .infinity
        Log.service.info("Service.icon disk file=\(file.lastPathComponent.prefix(12)) age=\(Int(age)) bytes=\(data.count)")
        return age < Self.maxAge ? .fresh(data) : .stale(data)
    }

    private func store(_ data: Data, at file: URL) -> Data {
        do {
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
            try data.write(to: file, options: .atomic)
            Log.service.info("Service.icon stored file=\(file.lastPathComponent.prefix(12)) bytes=\(data.count)")
        } catch {
            Log.service.error("Service.icon store failed error=\(LogPrivacy.text(error.localizedDescription))")
        }
        return data
    }

    private static func fileName(for key: String) -> String {
        SHA256.hash(data: Data(key.utf8)).map { String(format: "%02x", $0) }.joined() + ".png"
    }
}
