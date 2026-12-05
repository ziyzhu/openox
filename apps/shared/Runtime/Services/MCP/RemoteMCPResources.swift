import CryptoKit
import Foundation

nonisolated enum RemoteMCPResourcePath {
    static let value = "~value"
    private static let maximumComponentBytes = 200
    private static let maximumPathBytes = 3_000
    private static let unreserved = CharacterSet(charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_.!$&'()*+,;=:@")

    static func components(_ uri: String) -> [String] {
        guard let colon = uri.firstIndex(of: ":"), colon != uri.startIndex else { return ["~opaque", encode(uri)] }
        let scheme = String(uri[..<colon]).lowercased()
        var rest = uri[uri.index(after: colon)...]
        var suffix = ""
        if let mark = rest.firstIndex(where: { $0 == "?" || $0 == "#" }) {
            suffix = String(rest[mark...])
            rest = rest[..<mark]
        }
        var parts: [String]
        if rest.hasPrefix("//") {
            let body = rest.dropFirst(2)
            let slash = body.firstIndex(of: "/") ?? body.endIndex
            let authority = String(body[..<slash])
            let path = body[slash...].drop { $0 == "/" }
            parts = [scheme, authority.isEmpty ? "~empty" : encode(authority)]
            parts += path.isEmpty ? [] : path.split(separator: "/", omittingEmptySubsequences: false).map { $0.isEmpty ? "~empty" : encode(String($0)) }
        } else {
            parts = [scheme, "~opaque", rest.isEmpty ? "~empty" : encode(String(rest))]
        }
        if !suffix.isEmpty { parts[parts.count - 1] += "~suffix" + encode(suffix) }
        let bounded = parts.map { $0.utf8.count > maximumComponentBytes ? "~sha256-" + digest($0) : $0 }
        guard bounded.joined(separator: "/").utf8.count <= maximumPathBytes else { return [scheme, "~sha256-" + digest(uri)] }
        return bounded
    }

    static func encode(_ text: String) -> String {
        if text == "." { return "%2E" }
        if text == ".." { return "%2E%2E" }
        var encoded = ""
        for byte in text.utf8 {
            let scalar = Unicode.Scalar(byte)
            if byte < 0x80, byte != UInt8(ascii: "%"), byte != UInt8(ascii: "~"), unreserved.contains(scalar) {
                encoded.unicodeScalars.append(scalar)
            } else {
                encoded += String(format: "%%%02X", byte)
            }
        }
        if encoded.hasPrefix(".") { encoded = "%2E" + encoded.dropFirst() }
        return encoded
    }

    static func digest(_ text: String) -> String {
        SHA256.hash(data: Data(text.utf8)).map { String(format: "%02x", $0) }.joined()
    }

    static func skillName(_ value: String?) -> String? {
        guard let value, (1...64).contains(value.count),
              value.range(of: "^[a-z0-9][a-z0-9_-]*$", options: .regularExpression) != nil else { return nil }
        return value
    }
}

nonisolated struct RemoteMCPResourceEntry: Sendable {
    let uri: String
    let mimeType: String?
    let size: Int?
    let digest: String?
}

nonisolated enum RemoteMCPResourceContent {
    static func data(_ contents: [JSONValue], uri: String) throws -> Data {
        guard !contents.isEmpty else { throw RemoteMCPError.protocolError("resources/read returned no content") }
        if contents.count == 1, let part = contents[0].objectValue {
            if let text = part["text"]?.stringValue { return Data(text.utf8) }
            if let blob = part["blob"]?.stringValue {
                guard let data = Data(base64Encoded: blob) else { throw RemoteMCPError.protocolError("resource blob is not Base64") }
                return data
            }
            throw RemoteMCPError.protocolError("resource content has neither text nor blob")
        }
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]
        return try encoder.encode(JSONValue.array(contents)) + Data("\n".utf8)
    }

    static func verify(_ data: Data, against entry: RemoteMCPResourceEntry) throws {
        if let size = entry.size, size != data.count {
            throw RemoteMCPError.protocolError("skill file size does not match its manifest")
        }
        guard let expected = entry.digest else { return }
        let actual = "sha256:" + SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
        guard expected.lowercased() == actual else { throw RemoteMCPError.protocolError("skill file digest does not match its manifest") }
    }
}
