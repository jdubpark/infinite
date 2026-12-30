import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  acceptClientAuthV2,
  acceptServerHello,
  acceptServerHelloV2,
  createCipherChannel,
  createClientHello,
  createClientHelloV2,
  createServerHello,
  createServerHelloV2,
  ed25519PublicKeyFromSeed,
  generateEd25519KeyPair,
  isValidEd25519PublicKeyHex,
  nobleRemoteCrypto,
  parseClientAuthV2,
  parseClientHelloV2,
  parseRefusal,
  parseServerHelloV2,
  signUpgradeV2,
  tokenKey,
  v2ServerSignInput,
  v2TranscriptBytes,
  verifyUpgradeV2,
  type CipherAead,
  type RemoteCryptoProvider,
} from "@infinite/remote/protocol";
import {
  computeEnrollmentTranscriptHash,
  deriveEnrollmentKeys,
  deriveEnrollmentSessionId,
  formatEnrollmentQrUri,
  openEnrollmentFrame,
  parseEnrollmentQrUri,
  sealEnrollmentFrame,
  signEnrollmentDeviceProof,
  signEnrollmentHostGrant,
  signEnrollmentTargetCommit,
  verifyEnrollmentDeviceProof,
  verifyEnrollmentHostGrant,
  verifyEnrollmentTargetCommit,
} from "@infinite/remote/enrollment";
import { nodeRemoteAead, nodeRemoteCrypto } from "../packages/host/src/remote-crypto.js";
import { parseRequestV2 } from "../packages/host/src/remote-parsers.js";

function setupHandshake() {
  const machineId = randomUUID();
  const key = tokenKey(randomBytes(32).toString("hex"));
  const hello = createClientHello(key, machineId, n => randomBytes(n));
  const welcome = createServerHello(key, hello, machineId, n => randomBytes(n));
  acceptServerHello(key, hello, welcome);
  return { key, hello, welcome };
}

function flipHexByte(hex: string, byteIndex: number): string {
  const offset = byteIndex * 2;
  const flipped = (Number.parseInt(hex.slice(offset, offset + 2), 16) ^ 0xff).toString(16).padStart(2, "0");
  return `${hex.slice(0, offset)}${flipped}${hex.slice(offset + 2)}`;
}

function loadVector<T>(name: string): T {
  return JSON.parse(readFileSync(resolve("packages/remote/test-vectors", name), "utf8")) as T;
}

test("bidirectional wire interoperability between nodeRemoteAead and default noble channel", () => {
  const configs: Array<{ name: string; clientAead?: CipherAead; serverAead?: CipherAead }> = [
    { name: "server=node, client=noble", serverAead: nodeRemoteAead },
    { name: "server=noble, client=node", clientAead: nodeRemoteAead },
    { name: "server=node, client=node", clientAead: nodeRemoteAead, serverAead: nodeRemoteAead },
  ];
  const payloads = [
    {},
    { type: "ping", text: "plain ascii" },
    { utf8: "héllo 世界 🚀🔐🧪", array: [1, true, null, {}] },
    { large: "x".repeat(512 * 1024) },
  ];

  for (const { name, clientAead, serverAead } of configs) {
    const { key, hello, welcome } = setupHandshake();
    const client = createCipherChannel(key, hello, welcome, "client", clientAead ? { aead: clientAead } : undefined);
    const server = createCipherChannel(key, hello, welcome, "server", serverAead ? { aead: serverAead } : undefined);
    try {
      for (let seq = 0; seq < payloads.length; seq++) {
        const c2s = client.seal(payloads[seq]);
        assert.equal(c2s.seq, seq, `${name} client->server seq ${seq}`);
        assert.deepEqual(server.open(c2s), payloads[seq], `${name} server opens seq ${seq}`);

        const s2c = server.seal(payloads[seq]);
        assert.equal(s2c.seq, seq, `${name} server->client seq ${seq}`);
        assert.deepEqual(client.open(s2c), payloads[seq], `${name} client opens seq ${seq}`);
      }
    } finally {
      client.destroy();
      server.destroy();
    }
  }
});

test("nodeRemoteAead produces byte-for-byte identical wire frames to noble gcm", () => {
  const { key, hello, welcome } = setupHandshake();
  const nobleServer = createCipherChannel(key, hello, welcome, "server");
  const nodeServer = createCipherChannel(key, hello, welcome, "server", { aead: nodeRemoteAead });
  const nobleClient = createCipherChannel(key, hello, welcome, "client");
  const nodeClient = createCipherChannel(key, hello, welcome, "client", { aead: nodeRemoteAead });
  try {
    for (const payload of [{}, { text: "café ☕" }, { bulk: "a".repeat(65536) }]) {
      assert.deepEqual(nodeServer.seal(payload), nobleServer.seal(payload));
      assert.deepEqual(nodeClient.seal(payload), nobleClient.seal(payload));
    }
  } finally {
    nobleServer.destroy();
    nodeServer.destroy();
    nobleClient.destroy();
    nodeClient.destroy();
  }
});

test("nodeRemoteAead rejects tampering, replay, wrong direction/key, invalid params, and post-destroy use", () => {
  const { key, hello, welcome } = setupHandshake();
  const client = createCipherChannel(key, hello, welcome, "client");
  const server = createCipherChannel(key, hello, welcome, "server", { aead: nodeRemoteAead });

  const frame0 = client.seal({ step: 0, secret: "payload" });
  const frame1 = client.seal({ step: 1, secret: "next" });

  assert.throws(() => server.open({ ...frame0, data: flipHexByte(frame0.data, 0) }));
  assert.throws(() => server.open({ ...frame0, data: flipHexByte(frame0.data, frame0.data.length / 2 - 1) }));
  assert.throws(() => server.open({ ...frame0, data: frame0.data.slice(0, 30) }));
  assert.throws(() => server.open({ ...frame0, data: frame0.data.slice(0, 32) }));

  assert.deepEqual(server.open(frame0), { step: 0, secret: "payload" });
  assert.throws(() => server.open(frame0));
  assert.throws(() => server.open({ ...frame1, seq: 2 }));
  assert.deepEqual(server.open(frame1), { step: 1, secret: "next" });

  const ownClientFrame = client.seal({ self: true });
  assert.throws(() => client.open(ownClientFrame));
  const other = setupHandshake();
  const wrongKeyServer = createCipherChannel(other.key, other.hello, other.welcome, "server", { aead: nodeRemoteAead });
  assert.throws(() => wrongKeyServer.open(server.seal({ forClient: true })));
  wrongKeyServer.destroy();

  const rawKey = randomBytes(32);
  const rawNonce = randomBytes(12);
  const aad = Buffer.from("aad");
  assert.throws(() => nodeRemoteAead.encrypt(randomBytes(16), rawNonce, Buffer.from("hi"), aad));
  assert.throws(() => nodeRemoteAead.encrypt(rawKey, randomBytes(8), Buffer.from("hi"), aad));
  assert.throws(() => nodeRemoteAead.decrypt(randomBytes(16), rawNonce, randomBytes(16), aad));
  assert.throws(() => nodeRemoteAead.decrypt(rawKey, randomBytes(8), randomBytes(16), aad));
  assert.throws(() => nodeRemoteAead.decrypt(rawKey, rawNonce, randomBytes(15), aad));

  const view = new Uint8Array([0x00, 0xab, 0xcd, 0xff]).subarray(1, 3);
  assert.equal(nodeRemoteAead.toHex!(view), "abcd");
  assert.deepEqual(new Uint8Array(nodeRemoteAead.fromHex!("abcd")), new Uint8Array([0xab, 0xcd]));
  assert.throws(() => nodeRemoteAead.fromHex!("abc"), /Invalid hex string/);
  assert.throws(() => nodeRemoteAead.fromHex!("abcdzz"), /Invalid hex string/);

  const backing = randomBytes(128);
  const slicedKey = backing.subarray(5, 37);
  const slicedNonce = backing.subarray(40, 52);
  const slicedAad = backing.subarray(55, 70);
  const slicedPlain = backing.subarray(72, 100);
  const slicedCipher = nodeRemoteAead.encrypt(slicedKey, slicedNonce, slicedPlain, slicedAad);
  const paddedCipher = new Uint8Array(slicedCipher.byteLength + 10);
  paddedCipher.set(slicedCipher, 4);
  const openedSliced = nodeRemoteAead.decrypt(
    slicedKey,
    slicedNonce,
    paddedCipher.subarray(4, 4 + slicedCipher.byteLength),
    slicedAad,
  );
  assert.deepEqual(new Uint8Array(openedSliced), new Uint8Array(slicedPlain));

  const emptyCipher = nodeRemoteAead.encrypt(rawKey, rawNonce, new Uint8Array(0), aad);
  assert.equal(emptyCipher.byteLength, 16);
  assert.equal(nodeRemoteAead.decrypt(rawKey, rawNonce, emptyCipher, aad).byteLength, 0);

  const pendingFrame = client.seal({ afterDestroy: true });
  server.destroy();
  assert.throws(() => server.seal({ closed: true }), /Remote channel is closed/);
  assert.throws(() => server.open(pendingFrame), /Remote channel is closed/);
  client.destroy();
});

interface RemoteV2VectorFile {
  schemaVersion: number;
  positive: Array<{
    name: string;
    machineId: string;
    deviceId: string;
    hostPrivateKeySeed: string;
    hostPublicKey: string;
    devicePrivateKeySeed: string;
    devicePublicKey: string;
    clientEphemeralPriv: string;
    clientEphemeralPub: string;
    serverEphemeralPriv: string;
    serverEphemeralPub: string;
    clientNonce: string;
    serverNonce: string;
    x25519Shared: string;
    transcript: string;
    transcriptHash: string;
    serverSig: string;
    clientSig: string;
    clientWriteKey: string;
    serverWriteKey: string;
    frames: Array<{
      direction: "client" | "server";
      seq: number;
      iv: string;
      aad: string;
      plaintext: Record<string, unknown>;
      ciphertextHex: string;
    }>;
  }>;
  negative: Array<Record<string, unknown>>;
}

test("remote-v2 golden vector matches byte-for-byte across all four noble/node provider pairs", () => {
  const vectors = loadVector<RemoteV2VectorFile>("remote-v2.vectors.json");
  const golden = vectors.positive[0]!;
  const pairs: Array<{ name: string; clientCrypto: RemoteCryptoProvider; serverCrypto: RemoteCryptoProvider }> = [
    { name: "noble<->noble", clientCrypto: nobleRemoteCrypto, serverCrypto: nobleRemoteCrypto },
    { name: "noble<->node", clientCrypto: nobleRemoteCrypto, serverCrypto: nodeRemoteCrypto },
    { name: "node<->noble", clientCrypto: nodeRemoteCrypto, serverCrypto: nobleRemoteCrypto },
    { name: "node<->node", clientCrypto: nodeRemoteCrypto, serverCrypto: nodeRemoteCrypto },
  ];

  for (const { name, clientCrypto, serverCrypto } of pairs) {
    assert.equal(ed25519PublicKeyFromSeed(golden.hostPrivateKeySeed, serverCrypto), golden.hostPublicKey, `${name} hostPublicKey`);
    assert.equal(ed25519PublicKeyFromSeed(golden.devicePrivateKeySeed, clientCrypto), golden.devicePublicKey, `${name} devicePublicKey`);

    const clientHelloState = createClientHelloV2({
      machineId: golden.machineId,
      deviceId: golden.deviceId,
      ephemeralPrivateKey: Buffer.from(golden.clientEphemeralPriv, "hex"),
      clientNonce: golden.clientNonce,
      crypto: clientCrypto,
    });
    assert.equal(clientHelloState.hello.clientEphemeralPub, golden.clientEphemeralPub, `${name} clientEphemeralPub`);

    const serverHelloState = createServerHelloV2({
      clientHello: parseClientHelloV2(clientHelloState.hello),
      machineId: golden.machineId,
      hostPrivateKeySeed: golden.hostPrivateKeySeed,
      hostPublicKey: golden.hostPublicKey,
      devicePublicKey: golden.devicePublicKey,
      ephemeralPrivateKey: Buffer.from(golden.serverEphemeralPriv, "hex"),
      serverNonce: golden.serverNonce,
      crypto: serverCrypto,
    });
    assert.equal(
      Buffer.from(v2TranscriptBytes({
        machineId: golden.machineId,
        deviceId: golden.deviceId,
        hostPublicKey: golden.hostPublicKey,
        devicePublicKey: golden.devicePublicKey,
        clientNonce: golden.clientNonce,
        serverNonce: golden.serverNonce,
        clientEphemeralPub: golden.clientEphemeralPub,
        serverEphemeralPub: golden.serverEphemeralPub,
      })).toString("utf8"),
      golden.transcript,
      `${name} transcript`,
    );
    assert.equal(serverHelloState.welcome.serverEphemeralPub, golden.serverEphemeralPub, `${name} serverEphemeralPub`);
    assert.equal(serverHelloState.transcriptHashHex, golden.transcriptHash, `${name} transcriptHash`);
    assert.equal(serverHelloState.welcome.serverSig, golden.serverSig, `${name} serverSig`);

    const clientAccepted = acceptServerHelloV2({
      clientHello: clientHelloState.hello,
      clientEphemeralPriv: clientHelloState.ephemeralPrivateKey,
      serverHello: parseServerHelloV2(serverHelloState.welcome),
      machineId: golden.machineId,
      hostPublicKey: golden.hostPublicKey,
      devicePrivateKeySeed: golden.devicePrivateKeySeed,
      devicePublicKey: golden.devicePublicKey,
      crypto: clientCrypto,
    });
    assert.equal(clientHelloState.ephemeralPrivateKey.every(byte => byte === 0), true, `${name} zeroizes client ephemeral key`);
    assert.equal(clientAccepted.transcriptHashHex, golden.transcriptHash, `${name} client transcriptHash`);
    assert.equal(clientAccepted.x25519SharedHex, golden.x25519Shared, `${name} client x25519Shared`);
    assert.equal(clientAccepted.clientWriteKeyHex, golden.clientWriteKey, `${name} clientWriteKey`);
    assert.equal(clientAccepted.serverWriteKeyHex, golden.serverWriteKey, `${name} serverWriteKey`);
    assert.equal(clientAccepted.auth.clientSig, golden.clientSig, `${name} clientSig`);

    const serverAccepted = acceptClientAuthV2({
      clientHello: clientHelloState.hello,
      serverEphemeralPriv: serverHelloState.ephemeralPrivateKey,
      transcriptHash: serverHelloState.transcriptHash,
      clientAuth: parseClientAuthV2(clientAccepted.auth),
      devicePublicKey: golden.devicePublicKey,
      crypto: serverCrypto,
    });
    assert.equal(serverHelloState.ephemeralPrivateKey.every(byte => byte === 0), true, `${name} zeroizes server ephemeral key`);
    assert.equal(serverAccepted.x25519SharedHex, golden.x25519Shared, `${name} server x25519Shared`);
    assert.equal(serverAccepted.clientWriteKeyHex, golden.clientWriteKey, `${name} server clientWriteKey`);
    assert.equal(serverAccepted.serverWriteKeyHex, golden.serverWriteKey, `${name} server serverWriteKey`);

    try {
      const c2s = clientAccepted.channel.seal(golden.frames[0]!.plaintext);
      assert.equal(c2s.seq, 0);
      assert.equal(c2s.data, golden.frames[0]!.ciphertextHex, `${name} c2s ciphertextHex`);
      assert.deepEqual(serverAccepted.channel.open(c2s), golden.frames[0]!.plaintext, `${name} server opens c2s`);

      const s2c = serverAccepted.channel.seal(golden.frames[1]!.plaintext);
      assert.equal(s2c.seq, 0);
      assert.equal(s2c.data, golden.frames[1]!.ciphertextHex, `${name} s2c ciphertextHex`);
      assert.deepEqual(clientAccepted.channel.open(s2c), golden.frames[1]!.plaintext, `${name} client opens s2c`);
    } finally {
      clientAccepted.channel.destroy();
      serverAccepted.channel.destroy();
    }
  }
});

test("remote-v2 rejects all 11 mandatory negative vectors on both noble and node crypto", () => {
  const vectors = loadVector<RemoteV2VectorFile>("remote-v2.vectors.json");
  const golden = vectors.positive[0]!;
  assert.equal(vectors.negative.length, 11, "all 11 mandatory negative vectors are present");
  const byId = new Map(vectors.negative.map(item => [String(item.id), item]));

  for (const [label, crypto] of [["noble", nobleRemoteCrypto], ["node", nodeRemoteCrypto]] as const) {
    const baseClient = createClientHelloV2({
      machineId: golden.machineId,
      deviceId: golden.deviceId,
      ephemeralPrivateKey: Buffer.from(golden.clientEphemeralPriv, "hex"),
      clientNonce: golden.clientNonce,
      crypto,
    });
    const baseServer = createServerHelloV2({
      clientHello: baseClient.hello,
      machineId: golden.machineId,
      hostPrivateKeySeed: golden.hostPrivateKeySeed,
      hostPublicKey: golden.hostPublicKey,
      devicePublicKey: golden.devicePublicKey,
      ephemeralPrivateKey: Buffer.from(golden.serverEphemeralPriv, "hex"),
      serverNonce: golden.serverNonce,
      crypto,
    });
    const acceptedClient = acceptServerHelloV2({
      clientHello: baseClient.hello,
      clientEphemeralPriv: new Uint8Array(baseClient.ephemeralPrivateKey),
      serverHello: baseServer.welcome,
      machineId: golden.machineId,
      hostPublicKey: golden.hostPublicKey,
      devicePrivateKeySeed: golden.devicePrivateKeySeed,
      devicePublicKey: golden.devicePublicKey,
      crypto,
    });
    const acceptedServer = acceptClientAuthV2({
      clientHello: baseClient.hello,
      serverEphemeralPriv: new Uint8Array(baseServer.ephemeralPrivateKey),
      transcriptHash: new Uint8Array(baseServer.transcriptHash),
      clientAuth: acceptedClient.auth,
      devicePublicKey: golden.devicePublicKey,
      crypto,
    });
    const c2sFrame = { type: "ciphertext", seq: 0, data: golden.frames[0]!.ciphertextHex };

    assert.throws(() => parseClientHelloV2({ ...baseClient.hello, extra: 1 }), `${label} neg-malformed-extra-key hello`);
    assert.throws(() => parseServerHelloV2({ ...baseServer.welcome, extra: 1 }), `${label} neg-malformed-extra-key welcome`);
    assert.throws(() => parseClientAuthV2({ ...acceptedClient.auth, extra: 1 }), `${label} neg-malformed-extra-key auth`);
    assert.throws(() => acceptedServer.channel.open({ ...c2sFrame, extra: 1 }), `${label} neg-malformed-extra-key frame`);

    const upperCase = byId.get("neg-uppercase-uuid-or-hex")!;
    assert.throws(() => parseClientHelloV2({ ...baseClient.hello, machineId: upperCase.uppercaseMachineId }), `${label} neg-uppercase machineId`);
    assert.throws(() => parseClientHelloV2({ ...baseClient.hello, deviceId: upperCase.uppercaseDeviceId }), `${label} neg-uppercase deviceId`);
    assert.throws(() => parseClientHelloV2({ ...baseClient.hello, clientNonce: upperCase.uppercaseNonce }), `${label} neg-uppercase nonce`);
    assert.throws(() => acceptedServer.channel.open({ ...c2sFrame, data: c2sFrame.data.toUpperCase() }), `${label} neg-uppercase ciphertext`);

    const wrongMachine = String(byId.get("neg-wrong-machine-id")!.wrongMachineId);
    assert.throws(() => acceptServerHelloV2({
      clientHello: baseClient.hello,
      clientEphemeralPriv: Buffer.from(golden.clientEphemeralPriv, "hex"),
      serverHello: { ...baseServer.welcome, machineId: wrongMachine },
      machineId: golden.machineId,
      hostPublicKey: golden.hostPublicKey,
      devicePrivateKeySeed: golden.devicePrivateKeySeed,
      devicePublicKey: golden.devicePublicKey,
      crypto,
    }), `${label} neg-wrong-machine-id`);

    const swappedSig = Buffer.from(
      crypto.ed25519Sign(Buffer.from(golden.devicePrivateKeySeed, "hex"), v2ServerSignInput(golden.transcriptHash)),
    ).toString("hex");
    assert.throws(() => acceptClientAuthV2({
      clientHello: baseClient.hello,
      serverEphemeralPriv: Buffer.from(golden.serverEphemeralPriv, "hex"),
      transcriptHash: Buffer.from(golden.transcriptHash, "hex"),
      clientAuth: { type: "auth", version: 2, clientSig: swappedSig },
      devicePublicKey: golden.devicePublicKey,
      crypto,
    }), `${label} neg-role-swapped-signature`);

    const lowOrderKeys = byId.get("neg-low-order-x25519")!.lowOrderPublicKeys as string[];
    for (const lowKey of lowOrderKeys) {
      assert.throws(() => createServerHelloV2({
        clientHello: { ...baseClient.hello, clientEphemeralPub: lowKey },
        machineId: golden.machineId,
        hostPrivateKeySeed: golden.hostPrivateKeySeed,
        hostPublicKey: golden.hostPublicKey,
        devicePublicKey: golden.devicePublicKey,
        ephemeralPrivateKey: Buffer.from(golden.serverEphemeralPriv, "hex"),
        serverNonce: golden.serverNonce,
        crypto,
      }), `${label} neg-low-order-x25519 ${lowKey}`);
    }

    const smallOrderKeys = byId.get("neg-small-order-ed25519")!.invalidPublicKeys as string[];
    for (const badKey of smallOrderKeys) {
      assert.equal(isValidEd25519PublicKeyHex(badKey, crypto), false, `${label} neg-small-order-ed25519 ${badKey}`);
      assert.throws(() => createServerHelloV2({
        clientHello: baseClient.hello,
        machineId: golden.machineId,
        hostPrivateKeySeed: golden.hostPrivateKeySeed,
        hostPublicKey: golden.hostPublicKey,
        devicePublicKey: badKey,
        crypto,
      }), `${label} neg-small-order-ed25519 handshake ${badKey}`);
    }

    assert.throws(() => acceptedClient.channel.open(c2sFrame), `${label} neg-direction-reflection`);
    assert.throws(() => acceptedServer.channel.open({ ...c2sFrame, seq: 1 }), `${label} neg-sequence-gap`);
    assert.deepEqual(acceptedServer.channel.open(c2sFrame), golden.frames[0]!.plaintext);
    assert.throws(() => acceptedServer.channel.open(c2sFrame), `${label} neg-frame-replay`);

    const v1Welcome = byId.get("neg-version-downgrade")!.v1Welcome;
    assert.throws(() => acceptServerHelloV2({
      clientHello: baseClient.hello,
      clientEphemeralPriv: Buffer.from(golden.clientEphemeralPriv, "hex"),
      serverHello: v1Welcome,
      machineId: golden.machineId,
      hostPublicKey: golden.hostPublicKey,
      devicePrivateKeySeed: golden.devicePrivateKeySeed,
      devicePublicKey: golden.devicePublicKey,
      crypto,
    }), `${label} neg-version-downgrade`);
    assert.equal(parseRefusal({ type: "refused", version: 2, reason: "downgrade-refused" })?.reason, "downgrade-refused");
    assert.equal(parseRefusal({ type: "refused", version: 2, reason: "downgrade-refused", extra: 1 }), undefined);

    const forbiddenReq = byId.get("neg-inner-token-forbidden")!.forbiddenInnerRequest;
    assert.throws(() => parseRequestV2(forbiddenReq), /Inner token is forbidden/, `${label} neg-inner-token-forbidden`);

    const upgradePair = generateEd25519KeyPair(n => randomBytes(n), crypto);
    const upgradeReqId = randomUUID().toLowerCase();
    const upgradeSig = signUpgradeV2({
      machineId: golden.machineId,
      deviceId: golden.deviceId,
      publicKey: upgradePair.publicKey,
      requestId: upgradeReqId,
      privateKeySeed: upgradePair.privateKeySeed,
      crypto,
    });
    assert.equal(verifyUpgradeV2({
      machineId: golden.machineId,
      deviceId: golden.deviceId,
      publicKey: upgradePair.publicKey,
      requestId: upgradeReqId,
      signature: upgradeSig,
      crypto,
    }), true);

    acceptedClient.channel.destroy();
    acceptedServer.channel.destroy();
  }
});

interface EnrollV1VectorFile {
  schemaVersion: number;
  positive: Array<{
    name: string;
    ticketId: string;
    machineId: string;
    deviceId: string;
    role: "owner" | "controller" | "viewer";
    label: string;
    expiresAt: string;
    hostPrivateKeySeed: string;
    hostPublicKey: string;
    devicePrivateKeySeed: string;
    devicePublicKey: string;
    sessionSecret: string;
    authorizerEphemeralPriv: string;
    authorizerEphemeralPub: string;
    targetEphemeralPriv: string;
    targetEphemeralPub: string;
    enrollShared: string;
    sessionId: string;
    sasInput: string;
    sasCode: string;
    enrollPairKey: string;
    enrollTranscriptHash: string;
    deviceProofSig: string;
    targetCommitSig: string;
    qrUri: string;
  }>;
  negativeQrUris: Array<{ id: string; uri: string; expectedMessage?: string }>;
}

test("enroll-v1 vectors and QR validation match byte-for-byte on both noble and node crypto", () => {
  const vectors = loadVector<EnrollV1VectorFile>("enroll-v1.vectors.json");
  const golden = vectors.positive[0]!;

  for (const [label, crypto] of [["noble", nobleRemoteCrypto], ["node", nodeRemoteCrypto]] as const) {
    assert.equal(deriveEnrollmentSessionId(golden.sessionSecret, crypto), golden.sessionId, `${label} sessionId`);

    const authDerived = deriveEnrollmentKeys({
      sessionSecret: golden.sessionSecret,
      ownEphemeralPriv: Buffer.from(golden.authorizerEphemeralPriv, "hex"),
      peerEphemeralPub: golden.targetEphemeralPub,
      crypto,
    });
    const targetDerived = deriveEnrollmentKeys({
      sessionSecret: golden.sessionSecret,
      ownEphemeralPriv: Buffer.from(golden.targetEphemeralPriv, "hex"),
      peerEphemeralPub: golden.authorizerEphemeralPub,
      crypto,
    });
    assert.equal(Buffer.from(authDerived.enrollShared).toString("hex"), golden.enrollShared, `${label} enrollShared`);
    assert.equal(Buffer.from(targetDerived.enrollShared).toString("hex"), golden.enrollShared, `${label} target enrollShared`);
    assert.equal(Buffer.from(authDerived.sasInput).toString("hex"), golden.sasInput, `${label} sasInput`);
    assert.equal(authDerived.sasCode, golden.sasCode, `${label} sasCode`);
    assert.equal(targetDerived.sasCode, golden.sasCode, `${label} target sasCode`);
    assert.equal(Buffer.from(authDerived.enrollPairKey).toString("hex"), golden.enrollPairKey, `${label} enrollPairKey`);

    const transcriptHash = computeEnrollmentTranscriptHash({
      sessionId: golden.sessionId,
      authorizerEphemeralPub: golden.authorizerEphemeralPub,
      targetEphemeralPub: golden.targetEphemeralPub,
      devicePublicKey: golden.devicePublicKey,
      sasInput: authDerived.sasInput,
      sessionSecret: golden.sessionSecret,
      crypto,
    });
    assert.equal(transcriptHash, golden.enrollTranscriptHash, `${label} enrollTranscriptHash`);

    const proofSig = signEnrollmentDeviceProof({
      devicePrivateKeySeed: golden.devicePrivateKeySeed,
      sessionId: golden.sessionId,
      authorizerEphemeralPub: golden.authorizerEphemeralPub,
      targetEphemeralPub: golden.targetEphemeralPub,
      devicePublicKey: golden.devicePublicKey,
      crypto,
    });
    assert.equal(proofSig, golden.deviceProofSig, `${label} deviceProofSig`);
    assert.equal(verifyEnrollmentDeviceProof({
      devicePublicKey: golden.devicePublicKey,
      sessionId: golden.sessionId,
      authorizerEphemeralPub: golden.authorizerEphemeralPub,
      targetEphemeralPub: golden.targetEphemeralPub,
      deviceProofSig: proofSig,
      crypto,
    }), true);

    const commitSig = signEnrollmentTargetCommit({
      devicePrivateKeySeed: golden.devicePrivateKeySeed,
      ticketId: golden.ticketId,
      machineId: golden.machineId,
      hostPublicKey: golden.hostPublicKey,
      deviceId: golden.deviceId,
      role: golden.role,
      transcriptHash,
      crypto,
    });
    assert.equal(commitSig, golden.targetCommitSig, `${label} targetCommitSig`);
    assert.equal(verifyEnrollmentTargetCommit({
      devicePublicKey: golden.devicePublicKey,
      ticketId: golden.ticketId,
      machineId: golden.machineId,
      hostPublicKey: golden.hostPublicKey,
      deviceId: golden.deviceId,
      role: golden.role,
      transcriptHash,
      targetCommitSig: commitSig,
      crypto,
    }), true);

    const grantSig = signEnrollmentHostGrant({
      hostPrivateKeySeed: golden.hostPrivateKeySeed,
      ticketId: golden.ticketId,
      deviceId: golden.deviceId,
      machineId: golden.machineId,
      hostPublicKey: golden.hostPublicKey,
      role: golden.role,
      label: golden.label,
      sessionId: golden.sessionId,
      authorizerEphemeralPub: golden.authorizerEphemeralPub,
      expiresAt: golden.expiresAt,
      crypto,
    });
    assert.equal(verifyEnrollmentHostGrant({
      hostPublicKey: golden.hostPublicKey,
      ticketId: golden.ticketId,
      deviceId: golden.deviceId,
      machineId: golden.machineId,
      role: golden.role,
      label: golden.label,
      sessionId: golden.sessionId,
      authorizerEphemeralPub: golden.authorizerEphemeralPub,
      expiresAt: golden.expiresAt,
      hostGrantSig: grantSig,
      crypto,
    }), true);

    const sealed = sealEnrollmentFrame({
      enrollPairKey: targetDerived.enrollPairKey,
      sessionId: golden.sessionId,
      senderPub: golden.targetEphemeralPub,
      recipientPub: golden.authorizerEphemeralPub,
      payload: {
        type: "offer",
        version: 1,
        sessionId: golden.sessionId,
        devicePublicKey: golden.devicePublicKey,
        deviceProofSig: proofSig,
      },
      msgId: "11".repeat(32),
      nonce: "22".repeat(12),
      crypto,
    });
    const opened = openEnrollmentFrame({
      enrollPairKey: authDerived.enrollPairKey,
      frame: sealed,
      crypto: label === "noble" ? nodeRemoteCrypto : nobleRemoteCrypto,
    });
    assert.equal(opened.message.type, "offer");
    assert.equal(opened.message.devicePublicKey, golden.devicePublicKey);

    assert.throws(() => openEnrollmentFrame({
      enrollPairKey: authDerived.enrollPairKey,
      frame: { ...sealed, msgId: "33".repeat(32) },
      crypto,
    }), `${label} AAD binds msgId`);
  }

  const formatted = formatEnrollmentQrUri({
    authorizerEphemeralPub: golden.authorizerEphemeralPub,
    sessionSecret: golden.sessionSecret,
    url: "https://relay.example.com",
    machineId: golden.machineId,
    relayed: true,
  });
  assert.equal(formatted, golden.qrUri);
  const parsed = parseEnrollmentQrUri(`${golden.qrUri}&unknownExtra=ignored`);
  assert.deepEqual(parsed, {
    version: 1,
    authorizerEphemeralPub: golden.authorizerEphemeralPub,
    sessionSecret: golden.sessionSecret,
    url: "https://relay.example.com",
    machineId: golden.machineId,
    relayed: true,
  });

  for (const neg of vectors.negativeQrUris) {
    if (neg.expectedMessage) {
      assert.throws(() => parseEnrollmentQrUri(neg.uri), new RegExp(neg.expectedMessage.replace(".", "\\.")), neg.id);
    } else {
      assert.throws(() => parseEnrollmentQrUri(neg.uri), neg.id);
    }
  }
});
