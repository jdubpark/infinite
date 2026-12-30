import Foundation
import CryptoKit
import Security

public struct EnrollmentQRPayload: Equatable, Sendable {
    public let version: Int
    public let authorizerEphemeralPub: String
    public let sessionSecret: String
    public let url: String
    public let machineID: String
    public let relayed: Bool
}

public struct EnrollmentDerivedKeys: Equatable, Sendable {
    public let enrollShared: Data
    public let sasInput: Data
    public let sasCode: String
    public let enrollPairKey: Data
}

public enum EnrollmentQR {
    public static let maxLength = 2048

    public static func parse(_ uri: String) throws -> EnrollmentQRPayload {
        guard uri.count <= maxLength,
              uri.utf8.allSatisfy({ $0 >= 32 && $0 <= 126 }),
              uri.hasPrefix("infinitepair://"),
              !uri.contains("#") else {
            throw DesktopError("Invalid pairing QR code.", code: "invalid-qr")
        }
        let body = uri.dropFirst("infinitepair://".count)
        guard let qIndex = body.firstIndex(of: "?") else {
            throw DesktopError("Pairing QR code is missing parameters.", code: "invalid-qr")
        }
        let pub = String(body[..<qIndex])
        guard Ed25519KeyValidation.isNonZeroLowerHex32(pub) else {
            throw DesktopError("Invalid pairing QR code public key.", code: "invalid-qr")
        }
        let query = String(body[body.index(after: qIndex)...])
        guard !query.isEmpty else {
            throw DesktopError("Pairing QR code is missing parameters.", code: "invalid-qr")
        }
        let tracked: Set<String> = ["secret", "url", "machine", "v", "relayed"]
        var params: [String: String] = [:]
        for pair in query.split(separator: "&", omittingEmptySubsequences: false) {
            guard !pair.isEmpty, let eq = pair.firstIndex(of: "="), eq > pair.startIndex else {
                throw DesktopError("Invalid pairing QR query parameter.", code: "invalid-qr")
            }
            let key = String(pair[..<eq])
            let value = String(pair[pair.index(after: eq)...])
            if tracked.contains(key) {
                guard params[key] == nil else {
                    throw DesktopError("Duplicate pairing QR parameter.", code: "invalid-qr")
                }
                params[key] = value
            }
        }
        guard let versionRaw = params["v"] else {
            throw DesktopError("Pairing QR code is missing version.", code: "invalid-qr")
        }
        guard versionRaw == "1" else {
            throw DesktopError("This pairing QR code requires a newer version of Infinite.", code: "unsupported-version")
        }
        guard let secret = params["secret"], Ed25519KeyValidation.isNonZeroLowerHex32(secret) else {
            throw DesktopError("Invalid pairing QR secret.", code: "invalid-qr")
        }
        guard let rawURL = params["url"], let decodedURL = rawURL.removingPercentEncoding else {
            throw DesktopError("Invalid pairing QR URL.", code: "invalid-qr")
        }
        let origin = try validateBareOrigin(decodedURL)
        guard let machine = params["machine"], Ed25519KeyValidation.isLowerUUID(machine) else {
            throw DesktopError("Invalid pairing QR machine identifier.", code: "invalid-qr")
        }
        let relayedRaw = params["relayed"]
        if let relayedRaw, relayedRaw != "0" && relayedRaw != "1" {
            throw DesktopError("Invalid pairing QR relayed flag.", code: "invalid-qr")
        }
        return EnrollmentQRPayload(
            version: 1,
            authorizerEphemeralPub: pub,
            sessionSecret: secret,
            url: origin,
            machineID: machine,
            relayed: relayedRaw == "1"
        )
    }

    private static func validateBareOrigin(_ raw: String) throws -> String {
        guard let comps = URLComponents(string: raw),
              let scheme = comps.scheme,
              let host = comps.host,
              comps.user == nil,
              comps.password == nil,
              comps.query == nil,
              comps.fragment == nil,
              comps.path.isEmpty || comps.path == "/" else {
            throw DesktopError("Pairing QR URL must be a bare origin.", code: "invalid-qr")
        }
        let local = scheme == "http" && (host == "127.0.0.1" || host == "localhost")
        guard scheme == "https" || local else {
            throw DesktopError("Pairing QR URL requires HTTPS.", code: "invalid-qr")
        }
        if let port = comps.port {
            return "\(scheme)://\(host):\(port)"
        }
        return "\(scheme)://\(host)"
    }
}

public enum EnrollmentCrypto {
    public static func deriveSessionID(sessionSecret: String) throws -> String {
        guard Ed25519KeyValidation.isNonZeroLowerHex32(sessionSecret),
              let secretData = Data(lowerHex: sessionSecret) else {
            throw DesktopError("Invalid enrollment session secret.")
        }
        let key = HKDF<SHA256>.deriveKey(
            inputKeyMaterial: SymmetricKey(data: secretData),
            salt: Data(),
            info: Data("infinite-enroll-session-id-v1".utf8),
            outputByteCount: 32
        )
        return key.withUnsafeBytes { Data($0) }.hex
    }

    public static func deriveKeys(
        sessionSecret: String,
        ownEphemeralPrivateKey: Data,
        peerEphemeralPublicKey: String
    ) throws -> EnrollmentDerivedKeys {
        guard Ed25519KeyValidation.isNonZeroLowerHex32(sessionSecret),
              let secretData = Data(lowerHex: sessionSecret),
              ownEphemeralPrivateKey.count == 32,
              Ed25519KeyValidation.isNonZeroLowerHex32(peerEphemeralPublicKey),
              let peerPubData = Data(lowerHex: peerEphemeralPublicKey) else {
            throw DesktopError("Invalid enrollment key agreement inputs.")
        }
        let ownPriv = try Curve25519.KeyAgreement.PrivateKey(rawRepresentation: ownEphemeralPrivateKey)
        let peerPub = try Curve25519.KeyAgreement.PublicKey(rawRepresentation: peerPubData)
        let shared = try ownPriv.sharedSecretFromKeyAgreement(with: peerPub)
        let sharedBytes = shared.withUnsafeBytes { Data($0) }
        guard !sharedBytes.allSatisfy({ $0 == 0 }) else {
            throw DesktopError("Low-order X25519 key rejected.")
        }
        let sasKey = HKDF<SHA256>.deriveKey(
            inputKeyMaterial: SymmetricKey(data: sharedBytes),
            salt: secretData,
            info: Data("infinite-enroll-sas-v1".utf8),
            outputByteCount: 32
        )
        let sasInput = sasKey.withUnsafeBytes { Data($0) }
        let sasValue = (UInt32(sasInput[0]) << 24) | (UInt32(sasInput[1]) << 16) | (UInt32(sasInput[2]) << 8) | UInt32(sasInput[3])
        let sasCode = String(format: "%06u", sasValue % 1_000_000)
        let pairKey = HKDF<SHA256>.deriveKey(
            inputKeyMaterial: SymmetricKey(data: sharedBytes),
            salt: secretData,
            info: Data("infinite-enroll-aead-v1".utf8),
            outputByteCount: 32
        )
        let enrollPairKey = pairKey.withUnsafeBytes { Data($0) }
        return EnrollmentDerivedKeys(
            enrollShared: sharedBytes,
            sasInput: sasInput,
            sasCode: sasCode,
            enrollPairKey: enrollPairKey
        )
    }

    public static func computeTranscriptHash(
        sessionID: String,
        authorizerEphemeralPub: String,
        targetEphemeralPub: String,
        devicePublicKey: String,
        sasInput: Data,
        sessionSecret: String
    ) throws -> String {
        guard let sessionIDBytes = Data(lowerHex: sessionID), sessionIDBytes.count == 32,
              let authPubBytes = Data(lowerHex: authorizerEphemeralPub), authPubBytes.count == 32,
              let targetPubBytes = Data(lowerHex: targetEphemeralPub), targetPubBytes.count == 32,
              let devPubBytes = Data(lowerHex: devicePublicKey), devPubBytes.count == 32,
              sasInput.count == 32,
              Ed25519KeyValidation.isNonZeroLowerHex32(sessionSecret),
              let secretBytes = Data(lowerHex: sessionSecret) else {
            throw DesktopError("Invalid enrollment transcript inputs.")
        }
        var transcript = Data(capacity: 160)
        transcript.append(sessionIDBytes)
        transcript.append(authPubBytes)
        transcript.append(targetPubBytes)
        transcript.append(devPubBytes)
        transcript.append(sasInput)
        let derived = HKDF<SHA256>.deriveKey(
            inputKeyMaterial: SymmetricKey(data: transcript),
            salt: secretBytes,
            info: Data("infinite-enroll-transcript-v1".utf8),
            outputByteCount: 32
        )
        return derived.withUnsafeBytes { Data($0) }.hex
    }

    public static func signDeviceProof(
        devicePrivateKeySeed: String,
        sessionID: String,
        authorizerEphemeralPub: String,
        targetEphemeralPub: String,
        devicePublicKey: String
    ) throws -> String {
        guard let seed = Data(lowerHex: devicePrivateKeySeed), seed.count == 32 else {
            throw DesktopError("Invalid device private key.")
        }
        let priv = try Curve25519.Signing.PrivateKey(rawRepresentation: seed)
        let msg = Data("[\"infinite-enroll-proof-v1\",\"\(sessionID)\",\"\(authorizerEphemeralPub)\",\"\(targetEphemeralPub)\",\"\(devicePublicKey)\"]".utf8)
        return try priv.signature(for: msg).hex
    }

    public static func verifyDeviceProof(
        devicePublicKey: String,
        sessionID: String,
        authorizerEphemeralPub: String,
        targetEphemeralPub: String,
        deviceProofSig: String
    ) -> Bool {
        let msg = Data("[\"infinite-enroll-proof-v1\",\"\(sessionID)\",\"\(authorizerEphemeralPub)\",\"\(targetEphemeralPub)\",\"\(devicePublicKey)\"]".utf8)
        return Ed25519KeyValidation.verifySignature(deviceProofSig, message: msg, publicKeyHex: devicePublicKey)
    }

    public static func signTargetCommit(
        devicePrivateKeySeed: String,
        ticketID: String,
        machineID: String,
        hostPublicKey: String,
        deviceID: String,
        role: String,
        transcriptHash: String
    ) throws -> String {
        guard let seed = Data(lowerHex: devicePrivateKeySeed), seed.count == 32 else {
            throw DesktopError("Invalid device private key.")
        }
        let priv = try Curve25519.Signing.PrivateKey(rawRepresentation: seed)
        let msg = Data("[\"infinite-enroll-commit-v1\",\"\(ticketID)\",\"\(machineID)\",\"\(hostPublicKey)\",\"\(deviceID)\",\"\(role)\",\"\(transcriptHash)\"]".utf8)
        return try priv.signature(for: msg).hex
    }

    public static func verifyTargetCommit(
        devicePublicKey: String,
        ticketID: String,
        machineID: String,
        hostPublicKey: String,
        deviceID: String,
        role: String,
        transcriptHash: String,
        targetCommitSig: String
    ) -> Bool {
        let msg = Data("[\"infinite-enroll-commit-v1\",\"\(ticketID)\",\"\(machineID)\",\"\(hostPublicKey)\",\"\(deviceID)\",\"\(role)\",\"\(transcriptHash)\"]".utf8)
        return Ed25519KeyValidation.verifySignature(targetCommitSig, message: msg, publicKeyHex: devicePublicKey)
    }

    public static func verifyHostGrant(
        hostPublicKey: String,
        ticketID: String,
        deviceID: String,
        machineID: String,
        checkpointPublicKey: String?,
        role: String,
        label: String,
        sessionID: String,
        authorizerEphemeralPub: String,
        expiresAt: String,
        hostGrantSig: String
    ) throws -> Bool {
        let payload = try JSON.array([
            .string("infinite-enroll-grant-v1"),
            .string(ticketID),
            .string(deviceID),
            .string(machineID),
            .string(hostPublicKey),
            checkpointPublicKey.map(JSON.string) ?? .null,
            .string(role),
            .string(label),
            .string(sessionID),
            .string(authorizerEphemeralPub),
            .string(expiresAt),
        ]).data()
        return Ed25519KeyValidation.verifySignature(hostGrantSig, message: payload, publicKeyHex: hostPublicKey)
    }

    public static func sealFrame(
        enrollPairKey: Data,
        sessionID: String,
        senderPub: String,
        recipientPub: String,
        payload: JSON,
        msgID: String? = nil,
        nonceHex: String? = nil
    ) throws -> JSON {
        guard enrollPairKey.count == 32 else { throw DesktopError("Invalid enrollment AEAD key.") }
        let id = try msgID ?? randomLowerHex(byteCount: 32)
        let ivHex = try nonceHex ?? randomLowerHex(byteCount: 12)
        guard let ivData = Data(lowerHex: ivHex), ivData.count == 12 else {
            throw DesktopError("Invalid enrollment nonce.")
        }
        let aad = Data("[\"infinite-enroll-aead-v1\",\"\(sessionID)\",\"\(id)\",\"\(senderPub)\",\"\(recipientPub)\"]".utf8)
        let plaintext = try payload.data()
        let box = try AES.GCM.seal(plaintext, using: SymmetricKey(data: enrollPairKey), nonce: try AES.GCM.Nonce(data: ivData), authenticating: aad)
        return .object([
            "type": .string("enroll-send"),
            "version": .number(1),
            "sessionId": .string(sessionID),
            "msgId": .string(id),
            "senderPub": .string(senderPub),
            "recipientPub": .string(recipientPub),
            "nonce": .string(ivHex),
            "ciphertext": .string((box.ciphertext + box.tag).hex),
        ])
    }

    public static func openFrame(enrollPairKey: Data, frame: JSON) throws -> JSON {
        let sessionID = frame["sessionId"].string
        let msgID = frame["msgId"].string
        let senderPub = frame["senderPub"].string
        let recipientPub = frame["recipientPub"].string
        let nonceHex = frame["nonce"].string
        let ciphertextHex = frame["ciphertext"].string
        guard enrollPairKey.count == 32,
              frame.object.count == 8,
              frame["type"].string == "enroll-send",
              frame["version"].number == 1,
              Ed25519KeyValidation.isLowerHex(sessionID, byteCount: 32),
              Ed25519KeyValidation.isLowerHex(msgID, byteCount: 32),
              Ed25519KeyValidation.isNonZeroLowerHex32(senderPub),
              Ed25519KeyValidation.isNonZeroLowerHex32(recipientPub),
              let ivData = Data(lowerHex: nonceHex), ivData.count == 12,
              let bytes = Data(lowerHex: ciphertextHex), bytes.count >= 16 else {
            throw DesktopError("Invalid enrollment frame.", code: "integrity-failed")
        }
        let aad = Data("[\"infinite-enroll-aead-v1\",\"\(sessionID)\",\"\(msgID)\",\"\(senderPub)\",\"\(recipientPub)\"]".utf8)
        let box = try AES.GCM.SealedBox(nonce: try AES.GCM.Nonce(data: ivData), ciphertext: bytes.dropLast(16), tag: bytes.suffix(16))
        let clear = try AES.GCM.open(box, using: SymmetricKey(data: enrollPairKey), authenticating: aad)
        return try JSON.parse(clear)
    }

    private static func randomLowerHex(byteCount: Int) throws -> String {
        var bytes = Data(count: byteCount)
        let status = bytes.withUnsafeMutableBytes { SecRandomCopyBytes(kSecRandomDefault, byteCount, $0.baseAddress!) }
        guard status == errSecSuccess else { throw DesktopError("Secure randomness is unavailable.") }
        return bytes.hex
    }
}

public struct EnrollmentGrant: Equatable, Sendable {
    public let ticketID: String
    public let deviceID: String
    public let machineID: String
    public let machineLabel: String
    public let hostPublicKey: String
    public let checkpointPublicKey: String?
    public let role: String
    public let label: String
    public let expiresAt: String
    public let hostGrantSig: String
}

public enum EnrollmentVerificationResult: Equatable, Sendable {
    case active(HostProfile)
    case refused(String)
    case offline(String)
}

public actor EnrollmentCeremonySession {
    public static let sessionTimeoutNanoseconds: UInt64 = 120_000_000_000
    public static let stepTimeoutNanoseconds: UInt64 = 30_000_000_000

    public nonisolated let qr: EnrollmentQRPayload
    public nonisolated let sasCode: String
    public nonisolated let access: RemoteAccessCredentials?
    private let labelOverride: String?
    private let devicePrivateKeySeed: String
    private let devicePublicKey: String
    private let targetEphemeralPub: String
    private let sessionID: String
    private var enrollPairKey: Data
    private let expectedTranscriptHash: String
    private let deviceProofSig: String
    private let deadline: Date
    private var urlSession: URLSession?
    private var socket: URLSessionWebSocketTask?
    private var grant: EnrollmentGrant?
    private var closed = false

    public init(
        qrURI: String,
        label: String? = nil,
        accessClientID: String? = nil,
        accessClientSecret: String? = nil
    ) throws {
        let parsed = try EnrollmentQR.parse(qrURI.trimmingCharacters(in: .whitespacesAndNewlines))
        let deviceKeys = try RemoteHandshakeV2.generateDeviceKeyPair()
        let eph = Curve25519.KeyAgreement.PrivateKey()
        let ephPubHex = eph.publicKey.rawRepresentation.hex
        let derivedSessionID = try EnrollmentCrypto.deriveSessionID(sessionSecret: parsed.sessionSecret)
        let derived = try EnrollmentCrypto.deriveKeys(
            sessionSecret: parsed.sessionSecret,
            ownEphemeralPrivateKey: eph.rawRepresentation,
            peerEphemeralPublicKey: parsed.authorizerEphemeralPub
        )
        let transcriptHash = try EnrollmentCrypto.computeTranscriptHash(
            sessionID: derivedSessionID,
            authorizerEphemeralPub: parsed.authorizerEphemeralPub,
            targetEphemeralPub: ephPubHex,
            devicePublicKey: deviceKeys.publicKey,
            sasInput: derived.sasInput,
            sessionSecret: parsed.sessionSecret
        )
        let proofSig = try EnrollmentCrypto.signDeviceProof(
            devicePrivateKeySeed: deviceKeys.privateKeySeed,
            sessionID: derivedSessionID,
            authorizerEphemeralPub: parsed.authorizerEphemeralPub,
            targetEphemeralPub: ephPubHex,
            devicePublicKey: deviceKeys.publicKey
        )
        let trimmedAccessID = accessClientID?.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty
        let trimmedAccessSecret = accessClientSecret?.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty
        let resolvedAccess: RemoteAccessCredentials?
        if let trimmedAccessID, let trimmedAccessSecret {
            resolvedAccess = RemoteAccessCredentials(clientID: trimmedAccessID, clientSecret: trimmedAccessSecret)
        } else {
            resolvedAccess = nil
        }
        self.qr = parsed
        self.sasCode = derived.sasCode
        self.access = resolvedAccess
        self.labelOverride = label?.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty
        self.devicePrivateKeySeed = deviceKeys.privateKeySeed
        self.devicePublicKey = deviceKeys.publicKey
        self.targetEphemeralPub = ephPubHex
        self.sessionID = derivedSessionID
        self.enrollPairKey = derived.enrollPairKey
        self.expectedTranscriptHash = transcriptHash
        self.deviceProofSig = proofSig
        self.deadline = Date().addingTimeInterval(120)
    }

    public func awaitAuthorizerGrant() async throws -> EnrollmentGrant {
        guard !closed else { throw DesktopError("Enrollment session is closed.") }
        let request = try HostProfile(
            label: labelOverride ?? "Server",
            origin: qr.url,
            relayMachineID: qr.relayed ? qr.machineID : nil
        ).webSocketRequest(access: access)
        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForRequest = 30
        let session = URLSession(configuration: config)
        let task = session.webSocketTask(with: request)
        task.maximumMessageSize = 16 * 1024 + 1024
        self.urlSession = session
        self.socket = task
        task.resume()
        let subscribe: JSON = .object([
            "type": .string("enroll-subscribe"),
            "version": .number(1),
            "sessionId": .string(sessionID),
            "subscriberPub": .string(targetEphemeralPub),
        ])
        try await task.send(.string(String(decoding: subscribe.data(), as: UTF8.self)))
        try await sendEncrypted(.object([
            "type": .string("offer"),
            "version": .number(1),
            "sessionId": .string(sessionID),
            "devicePublicKey": .string(devicePublicKey),
            "deviceProofSig": .string(deviceProofSig),
        ]))
        while !closed {
            let msg = try await receiveEncrypted(stepTimeout: Self.stepTimeoutNanoseconds)
            let kind = msg["type"].string
            if kind == "abort" {
                wipeAndClose()
                throw DesktopError("Enrollment was declined on the authorizing device.", code: "enrollment-aborted")
            }
            if kind != "sas-confirm" { continue }
            let receivedHash = msg["transcriptHash"].string
            let g = msg["grant"]
            let checkpoint = g["checkpointPublicKey"].string.nilIfEmpty
            let candidate = EnrollmentGrant(
                ticketID: g["ticketId"].string,
                deviceID: g["deviceId"].string,
                machineID: g["machineId"].string,
                machineLabel: g["machineLabel"].string,
                hostPublicKey: g["hostPublicKey"].string,
                checkpointPublicKey: checkpoint,
                role: g["role"].string,
                label: g["label"].string,
                expiresAt: g["expiresAt"].string,
                hostGrantSig: g["hostGrantSig"].string
            )
            let hashMatch = Self.constantTimeEqualHex(receivedHash, expectedTranscriptHash)
            let validGrant = candidate.machineID == qr.machineID && ((try? EnrollmentCrypto.verifyHostGrant(
                hostPublicKey: candidate.hostPublicKey,
                ticketID: candidate.ticketID,
                deviceID: candidate.deviceID,
                machineID: candidate.machineID,
                checkpointPublicKey: candidate.checkpointPublicKey,
                role: candidate.role,
                label: candidate.label,
                sessionID: sessionID,
                authorizerEphemeralPub: qr.authorizerEphemeralPub,
                expiresAt: candidate.expiresAt,
                hostGrantSig: candidate.hostGrantSig
            )) ?? false)
            guard hashMatch && validGrant else {
                try? await sendEncrypted(.object(["type": .string("abort"), "reason": .string("sas_mismatch")]))
                wipeAndClose()
                throw DesktopError("Security code verification failed. Scan a new QR code.", code: "sas-mismatch")
            }
            self.grant = candidate
            return candidate
        }
        throw DesktopError("Enrollment canceled.")
    }

    public func approveAndCommit(
        savePending: @Sendable (PendingEnrollmentRecord, RemoteAuthV2, RemoteAccessCredentials?) async throws -> Void
    ) async throws -> (record: PendingEnrollmentRecord, auth: RemoteAuthV2, access: RemoteAccessCredentials?, result: EnrollmentVerificationResult) {
        guard !closed, let grant else { throw DesktopError("No enrollment grant awaiting approval.") }
        let auth = RemoteAuthV2(
            deviceID: grant.deviceID,
            privateKeySeed: devicePrivateKeySeed,
            publicKey: devicePublicKey,
            hostPublicKey: grant.hostPublicKey,
            checkpointPublicKey: grant.checkpointPublicKey
        )
        let profile = HostProfile(
            id: grant.machineID,
            label: labelOverride ?? (grant.machineLabel.isEmpty ? "Server" : grant.machineLabel),
            origin: qr.url,
            relayMachineID: qr.relayed ? grant.machineID : nil,
            pinnedMachineID: grant.machineID,
            protocolVersion: 2,
            deviceID: grant.deviceID,
            hostPublicKey: grant.hostPublicKey,
            checkpointPublicKey: grant.checkpointPublicKey,
            enrollmentState: "pending-verify"
        )
        let record = PendingEnrollmentRecord(
            id: grant.ticketID,
            profile: profile,
            expectedMachineID: grant.machineID,
            expectedDeviceID: grant.deviceID,
            expectedRole: grant.role,
            expectedMachineLabel: grant.machineLabel,
            createdAt: ISO8601DateFormatter().string(from: Date())
        )
        try await savePending(record, auth, access)
        let commitSig = try EnrollmentCrypto.signTargetCommit(
            devicePrivateKeySeed: devicePrivateKeySeed,
            ticketID: grant.ticketID,
            machineID: grant.machineID,
            hostPublicKey: grant.hostPublicKey,
            deviceID: grant.deviceID,
            role: grant.role,
            transcriptHash: expectedTranscriptHash
        )
        try await sendEncrypted(.object([
            "type": .string("target-confirm"),
            "transcriptHash": .string(expectedTranscriptHash),
            "targetCommitSig": .string(commitSig),
        ]))
        var refusedByComplete = false
        do {
            while !closed {
                let msg = try await receiveEncrypted(stepTimeout: Self.stepTimeoutNanoseconds)
                if msg["type"].string == "complete" {
                    refusedByComplete = !msg["success"].bool
                    break
                }
                if msg["type"].string == "abort" { break }
            }
        } catch {}
        wipeAndClose()
        if refusedByComplete {
            return (record, auth, access, .refused("Host refused enrollment commit. Scan a new QR code."))
        }
        let verification = await Self.verifyPending(record: record, auth: auth, access: access)
        return (record, auth, access, verification)
    }

    public func deny() async {
        guard !closed else { return }
        try? await sendEncrypted(.object(["type": .string("abort"), "reason": .string("user_denied")]))
        wipeAndClose()
    }

    public func cancel() {
        wipeAndClose()
    }

    public static func verifyPending(
        record: PendingEnrollmentRecord,
        auth: RemoteAuthV2,
        access: RemoteAccessCredentials? = nil
    ) async -> EnrollmentVerificationResult {
        let probe = RemoteClient(profile: record.profile, auth: auth, access: access)
        defer { Task { await probe.close() } }
        do {
            let identity = try await probe.request("/me")
            let machineID = identity["machine"]["id"].string.lowercased()
            let role = identity["role"].string
            let deviceID = identity["deviceId"].string.lowercased()
            guard machineID == record.expectedMachineID.lowercased(),
                  role == record.expectedRole,
                  deviceID.isEmpty || deviceID == record.expectedDeviceID.lowercased() else {
                return .refused("Host identity or role did not match the approved enrollment. Scan a new QR code.")
            }
            var active = record.profile
            active.pinnedMachineID = record.expectedMachineID
            active.protocolVersion = 2
            active.deviceID = record.expectedDeviceID
            active.hostPublicKey = auth.hostPublicKey
            active.checkpointPublicKey = auth.checkpointPublicKey
            active.enrollmentState = "active"
            if active.label.isEmpty {
                let serverLabel = identity["machine"]["label"].string
                active.label = serverLabel.isEmpty ? (record.expectedMachineLabel.isEmpty ? "Server" : record.expectedMachineLabel) : serverLabel
            }
            return .active(active)
        } catch let error as DesktopError {
            if error.code == "device-refused" || error.code == "downgrade-refused" || error.status == 401 {
                return .refused("Enrollment did not complete. Scan a new QR code.")
            }
            return .offline("Host could not be reached. Verify connection once online, or discard this pending pairing.")
        } catch {
            return .offline("Host could not be reached. Verify connection once online, or discard this pending pairing.")
        }
    }

    private func sendEncrypted(_ payload: JSON) async throws {
        guard let socket else { throw DesktopError("Enrollment socket is not connected.") }
        let frame = try EnrollmentCrypto.sealFrame(
            enrollPairKey: enrollPairKey,
            sessionID: sessionID,
            senderPub: targetEphemeralPub,
            recipientPub: qr.authorizerEphemeralPub,
            payload: payload
        )
        try await socket.send(.string(String(decoding: frame.data(), as: UTF8.self)))
    }

    private func receiveEncrypted(stepTimeout: UInt64) async throws -> JSON {
        guard let socket else { throw DesktopError("Enrollment socket is not connected.") }
        let remaining = deadline.timeIntervalSinceNow
        guard remaining > 0 else {
            wipeAndClose()
            throw DesktopError("Enrollment expired before completion. Scan a new QR code.", code: "enrollment-expired")
        }
        let waitNs = min(stepTimeout, UInt64(max(0, remaining) * 1_000_000_000))
        let pairKey = enrollPairKey
        let expectedSender = qr.authorizerEphemeralPub
        return try await withThrowingTaskGroup(of: JSON.self) { group in
            group.addTask {
                while true {
                    switch try await socket.receive() {
                    case .string(let text):
                        guard text.utf8.count <= 16_384,
                              let parsed = try? JSON.parse(Data(text.utf8)),
                              parsed["senderPub"].string == expectedSender,
                              let opened = try? EnrollmentCrypto.openFrame(enrollPairKey: pairKey, frame: parsed) else {
                            continue
                        }
                        return opened
                    default:
                        continue
                    }
                }
            }
            group.addTask {
                try await Task.sleep(nanoseconds: waitNs)
                socket.cancel(with: .goingAway, reason: nil)
                throw DesktopError("Timed out waiting for enrollment response.", code: "enrollment-timeout")
            }
            defer { group.cancelAll() }
            return try await group.next()!
        }
    }

    private func wipeAndClose() {
        closed = true
        enrollPairKey.resetBytes(in: 0..<enrollPairKey.count)
        socket?.cancel(with: .normalClosure, reason: nil)
        urlSession?.invalidateAndCancel()
        socket = nil
        urlSession = nil
    }

    private static func constantTimeEqualHex(_ lhs: String, _ rhs: String) -> Bool {
        guard let a = Data(lowerHex: lhs), let b = Data(lowerHex: rhs), a.count == b.count else { return false }
        var diff: UInt8 = 0
        for (x, y) in zip(a, b) { diff |= x ^ y }
        return diff == 0
    }
}

private extension String {
    var nilIfEmpty: String? { isEmpty ? nil : self }
}
