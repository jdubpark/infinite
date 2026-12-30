import CryptoKit
import Foundation
import XCTest
@testable import InfiniteCore

private actor WitnessExchange {
    private(set) var saves: [WitnessRecord] = []
    private(set) var posts: [WitnessRequest] = []
    let offline: Bool

    init(offline: Bool = false) { self.offline = offline }

    func save(_ record: WitnessRecord) { saves.append(record) }

    func post(_ request: WitnessRequest) throws {
        let queued = saves.last?.pendingReports?.contains(request) == true
        XCTAssertTrue(queued, "A report must be durable before the first send attempt.")
        posts.append(request)
        if offline { throw DesktopError("Offline") }
    }
}

private struct AuditFixture {
    let vectors: JSON
    let key: Curve25519.Signing.PrivateKey
    let instance: String
    let date: String
    let genesis: JSON

    init() throws {
        let root = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
        let file = root.appendingPathComponent("packages/remote/test-vectors/audit-hash-v1.json")
        let data = try JSON.parse(Data(contentsOf: file))
        vectors = data
        let seed = try XCTUnwrap(Data(lowerHex: data["checkpointSeedHex"].string))
        key = try Curve25519.Signing.PrivateKey(rawRepresentation: seed)
        let first = try XCTUnwrap(data["hashVectors"].array.first)
        instance = first["instanceId"].string
        date = first["createdAt"].string
        genesis = .object([
            "seq": first["seq"], "createdAt": first["createdAt"], "action": first["action"],
            "detailDigest": first["detailDigest"], "hash": first["expectedHash"]
        ])
    }

    func append(_ actions: [String], after start: JSON? = nil) throws -> [JSON] {
        var rows = [start ?? genesis]
        for action in actions {
            let previous = try XCTUnwrap(rows.last)
            var fields: [String: JSON] = [
                "seq": .number(Double(previous["seq"].int + 1)), "prevHash": previous["hash"],
                "createdAt": .string(date), "action": .string(action), "detailDigest": genesis["detailDigest"]
            ]
            fields["hash"] = .string(try computeAuditRowHash(instanceId: instance, row: .object(fields)))
            rows.append(.object(fields))
        }
        return rows
    }

    func sign(_ payload: JSON, with alternate: Curve25519.Signing.PrivateKey? = nil) throws -> SignedAuditCheckpoint {
        let signer = alternate ?? key
        let message = try checkpointSigningMessage(payload)
        return SignedAuditCheckpoint(
            checkpoint: payload, signature: Base64URL.encode(try signer.signature(for: message)),
            publicKey: Base64URL.encode(signer.publicKey.rawRepresentation)
        )
    }

    func signed(_ row: JSON, epoch: Int = 0, changes: [String: JSON] = [:]) throws -> SignedAuditCheckpoint {
        var payload: [String: JSON] = [
            "version": .number(1), "instanceId": .string(instance), "restoreEpoch": .number(Double(epoch)),
            "seq": row["seq"], "headHash": row["hash"], "haltRevision": .number(0),
            "haltDigest": vectors["emptyHaltDigest"], "haltEpochRevision": .number(0),
            "haltEpochDigest": genesis["detailDigest"], "state": .string("consistent"), "recordedAt": .string(date)
        ]
        payload.merge(changes) { _, new in new }
        return try sign(.object(payload))
    }

    func restore(base: JSON, epoch: Int = 1, acknowledged: Bool) -> JSON {
        var summary: [String: JSON] = [
            "instanceId": .string(instance), "restoreEpoch": .number(Double(epoch)),
            "restoreId": .string("restore-1"), "reason": .string("Backup"), "declaredAt": .string(date),
            "declaredBy": .string("operator"), "priorRestoreEpoch": .number(Double(epoch - 1)),
            "declaredSeq": .number(Double(base["seq"].int + 1)),
            "base": .object(["seq": base["seq"], "headHash": base["hash"]])
        ]
        if acknowledged {
            summary["acknowledged"] = .object([
                "seq": .number(Double(base["seq"].int + 2)), "at": .string(date), "lostRows": .number(0)
            ])
        }
        return .object(summary)
    }

    func evaluate(
        _ incoming: SignedAuditCheckpoint, stored: WitnessRecord? = nil, expected: String? = nil,
        rows: [JSON] = [], summary: JSON? = nil, role: String = "owner", holds: [String] = [],
        budget: Int = 200_000, exchange: WitnessExchange = WitnessExchange(),
        store: AuditWitnessStore? = nil, connection: String = "profile"
    ) async throws -> WitnessEvaluationResult {
        let transport = WitnessTransport(
            fetchProof: { after, limit in
                let available = rows.filter { $0["seq"].int > after }
                let page = Array(available.prefix(min(2, limit)))
                return .object([
                    "instanceId": incoming.checkpoint["instanceId"], "restoreEpoch": incoming.checkpoint["restoreEpoch"],
                    "rows": .array(page), "more": .bool(available.count > page.count)
                ])
            },
            fetchRestoreCurrent: { summary },
            postWitness: { try await exchange.post($0) }
        )
        return try await evaluateWitnessCheckpoint(
            connection: connection, stored: stored, incoming: incoming, role: role, holdReasons: holds,
            expectedPublicKey: expected, transport: transport,
            persistRecord: { record in
                if let store { try await store.save(record) }
                await exchange.save(record)
            },
            maxProofRowsPerRefresh: budget
        )
    }
}

final class AuditWitnessTests: XCTestCase {
    func testAuditHashVectorsAndCanonicalDigests() throws {
        let f = try AuditFixture()
        XCTAssertEqual(auditActionsList, f.vectors["auditActions"].array.map(\.string))
        let rows = f.vectors["hashVectors"].array
        XCTAssertEqual(rows.count, 3)
        for row in rows {
            let instance = row["instanceId"].string
            XCTAssertEqual(try encodeAuditPreimage(instanceId: instance, row: row).count, row["expectedPreimageBytes"].int)
            XCTAssertEqual(try computeAuditRowHash(instanceId: instance, row: row), row["expectedHash"].string)
        }
        let proof = rows.map { row -> JSON in
            var fields = row.object
            fields["hash"] = row["expectedHash"]
            return .object(fields)
        }
        XCTAssertEqual(verifyAuditProofRows(
            instanceId: f.instance, rows: [proof[0], proof[2]], expectedStartSeq: 1, expectedPrevHash: nil
        ), .invalid(.gap, seq: 3))
        var invalid = f.genesis.object
        invalid["prevHash"] = .null
        XCTAssertThrowsError(try encodeAuditPreimage(instanceId: f.instance, row: .object(invalid)))
        invalid["prevHash"] = nil
        invalid["action"] = .string("chain.unknown")
        XCTAssertThrowsError(try encodeAuditPreimage(instanceId: f.instance, row: .object(invalid)))

        let canonical: JSON = .object([
            "\u{e000}": .bool(true), "\u{10000}": .string("/\n\u{1}"),
            "a": .array([.number(-0.0), .number(1.0), .number(1e-7), .number(1e-6), .number(1e20), .number(1e21)])
        ])
        XCTAssertEqual(try AuditCanonicalJSON.encode(canonical),
                       "{\"a\":[0,1,1e-7,0.000001,100000000000000000000,1e+21],\"\u{10000}\":\"/\\n\\u0001\",\"\u{e000}\":true}")
        XCTAssertThrowsError(try AuditCanonicalJSON.encode(.number(.infinity)))
        XCTAssertThrowsError(try AuditCanonicalJSON.encode(.number(.nan)))
        XCTAssertEqual(try computeHaltDigest(revision: 0, halts: []), f.vectors["emptyHaltDigest"].string)
        let host: JSON = .object(["haltId": .string("b"), "scope": .string("host"), "at": .number(1), "requestId": .string("2")])
        let project: JSON = .object([
            "haltId": .string("a"), "scope": .string("project"), "at": .number(2),
            "requestId": .string("1"), "projectId": .string("p")
        ])
        var decorated = host.object
        decorated["reason"] = .string("omitted")
        decorated["projectId"] = .string("not-a-project")
        let digest = try computeHaltDigest(revision: 1, halts: [host, project])
        XCTAssertEqual(digest, try computeHaltDigest(revision: 1, halts: [project, .object(decorated)]))
        XCTAssertNotEqual(digest, try computeHaltDigest(revision: 2, halts: [host, project]))
        let epoch = try computeHaltEpochDigest(
            revision: 1, host: "h", hostGen: 2, projects: ["b": "y", "a": "x"], projectGens: ["a": 4, "b": 3]
        )
        XCTAssertEqual(epoch, try computeHaltEpochDigest(
            revision: 1, host: "h", hostGen: 2, projects: ["a": "x", "b": "y"], projectGens: ["b": 3, "a": 4]
        ))
        XCTAssertNotEqual(epoch, try computeHaltEpochDigest(
            revision: 1, host: "h", hostGen: 3, projects: ["a": "x", "b": "y"], projectGens: ["b": 3, "a": 4]
        ))
    }

    func testCanonicalCheckpointSignatureAndShape() throws {
        let f = try AuditFixture()
        let signed = try f.signed(f.genesis)
        let fields = signed.checkpoint
        let canonical = #"{"haltDigest":"\#(fields["haltDigest"].string)","haltEpochDigest":"\#(fields["haltEpochDigest"].string)","haltEpochRevision":0,"haltRevision":0,"headHash":"\#(fields["headHash"].string)","instanceId":"\#(f.instance)","recordedAt":"\#(f.date)","restoreEpoch":0,"seq":1,"state":"consistent","version":1}"#
        let expected = Data(("infinite:checkpoint:v1\0" + canonical).utf8)
        XCTAssertEqual(try checkpointSigningMessage(fields), expected)
        XCTAssertTrue(f.key.publicKey.isValidSignature(try XCTUnwrap(Base64URL.decode(signed.signature)), for: expected))
        XCTAssertTrue(verifyCheckpointSignature(signed))
        let golden = SignedAuditCheckpoint(f.vectors["signedCheckpoint"])
        XCTAssertTrue(verifyCheckpointSignature(golden))
        XCTAssertEqual(golden.publicKey, normalizeCheckpointPublicKey(f.key.publicKey.rawRepresentation.hex))
        var tampered = fields.object
        tampered["state"] = .string("held")
        XCTAssertFalse(verifyCheckpointSignature(.init(checkpoint: .object(tampered), signature: signed.signature, publicKey: signed.publicKey)))
        let malformed: [String: JSON] = [
            "other": .null, "version": .number(2), "seq": .number(0), "haltRevision": .number(0.5),
            "restoreEpoch": .number(-1), "haltEpochRevision": .number(9_007_199_254_740_992),
            "headHash": .string(fields["headHash"].string.uppercased()), "state": .string("unknown"),
            "recordedAt": .string("2026-01-01T00:00:00Z"), "instanceId": .string("invalid")
        ]
        for (field, invalid) in malformed {
            XCTAssertFalse(try verifyCheckpointSignature(f.signed(f.genesis, changes: [field: invalid])), field)
        }
        let signature = try XCTUnwrap(Base64URL.decode(signed.signature))
        var changed = signature
        changed[3] ^= 1
        let order = try XCTUnwrap(Data(lowerHex: "edd3f55c1a631258d69cf7a2def9de1400000000000000000000000000000010"))
        for bytes in [changed, Data(signature.prefix(32)) + order, Data(signature.dropLast())] {
            XCTAssertFalse(verifyCheckpointSignature(.init(
                checkpoint: fields, signature: Base64URL.encode(bytes), publicKey: signed.publicKey
            )))
        }
        let identity = Data([1]) + Data(repeating: 0, count: 31)
        XCTAssertFalse(verifyCheckpointSignature(.init(
            checkpoint: fields, signature: signed.signature, publicKey: Base64URL.encode(identity)
        )))
        XCTAssertNil(normalizeCheckpointPublicKey(identity.hex))
        XCTAssertNil(normalizeCheckpointPublicKey(Base64URL.encode(identity)))
        XCTAssertEqual(Base64URL.decode("-_8"), Data([251, 255]))
        for text in ["-_8=", "+/8", "a", "AB", "-_9", "AA\n"] { XCTAssertNil(Base64URL.decode(text), text) }
    }

    func testEnrollmentPinAppliesBeforeFirstContactAndToStoredTrust() async throws {
        let f = try AuditFixture()
        let signed = try f.signed(f.genesis)
        let hex = f.key.publicKey.rawRepresentation.hex
        XCTAssertEqual(normalizeCheckpointPublicKey(hex), signed.publicKey)
        XCTAssertEqual(normalizeCheckpointPublicKey(signed.publicKey), signed.publicKey)
        let other = try Curve25519.Signing.PrivateKey(rawRepresentation: Data(repeating: 7, count: 32))
        let alternate = try f.sign(signed.checkpoint, with: other)
        XCTAssertEqual(compareCheckpointHeader(
            stored: nil, incoming: signed, expectedPublicKey: hex, credentialPublicKey: signed.publicKey
        ), .firstContact)
        XCTAssertEqual(compareCheckpointHeader(
            stored: nil, incoming: signed, expectedPublicKey: hex, credentialPublicKey: alternate.publicKey
        ), .alarm(.identityChanged))
        for pin in [other.publicKey.rawRepresentation.hex, hex.uppercased(), String(repeating: "g", count: 64),
                    signed.publicKey + "=", ""] {
            let exchange = WitnessExchange()
            let refused = try await f.evaluate(signed, expected: pin, exchange: exchange)
            XCTAssertEqual(refused.alarm?.code, .identityChanged)
            XCTAssertNil(refused.record)
            let saves = await exchange.saves
            let posts = await exchange.posts
            XCTAssertTrue(saves.isEmpty && posts.isEmpty)
        }
        let exchange = WitnessExchange()
        let first = try await f.evaluate(signed, expected: hex, exchange: exchange)
        XCTAssertEqual(first.outcome, .pinned)
        XCTAssertEqual(first.record?.publicKey, signed.publicKey)
        let posted = await exchange.posts
        XCTAssertEqual(posted.map(\.kind), [.ack])
        XCTAssertNil(first.record?.pendingReports)
        let retained = try await f.evaluate(signed, stored: first.record, expected: signed.publicKey)
        XCTAssertEqual(retained.outcome, .unchanged)
        let tofu = try await f.evaluate(alternate)
        let mismatch = try await f.evaluate(signed, stored: tofu.record, expected: hex)
        XCTAssertEqual(mismatch.alarm?.code, .identityChanged)
        XCTAssertEqual(mismatch.record?.signed, alternate)
        let changedPin = try await f.evaluate(signed, stored: first.record, expected: other.publicKey.rawRepresentation.hex)
        XCTAssertEqual(changedPin.alarm?.code, .identityChanged)
    }

    func testFailedPersistenceStopsTheFirstAcknowledgment() async throws {
        let f = try AuditFixture()
        let transport = WitnessTransport(
            fetchProof: { _, _ in XCTFail("First contact requested a proof"); return .null },
            fetchRestoreCurrent: { XCTFail("First contact requested a restore"); return nil },
            postWitness: { _ in XCTFail("Acknowledged a checkpoint that was never saved") }
        )
        do {
            _ = try await evaluateWitnessCheckpoint(
                connection: "profile", stored: nil, incoming: f.signed(f.genesis), role: "owner",
                transport: transport, persistRecord: { _ in throw DesktopError("Write failed", code: "write-failed") }
            )
            XCTFail("A failed save must stop the refresh")
        } catch let error as DesktopError {
            XCTAssertEqual(error.code, "write-failed")
        }
    }

    func testHeaderRegressionAlarmsKeepLastTrustedCheckpoint() async throws {
        let f = try AuditFixture()
        let rows = try f.append(["chain.resolved", "halt.observed"])
        let seen = try f.signed(rows[1], epoch: 1)
        let first = try await f.evaluate(seen)
        let cases: [(SignedAuditCheckpoint, WitnessAlarmCode)] = [
            (.init(checkpoint: seen.checkpoint, signature: "", publicKey: seen.publicKey), .signatureInvalid),
            (try f.signed(rows[1], epoch: 1, changes: ["instanceId": .string("00000000-0000-4000-8000-000000000002")]), .instanceChanged),
            (try f.signed(rows[1]), .restoreEpochRegressed),
            (try f.signed(rows[0], epoch: 1), .seqRegressed),
            (try f.signed(rows[1], epoch: 1, changes: ["headHash": rows[0]["hash"]]), .headDiverged),
            (try f.signed(rows[1], epoch: 1, changes: ["haltRevision": .number(1)]), .haltChangedWithoutChainEntry),
            (try f.signed(rows[2], epoch: 1, changes: ["haltDigest": rows[0]["hash"]]), .haltReverted),
            (try f.signed(rows[2], epoch: 1, changes: ["haltEpochDigest": rows[0]["hash"]]), .epochReverted)
        ]
        for (candidate, code) in cases {
            let result = try await f.evaluate(candidate, stored: first.record)
            XCTAssertEqual(result.alarm?.code, code)
            XCTAssertEqual(result.record?.signed, seen)
        }
    }

    func testProofSpansPagesAndRefreshesAndRejectsForksAndUnsubstantiatedRevisions() async throws {
        let f = try AuditFixture()
        let rows = try f.append(["halt.engage.applied", "device.enrolled", "device.revoked", "chain.resolved"])
        let first = try await f.evaluate(f.signed(f.genesis))
        let head = try f.signed(rows[4], changes: ["haltRevision": .number(1), "haltEpochRevision": .number(1)])
        let pending = try await f.evaluate(head, stored: first.record, rows: rows, budget: 3)
        XCTAssertEqual(pending.outcome, .pendingProof)
        XCTAssertEqual(pending.record?.signed, first.record?.signed)
        XCTAssertEqual(pending.record?.pendingProofFrom, 4)
        let advanced = try await f.evaluate(head, stored: pending.record, rows: [rows[4]], budget: 1)
        XCTAssertEqual(advanced.outcome, .advanced)
        XCTAssertEqual(advanced.record?.signed, head)
        XCTAssertNil(advanced.record?.pendingProof)
        var forged = rows[1].object
        forged["prevHash"] = f.genesis["detailDigest"]
        forged["hash"] = .string(try computeAuditRowHash(instanceId: f.instance, row: .object(forged)))
        let fork = try await f.evaluate(f.signed(.object(forged)), stored: first.record, rows: [.object(forged)])
        XCTAssertEqual(fork.alarm?.code, .fork)
        XCTAssertEqual(fork.record?.signed, first.record?.signed)
        let noHalt = try f.append(["device.enrolled", "halt.epochs.minted"])
        let missing = try await f.evaluate(
            f.signed(noHalt[2], changes: ["haltRevision": .number(1)]), stored: first.record, rows: noHalt
        )
        XCTAssertEqual(missing.alarm?.code, .haltChangedWithoutChainEntry)
        let missingEpoch = try await f.evaluate(
            f.signed(noHalt[1], changes: ["haltEpochRevision": .number(1)]), stored: first.record, rows: noHalt
        )
        XCTAssertEqual(missingEpoch.alarm?.code, .haltChangedWithoutChainEntry)
        let epoch = try await f.evaluate(
            f.signed(noHalt[2], changes: ["haltEpochRevision": .number(1)]), stored: first.record, rows: noHalt
        )
        XCTAssertEqual(epoch.outcome, .advanced)
    }

    func testRestoreRequiresDeclarationAndAcknowledgmentAndReportsLostHead() async throws {
        let f = try AuditFixture()
        let prior = try f.append(["device.enrolled", "device.revoked"])
        let first = try await f.evaluate(f.signed(prior[2]))
        let restored = try f.append(["restore.declared", "restore.acknowledged"])
        let unacked = f.restore(base: f.genesis, acknowledged: false)
        let declared = try f.signed(restored[1], epoch: 1)
        let prompt = try await f.evaluate(declared, stored: first.record, rows: restored, summary: unacked)
        XCTAssertEqual(prompt.outcome, .restorePrompt)
        XCTAssertEqual(prompt.restorePrompt?.lostRows, 2)
        XCTAssertEqual(prompt.record, first.record)
        let viewer = try await f.evaluate(declared, stored: first.record, rows: restored, summary: unacked, role: "viewer")
        XCTAssertEqual(viewer.alarm?.code, .restoreUnacknowledged)
        XCTAssertNil(viewer.restorePrompt)
        let acked = f.restore(base: f.genesis, acknowledged: true)
        let noAck = try await f.evaluate(declared, stored: first.record, rows: restored, summary: acked)
        XCTAssertEqual(noAck.outcome, .restorePrompt)
        let noDeclaration = try await f.evaluate(f.signed(prior[2], epoch: 1), stored: first.record, rows: prior, summary: acked)
        XCTAssertEqual(noDeclaration.alarm?.code, .restoreUnacknowledged)
        let newHead = try f.signed(restored[2], epoch: 1)
        let chunk = try await f.evaluate(newHead, stored: first.record, rows: restored, summary: acked, budget: 1)
        XCTAssertEqual(chunk.record?.pendingProof?.mode, .restore)
        let exchange = WitnessExchange()
        let accepted = try await f.evaluate(
            newHead, stored: chunk.record, rows: [restored[2]], summary: acked, budget: 1, exchange: exchange
        )
        XCTAssertEqual(accepted.outcome, .restored)
        XCTAssertEqual(accepted.restoreNotice?.lostRows, 2)
        XCTAssertEqual(accepted.record?.restoreNotice, accepted.restoreNotice)
        XCTAssertEqual(accepted.record?.signed, newHead)
        XCTAssertNil(accepted.record?.pendingProofFrom)
        let posts = await exchange.posts
        XCTAssertEqual(posts.map(\.kind), [.lostHead, .ack])
        XCTAssertEqual(posts.first?.seen, first.record?.signed)
        XCTAssertEqual(posts.first?.observed, newHead)
        XCTAssertEqual(posts.last?.seen, newHead)
    }

    func testRestorePrefixAndMovingTailMustReachTheSignedHead() async throws {
        let f = try AuditFixture()
        let rows = try f.append([
            "device.enrolled", "device.revoked", "chain.resolved", "restore.declared", "restore.acknowledged",
            "device.enrolled", "device.revoked", "chain.resolved"
        ])
        let first = try await f.evaluate(f.signed(f.genesis))
        let summary = f.restore(base: rows[3], acknowledged: true)
        let prefix = try await f.evaluate(f.signed(rows[5], epoch: 1), stored: first.record, rows: rows, summary: summary, budget: 2)
        XCTAssertEqual(prefix.record?.pendingProof?.mode, .restorePrefix)
        XCTAssertEqual(prefix.record?.pendingProof?.lastSeq, 3)
        let moved = try f.signed(rows[8], epoch: 1)
        let tail = try await f.evaluate(moved, stored: prefix.record, rows: rows, summary: summary, budget: 2)
        XCTAssertEqual(tail.record?.pendingProof?.mode, .restoreTail)
        XCTAssertEqual(tail.record?.signed, first.record?.signed)
        let wrong = try f.signed(rows[8], epoch: 1, changes: ["headHash": rows[2]["hash"]])
        let fork = try await f.evaluate(wrong, stored: tail.record, rows: rows, summary: summary)
        XCTAssertEqual(fork.alarm?.code, .fork)
        let finished = try await f.evaluate(moved, stored: tail.record, rows: [rows[8]], summary: summary)
        XCTAssertEqual(finished.outcome, .restored)
        XCTAssertEqual(finished.restoreNotice?.lostRows, 0)
        XCTAssertEqual(finished.record?.signed, moved)
    }

    func testAlarmRestorePromptOnlyAfterVerifyingTheDeclarationToTheHead() async throws {
        let f = try AuditFixture()
        let original = try f.append(["device.enrolled", "device.revoked", "chain.resolved"])
        let first = try await f.evaluate(f.signed(original[3], epoch: 1))
        let rows = try f.append(["restore.declared", "halt.epochs.reminted"])
        let current = try f.signed(rows[2], epoch: 1)
        let summary = f.restore(base: f.genesis, acknowledged: false)
        let holds = ["restore-unacknowledged"]
        let start = try await f.evaluate(current, stored: first.record, rows: rows, summary: summary, holds: holds, budget: 1)
        XCTAssertEqual(start.alarm?.code, .seqRegressed)
        XCTAssertEqual(start.record?.pendingProof?.mode, .alarmRestore)
        XCTAssertNil(start.restorePrompt)
        let end = try await f.evaluate(current, stored: start.record, rows: [rows[2]], summary: summary, holds: holds, budget: 1)
        XCTAssertEqual(end.restorePrompt?.observed, current)
        XCTAssertEqual(end.restorePrompt?.lostRows, 3)
        XCTAssertEqual(end.record?.signed, first.record?.signed)
        XCTAssertNil(end.record?.pendingProof)
        let forged = try await f.evaluate(current, stored: start.record, rows: original, summary: summary, holds: holds)
        XCTAssertNil(forged.restorePrompt)
        XCTAssertEqual(forged.alarm?.code, .seqRegressed)
    }

    func testStoreReplaysDurableReportsAndRejectsCorruption() async throws {
        let f = try AuditFixture()
        let parent = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        defer { try? FileManager.default.removeItem(at: parent) }
        let url = parent.appendingPathComponent("witness-v1.json")
        let store = AuditWitnessStore(fileURL: url)
        let empty = await store.load(connection: "profile")
        XCTAssertEqual(empty, .ok(nil))
        let incoming = try f.signed(f.genesis)
        let offline = WitnessExchange(offline: true)
        let initial = try await f.evaluate(incoming, exchange: offline, store: store)
        let queued = try XCTUnwrap(initial.record?.pendingReports?.first)
        let peer = try await f.evaluate(incoming, store: store, connection: "other")
        let reopened = AuditWitnessStore(fileURL: url)
        let loaded = await reopened.load(connection: "profile")
        XCTAssertEqual(loaded, .ok(initial.record))
        guard case .ok(let stored) = loaded else { return XCTFail("Missing witness") }
        let online = WitnessExchange()
        let result = try await f.evaluate(incoming, stored: stored, exchange: online, store: reopened)
        XCTAssertEqual(result.outcome, .unchanged)
        let posts = await online.posts
        XCTAssertEqual(posts, [queued])
        XCTAssertNil(result.record?.pendingReports)
        let saved = await store.load(connection: "profile")
        let other = await store.load(connection: "other")
        XCTAssertEqual(saved, .ok(result.record))
        XCTAssertEqual(other, .ok(peer.record))
        let files = FileManager.default
        let attributes = try files.attributesOfItem(atPath: url.path)
        let directory = try files.attributesOfItem(atPath: parent.path)
        XCTAssertEqual((attributes[.posixPermissions] as? NSNumber)?.intValue, 0o600)
        XCTAssertEqual((directory[.posixPermissions] as? NSNumber)?.intValue, 0o700)
        XCTAssertEqual(try files.contentsOfDirectory(atPath: parent.path), ["witness-v1.json"])
        let record = try XCTUnwrap(result.record)
        let corrupt = Data("{".utf8)
        try corrupt.write(to: url)
        guard case .unreadable = await store.load(connection: "profile") else { return XCTFail("Corruption must fail closed") }
        do {
            try await store.save(record)
            XCTFail("A save replaced the corrupt archive")
        } catch {
            XCTAssertEqual(try Data(contentsOf: url), corrupt)
        }
    }
}

private struct WitnessSimulation {
    var seed: UInt64

    mutating func next() -> UInt64 {
        seed = seed &* 6364136223846793005 &+ 1442695040888963407
        return seed >> 32
    }

    enum Violation: Hashable { case trustedHead, pendingDelivery }

    func violations(
        _ saved: WitnessRecord, head: JSON, pending: [WitnessRequest]
    ) -> Set<Violation> {
        var failures = Set<Violation>()
        let checkpoint = saved.signed.checkpoint
        if checkpoint["seq"] != head["seq"] || checkpoint["headHash"] != head["hash"] {
            failures.insert(.trustedHead)
        }
        if (saved.pendingReports ?? []) != pending { failures.insert(.pendingDelivery) }
        return failures
    }
}

extension AuditWitnessTests {
    func testSeededWitnessRestartsAcrossProofAndReportFailures() async throws {
        let f = try AuditFixture()
        var simulation = WitnessSimulation(seed: 741)
        print("Witness restart seed \(simulation.seed)")
        let parent = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        defer { try? FileManager.default.removeItem(at: parent) }
        let url = parent.appendingPathComponent("witness-v1.json")
        let rows = try f.append(Array(repeating: "device.enrolled", count: 40))
        var trusted = 0
        var verified = 0
        var pending: [WitnessRequest] = []
        var caught = Set<WitnessSimulation.Violation>()
        for step in 0..<24 {
            let store = AuditWitnessStore(fileURL: url)
            guard case .ok(let stored) = await store.load(connection: "profile") else { return XCTFail("Cannot reload witness") }
            let offline = step == 0 || simulation.next() % 2 == 0
            let target = min(40, step * 2)
            let budget = 1 + Int(simulation.next() % 5)
            let regression = step > 0 && trusted > 0 && simulation.next() % 4 == 0
            let incoming = try f.signed(rows[regression ? trusted - 1 : target])
            let exchange = WitnessExchange(offline: offline)
            _ = try await f.evaluate(
                incoming, stored: stored, rows: rows, budget: budget, exchange: exchange, store: store
            )
            var expectedKind: WitnessRequest.Kind?
            if regression {
                expectedKind = .regression
            } else if step == 0 || target > trusted {
                verified = min(target, verified + budget)
                if verified == target {
                    trusted = target
                    expectedKind = .ack
                    pending.removeAll { $0.kind == .ack }
                }
            }
            let posts = await exchange.posts
            if let expectedKind {
                let added = try XCTUnwrap(posts.last)
                XCTAssertEqual(added.kind, expectedKind)
                if expectedKind == .ack { XCTAssertEqual(added.seen, incoming) }
                else { XCTAssertEqual(added.observed, incoming) }
                pending.append(added)
                pending = Array(pending.suffix(16))
            }
            XCTAssertEqual(posts, pending, "Step \(step)")
            if !offline { pending = [] }
            guard case .ok(let loaded) = await AuditWitnessStore(fileURL: url).load(connection: "profile")
            else { return XCTFail("Unreadable witness at step \(step)") }
            let saved = try XCTUnwrap(loaded)
            let head = rows[trusted]
            XCTAssertTrue(simulation.violations(saved, head: head, pending: pending).isEmpty, "Step \(step)")
            var mutation = saved
            mutation.signed = try f.signed(rows[trusted == 0 ? 1 : 0])
            caught.formUnion(simulation.violations(mutation, head: head, pending: pending))
            if !pending.isEmpty {
                mutation = saved
                mutation.pendingReports = nil
                caught.formUnion(simulation.violations(mutation, head: head, pending: pending))
            }
        }
        XCTAssertEqual(caught, [.trustedHead, .pendingDelivery])
    }
}
