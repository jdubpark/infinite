import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  hkdfSync,
  sign,
  verify,
} from "node:crypto";
import {
  isAllZeroBytes,
  isCanonicalEd25519FieldY,
  isCanonicalEd25519Scalar,
  isValidEd25519PublicKeyBytes,
  type CipherAead,
  type RemoteCryptoProvider,
} from "@infinite/remote/protocol";

const AUTH_TAG_LENGTH = 16;
const HEX_RE = /^[a-f0-9]*$/i;
const ED25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
const X25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b656e04220420", "hex");
const X25519_SPKI_PREFIX = Buffer.from("302a300506032b656e032100", "hex");

function asBuffer(bytes: Uint8Array): Buffer {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

export const nodeRemoteAead: CipherAead = {
  encrypt(key, nonce, plaintext, aad) {
    if (key.byteLength !== 32 || nonce.byteLength !== 12) {
      throw new Error("Invalid AES-256-GCM key or nonce");
    }
    const cipher = createCipheriv("aes-256-gcm", key, nonce, { authTagLength: AUTH_TAG_LENGTH });
    cipher.setAAD(aad);
    return Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
  },
  decrypt(key, nonce, ciphertext, aad) {
    if (key.byteLength !== 32 || nonce.byteLength !== 12 || ciphertext.byteLength < AUTH_TAG_LENGTH) {
      throw new Error("Invalid AES-256-GCM ciphertext or parameters");
    }
    const split = ciphertext.byteLength - AUTH_TAG_LENGTH;
    const body = ciphertext.subarray(0, split);
    const tag = ciphertext.subarray(split);
    const decipher = createDecipheriv("aes-256-gcm", key, nonce, { authTagLength: AUTH_TAG_LENGTH });
    decipher.setAAD(aad);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(body), decipher.final()]);
  },
  toHex(bytes) {
    return asBuffer(bytes).toString("hex");
  },
  fromHex(hex) {
    if (hex.length % 2 !== 0 || !HEX_RE.test(hex)) {
      throw new Error("Invalid hex string");
    }
    return Buffer.from(hex, "hex");
  },
};

export const nodeRemoteCrypto: RemoteCryptoProvider = {
  encrypt: nodeRemoteAead.encrypt,
  decrypt: nodeRemoteAead.decrypt,
  toHex: nodeRemoteAead.toHex,
  fromHex: nodeRemoteAead.fromHex,
  ed25519PublicKey(privateKeySeed) {
    if (privateKeySeed.byteLength !== 32) throw new Error("Invalid Ed25519 seed length");
    const der = Buffer.concat([ED25519_PKCS8_PREFIX, asBuffer(privateKeySeed)]);
    try {
      const priv = createPrivateKey({ key: der, format: "der", type: "pkcs8" });
      const spki = createPublicKey(priv).export({ format: "der", type: "spki" });
      return new Uint8Array(spki.subarray(ED25519_SPKI_PREFIX.length));
    } finally {
      der.fill(0);
    }
  },
  ed25519Sign(privateKeySeed, message) {
    if (privateKeySeed.byteLength !== 32) throw new Error("Invalid Ed25519 seed length");
    const der = Buffer.concat([ED25519_PKCS8_PREFIX, asBuffer(privateKeySeed)]);
    try {
      const priv = createPrivateKey({ key: der, format: "der", type: "pkcs8" });
      return new Uint8Array(sign(null, asBuffer(message), priv));
    } finally {
      der.fill(0);
    }
  },
  ed25519Verify(publicKey, message, signature) {
    if (publicKey.byteLength !== 32 || signature.byteLength !== 64) return false;
    if (!isValidEd25519PublicKeyBytes(publicKey)) return false;
    if (!isCanonicalEd25519FieldY(signature.subarray(0, 32))) return false;
    if (!isCanonicalEd25519Scalar(signature.subarray(32, 64))) return false;
    try {
      const spki = Buffer.concat([ED25519_SPKI_PREFIX, asBuffer(publicKey)]);
      const pub = createPublicKey({ key: spki, format: "der", type: "spki" });
      return verify(null, asBuffer(message), pub, asBuffer(signature));
    } catch {
      return false;
    }
  },
  isValidEd25519PublicKey(publicKey) {
    return isValidEd25519PublicKeyBytes(publicKey);
  },
  x25519PublicKey(privateKey) {
    if (privateKey.byteLength !== 32) throw new Error("Invalid X25519 private key length");
    const der = Buffer.concat([X25519_PKCS8_PREFIX, asBuffer(privateKey)]);
    try {
      const priv = createPrivateKey({ key: der, format: "der", type: "pkcs8" });
      const spki = createPublicKey(priv).export({ format: "der", type: "spki" });
      return new Uint8Array(spki.subarray(X25519_SPKI_PREFIX.length));
    } finally {
      der.fill(0);
    }
  },
  x25519SharedSecret(privateKey, peerPublicKey) {
    if (privateKey.byteLength !== 32 || peerPublicKey.byteLength !== 32) {
      throw new Error("Invalid X25519 key length");
    }
    const privDer = Buffer.concat([X25519_PKCS8_PREFIX, asBuffer(privateKey)]);
    const pubDer = Buffer.concat([X25519_SPKI_PREFIX, asBuffer(peerPublicKey)]);
    try {
      const priv = createPrivateKey({ key: privDer, format: "der", type: "pkcs8" });
      const pub = createPublicKey({ key: pubDer, format: "der", type: "spki" });
      const shared = new Uint8Array(diffieHellman({ privateKey: priv, publicKey: pub }));
      if (isAllZeroBytes(shared)) {
        shared.fill(0);
        throw new Error("Low-order X25519 public key rejected");
      }
      return shared;
    } catch {
      throw new Error("Low-order X25519 public key rejected");
    } finally {
      privDer.fill(0);
      pubDer.fill(0);
    }
  },
  sha256(data) {
    return new Uint8Array(createHash("sha256").update(asBuffer(data)).digest());
  },
  hkdfSha256(ikm, salt, info, length) {
    return new Uint8Array(hkdfSync("sha256", asBuffer(ikm), asBuffer(salt), asBuffer(info), length));
  },
};
