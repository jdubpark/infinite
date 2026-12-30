import CryptoKit
import Foundation

public enum Base64URL {
    public static func encode(_ data: Data) -> String {
        data.base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
    }

    public static func decode(_ text: String) -> Data? {
        let remainder = text.utf8.count % 4
        guard remainder != 1, text.utf8.allSatisfy({
            (65...90).contains($0) || (97...122).contains($0) || (48...57).contains($0) || $0 == 45 || $0 == 95
        }) else { return nil }
        let padded = text.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
            + String(repeating: "=", count: (4 - remainder) % 4)
        guard let bytes = Data(base64Encoded: padded), encode(bytes) == text else { return nil }
        return bytes
    }
}

public enum AuditCanonicalJSON {
    public static func encode(_ value: JSON) throws -> String {
        switch value {
        case .null: return "null"
        case .bool(let flag): return flag ? "true" : "false"
        case .string(let string): return quote(string)
        case .number(let value): return try number(value)
        case .array(let items): return "[" + (try items.map(encode)).joined(separator: ",") + "]"
        case .object(let fields):
            let members = try fields.sorted { $0.key.utf16.lexicographicallyPrecedes($1.key.utf16) }
                .map { key, item in try quote(key) + ":" + encode(item) }
            return "{" + members.joined(separator: ",") + "}"
        }
    }

    private static func quote(_ text: String) -> String {
        var result = "\""
        for scalar in text.unicodeScalars {
            switch scalar.value {
            case 34: result += "\\\""
            case 92: result += "\\\\"
            case 8: result += "\\b"
            case 9: result += "\\t"
            case 10: result += "\\n"
            case 12: result += "\\f"
            case 13: result += "\\r"
            case 0...31: result += String(format: "\\u%04x", scalar.value)
            default: result.unicodeScalars.append(scalar)
            }
        }
        return result + "\""
    }

    private static func number(_ value: Double) throws -> String {
        guard value.isFinite else { throw DesktopError("Audit JSON requires finite numbers.") }
        if abs(value) <= 9_007_199_254_740_991, let integer = Int64(exactly: value) { return String(integer) }
        let sign = value < 0 ? "-" : ""
        let parts = String(abs(value)).split(separator: "e")
        let mantissa = parts[0]
        guard parts.count == 2, let exponent = Int(parts[1]) else {
            return sign + (mantissa.hasSuffix(".0") ? String(mantissa.dropLast(2)) : String(mantissa))
        }
        if exponent < -6 || exponent >= 21 {
            return sign + String(mantissa) + "e" + (exponent > 0 ? "+" : "") + String(exponent)
        }
        let digits = String(mantissa.filter { $0 != "." })
        let point = exponent + 1
        if point <= 0 { return sign + "0." + String(repeating: "0", count: -point) + digits }
        if point >= digits.count { return sign + digits + String(repeating: "0", count: point - digits.count) }
        return sign + String(digits.prefix(point)) + "." + String(digits.dropFirst(point))
    }
}

public let auditActionsList: [String] = [
    "chain.genesis", "chain.resolved", "restore.declared", "restore.acknowledged",
    "witness.regression", "witness.lost-head", "halt.engage.intent", "halt.engage.applied",
    "halt.release.intent", "halt.release.applied", "halt.intent.abandoned", "halt.observed",
    "halt.reinstated", "halt.epochs.minted", "halt.epochs.observed", "halt.epochs.reminted",
    "permission.delivery.intent", "permission.delivery.receipt", "permission.delivery.refusal",
    "permission.delivery.uncertain", "permission.delivery.stale", "permission.delegation.intent",
    "permission.delegation.applied", "fuse.close", "delivery.publish.intent", "delivery.publish.result",
    "authority.advanced", "authority.rollback-detected", "sprite.retire.discard", "sprite.idle-breaker.cleared",
    "ci.signals.reset", "blackboard.entry.withdrawn", "device.enrolled", "device.upgraded-v2",
    "device.protocol-latched", "device.revoked", "device.enrollment-minted", "device.enrollment-aborted"
]

private let auditActions: Set<String> = Set(auditActionsList)

private func validAuditTime(_ value: String) -> Bool {
    let pattern = "0000-00-00T00:00:00.000000Z".utf8
    return value.utf8.count == pattern.count && zip(value.utf8, pattern).allSatisfy { byte, expected in
        expected == 48 ? (48...57).contains(byte) : byte == expected
    }
}

private func auditUInt64(_ value: Int) -> Data {
    withUnsafeBytes(of: UInt64(value).bigEndian) { Data($0) }
}

public func encodeAuditPreimage(instanceId: String, row: JSON) throws -> Data {
    guard Ed25519KeyValidation.isLowerUUID(instanceId),
          let seq = row["seq"].exactNonNegativeInt, seq > 0,
          validAuditTime(row["createdAt"].string),
          auditActions.contains(row["action"].string),
          (seq == 1) == (row.object["prevHash"] == nil) else { throw DesktopError("Invalid audit row.") }
    var data = Data("infinite:audit:v1\0".utf8)
    func append(_ tag: UInt8, _ bytes: Data) {
        data.append(tag)
        data.append(auditUInt64(bytes.count))
        data.append(bytes)
    }
    append(1, Data(instanceId.utf8))
    append(2, auditUInt64(seq))
    append(3, Data(row["createdAt"].string.utf8))
    append(4, Data(row["action"].string.utf8))
    for (index, field) in ["actorRef", "objectRef", "detailDigest", "prevHash"].enumerated() {
        if field != "detailDigest", row.object[field] == nil { continue }
        let hex = row[field].string
        guard hex.utf8.count == 64, let bytes = Data(lowerHex: hex) else { throw DesktopError("Invalid audit \(field).") }
        append(UInt8(index + 5), bytes)
    }
    return data
}

public func computeAuditRowHash(instanceId: String, row: JSON) throws -> String {
    let bytes = try encodeAuditPreimage(instanceId: instanceId, row: row)
    return Data(SHA256.hash(data: bytes)).hex
}

private func auditDigest(_ prefix: String, _ fields: [String: JSON]) throws -> String {
    let text = try prefix + AuditCanonicalJSON.encode(.object(fields))
    return Data(SHA256.hash(data: Data(text.utf8))).hex
}

public func computeHaltDigest(revision: Int, halts: [JSON]) throws -> String {
    let projected = halts.sorted { $0["haltId"].string.utf16.lexicographicallyPrecedes($1["haltId"].string.utf16) }
        .map { halt -> JSON in
            var entry = ["haltId": halt["haltId"], "scope": halt["scope"], "requestId": halt["requestId"], "at": halt["at"]]
            if halt["scope"].string == "project" { entry["projectId"] = halt.object["projectId"] }
            return .object(entry)
        }
    return try auditDigest("infinite:halt-digest:v1\0", ["revision": .number(Double(revision)), "halts": .array(projected)])
}

public func computeHaltEpochDigest(
    revision: Int, host: String, hostGen: Int, projects: [String: String], projectGens: [String: Int]
) throws -> String {
    try auditDigest("infinite:halt-epoch-digest:v1\0", [
        "revision": .number(Double(revision)), "host": .string(host), "hostGen": .number(Double(hostGen)),
        "projects": .object(projects.mapValues(JSON.string)),
        "projectGens": .object(projectGens.mapValues { .number(Double($0)) })
    ])
}

public struct SignedAuditCheckpoint: Codable, Equatable, Sendable {
    public let checkpoint: JSON
    public let signature: String
    public let publicKey: String

    public init(checkpoint: JSON, signature: String, publicKey: String) {
        self.checkpoint = checkpoint
        self.signature = signature
        self.publicKey = publicKey
    }

    public init(_ json: JSON) {
        self.init(checkpoint: json["checkpoint"], signature: json["signature"].string, publicKey: json["publicKey"].string)
    }

    public var json: JSON {
        .object(["checkpoint": checkpoint, "signature": .string(signature), "publicKey": .string(publicKey)])
    }
}

public func isValidCheckpointShape(_ value: JSON) -> Bool {
    guard value.object.count == 11, value["version"] == .number(1),
          Ed25519KeyValidation.isLowerUUID(value["instanceId"].string),
          let seq = value["seq"].exactNonNegativeInt, seq > 0,
          value["restoreEpoch"].exactNonNegativeInt != nil,
          value["haltRevision"].exactNonNegativeInt != nil,
          value["haltEpochRevision"].exactNonNegativeInt != nil,
          value["state"] == .string("consistent") || value["state"] == .string("held"),
          validAuditTime(value["recordedAt"].string) else { return false }
    return ["headHash", "haltDigest", "haltEpochDigest"].allSatisfy {
        Ed25519KeyValidation.isLowerHex(value[$0].string, byteCount: 32)
    }
}

public func checkpointSigningMessage(_ checkpoint: JSON) throws -> Data {
    let message = try "infinite:checkpoint:v1\0" + AuditCanonicalJSON.encode(checkpoint)
    return Data(message.utf8)
}

public func normalizeCheckpointPublicKey(_ key: String) -> String? {
    let bytes: Data?
    switch key.utf8.count {
    case 64: bytes = Data(lowerHex: key)
    case 43: bytes = Base64URL.decode(key)
    default: return nil
    }
    guard let bytes, bytes.count == 32, Ed25519KeyValidation.isValidPublicKey(bytes.hex) else { return nil }
    return Base64URL.encode(bytes)
}

public func verifyCheckpointSignature(_ signed: SignedAuditCheckpoint) -> Bool {
    guard isValidCheckpointShape(signed.checkpoint),
          signed.signature.utf8.count == 86, signed.publicKey.utf8.count == 43,
          let signature = Base64URL.decode(signed.signature), signature.count == 64,
          let key = Base64URL.decode(signed.publicKey), key.count == 32,
          let message = try? checkpointSigningMessage(signed.checkpoint) else { return false }
    return Ed25519KeyValidation.verifySignature(signature.hex, message: message, publicKeyHex: key.hex)
}

public enum AuditProofResult: Equatable, Sendable {
    public enum Failure: String, Sendable { case empty, gap, linkage, hash, headMismatch = "head-mismatch" }
    case verified(lastSeq: Int, lastHash: String)
    case invalid(Failure, seq: Int)
}

public func verifyAuditProofRows(
    instanceId: String, rows: [JSON], expectedStartSeq: Int, expectedPrevHash: String?,
    expectedEnd: (seq: Int, hash: String)? = nil
) -> AuditProofResult {
    guard !rows.isEmpty else { return .invalid(.empty, seq: expectedStartSeq) }
    var next = expectedStartSeq
    var previous = expectedPrevHash
    for row in rows {
        guard row["seq"].exactNonNegativeInt == next else { return .invalid(.gap, seq: row["seq"].int) }
        guard next == 1 ? row.object["prevHash"] == nil : row.object["prevHash"] == previous.map(JSON.string)
        else { return .invalid(.linkage, seq: next) }
        guard let hash = try? computeAuditRowHash(instanceId: instanceId, row: row),
              row["hash"].string == hash else { return .invalid(.hash, seq: next) }
        previous = hash
        next += 1
    }
    if let expectedEnd, expectedEnd.seq != next - 1 || expectedEnd.hash != previous {
        return .invalid(.headMismatch, seq: next - 1)
    }
    return .verified(lastSeq: next - 1, lastHash: previous ?? "")
}
