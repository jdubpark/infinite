import Foundation
import CryptoKit
import Security

extension Data {
    public init?(lowerHex: String) {
        guard lowerHex.count % 2 == 0, lowerHex.utf8.allSatisfy({ ($0 >= 48 && $0 <= 57) || ($0 >= 97 && $0 <= 102) }) else {
            return nil
        }
        self.init(capacity: lowerHex.count / 2)
        var index = lowerHex.startIndex
        while index < lowerHex.endIndex {
            let end = lowerHex.index(index, offsetBy: 2)
            guard let byte = UInt8(lowerHex[index..<end], radix: 16) else { return nil }
            append(byte)
            index = end
        }
    }
}

public enum Ed25519KeyValidation {
    private static let zeroHex32 = String(repeating: "0", count: 64)
    private static let smallOrderHex: Set<String> = [
        "0100000000000000000000000000000000000000000000000000000000000000",
        "0100000000000000000000000000000000000000000000000000000000000080",
        "ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
        "ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff",
        "0000000000000000000000000000000000000000000000000000000000000000",
        "0000000000000000000000000000000000000000000000000000000000000080",
        "c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a",
        "c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac03fa",
        "26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05",
        "26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc85",
    ]
    private static let ed25519OrderLE: [UInt8] = [
        0xed, 0xd3, 0xf5, 0x5c, 0x1a, 0x63, 0x12, 0x58,
        0xd6, 0x9c, 0xf7, 0xa2, 0xde, 0xf9, 0xde, 0x14,
        0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
        0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x10,
    ]

    public static func isLowerUUID(_ value: String) -> Bool {
        guard value.count == 36 else { return false }
        let bytes = Array(value.utf8)
        for index in 0..<36 {
            if index == 8 || index == 13 || index == 18 || index == 23 {
                if bytes[index] != 45 { return false }
            } else {
                let c = bytes[index]
                if !((c >= 48 && c <= 57) || (c >= 97 && c <= 102)) { return false }
            }
        }
        return true
    }

    public static func isLowerHex(_ value: String, byteCount: Int) -> Bool {
        value.count == byteCount * 2 && Data(lowerHex: value) != nil
    }

    public static func isNonZeroLowerHex32(_ value: String) -> Bool {
        isLowerHex(value, byteCount: 32) && value != zeroHex32
    }

    public static func isCanonicalFieldY(_ bytes: Data) -> Bool {
        guard bytes.count == 32 else { return false }
        let raw = Array(bytes)
        if (raw[31] & 0x7f) < 0x7f { return true }
        for index in stride(from: 30, through: 1, by: -1) {
            if raw[index] < 0xff { return true }
        }
        return raw[0] < 0xed
    }

    public static func isCanonicalScalar(_ bytes: Data) -> Bool {
        guard bytes.count == 32 else { return false }
        let raw = Array(bytes)
        for index in stride(from: 31, through: 0, by: -1) {
            if raw[index] < ed25519OrderLE[index] { return true }
            if raw[index] > ed25519OrderLE[index] { return false }
        }
        return false
    }

    public static func isValidPublicKey(_ hex: String) -> Bool {
        guard let data = Data(lowerHex: hex), data.count == 32 else { return false }
        guard isCanonicalFieldY(data), !smallOrderHex.contains(hex) else { return false }
        return (try? Curve25519.Signing.PublicKey(rawRepresentation: data)) != nil
    }

    public static func verifySignature(_ signatureHex: String, message: Data, publicKeyHex: String) -> Bool {
        guard isValidPublicKey(publicKeyHex),
              let pubData = Data(lowerHex: publicKeyHex),
              let sigData = Data(lowerHex: signatureHex),
              sigData.count == 64,
              isCanonicalFieldY(Data(sigData.prefix(32))),
              isCanonicalScalar(Data(sigData.suffix(32))),
              let pubKey = try? Curve25519.Signing.PublicKey(rawRepresentation: pubData) else {
            return false
        }
        return pubKey.isValidSignature(sigData, for: message)
    }
}

public struct RemoteRefusal: Equatable, Sendable {
    public let version: Int
    public let reason: String

    private static let allowedReasons: Set<String> = ["device-refused", "unsupported-version", "downgrade-refused"]

    public static func parse(_ frame: JSON) -> RemoteRefusal? {
        guard frame["type"].string == "refused",
              let versionNum = frame["version"].number,
              versionNum == 1 || versionNum == 2 else {
            return nil
        }
        let version = Int(versionNum)
        let keys = frame.object.count
        if keys == 2 {
            return RemoteRefusal(version: version, reason: "device-refused")
        }
        if keys == 3 {
            let reason = frame["reason"].string
            if allowedReasons.contains(reason) {
                return RemoteRefusal(version: version, reason: reason)
            }
        }
        return nil
    }

    public func desktopError() -> DesktopError {
        switch reason {
        case "unsupported-version":
            return DesktopError("This machine requires a newer Infinite client. Update the app.", code: "unsupported-version")
        case "downgrade-refused":
            return DesktopError("This device is upgraded to v2 encrypted transport. Reconnect with v2 credentials.", code: "downgrade-refused")
        default:
            return DesktopError("This machine does not recognize this device key. Pair this device again.", code: "device-refused")
        }
    }
}

public struct RemoteAuthV2: Codable, Equatable, Sendable {
    public var version: Int
    public var deviceID: String
    public var privateKeySeed: String
    public var publicKey: String
    public var hostPublicKey: String
    public var checkpointPublicKey: String?

    public init(
        deviceID: String,
        privateKeySeed: String,
        publicKey: String,
        hostPublicKey: String,
        checkpointPublicKey: String? = nil
    ) {
        self.version = 2
        self.deviceID = deviceID
        self.privateKeySeed = privateKeySeed
        self.publicKey = publicKey
        self.hostPublicKey = hostPublicKey
        self.checkpointPublicKey = checkpointPublicKey
    }
}

public struct RemoteHandshakeV2Result {
    public let auth: JSON
    public let cipher: RemoteCipher
    public let transcriptHash: Data
    public let clientWriteKey: Data
    public let serverWriteKey: Data
    public let x25519Shared: Data
}

public typealias Ed25519KeyPairHex = (privateKeySeed: String, publicKey: String)

public struct RemoteHandshakeV2 {
    private static let domain = "infinite-remote-v2"
    private let auth: RemoteAuthV2
    private let machineID: String
    private let ephemeralKey: Curve25519.KeyAgreement.PrivateKey
    private let clientNonceHex: String
    private let clientEphemeralPubHex: String
    public let hello: JSON

    public init(auth: RemoteAuthV2, machineID: String) throws {
        var nonce = Data(count: 32)
        let result = nonce.withUnsafeMutableBytes { SecRandomCopyBytes(kSecRandomDefault, 32, $0.baseAddress!) }
        guard result == errSecSuccess else { throw DesktopError("Secure randomness is unavailable.") }
        let key = Curve25519.KeyAgreement.PrivateKey()
        try self.init(auth: auth, machineID: machineID, ephemeralPrivateKey: key.rawRepresentation, clientNonce: nonce)
    }

    internal init(auth: RemoteAuthV2, machineID: String, ephemeralPrivateKey: Data, clientNonce: Data) throws {
        guard auth.version == 2,
              Ed25519KeyValidation.isLowerUUID(machineID),
              Ed25519KeyValidation.isLowerUUID(auth.deviceID),
              let seedData = Data(lowerHex: auth.privateKeySeed), seedData.count == 32,
              Ed25519KeyValidation.isValidPublicKey(auth.publicKey),
              Ed25519KeyValidation.isValidPublicKey(auth.hostPublicKey),
              ephemeralPrivateKey.count == 32,
              clientNonce.count == 32 else {
            throw DesktopError("Invalid v2 device credentials.")
        }
        let signingKey = try Curve25519.Signing.PrivateKey(rawRepresentation: seedData)
        guard signingKey.publicKey.rawRepresentation.hex == auth.publicKey else {
            throw DesktopError("Device public key does not match private key seed.")
        }
        let eph = try Curve25519.KeyAgreement.PrivateKey(rawRepresentation: ephemeralPrivateKey)
        self.auth = auth
        self.machineID = machineID
        self.ephemeralKey = eph
        self.clientNonceHex = clientNonce.hex
        self.clientEphemeralPubHex = eph.publicKey.rawRepresentation.hex
        self.hello = .object([
            "type": .string("hello"),
            "version": .number(2),
            "machineId": .string(machineID),
            "deviceId": .string(auth.deviceID),
            "clientNonce": .string(clientNonceHex),
            "clientEphemeralPub": .string(clientEphemeralPubHex),
        ])
    }

    public static func transcriptData(
        machineID: String,
        deviceID: String,
        hostPublicKey: String,
        devicePublicKey: String,
        clientNonce: String,
        serverNonce: String,
        clientEphemeralPub: String,
        serverEphemeralPub: String
    ) -> Data {
        Data("[\"\(domain)\",2,\"\(machineID)\",\"\(deviceID)\",\"\(hostPublicKey)\",\"\(devicePublicKey)\",\"\(clientNonce)\",\"\(serverNonce)\",\"\(clientEphemeralPub)\",\"\(serverEphemeralPub)\"]".utf8)
    }

    public static func signInput(role: String, transcriptHashHex: String) -> Data {
        Data("[\"\(domain)\",\"\(role)\",\"\(transcriptHashHex)\"]".utf8)
    }

    public static func generateDeviceKeyPair() throws -> Ed25519KeyPairHex {
        var seed = Data(count: 32)
        let status = seed.withUnsafeMutableBytes { SecRandomCopyBytes(kSecRandomDefault, 32, $0.baseAddress!) }
        guard status == errSecSuccess else { throw DesktopError("Secure randomness is unavailable.") }
        let key = try Curve25519.Signing.PrivateKey(rawRepresentation: seed)
        return (seed.hex, key.publicKey.rawRepresentation.hex)
    }

    public static func signUpgradeV2(
        machineID: String,
        deviceID: String,
        publicKey: String,
        requestID: String,
        privateKeySeed: String
    ) throws -> String {
        guard Ed25519KeyValidation.isLowerUUID(machineID),
              Ed25519KeyValidation.isLowerUUID(deviceID),
              Ed25519KeyValidation.isLowerUUID(requestID),
              Ed25519KeyValidation.isValidPublicKey(publicKey),
              let seed = Data(lowerHex: privateKeySeed), seed.count == 32 else {
            throw DesktopError("Invalid v2 upgrade parameters.")
        }
        let key = try Curve25519.Signing.PrivateKey(rawRepresentation: seed)
        let input = Data("[\"infinite-device-upgrade-v2\",\"\(machineID)\",\"\(deviceID)\",\"\(publicKey)\",\"\(requestID)\"]".utf8)
        return try key.signature(for: input).hex
    }

    public func accept(_ welcome: JSON) throws -> RemoteHandshakeV2Result {
        if let refusal = RemoteRefusal.parse(welcome) {
            throw refusal.desktopError()
        }
        let serverID = welcome["machineId"].string
        let serverNonce = welcome["serverNonce"].string
        let serverEphemeralPub = welcome["serverEphemeralPub"].string
        let serverSig = welcome["serverSig"].string
        guard welcome.object.count == 6,
              welcome["type"].string == "welcome",
              welcome["version"].number == 2,
              Ed25519KeyValidation.isLowerUUID(serverID),
              serverID == machineID,
              Ed25519KeyValidation.isLowerHex(serverNonce, byteCount: 32),
              Ed25519KeyValidation.isNonZeroLowerHex32(serverEphemeralPub),
              Ed25519KeyValidation.isLowerHex(serverSig, byteCount: 64) else {
            throw DesktopError("The server identity or handshake is invalid. Pair again only after checking the server.", code: "identity-failed")
        }
        let transcript = Self.transcriptData(
            machineID: machineID,
            deviceID: auth.deviceID,
            hostPublicKey: auth.hostPublicKey,
            devicePublicKey: auth.publicKey,
            clientNonce: clientNonceHex,
            serverNonce: serverNonce,
            clientEphemeralPub: clientEphemeralPubHex,
            serverEphemeralPub: serverEphemeralPub
        )
        let transcriptHash = Data(SHA256.hash(data: transcript))
        let transcriptHashHex = transcriptHash.hex
        let serverSignInput = Self.signInput(role: "server-sig", transcriptHashHex: transcriptHashHex)
        guard Ed25519KeyValidation.verifySignature(serverSig, message: serverSignInput, publicKeyHex: auth.hostPublicKey) else {
            throw DesktopError("Server authentication failed.", code: "identity-failed")
        }
        guard let peerPubData = Data(lowerHex: serverEphemeralPub),
              let peerKey = try? Curve25519.KeyAgreement.PublicKey(rawRepresentation: peerPubData),
              let shared = try? ephemeralKey.sharedSecretFromKeyAgreement(with: peerKey) else {
            throw DesktopError("Low-order X25519 key rejected.", code: "identity-failed")
        }
        let sharedBytes = shared.withUnsafeBytes { Data($0) }
        guard !sharedBytes.allSatisfy({ $0 == 0 }) else {
            throw DesktopError("Low-order X25519 key rejected.", code: "identity-failed")
        }
        let material = HKDF<SHA256>.deriveKey(
            inputKeyMaterial: SymmetricKey(data: sharedBytes),
            salt: transcriptHash,
            info: Data("\(Self.domain):directional-keys".utf8),
            outputByteCount: 64
        )
        let keyBytes = material.withUnsafeBytes { Data($0) }
        let clientWriteKey = Data(keyBytes.prefix(32))
        let serverWriteKey = Data(keyBytes.suffix(32))
        guard let seedData = Data(lowerHex: auth.privateKeySeed),
              let devicePriv = try? Curve25519.Signing.PrivateKey(rawRepresentation: seedData) else {
            throw DesktopError("Invalid device private key.", code: "identity-failed")
        }
        let clientSignInput = Self.signInput(role: "client-sig", transcriptHashHex: transcriptHashHex)
        let clientSig = try devicePriv.signature(for: clientSignInput)
        let authFrame: JSON = .object([
            "type": .string("auth"),
            "version": .number(2),
            "clientSig": .string(clientSig.hex),
        ])
        let cipher = RemoteCipher(
            sendKey: SymmetricKey(data: clientWriteKey),
            receiveKey: SymmetricKey(data: serverWriteKey),
            context: transcriptHash,
            machineID: serverID,
            protocolVersion: 2,
            side: "client"
        )
        return RemoteHandshakeV2Result(
            auth: authFrame,
            cipher: cipher,
            transcriptHash: transcriptHash,
            clientWriteKey: clientWriteKey,
            serverWriteKey: serverWriteKey,
            x25519Shared: sharedBytes
        )
    }
}

internal struct RemoteServerHandshakeV2 {
    private let machineID: String
    private let devicePublicKey: String
    private let clientEphemeralPub: String
    private let ephemeralKey: Curve25519.KeyAgreement.PrivateKey
    let welcome: JSON
    let transcriptHash: Data

    init(
        clientHello: JSON,
        machineID: String,
        hostPrivateKeySeed: String,
        hostPublicKey: String,
        devicePublicKey: String,
        ephemeralPrivateKey: Data,
        serverNonce: Data
    ) throws {
        let helloMachine = clientHello["machineId"].string
        let deviceID = clientHello["deviceId"].string
        let clientNonce = clientHello["clientNonce"].string
        let clientEph = clientHello["clientEphemeralPub"].string
        guard clientHello.object.count == 6,
              clientHello["type"].string == "hello",
              clientHello["version"].number == 2,
              Ed25519KeyValidation.isLowerUUID(machineID),
              helloMachine == machineID,
              Ed25519KeyValidation.isLowerUUID(deviceID),
              Ed25519KeyValidation.isLowerHex(clientNonce, byteCount: 32),
              Ed25519KeyValidation.isNonZeroLowerHex32(clientEph),
              Ed25519KeyValidation.isValidPublicKey(hostPublicKey),
              Ed25519KeyValidation.isValidPublicKey(devicePublicKey),
              let seedData = Data(lowerHex: hostPrivateKeySeed), seedData.count == 32,
              ephemeralPrivateKey.count == 32,
              serverNonce.count == 32 else {
            throw DesktopError("Invalid v2 remote handshake.", code: "identity-failed")
        }
        let eph = try Curve25519.KeyAgreement.PrivateKey(rawRepresentation: ephemeralPrivateKey)
        guard let clientEphData = Data(lowerHex: clientEph),
              let clientEphKey = try? Curve25519.KeyAgreement.PublicKey(rawRepresentation: clientEphData),
              let probeShared = try? eph.sharedSecretFromKeyAgreement(with: clientEphKey) else {
            throw DesktopError("Low-order X25519 key rejected.", code: "identity-failed")
        }
        let probeBytes = probeShared.withUnsafeBytes { Data($0) }
        guard !probeBytes.allSatisfy({ $0 == 0 }) else {
            throw DesktopError("Low-order X25519 key rejected.", code: "identity-failed")
        }
        let serverEphPub = eph.publicKey.rawRepresentation.hex
        let transcript = RemoteHandshakeV2.transcriptData(
            machineID: machineID,
            deviceID: deviceID,
            hostPublicKey: hostPublicKey,
            devicePublicKey: devicePublicKey,
            clientNonce: clientNonce,
            serverNonce: serverNonce.hex,
            clientEphemeralPub: clientEph,
            serverEphemeralPub: serverEphPub
        )
        let hash = Data(SHA256.hash(data: transcript))
        let hostPriv = try Curve25519.Signing.PrivateKey(rawRepresentation: seedData)
        let sig = try hostPriv.signature(for: RemoteHandshakeV2.signInput(role: "server-sig", transcriptHashHex: hash.hex))
        self.machineID = machineID
        self.devicePublicKey = devicePublicKey
        self.clientEphemeralPub = clientEph
        self.ephemeralKey = eph
        self.transcriptHash = hash
        self.welcome = .object([
            "type": .string("welcome"),
            "version": .number(2),
            "machineId": .string(machineID),
            "serverNonce": .string(serverNonce.hex),
            "serverEphemeralPub": .string(serverEphPub),
            "serverSig": .string(sig.hex),
        ])
    }

    func acceptAuth(_ auth: JSON) throws -> RemoteCipher {
        let clientSig = auth["clientSig"].string
        guard auth.object.count == 3,
              auth["type"].string == "auth",
              auth["version"].number == 2,
              Ed25519KeyValidation.isLowerHex(clientSig, byteCount: 64) else {
            throw DesktopError("Invalid v2 auth frame.", code: "identity-failed")
        }
        let input = RemoteHandshakeV2.signInput(role: "client-sig", transcriptHashHex: transcriptHash.hex)
        guard Ed25519KeyValidation.verifySignature(clientSig, message: input, publicKeyHex: devicePublicKey) else {
            throw DesktopError("Client authentication failed.", code: "identity-failed")
        }
        guard let peerData = Data(lowerHex: clientEphemeralPub),
              let peerKey = try? Curve25519.KeyAgreement.PublicKey(rawRepresentation: peerData),
              let shared = try? ephemeralKey.sharedSecretFromKeyAgreement(with: peerKey) else {
            throw DesktopError("Low-order X25519 key rejected.", code: "identity-failed")
        }
        let sharedBytes = shared.withUnsafeBytes { Data($0) }
        guard !sharedBytes.allSatisfy({ $0 == 0 }) else {
            throw DesktopError("Low-order X25519 key rejected.", code: "identity-failed")
        }
        let material = HKDF<SHA256>.deriveKey(
            inputKeyMaterial: SymmetricKey(data: sharedBytes),
            salt: transcriptHash,
            info: Data("infinite-remote-v2:directional-keys".utf8),
            outputByteCount: 64
        )
        let keyBytes = material.withUnsafeBytes { Data($0) }
        return RemoteCipher(
            sendKey: SymmetricKey(data: keyBytes.suffix(32)),
            receiveKey: SymmetricKey(data: keyBytes.prefix(32)),
            context: transcriptHash,
            machineID: machineID,
            protocolVersion: 2,
            side: "server"
        )
    }
}

public struct RemoteHandshake {
    private let key: SymmetricKey
    public let hello: JSON
    private static let domain = "infinite-remote-v1"
    public init(token: String, machineID: String = "", nonce: Data? = nil) throws {
        guard (32...200).contains(token.utf8.count), token.utf8.allSatisfy({ $0 >= 33 && $0 <= 126 }),
              machineID.isEmpty || UUID(uuidString: machineID) != nil else { throw DesktopError("Use a valid paired device key and machine ID.") }
        key = SymmetricKey(data: SHA256.hash(data: Data(token.utf8)))
        var random = Data(count: 32)
        if let nonce { guard nonce.count == 32 else { throw DesktopError("Invalid nonce.") }; random = nonce }
        else {
            let result = random.withUnsafeMutableBytes { SecRandomCopyBytes(kSecRandomDefault, 32, $0.baseAddress!) }
            guard result == errSecSuccess else { throw DesktopError("Secure randomness is unavailable.") }
        }
        let proof = HMAC<SHA256>.authenticationCode(for: try JSON.array([.string(Self.domain), .string("client"), .string(machineID), .string(random.hex)]).data(), using: key)
        hello = .object(["type": .string("hello"), "version": .number(1), "machineId": .string(machineID), "nonce": .string(random.hex), "proof": .string(Data(proof).hex)])
    }
    public func accept(_ welcome: JSON, pinnedMachineID: String? = nil) throws -> RemoteCipher {
        if let refusal = RemoteRefusal.parse(welcome) {
            throw refusal.desktopError()
        }
        let serverID = welcome["machineId"].string
        guard welcome.object.count == 5, welcome["type"].string == "welcome", welcome["version"].int == 1,
              UUID(uuidString: serverID) != nil, welcome["nonce"].string.count == 64,
              Data(hex: welcome["nonce"].string) != nil, let proof = Data(hex: welcome["proof"].string), proof.count == 32,
              hello["machineId"].string.isEmpty || hello["machineId"].string == serverID,
              pinnedMachineID == nil || pinnedMachineID == serverID else { throw DesktopError("The server identity or handshake is invalid. Pair again only after checking the server.", code: "identity-failed") }
        let transcript = try JSON.array([.string(Self.domain), hello["machineId"], .string(serverID), hello["nonce"], welcome["nonce"], hello["proof"]]).data()
        let proofData = try JSON.array([.string(Self.domain), .string("server"), .string(transcript.hex)]).data()
        guard HMAC<SHA256>.isValidAuthenticationCode(proof, authenticating: proofData, using: key) else { throw DesktopError("Server authentication failed.", code: "identity-failed") }
        let context = Data(SHA256.hash(data: transcript))
        let material = HKDF<SHA256>.deriveKey(inputKeyMaterial: key, salt: context, info: Data("\(Self.domain):directional-keys".utf8), outputByteCount: 64)
        let bytes = material.withUnsafeBytes { Data($0) }
        return RemoteCipher(sendKey: SymmetricKey(data: bytes.prefix(32)), receiveKey: SymmetricKey(data: bytes.suffix(32)), context: context, machineID: serverID, protocolVersion: 1, side: "client")
    }
}

public struct RemoteCipher {
    private let sendKey: SymmetricKey
    private let receiveKey: SymmetricKey
    private let context: Data
    public let machineID: String
    public let protocolVersion: Int
    private let sendDirection: String
    private let receiveDirection: String
    private var sent: UInt64 = 0
    private var received: UInt64 = 0

    fileprivate init(
        sendKey: SymmetricKey,
        receiveKey: SymmetricKey,
        context: Data,
        machineID: String,
        protocolVersion: Int,
        side: String
    ) {
        self.sendKey = sendKey
        self.receiveKey = receiveKey
        self.context = context
        self.machineID = machineID
        self.protocolVersion = protocolVersion
        self.sendDirection = side == "server" ? "server" : "client"
        self.receiveDirection = side == "server" ? "client" : "server"
    }

    private func nonce(_ sequence: UInt64) throws -> AES.GCM.Nonce {
        var n = sequence.bigEndian
        let data = Data(repeating: 0, count: 4) + withUnsafeBytes(of: &n) { Data($0) }
        return try AES.GCM.Nonce(data: data)
    }

    private func aad(_ direction: String, _ sequence: UInt64) -> Data {
        let domain = protocolVersion == 2 ? "infinite-remote-v2" : "infinite-remote-v1"
        return Data("[\"\(domain)\",\"\(context.hex)\",\"\(direction)\",\(sequence)]".utf8)
    }

    public mutating func seal(_ message: JSON) throws -> JSON {
        try sealRaw(message.data())
    }

    internal mutating func sealRaw(_ data: Data) throws -> JSON {
        let limit = sendDirection == "server" ? 4 * 1024 * 1024 + 1024 : 96 * 1024
        guard data.count <= limit, sent < 9_007_199_254_740_991 else { throw DesktopError("The encrypted request is too large.") }
        let box = try AES.GCM.seal(data, using: sendKey, nonce: nonce(sent), authenticating: aad(sendDirection, sent))
        let result: JSON = .object(["type": .string("ciphertext"), "seq": .number(Double(sent)), "data": .string((box.ciphertext + box.tag).hex)])
        sent += 1
        return result
    }

    public static func validateV2InnerPayload(_ payload: JSON) throws {
        if case .object(let fields) = payload, fields["token"] != nil {
            throw DesktopError("Encrypted v2 payloads must not contain bearer tokens.", code: "integrity-failed")
        }
    }

    public mutating func open(_ frame: JSON) throws -> JSON {
        let dataString = frame["data"].string
        let decoded = protocolVersion == 2 ? Data(lowerHex: dataString) : Data(hex: dataString)
        guard frame.object.count == 3,
              frame["type"].string == "ciphertext",
              frame["seq"].number == Double(received),
              dataString.count <= 8 * 1024 * 1024 + 4096,
              let bytes = decoded,
              bytes.count >= 16 else {
            throw DesktopError("Invalid or replayed encrypted message.", code: "integrity-failed")
        }
        let box = try AES.GCM.SealedBox(nonce: nonce(received), ciphertext: bytes.dropLast(16), tag: bytes.suffix(16))
        let clear = try AES.GCM.open(box, using: receiveKey, authenticating: aad(receiveDirection, received))
        let result = try JSON.parse(clear)
        received += 1
        return result
    }
}
