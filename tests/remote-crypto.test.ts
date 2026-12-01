import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import {
  acceptServerHello,
  createCipherChannel,
  createClientHello,
  createServerHello,
  tokenKey,
  type CipherAead,
} from "@infinite/remote/protocol";
import { nodeRemoteAead } from "../packages/host/src/remote-crypto.js";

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
