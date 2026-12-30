import XCTest
import CryptoKit
import Network
@testable import InfiniteCore

private actor AsyncLatch {
    private var completed = false
    private var waiters: [UUID: CheckedContinuation<Void, Never>] = [:]

    func signal() {
        guard !completed else { return }
        completed = true
        let pending = waiters.values
        waiters.removeAll()
        for waiter in pending { waiter.resume() }
    }

    func wait(timeout: Duration = .seconds(5)) async throws {
        if completed { return }
        try await withThrowingTaskGroup(of: Void.self) { group in
            group.addTask {
                await self.awaitSignal()
            }
            group.addTask {
                try await Task.sleep(for: timeout)
                throw DesktopError("Timed out waiting for event.")
            }
            defer { group.cancelAll() }
            try await group.next()
        }
    }

    private func awaitSignal() async {
        if completed || Task.isCancelled { return }
        let id = UUID()
        await withTaskCancellationHandler {
            await withCheckedContinuation { continuation in
                if completed || Task.isCancelled {
                    continuation.resume()
                } else {
                    waiters[id] = continuation
                }
            }
        } onCancel: {
            Task { await self.cancelWaiter(id) }
        }
    }

    private func cancelWaiter(_ id: UUID) {
        waiters.removeValue(forKey: id)?.resume()
    }
}

private actor MockRemoteServer {
    private let token: String
    private let serverID = UUID().uuidString.lowercased()
    private var listener: NWListener?
    private var activeConnection: NWConnection?
    private var openedStreams: [String] = []
    private var closedStreams: [String] = []
    private var sentStreams: [String] = []
    private var sentWaiters: [String: AsyncLatch] = [:]

    init(token: String) {
        self.token = token
    }

    func start() async throws -> Int {
        let params = NWParameters.tcp
        params.defaultProtocolStack.applicationProtocols.insert(NWProtocolWebSocket.Options(), at: 0)
        let listener = try NWListener(using: params, on: .any)
        self.listener = listener
        listener.newConnectionHandler = { [weak self] connection in
            Task { await self?.accept(connection) }
        }
        return try await withCheckedThrowingContinuation { continuation in
            let resumed = LockFreeInt64(0)
            listener.stateUpdateHandler = { state in
                switch state {
                case .ready:
                    if resumed.add(1) == 1 {
                        continuation.resume(returning: Int(listener.port?.rawValue ?? 0))
                    }
                case .failed(let error):
                    if resumed.add(1) == 1 {
                        continuation.resume(throwing: error)
                    }
                default:
                    break
                }
            }
            listener.start(queue: DispatchQueue(label: "mock-remote-server"))
        }
    }

    func stop() {
        activeConnection?.cancel()
        activeConnection = nil
        listener?.cancel()
        listener = nil
    }

    func dropActiveConnection() {
        activeConnection?.cancel()
        activeConnection = nil
    }

    func recordedOpenedStreams() -> [String] { openedStreams }
    func recordedClosedStreams() -> [String] { closedStreams }
    func recordedSentStreams() -> [String] { sentStreams }

    func waitForSentStream(_ streamID: String, timeout: Duration = .seconds(5)) async throws {
        if sentStreams.contains(streamID) { return }
        let latch = sentWaiters[streamID] ?? {
            let created = AsyncLatch()
            sentWaiters[streamID] = created
            return created
        }()
        try await latch.wait(timeout: timeout)
    }

    private func accept(_ connection: NWConnection) {
        activeConnection = connection
        connection.start(queue: DispatchQueue(label: "mock-remote-conn"))
        Task {
            do {
                guard let helloData = try await receiveText(on: connection) else { return }
                let hello = try JSON.parse(helloData)
                let key = SymmetricKey(data: SHA256.hash(data: Data(token.utf8)))
                let welcomeNonce = Data(repeating: 0x33, count: 32).hex
                let transcript = try JSON.array([
                    .string("infinite-remote-v1"),
                    hello["machineId"],
                    .string(serverID),
                    hello["nonce"],
                    .string(welcomeNonce),
                    hello["proof"],
                ]).data()
                let proofData = try JSON.array([
                    .string("infinite-remote-v1"),
                    .string("server"),
                    .string(transcript.hex),
                ]).data()
                let proof = HMAC<SHA256>.authenticationCode(for: proofData, using: key)
                let welcome: JSON = .object([
                    "type": .string("welcome"),
                    "version": .number(1),
                    "machineId": .string(serverID),
                    "nonce": .string(welcomeNonce),
                    "proof": .string(Data(proof).hex),
                ])
                try await sendText(welcome.data(), on: connection)

                let context = Data(SHA256.hash(data: transcript))
                let material = HKDF<SHA256>.deriveKey(
                    inputKeyMaterial: key,
                    salt: context,
                    info: Data("infinite-remote-v1:directional-keys".utf8),
                    outputByteCount: 64
                )
                let bytes = material.withUnsafeBytes { Data($0) }
                let receiveKey = SymmetricKey(data: bytes.prefix(32))
                let sendKey = SymmetricKey(data: bytes.suffix(32))
                var receivedSeq: UInt64 = 0
                var sentSeq: UInt64 = 0

                while let frameData = try await receiveText(on: connection) {
                    let frame = try JSON.parse(frameData)
                    let cipherBytes = try XCTUnwrap(Data(hex: frame["data"].string))
                    let box = try AES.GCM.SealedBox(
                        nonce: try nonce(receivedSeq),
                        ciphertext: cipherBytes.dropLast(16),
                        tag: cipherBytes.suffix(16)
                    )
                    let clear = try AES.GCM.open(box, using: receiveKey, authenticating: try aad("client", receivedSeq, context: context))
                    receivedSeq += 1
                    let msg = try JSON.parse(clear)
                    switch msg["type"].string {
                    case "terminal-open":
                        let id = msg["id"].string
                        openedStreams.append(id)
                        let reply: JSON = .object([
                            "type": .string("response"),
                            "id": .string(id),
                            "status": .number(200),
                            "body": .object(["streamId": .string(id)]),
                        ])
                        let sealed = try AES.GCM.seal(
                            try reply.data(),
                            using: sendKey,
                            nonce: try nonce(sentSeq),
                            authenticating: try aad("server", sentSeq, context: context)
                        )
                        let wrapped: JSON = .object([
                            "type": .string("ciphertext"),
                            "seq": .number(Double(sentSeq)),
                            "data": .string((sealed.ciphertext + sealed.tag).hex),
                        ])
                        sentSeq += 1
                        try await sendText(wrapped.data(), on: connection)
                    case "terminal-close":
                        closedStreams.append(msg["streamId"].string)
                    case "terminal-send":
                        let streamID = msg["streamId"].string
                        sentStreams.append(streamID)
                        await sentWaiters.removeValue(forKey: streamID)?.signal()
                    default:
                        break
                    }
                }
            } catch {
            }
        }
    }

    private func nonce(_ seq: UInt64) throws -> AES.GCM.Nonce {
        var n = seq.bigEndian
        return try AES.GCM.Nonce(data: Data(repeating: 0, count: 4) + withUnsafeBytes(of: &n) { Data($0) })
    }

    private func aad(_ direction: String, _ seq: UInt64, context: Data) throws -> Data {
        try JSON.array([.string("infinite-remote-v1"), .string(context.hex), .string(direction), .number(Double(seq))]).data()
    }

    private func receiveText(on connection: NWConnection) async throws -> Data? {
        try await withCheckedThrowingContinuation { continuation in
            connection.receiveMessage { data, _, _, error in
                if let error {
                    continuation.resume(throwing: error)
                    return
                }
                continuation.resume(returning: data)
            }
        }
    }

    private func sendText(_ data: Data, on connection: NWConnection) async throws {
        let meta = NWProtocolWebSocket.Metadata(opcode: .text)
        let context = NWConnection.ContentContext(identifier: "ws", metadata: [meta])
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
            connection.send(content: data, contentContext: context, isComplete: true, completion: .contentProcessed { error in
                if let error {
                    continuation.resume(throwing: error)
                } else {
                    continuation.resume()
                }
            })
        }
    }
}

final class TransportSafetyTests: XCTestCase {
    func testRemoteClientStreamIDsDoNotRepeatAcrossReconnects() async throws {
        let token = String(repeating: "a", count: 32)
        let server = MockRemoteServer(token: token)
        let port = try await server.start()
        defer { Task { await server.stop() } }

        let client = RemoteClient(
            profile: HostProfile(label: "Local", origin: "http://127.0.0.1:\(port)"),
            token: token
        )
        let firstClosed = AsyncLatch()
        let stream1 = try await client.openTerminal(sessionID: "s1") { event in
            if event["type"].string == "terminal-closed" {
                Task { await firstClosed.signal() }
            }
        }
        await server.dropActiveConnection()
        try await firstClosed.wait(timeout: .seconds(5))

        let stream2 = try await client.openTerminal(sessionID: "s1") { _ in }
        XCTAssertNotEqual(stream1, stream2)

        await client.closeTerminal(stream1)
        try await client.sendTerminal(stream2, message: .object(["op": .string("raw"), "text": .string("ok")]))
        try await server.waitForSentStream(stream2, timeout: .seconds(5))

        let closed = await server.recordedClosedStreams()
        let sent = await server.recordedSentStreams()
        XCTAssertEqual(closed, [])
        XCTAssertEqual(sent, [stream2])
        await client.close()
    }

    func testCmuxHelperProcessBoundsStdoutIngressBeforeAsyncStream() async throws {
        let helper = try CmuxHelperProcess(
            executable: URL(fileURLWithPath: "/bin/sh"),
            arguments: ["-c", "head -c 65536 /dev/zero | tr '\\0' 'a'; sleep 2"],
            maxStdoutBufferBytes: 4096,
            maxStderrBufferBytes: 4096
        )
        do {
            _ = try await helper.readLine(deadline: Date().addingTimeInterval(5))
            XCTFail("Expected stdout ingress overflow")
        } catch {
            XCTAssertTrue(error.localizedDescription.contains("limit"))
        }
        await helper.stop()
    }

    func testCmuxHelperProcessBoundsStderrIngressBeforeAsyncStream() async throws {
        let helper = try CmuxHelperProcess(
            executable: URL(fileURLWithPath: "/bin/sh"),
            arguments: ["-c", "head -c 65536 /dev/zero | tr '\\0' 'b' >&2; sleep 2"],
            maxStdoutBufferBytes: 4096,
            maxStderrBufferBytes: 4096
        )
        do {
            _ = try await helper.readLine(deadline: Date().addingTimeInterval(5))
            XCTFail("Expected stderr ingress overflow")
        } catch {
            XCTAssertTrue(error.localizedDescription.contains("limit"))
        }
        await helper.stop()
    }

    func testCmuxHelperProcessReleasesIngressBytesDuringNormalStreaming() async throws {
        let helper = try CmuxHelperProcess(
            executable: URL(fileURLWithPath: "/bin/sh"),
            arguments: ["-c", "while IFS= read -r line; do printf '%s\\n' \"$line\"; done"],
            maxStdoutBufferBytes: 128,
            maxStderrBufferBytes: 128
        )
        for index in 0..<12 {
            let payload = #"{"seq":\#(index),"pad":"0123456789abcdef"}"#
            try await helper.write(Data((payload + "\n").utf8))
            let line = try await helper.readLine(deadline: Date().addingTimeInterval(5))
            let json = try JSON.parse(line)
            XCTAssertEqual(json["seq"].int, index)
        }
        await helper.stop()
    }

    func testCmuxHelperProcessRejectsBufferedLinesAfterFramingFailure() async throws {
        let helper = try CmuxHelperProcess(
            executable: URL(fileURLWithPath: "/bin/sh"),
            arguments: ["-c", "i=0; while [ $i -lt 260 ]; do echo '{\"ok\":true}'; i=$((i+1)); done; sleep 1"]
        )
        try await waitUntil(timeout: .seconds(5)) { await helper.hasLatchedFailure }
        do {
            _ = try await helper.readLine(deadline: Date().addingTimeInterval(5))
            XCTFail("Expected buffered lines to be rejected once limit failure was latched")
        } catch {
            XCTAssertTrue(error.localizedDescription.contains("limit"))
        }
        await helper.stop()
    }

    func testCmuxHelperProcessRejectsQueuedLineAndWritesAfterIngressOverflow() async throws {
        let helper = try CmuxHelperProcess(
            executable: URL(fileURLWithPath: "/bin/sh"),
            arguments: ["-c", "printf '{\"line\":1}\\n{\"line\":2}\\n'; read -r _; head -c 65536 /dev/zero | tr '\\0' 'b' >&2; sleep 2"],
            maxStdoutBufferBytes: 4096,
            maxStderrBufferBytes: 1024
        )
        let first = try await helper.readLine(deadline: Date().addingTimeInterval(5))
        XCTAssertEqual(try JSON.parse(first)["line"].int, 1)

        try await helper.write(Data("trigger\n".utf8))
        try await waitUntil(timeout: .seconds(5)) { await helper.hasIngressOverflowed }

        do {
            _ = try await helper.readLine(deadline: Date().addingTimeInterval(5))
            XCTFail("Expected queued line to be rejected after stderr ingress overflow")
        } catch {
            XCTAssertTrue(error.localizedDescription.contains("limit"))
        }
        do {
            try await helper.write(Data("after\n".utf8))
            XCTFail("Expected write to be rejected after ingress overflow")
        } catch {
            XCTAssertTrue(error.localizedDescription.contains("limit"))
        }
        await helper.stop()
    }

    func testAsyncLatchTimesOutPromptlyWithoutSignal() async {
        let latch = AsyncLatch()
        let start = ContinuousClock.now
        do {
            try await latch.wait(timeout: .milliseconds(25))
            XCTFail("Expected unsignaled AsyncLatch to time out")
        } catch {
            let elapsed = ContinuousClock.now - start
            XCTAssertLessThan(elapsed, .seconds(1))
        }
    }

    private func waitUntil(timeout: Duration, condition: @escaping @Sendable () async -> Bool) async throws {
        let deadline = ContinuousClock.now + timeout
        while ContinuousClock.now < deadline {
            if await condition() { return }
            try await Task.sleep(for: .milliseconds(10))
        }
        XCTFail("Timed out waiting for condition")
    }

    private func loadVectorJSON(_ filename: String) throws -> JSON {
        let here = URL(fileURLWithPath: #filePath)
        let repoRoot = here
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
        let file = repoRoot
            .appendingPathComponent("packages")
            .appendingPathComponent("remote")
            .appendingPathComponent("test-vectors")
            .appendingPathComponent(filename)
        return try JSON.parse(Data(contentsOf: file))
    }

    func testRemoteV2GoldenAndNegativeVectors() throws {
        let root = try loadVectorJSON("remote-v2.vectors.json")
        let golden = try XCTUnwrap(root["positive"].array.first)
        let machineID = golden["machineId"].string
        let deviceID = golden["deviceId"].string
        let hostSeed = golden["hostPrivateKeySeed"].string
        let hostPub = golden["hostPublicKey"].string
        let deviceSeed = golden["devicePrivateKeySeed"].string
        let devicePub = golden["devicePublicKey"].string
        let clientEphPriv = try XCTUnwrap(Data(lowerHex: golden["clientEphemeralPriv"].string))
        let serverEphPriv = try XCTUnwrap(Data(lowerHex: golden["serverEphemeralPriv"].string))
        let clientNonce = try XCTUnwrap(Data(lowerHex: golden["clientNonce"].string))
        let serverNonce = try XCTUnwrap(Data(lowerHex: golden["serverNonce"].string))

        let auth = RemoteAuthV2(deviceID: deviceID, privateKeySeed: deviceSeed, publicKey: devicePub, hostPublicKey: hostPub)
        let clientHandshake = try RemoteHandshakeV2(auth: auth, machineID: machineID, ephemeralPrivateKey: clientEphPriv, clientNonce: clientNonce)
        XCTAssertEqual(clientHandshake.hello["clientEphemeralPub"].string, golden["clientEphemeralPub"].string)

        let serverHandshake = try RemoteServerHandshakeV2(
            clientHello: clientHandshake.hello,
            machineID: machineID,
            hostPrivateKeySeed: hostSeed,
            hostPublicKey: hostPub,
            devicePublicKey: devicePub,
            ephemeralPrivateKey: serverEphPriv,
            serverNonce: serverNonce
        )
        XCTAssertEqual(serverHandshake.transcriptHash.hex, golden["transcriptHash"].string)
        XCTAssertEqual(serverHandshake.welcome["serverEphemeralPub"].string, golden["serverEphemeralPub"].string)
        let serverSignInput = RemoteHandshakeV2.signInput(role: "server-sig", transcriptHashHex: serverHandshake.transcriptHash.hex)
        XCTAssertTrue(Ed25519KeyValidation.verifySignature(serverHandshake.welcome["serverSig"].string, message: serverSignInput, publicKeyHex: hostPub))
        XCTAssertTrue(Ed25519KeyValidation.verifySignature(golden["serverSig"].string, message: serverSignInput, publicKeyHex: hostPub))

        let clientResult = try clientHandshake.accept(serverHandshake.welcome)
        XCTAssertEqual(clientResult.transcriptHash.hex, golden["transcriptHash"].string)
        XCTAssertEqual(clientResult.x25519Shared.hex, golden["x25519Shared"].string)
        XCTAssertEqual(clientResult.clientWriteKey.hex, golden["clientWriteKey"].string)
        XCTAssertEqual(clientResult.serverWriteKey.hex, golden["serverWriteKey"].string)
        let clientSignInput = RemoteHandshakeV2.signInput(role: "client-sig", transcriptHashHex: clientResult.transcriptHash.hex)
        XCTAssertTrue(Ed25519KeyValidation.verifySignature(clientResult.auth["clientSig"].string, message: clientSignInput, publicKeyHex: devicePub))
        XCTAssertTrue(Ed25519KeyValidation.verifySignature(golden["clientSig"].string, message: clientSignInput, publicKeyHex: devicePub))

        var clientCipher = clientResult.cipher
        var serverCipher = try serverHandshake.acceptAuth(clientResult.auth)

        let frames = golden["frames"].array
        let c2sFrame: JSON = .object([
            "type": .string("ciphertext"),
            "seq": .number(0),
            "data": .string(frames[0]["ciphertextHex"].string),
        ])
        let openedClient = try serverCipher.open(c2sFrame)
        XCTAssertEqual(openedClient, frames[0]["plaintext"])

        let s2cFrame: JSON = .object([
            "type": .string("ciphertext"),
            "seq": .number(0),
            "data": .string(frames[1]["ciphertextHex"].string),
        ])
        let openedServer = try clientCipher.open(s2cFrame)
        XCTAssertEqual(openedServer, frames[1]["plaintext"])

        let makeFreshChannels = { () throws -> (client: RemoteCipher, server: RemoteCipher) in
            let ch = try RemoteHandshakeV2(auth: auth, machineID: machineID, ephemeralPrivateKey: clientEphPriv, clientNonce: clientNonce)
            let sh = try RemoteServerHandshakeV2(
                clientHello: ch.hello,
                machineID: machineID,
                hostPrivateKeySeed: hostSeed,
                hostPublicKey: hostPub,
                devicePublicKey: devicePub,
                ephemeralPrivateKey: serverEphPriv,
                serverNonce: serverNonce
            )
            let clientRes = try ch.accept(sh.welcome)
            let serverRes = try sh.acceptAuth(clientRes.auth)
            return (clientRes.cipher, serverRes)
        }

        let insertionOrder = [
            #"{"type":"request","id":"1","method":"GET","path":"/api/me"}"#,
            #"{"type":"response","id":"1","status":200,"body":{"role":"owner"}}"#
        ]
        let sortedOrder = [
            #"{"id":"1","method":"GET","path":"/api/me","type":"request"}"#,
            #"{"body":{"role":"owner"},"id":"1","status":200,"type":"response"}"#
        ]
        for index in insertionOrder.indices {
            let channels = try makeFreshChannels()
            let sender = index == 0 ? channels.client : channels.server
            let receiver = index == 0 ? channels.server : channels.client
            var vectorSender = sender, vectorReceiver = receiver
            let plaintext = frames[index]["plaintext"]
            let vectorFrame = try vectorSender.sealRaw(Data(insertionOrder[index].utf8))
            XCTAssertEqual(vectorFrame["seq"], .number(0))
            XCTAssertEqual(vectorFrame["data"], frames[index]["ciphertextHex"])
            XCTAssertEqual(try vectorReceiver.open(vectorFrame), plaintext)

            var swiftSender = sender, rawSender = sender, swiftReceiver = receiver
            let sortedBytes = try plaintext.data()
            XCTAssertEqual(sortedBytes, Data(sortedOrder[index].utf8))
            let swiftFrame = try swiftSender.seal(plaintext)
            XCTAssertEqual(swiftFrame, try rawSender.sealRaw(sortedBytes))
            XCTAssertNotEqual(swiftFrame["data"], vectorFrame["data"])
            XCTAssertEqual(try swiftReceiver.open(swiftFrame), plaintext)
        }

        let negatives = root["negative"].array
        XCTAssertEqual(negatives.count, 11)
        var coveredIDs = Set<String>()
        for entry in negatives {
            let id = entry["id"].string
            coveredIDs.insert(id)
            switch id {
            case "neg-malformed-extra-key":
                var extraHello = clientHandshake.hello.object
                extraHello["extra"] = .number(1)
                XCTAssertThrowsError(try RemoteServerHandshakeV2(
                    clientHello: .object(extraHello),
                    machineID: machineID,
                    hostPrivateKeySeed: hostSeed,
                    hostPublicKey: hostPub,
                    devicePublicKey: devicePub,
                    ephemeralPrivateKey: serverEphPriv,
                    serverNonce: serverNonce
                ))
                var extraWelcome = serverHandshake.welcome.object
                extraWelcome["extra"] = .number(1)
                XCTAssertThrowsError(try clientHandshake.accept(.object(extraWelcome)))
                var extraFrame = c2sFrame.object
                extraFrame["extra"] = .number(1)
                var fresh = try makeFreshChannels()
                XCTAssertThrowsError(try fresh.server.open(.object(extraFrame)))
            case "neg-uppercase-uuid-or-hex":
                var upperHello = clientHandshake.hello.object
                upperHello["machineId"] = .string(machineID.uppercased())
                XCTAssertThrowsError(try RemoteServerHandshakeV2(
                    clientHello: .object(upperHello),
                    machineID: machineID,
                    hostPrivateKeySeed: hostSeed,
                    hostPublicKey: hostPub,
                    devicePublicKey: devicePub,
                    ephemeralPrivateKey: serverEphPriv,
                    serverNonce: serverNonce
                ))
                var upperFrame = c2sFrame.object
                upperFrame["data"] = .string(frames[0]["ciphertextHex"].string.uppercased())
                var fresh = try makeFreshChannels()
                XCTAssertThrowsError(try fresh.server.open(.object(upperFrame)))
            case "neg-wrong-machine-id":
                var wrongMachineWelcome = serverHandshake.welcome.object
                wrongMachineWelcome["machineId"] = .string("99999999-9a3b-4d7e-8c12-5f6a7b8c9d0e")
                XCTAssertThrowsError(try clientHandshake.accept(.object(wrongMachineWelcome)))
            case "neg-role-swapped-signature":
                let devicePriv = try Curve25519.Signing.PrivateKey(rawRepresentation: try XCTUnwrap(Data(lowerHex: deviceSeed)))
                let swappedSig = try devicePriv.signature(for: RemoteHandshakeV2.signInput(role: "server-sig", transcriptHashHex: serverHandshake.transcriptHash.hex)).hex
                XCTAssertThrowsError(try serverHandshake.acceptAuth(.object(["type": .string("auth"), "version": .number(2), "clientSig": .string(swappedSig)])))
            case "neg-low-order-x25519":
                for lowPub in entry["lowOrderPublicKeys"].array {
                    var badHello = clientHandshake.hello.object
                    badHello["clientEphemeralPub"] = lowPub
                    XCTAssertThrowsError(try RemoteServerHandshakeV2(
                        clientHello: .object(badHello),
                        machineID: machineID,
                        hostPrivateKeySeed: hostSeed,
                        hostPublicKey: hostPub,
                        devicePublicKey: devicePub,
                        ephemeralPrivateKey: serverEphPriv,
                        serverNonce: serverNonce
                    ))
                }
            case "neg-small-order-ed25519":
                for badKey in entry["invalidPublicKeys"].array {
                    XCTAssertFalse(Ed25519KeyValidation.isValidPublicKey(badKey.string))
                }
            case "neg-frame-replay":
                var fresh = try makeFreshChannels()
                _ = try fresh.server.open(c2sFrame)
                XCTAssertThrowsError(try fresh.server.open(c2sFrame))
            case "neg-sequence-gap":
                var fresh = try makeFreshChannels()
                XCTAssertThrowsError(try fresh.server.open(.object(["type": .string("ciphertext"), "seq": .number(1), "data": .string(frames[0]["ciphertextHex"].string)])))
            case "neg-direction-reflection":
                var fresh = try makeFreshChannels()
                XCTAssertThrowsError(try fresh.client.open(c2sFrame))
            case "neg-version-downgrade":
                XCTAssertThrowsError(try clientHandshake.accept(entry["v1Welcome"]))
                let refusal = try XCTUnwrap(RemoteRefusal.parse(.object(["type": .string("refused"), "version": .number(2), "reason": .string("downgrade-refused")])))
                XCTAssertEqual(refusal.desktopError().code, "downgrade-refused")
                let v1Refusal = try XCTUnwrap(RemoteRefusal.parse(.object(["type": .string("refused"), "version": .number(1)])))
                XCTAssertEqual(v1Refusal.desktopError().code, "device-refused")
            case "neg-inner-token-forbidden":
                let forbiddenPayload = entry["forbiddenInnerRequest"]
                XCTAssertNotEqual(forbiddenPayload, .null)
                XCTAssertFalse(forbiddenPayload["token"].string.isEmpty)
                var fresh = try makeFreshChannels()
                let sealedForbidden = try fresh.client.seal(forbiddenPayload)
                let openedForbidden = try fresh.server.open(sealedForbidden)
                XCTAssertThrowsError(try RemoteCipher.validateV2InnerPayload(openedForbidden))
            default:
                XCTFail("Unhandled negative vector id: \(id)")
            }
        }
        XCTAssertEqual(coveredIDs.count, 11)
    }

    func testEnrollV1VectorsAndQrValidation() throws {
        let root = try loadVectorJSON("enroll-v1.vectors.json")
        let golden = try XCTUnwrap(root["positive"].array.first)
        let sessionSecret = golden["sessionSecret"].string
        let authPriv = try XCTUnwrap(Data(lowerHex: golden["authorizerEphemeralPriv"].string))
        let targetPriv = try XCTUnwrap(Data(lowerHex: golden["targetEphemeralPriv"].string))
        let authPub = golden["authorizerEphemeralPub"].string
        let targetPub = golden["targetEphemeralPub"].string

        let sessionID = try EnrollmentCrypto.deriveSessionID(sessionSecret: sessionSecret)
        XCTAssertEqual(sessionID, golden["sessionId"].string)

        let fromAuthorizer = try EnrollmentCrypto.deriveKeys(sessionSecret: sessionSecret, ownEphemeralPrivateKey: authPriv, peerEphemeralPublicKey: targetPub)
        let fromTarget = try EnrollmentCrypto.deriveKeys(sessionSecret: sessionSecret, ownEphemeralPrivateKey: targetPriv, peerEphemeralPublicKey: authPub)
        XCTAssertEqual(fromAuthorizer, fromTarget)
        XCTAssertEqual(fromAuthorizer.enrollShared.hex, golden["enrollShared"].string)
        XCTAssertEqual(fromAuthorizer.sasInput.hex, golden["sasInput"].string)
        XCTAssertEqual(fromAuthorizer.sasCode, golden["sasCode"].string)
        XCTAssertEqual(fromAuthorizer.enrollPairKey.hex, golden["enrollPairKey"].string)

        let transcriptHash = try EnrollmentCrypto.computeTranscriptHash(
            sessionID: sessionID,
            authorizerEphemeralPub: authPub,
            targetEphemeralPub: targetPub,
            devicePublicKey: golden["devicePublicKey"].string,
            sasInput: fromTarget.sasInput,
            sessionSecret: sessionSecret
        )
        XCTAssertEqual(transcriptHash, golden["enrollTranscriptHash"].string)

        let proofSig = try EnrollmentCrypto.signDeviceProof(
            devicePrivateKeySeed: golden["devicePrivateKeySeed"].string,
            sessionID: sessionID,
            authorizerEphemeralPub: authPub,
            targetEphemeralPub: targetPub,
            devicePublicKey: golden["devicePublicKey"].string
        )
        XCTAssertTrue(EnrollmentCrypto.verifyDeviceProof(
            devicePublicKey: golden["devicePublicKey"].string,
            sessionID: sessionID,
            authorizerEphemeralPub: authPub,
            targetEphemeralPub: targetPub,
            deviceProofSig: golden["deviceProofSig"].string
        ))
        XCTAssertTrue(EnrollmentCrypto.verifyDeviceProof(
            devicePublicKey: golden["devicePublicKey"].string,
            sessionID: sessionID,
            authorizerEphemeralPub: authPub,
            targetEphemeralPub: targetPub,
            deviceProofSig: proofSig
        ))

        let commitSig = try EnrollmentCrypto.signTargetCommit(
            devicePrivateKeySeed: golden["devicePrivateKeySeed"].string,
            ticketID: golden["ticketId"].string,
            machineID: golden["machineId"].string,
            hostPublicKey: golden["hostPublicKey"].string,
            deviceID: golden["deviceId"].string,
            role: golden["role"].string,
            transcriptHash: transcriptHash
        )
        XCTAssertTrue(EnrollmentCrypto.verifyTargetCommit(
            devicePublicKey: golden["devicePublicKey"].string,
            ticketID: golden["ticketId"].string,
            machineID: golden["machineId"].string,
            hostPublicKey: golden["hostPublicKey"].string,
            deviceID: golden["deviceId"].string,
            role: golden["role"].string,
            transcriptHash: transcriptHash,
            targetCommitSig: golden["targetCommitSig"].string
        ))
        XCTAssertTrue(EnrollmentCrypto.verifyTargetCommit(
            devicePublicKey: golden["devicePublicKey"].string,
            ticketID: golden["ticketId"].string,
            machineID: golden["machineId"].string,
            hostPublicKey: golden["hostPublicKey"].string,
            deviceID: golden["deviceId"].string,
            role: golden["role"].string,
            transcriptHash: transcriptHash,
            targetCommitSig: commitSig
        ))

        let parsedQR = try EnrollmentQR.parse(golden["qrUri"].string)
        XCTAssertEqual(parsedQR.authorizerEphemeralPub, authPub)
        XCTAssertEqual(parsedQR.sessionSecret, sessionSecret)
        XCTAssertEqual(parsedQR.machineID, golden["machineId"].string)
        XCTAssertEqual(parsedQR.url, "https://relay.example.com")
        XCTAssertTrue(parsedQR.relayed)

        for item in root["negativeQrUris"].array {
            XCTAssertThrowsError(try EnrollmentQR.parse(item["uri"].string), item["id"].string)
        }
    }
}
