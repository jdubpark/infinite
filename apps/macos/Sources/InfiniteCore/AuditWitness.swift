import Darwin
import Foundation

public enum WitnessAlarmCode: String, Codable, Sendable {
    case identityChanged = "identity-changed"
    case instanceChanged = "instance-changed"
    case signatureInvalid = "signature-invalid"
    case restoreEpochRegressed = "restore-epoch-regressed"
    case restoreUnacknowledged = "restore-unacknowledged"
    case seqRegressed = "seq-regressed"
    case headDiverged = "head-diverged"
    case fork
    case haltReverted = "halt-reverted"
    case epochReverted = "epoch-reverted"
    case haltChangedWithoutChainEntry = "halt-changed-without-chain-entry"
}

public struct WitnessAlarm: Codable, Equatable, Sendable {
    public let code: WitnessAlarmCode
    public let raisedAt: String
    public let observed: SignedAuditCheckpoint
}

public struct WitnessRequest: Codable, Equatable, Sendable {
    public enum Kind: String, Codable, Sendable { case ack, regression, lostHead = "lost-head" }
    public let requestId: String
    public let kind: Kind
    public let seen: SignedAuditCheckpoint
    public var observed: SignedAuditCheckpoint?
    public var alarm: WitnessAlarm?
}

public struct WitnessPendingProof: Codable, Equatable, Sendable {
    public enum Mode: String, Codable, Sendable {
        case advance, restore
        case restorePrefix = "restore-prefix"
        case restoreTail = "restore-tail"
        case alarmRestore = "alarm-restore"
    }
    public let mode: Mode
    public let targetRestoreEpoch: Int
    public let targetSeq: Int
    public let targetHeadHash: String
    public var lastSeq: Int
    public var lastHash: String
    public var sawHaltAction = false
    public var sawEpochAction = false
    public var restoreBaseSeq: Int?
    public var restoreBaseHash: String?
    public var sawRestoreDeclared: Bool?
    public var sawRestoreAck: Bool?
    public var prefixMatched: Bool?
}

public struct WitnessRestoreNotice: Codable, Equatable, Sendable {
    public let summary: JSON
    public let lostRows: Int
}

public struct WitnessRestorePrompt: Equatable, Sendable {
    public let summary: JSON
    public let lostRows: Int
    public let observed: SignedAuditCheckpoint
}

public struct WitnessRecord: Codable, Equatable, Sendable {
    public let version: Int
    public let connection: String
    public let instanceId: String
    public let publicKey: String
    public var restoreEpoch: Int
    public var signed: SignedAuditCheckpoint
    public var seenAt: String
    public var alarm: WitnessAlarm?
    public var pendingProofFrom: Int?
    public var pendingProof: WitnessPendingProof?
    public var pendingReports: [WitnessRequest]?
    public var restoreNotice: WitnessRestoreNotice?

    mutating func enqueue(_ report: WitnessRequest) {
        var queue = pendingReports ?? []
        if report.kind == .ack { queue.removeAll { $0.kind == .ack } }
        queue.append(report)
        pendingReports = Array(queue.suffix(16))
    }

    mutating func setProof(_ proof: WitnessPendingProof?) {
        pendingProof = proof
        pendingProofFrom = proof?.lastSeq
    }

    mutating func accept(_ incoming: SignedAuditCheckpoint, at time: String) {
        signed = incoming
        restoreEpoch = incoming.checkpoint["restoreEpoch"].int
        seenAt = time
        alarm = nil
        setProof(nil)
    }
}

public struct WitnessTransport: Sendable {
    let fetchProof: @Sendable (Int, Int) async throws -> JSON
    let fetchRestoreCurrent: @Sendable () async throws -> JSON?
    let postWitness: @Sendable (WitnessRequest) async throws -> Void
    let requestId: @Sendable () -> String

    public init(
        fetchProof: @escaping @Sendable (Int, Int) async throws -> JSON,
        fetchRestoreCurrent: @escaping @Sendable () async throws -> JSON?,
        postWitness: @escaping @Sendable (WitnessRequest) async throws -> Void,
        requestId: @escaping @Sendable () -> String = { UUID().uuidString.lowercased() }
    ) {
        self.fetchProof = fetchProof
        self.fetchRestoreCurrent = fetchRestoreCurrent
        self.postWitness = postWitness
        self.requestId = requestId
    }
}

public struct WitnessEvaluationResult: Equatable, Sendable {
    public enum Outcome: String, Sendable {
        case pinned, unchanged, advanced, restored, alarm
        case pendingProof = "pending-proof"
        case restorePrompt = "restore-prompt"
    }
    public var record: WitnessRecord?
    public let outcome: Outcome
    public var alarm: WitnessAlarm?
    public var restorePrompt: WitnessRestorePrompt?
    public var restoreNotice: WitnessRestoreNotice?
}

public enum HeaderCompareResult: Equatable, Sendable {
    case firstContact, unchanged, advance, restore, alarm(WitnessAlarmCode)
}

public func compareCheckpointHeader(
    stored: WitnessRecord?, incoming: SignedAuditCheckpoint,
    expectedPublicKey: String? = nil, credentialPublicKey: String? = nil, acceptSeqRegression: Bool = false
) -> HeaderCompareResult {
    guard verifyCheckpointSignature(incoming) else { return .alarm(.signatureInvalid) }
    for case let key? in [expectedPublicKey, credentialPublicKey] {
        guard let expected = normalizeCheckpointPublicKey(key),
              incoming.publicKey == expected, stored == nil || stored?.publicKey == expected
        else { return .alarm(.identityChanged) }
    }
    guard let stored else { return .firstContact }
    let w = stored.signed.checkpoint
    let c = incoming.checkpoint
    if incoming.publicKey != stored.publicKey { return .alarm(.identityChanged) }
    if c["instanceId"].string != stored.instanceId { return .alarm(.instanceChanged) }
    if c["restoreEpoch"].int < stored.restoreEpoch { return .alarm(.restoreEpochRegressed) }
    if c["restoreEpoch"].int > stored.restoreEpoch { return .restore }
    if c["seq"].int < w["seq"].int { return acceptSeqRegression ? .unchanged : .alarm(.seqRegressed) }
    if c["seq"] == w["seq"] {
        if c["headHash"] != w["headHash"] { return .alarm(.headDiverged) }
        if ["haltRevision", "haltDigest", "haltEpochRevision", "haltEpochDigest"].contains(where: { c[$0] != w[$0] }) {
            return .alarm(.haltChangedWithoutChainEntry)
        }
        return .unchanged
    }
    if c["haltRevision"].int < w["haltRevision"].int ||
        (c["haltRevision"] == w["haltRevision"] && c["haltDigest"] != w["haltDigest"]) {
        return .alarm(.haltReverted)
    }
    if c["haltEpochRevision"].int < w["haltEpochRevision"].int ||
        (c["haltEpochRevision"] == w["haltEpochRevision"] && c["haltEpochDigest"] != w["haltEpochDigest"]) {
        return .alarm(.epochReverted)
    }
    return .advance
}

public func evaluateWitnessCheckpoint(
    connection: String, stored: WitnessRecord?, incoming: SignedAuditCheckpoint, role: String,
    holdReasons: [String] = [], expectedPublicKey: String? = nil, credentialPublicKey: String? = nil,
    transport: WitnessTransport,
    persistRecord: @escaping @Sendable (WitnessRecord) async throws -> Void,
    maxProofRowsPerRefresh: Int = 200_000,
    now: String = Date().ISO8601Format(.init(includingFractionalSeconds: true)),
    acceptSeqRegression: Bool = false, acceptUnackedRestoreEpoch: Bool = false
) async throws -> WitnessEvaluationResult {
    let evaluation = WitnessEvaluation(
        incoming: incoming, owner: role == "owner", restoreHeld: holdReasons.contains("restore-unacknowledged"),
        transport: transport, persist: persistRecord, maxRows: maxProofRowsPerRefresh, now: now
    )
    let header = compareCheckpointHeader(
        stored: stored, incoming: incoming, expectedPublicKey: expectedPublicKey,
        credentialPublicKey: credentialPublicKey, acceptSeqRegression: acceptSeqRegression
    )
    switch header {
    case .firstContact:
        let record = WitnessRecord(
            version: 1, connection: connection, instanceId: incoming.checkpoint["instanceId"].string,
            publicKey: incoming.publicKey, restoreEpoch: incoming.checkpoint["restoreEpoch"].int,
            signed: incoming, seenAt: now, pendingReports: [evaluation.ack()]
        )
        return try await evaluation.save(record, outcome: .pinned)
    case .alarm(let code):
        return try await evaluation.alarm(code, stored)
    case .unchanged, .advance, .restore:
        guard var record = stored else { throw DesktopError("Missing audit witness.") }
        if header == .unchanged {
            record.accept(acceptSeqRegression ? incoming : record.signed, at: now)
            return try await evaluation.save(record, outcome: .unchanged)
        }
        if header == .advance { return try await evaluation.advance(record) }
        return try await evaluation.restore(record, acceptUnacked: acceptUnackedRestoreEpoch)
    }
}

private struct WitnessEvaluation: Sendable {
    let incoming: SignedAuditCheckpoint
    let owner: Bool
    let restoreHeld: Bool
    let transport: WitnessTransport
    let persist: @Sendable (WitnessRecord) async throws -> Void
    let maxRows: Int
    let now: String

    var checkpoint: JSON { incoming.checkpoint }
    var seq: Int { checkpoint["seq"].int }
    var epoch: Int { checkpoint["restoreEpoch"].int }
    var instance: String { checkpoint["instanceId"].string }
    var headHash: String { checkpoint["headHash"].string }

    func ack() -> WitnessRequest {
        WitnessRequest(requestId: transport.requestId(), kind: .ack, seen: incoming)
    }

    func save(_ record: WitnessRecord, outcome: WitnessEvaluationResult.Outcome) async throws -> WitnessEvaluationResult {
        try await persist(record)
        var updated = record
        if let queue = record.pendingReports {
            var remaining: [WitnessRequest] = []
            for report in queue {
                try Task.checkCancellation()
                do { try await transport.postWitness(report) }
                catch { remaining.append(report) }
            }
            if remaining.count < queue.count {
                updated.pendingReports = remaining.isEmpty ? nil : remaining
                try await persist(updated)
            }
        }
        return WitnessEvaluationResult(record: updated, outcome: outcome, alarm: outcome == .alarm ? updated.alarm : nil)
    }

    func alarm(_ code: WitnessAlarmCode, _ stored: WitnessRecord?) async throws -> WitnessEvaluationResult {
        let alarm = WitnessAlarm(code: code, raisedAt: now, observed: incoming)
        guard var record = stored else { return WitnessEvaluationResult(record: nil, outcome: .alarm, alarm: alarm) }
        record.alarm = alarm
        record.restoreNotice = nil
        record.enqueue(WitnessRequest(
            requestId: transport.requestId(), kind: .regression, seen: record.signed, observed: incoming, alarm: alarm
        ))
        var result = try await save(record, outcome: .alarm)
        guard owner, restoreHeld, code != .identityChanged, code != .instanceChanged, code != .signatureInvalid,
              var flushed = result.record,
              let summary = try? await currentRestore(), summary["acknowledged"] == .null,
              let proof = try? await declarationProof(summary, stored: flushed, mode: .alarmRestore)
        else { return result }
        if proof.lastSeq < seq {
            flushed.setProof(proof)
            try await persist(flushed)
            result.record = flushed
        } else if proof.sawRestoreDeclared == true {
            if flushed.pendingProof?.mode == .alarmRestore {
                flushed.setProof(nil)
                try await persist(flushed)
                result.record = flushed
            }
            result.restorePrompt = prompt(summary, stored: flushed)
        }
        return result
    }

    func pending(_ proof: WitnessPendingProof, _ stored: WitnessRecord) async throws -> WitnessEvaluationResult {
        var record = stored
        record.setProof(proof)
        return try await save(record, outcome: .pendingProof)
    }

    func advance(_ stored: WitnessRecord) async throws -> WitnessEvaluationResult {
        let w = stored.signed.checkpoint
        var proof = start(.advance, after: w["seq"].int, hash: w["headHash"].string)
        if let prior = stored.pendingProof, prior.mode == .advance, prior.targetRestoreEpoch == epoch,
           prior.lastSeq > proof.lastSeq, prior.lastSeq < seq {
            proof.lastSeq = prior.lastSeq
            proof.lastHash = prior.lastHash
            proof.sawHaltAction = prior.sawHaltAction
            proof.sawEpochAction = prior.sawEpochAction
        }
        guard let verified = try await verify(proof, to: seq, hash: headHash) else { return try await alarm(.fork, stored) }
        if verified.lastSeq < seq { return try await pending(verified, stored) }
        if (checkpoint["haltRevision"].int > w["haltRevision"].int && !verified.sawHaltAction) ||
            (checkpoint["haltEpochRevision"].int > w["haltEpochRevision"].int && !verified.sawEpochAction) {
            return try await alarm(.haltChangedWithoutChainEntry, stored)
        }
        var record = stored
        record.accept(incoming, at: now)
        record.enqueue(ack())
        return try await save(record, outcome: .advanced)
    }

    func start(
        _ mode: WitnessPendingProof.Mode, after: Int, hash: String, base: JSON? = nil
    ) -> WitnessPendingProof {
        WitnessPendingProof(
            mode: mode, targetRestoreEpoch: epoch, targetSeq: seq, targetHeadHash: headHash,
            lastSeq: after, lastHash: hash, restoreBaseSeq: base?["seq"].int, restoreBaseHash: base?["headHash"].string
        )
    }

    func verify(
        _ initial: WitnessPendingProof, to end: Int, hash: String, allowDifferentPrefix: Bool = false
    ) async throws -> WitnessPendingProof? {
        var proof = initial
        var remaining = min(maxRows, end - initial.lastSeq)
        while remaining > 0 {
            try Task.checkCancellation()
            let limit = min(500, remaining)
            let page = try await transport.fetchProof(proof.lastSeq, limit)
            guard page["instanceId"].string == instance, page["restoreEpoch"] == .number(Double(epoch)),
                  case .array(let pageRows) = page["rows"] else { return nil }
            if pageRows.isEmpty { break }
            let rows = Array(pageRows.prefix(limit))
            let next = proof.lastSeq + 1
            var previous = proof.lastSeq == 0 ? nil : proof.lastHash
            if allowDifferentPrefix, proof.lastSeq == initial.lastSeq,
               case .string(let alternate) = rows[0]["prevHash"], alternate != previous {
                proof.prefixMatched = false
                previous = alternate
            }
            guard case .verified(let lastSeq, let lastHash) = verifyAuditProofRows(
                instanceId: instance, rows: rows, expectedStartSeq: next, expectedPrevHash: previous
            ) else { return nil }
            proof.lastSeq = lastSeq
            proof.lastHash = lastHash
            for row in rows {
                let action = row["action"].string
                switch proof.mode {
                case .advance:
                    switch action {
                    case "halt.engage.applied", "halt.release.applied", "halt.observed", "halt.reinstated":
                        proof.sawHaltAction = true
                        proof.sawEpochAction = true
                    case "halt.epochs.minted", "halt.epochs.observed", "halt.epochs.reminted":
                        proof.sawEpochAction = true
                    default: break
                    }
                case .restore, .alarmRestore:
                    if action == "restore.declared" { proof.sawRestoreDeclared = true }
                    if proof.mode == .restore, action == "restore.acknowledged" { proof.sawRestoreAck = true }
                case .restorePrefix, .restoreTail: break
                }
            }
            remaining -= rows.count
            if !page["more"].bool { break }
        }
        guard proof.lastSeq > initial.lastSeq, proof.lastSeq != end || proof.lastHash == hash else { return nil }
        return proof
    }

    func currentRestore() async throws -> JSON? {
        guard let summary = try await transport.fetchRestoreCurrent(),
              summary["instanceId"].string == instance, summary["restoreEpoch"] == checkpoint["restoreEpoch"],
              let baseSeq = summary["base"]["seq"].exactNonNegativeInt, baseSeq <= seq,
              !summary["restoreId"].string.isEmpty,
              baseSeq == 0 || Ed25519KeyValidation.isLowerHex(summary["base"]["headHash"].string, byteCount: 32)
        else { return nil }
        return summary
    }

    func prompt(_ summary: JSON, stored: WitnessRecord) -> WitnessRestorePrompt {
        let lost = max(0, stored.signed.checkpoint["seq"].int - summary["base"]["seq"].int)
        return WitnessRestorePrompt(summary: summary, lostRows: lost, observed: incoming)
    }

    func priorProof(_ stored: WitnessRecord, base: JSON) -> WitnessPendingProof? {
        guard let prior = stored.pendingProof, prior.targetRestoreEpoch == epoch,
              prior.restoreBaseSeq == base["seq"].int, prior.restoreBaseHash == base["headHash"].string
        else { return nil }
        return prior
    }

    func declarationProof(
        _ summary: JSON, stored: WitnessRecord, mode: WitnessPendingProof.Mode
    ) async throws -> WitnessPendingProof? {
        let base = summary["base"]
        var proof = start(mode, after: base["seq"].int, hash: base["headHash"].string, base: base)
        proof.sawRestoreDeclared = false
        if mode == .restore { proof.sawRestoreAck = false }
        if let prior = priorProof(stored, base: base), prior.mode == mode,
           prior.lastSeq >= proof.lastSeq, prior.lastSeq < seq {
            proof.lastSeq = prior.lastSeq
            proof.lastHash = prior.lastHash
            proof.sawRestoreDeclared = prior.sawRestoreDeclared
            proof.sawRestoreAck = prior.sawRestoreAck
        }
        return try await verify(proof, to: seq, hash: headHash)
    }

    func restore(_ stored: WitnessRecord, acceptUnacked: Bool) async throws -> WitnessEvaluationResult {
        guard let summary = try await currentRestore() else {
            guard acceptUnacked else { return try await alarm(.restoreUnacknowledged, stored) }
            var record = stored
            record.accept(incoming, at: now)
            try await persist(record)
            return WitnessEvaluationResult(record: record, outcome: .restored)
        }
        let base = summary["base"]
        let baseSeq = base["seq"].int
        let baseHash = base["headHash"].string
        let witnessed = stored.signed.checkpoint
        let witnessedSeq = witnessed["seq"].int
        let witnessedHash = witnessed["headHash"].string
        let prior = priorProof(stored, base: base)
        var verifiedSeq = seq
        var verifiedHash = headHash
        var matched = false
        if let prior, prior.mode == .restoreTail, prior.lastSeq <= seq {
            verifiedSeq = prior.lastSeq
            verifiedHash = prior.lastHash
            matched = prior.prefixMatched == true
        } else {
            var prefix = start(.restorePrefix, after: witnessedSeq, hash: witnessedHash, base: base)
            prefix.prefixMatched = true
            if let prior, prior.mode == .restorePrefix, prior.lastSeq >= witnessedSeq, prior.lastSeq < baseSeq {
                prefix = prior
                verifiedSeq = prior.targetSeq
                verifiedHash = prior.targetHeadHash
            } else {
                guard let proof = try await declarationProof(summary, stored: stored, mode: .restore)
                else { return try await alarm(.fork, stored) }
                if proof.lastSeq < seq { return try await pending(proof, stored) }
                guard proof.sawRestoreDeclared == true else { return try await alarm(.restoreUnacknowledged, stored) }
                if !acceptUnacked && (summary["acknowledged"].object.isEmpty || proof.sawRestoreAck != true) {
                    guard owner else { return try await alarm(.restoreUnacknowledged, stored) }
                    return WitnessEvaluationResult(
                        record: stored, outcome: .restorePrompt, restorePrompt: prompt(summary, stored: stored)
                    )
                }
                prefix.sawRestoreDeclared = true
                prefix.sawRestoreAck = true
            }
            if witnessedSeq == baseSeq {
                matched = witnessedHash == baseHash
            } else if witnessedSeq < baseSeq {
                guard let verified = try await verify(
                    prefix, to: baseSeq, hash: baseHash, allowDifferentPrefix: prefix.lastSeq == witnessedSeq
                ) else { return try await alarm(.fork, stored) }
                if verified.lastSeq < baseSeq { return try await pending(verified, stored) }
                matched = verified.prefixMatched == true
            }
        }
        if seq < verifiedSeq || (seq == verifiedSeq && headHash != verifiedHash) { return try await alarm(.fork, stored) }
        if seq > verifiedSeq {
            var tail = start(.restoreTail, after: verifiedSeq, hash: verifiedHash, base: base)
            tail.sawRestoreDeclared = true
            tail.sawRestoreAck = true
            tail.prefixMatched = matched
            guard let verified = try await verify(tail, to: seq, hash: headHash)
            else { return try await alarm(.fork, stored) }
            if verified.lastSeq < seq { return try await pending(verified, stored) }
        }
        let lost = matched ? 0 : (witnessedSeq > baseSeq ? witnessedSeq - baseSeq : witnessedSeq)
        var record = stored
        if !matched {
            record.enqueue(WitnessRequest(
                requestId: transport.requestId(), kind: .lostHead, seen: stored.signed, observed: incoming
            ))
        }
        record.enqueue(ack())
        record.accept(incoming, at: now)
        record.restoreNotice = WitnessRestoreNotice(summary: summary, lostRows: lost)
        var result = try await save(record, outcome: .restored)
        result.restoreNotice = record.restoreNotice
        return result
    }
}

public enum AuditWitnessLoadResult: Equatable, Sendable {
    case ok(WitnessRecord?)
    case unreadable(String)
}

public actor AuditWitnessStore {
    public static let shared = AuditWitnessStore()
    private let fileURL: URL

    public init(fileURL: URL? = nil) {
        let location = DraftLocation(bundleID: Bundle.main.bundleIdentifier)
        let directory = location.directory == "Infinite/Drafts" ? "Infinite" :
            location.directory.replacingOccurrences(of: "Drafts-", with: "Witness-")
        self.fileURL = fileURL ?? URL.applicationSupportDirectory
            .appendingPathComponent(directory, isDirectory: true)
            .appendingPathComponent("witness-v1.json")
    }

    private struct Archive: Codable {
        let version: Int
        var records: [String: WitnessRecord]
    }

    public func load(connection: String) -> AuditWitnessLoadResult {
        do { return .ok(try read().records[connection]) }
        catch { return .unreadable("The saved audit witness is unreadable or corrupt.") }
    }

    private func read() throws -> Archive {
        var info = stat()
        if lstat(fileURL.path, &info) != 0 {
            if errno == ENOENT { return Archive(version: 1, records: [:]) }
            throw DesktopError("Cannot access the audit witness.")
        }
        guard (info.st_mode & S_IFMT) == S_IFREG else { throw DesktopError("Invalid witness file.") }
        let archive = try JSONDecoder().decode(Archive.self, from: Data(contentsOf: fileURL))
        guard archive.version == 1, !archive.records.isEmpty,
              archive.records.allSatisfy({ key, record in key == record.connection && record.valid })
        else { throw DesktopError("Invalid witness archive.") }
        return archive
    }

    public func save(_ record: WitnessRecord) throws {
        guard record.valid else { throw DesktopError("Invalid audit witness.") }
        var archive = try read()
        archive.records[record.connection] = record
        let data = try JSONEncoder().encode(archive)
        let parent = fileURL.deletingLastPathComponent()
        let files = FileManager.default
        try files.createDirectory(at: parent, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        try files.setAttributes([.posixPermissions: 0o700], ofItemAtPath: parent.path)
        let temporary = parent.appendingPathComponent(".witness-\(UUID().uuidString).tmp")
        let descriptor = Darwin.open(temporary.path, O_WRONLY | O_CREAT | O_EXCL, 0o600)
        guard descriptor >= 0 else { throw DesktopError("Cannot create the audit witness.") }
        defer { try? files.removeItem(at: temporary) }
        let handle = FileHandle(fileDescriptor: descriptor, closeOnDealloc: true)
        try handle.write(contentsOf: data)
        try handle.synchronize()
        try handle.close()
        guard Darwin.rename(temporary.path, fileURL.path) == 0 else { throw DesktopError("Cannot replace the audit witness.") }
    }
}

private extension WitnessRecord {
    var valid: Bool {
        guard version == 1, !connection.isEmpty, !seenAt.isEmpty,
              verifyCheckpointSignature(signed), publicKey == signed.publicKey,
              instanceId == signed.checkpoint["instanceId"].string, restoreEpoch == signed.checkpoint["restoreEpoch"].int,
              pendingProofFrom == pendingProof?.lastSeq, (pendingReports?.count ?? 0) <= 16
        else { return false }
        guard let proof = pendingProof else { return true }
        guard proof.lastSeq > 0, proof.lastSeq < proof.targetSeq, proof.targetSeq <= 9_007_199_254_740_991,
              Ed25519KeyValidation.isLowerHex(proof.lastHash, byteCount: 32),
              Ed25519KeyValidation.isLowerHex(proof.targetHeadHash, byteCount: 32) else { return false }
        if proof.mode == .advance {
            return proof.targetRestoreEpoch == restoreEpoch && proof.lastSeq > signed.checkpoint["seq"].int
        }
        guard let base = proof.restoreBaseSeq, base >= 0, base < proof.targetSeq,
              let hash = proof.restoreBaseHash, base == 0 || Ed25519KeyValidation.isLowerHex(hash, byteCount: 32)
        else { return false }
        switch proof.mode {
        case .restorePrefix, .restoreTail:
            return proof.targetRestoreEpoch > restoreEpoch && proof.sawRestoreDeclared == true &&
                proof.sawRestoreAck == true && proof.prefixMatched != nil &&
                (proof.mode == .restorePrefix ? proof.lastSeq < base : proof.lastSeq > base)
        case .restore: return proof.targetRestoreEpoch > restoreEpoch && proof.lastSeq > base
        case .alarmRestore: return alarm != nil && proof.lastSeq > base
        case .advance: return false
        }
    }
}
