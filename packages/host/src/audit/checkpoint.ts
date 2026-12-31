import { createPrivateKey, createPublicKey, sign, verify, type KeyObject } from "node:crypto";
import { checkpointSigningMessage, type AuditCheckpoint, type SignedCheckpoint } from "@infinite/remote";
import { deriveEvidenceKey } from "../evidence/crypto.js";

const ED25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");

export class CheckpointSigner {
  private readonly privateKey: KeyObject;
  private readonly publicKeyObject: KeyObject;
  readonly publicKey: string;
  readonly publicKeyHex: string;
  private cachedKey: string | undefined;
  private cached: SignedCheckpoint | undefined;

  constructor(vaultKey: Buffer) {
    if (!Buffer.isBuffer(vaultKey) || vaultKey.length !== 32) {
      throw new TypeError("CheckpointSigner requires a 32-byte vault key");
    }
    const seed = deriveEvidenceKey(vaultKey, "audit-signing");
    this.privateKey = createPrivateKey({
      key: Buffer.concat([ED25519_PKCS8_PREFIX, seed]),
      format: "der",
      type: "pkcs8",
    });
    seed.fill(0);
    this.publicKeyObject = createPublicKey(this.privateKey);
    const spki = this.publicKeyObject.export({ format: "der", type: "spki" });
    const rawPublic = spki.subarray(spki.length - 32);
    this.publicKey = rawPublic.toString("base64url");
    this.publicKeyHex = rawPublic.toString("hex");
  }

  sign(checkpoint: AuditCheckpoint): SignedCheckpoint {
    const cacheKey = `${checkpoint.instanceId}:${checkpoint.restoreEpoch}:${checkpoint.seq}:${checkpoint.haltRevision}:${checkpoint.haltEpochRevision}:${checkpoint.state}`;
    if (this.cached && this.cachedKey === cacheKey
      && this.cached.checkpoint.headHash === checkpoint.headHash
      && this.cached.checkpoint.haltDigest === checkpoint.haltDigest
      && this.cached.checkpoint.haltEpochDigest === checkpoint.haltEpochDigest) {
      return this.cached;
    }
    const message = Buffer.from(checkpointSigningMessage(checkpoint));
    const signature = sign(null, message, this.privateKey).toString("base64url");
    const signed: SignedCheckpoint = {
      checkpoint,
      signature,
      publicKey: this.publicKey,
    };
    this.cachedKey = cacheKey;
    this.cached = signed;
    return signed;
  }

  verifyOwn(signed: SignedCheckpoint): boolean {
    if (!signed || signed.publicKey !== this.publicKey) return false;
    try {
      const sig = Buffer.from(signed.signature, "base64url");
      if (sig.length !== 64 || sig.toString("base64url") !== signed.signature) return false;
      const message = Buffer.from(checkpointSigningMessage(signed.checkpoint));
      return verify(null, message, this.publicKeyObject, sig);
    } catch {
      return false;
    }
  }
}

export function signCheckpointWithSeed(seed: Buffer, checkpoint: AuditCheckpoint): SignedCheckpoint {
  if (!Buffer.isBuffer(seed) || seed.length !== 32) throw new TypeError("Ed25519 seed must be 32 bytes");
  const privateKey = createPrivateKey({
    key: Buffer.concat([ED25519_PKCS8_PREFIX, seed]),
    format: "der",
    type: "pkcs8",
  });
  const spki = createPublicKey(privateKey).export({ format: "der", type: "spki" });
  const publicKey = spki.subarray(spki.length - 32).toString("base64url");
  const signature = sign(null, Buffer.from(checkpointSigningMessage(checkpoint)), privateKey).toString("base64url");
  return { checkpoint, signature, publicKey };
}
