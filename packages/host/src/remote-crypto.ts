import { createCipheriv, createDecipheriv } from "node:crypto";
import type { CipherAead } from "@infinite/remote/protocol";

const AUTH_TAG_LENGTH = 16;
const HEX_RE = /^[a-f0-9]*$/i;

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
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("hex");
  },
  fromHex(hex) {
    if (hex.length % 2 !== 0 || !HEX_RE.test(hex)) {
      throw new Error("Invalid hex string");
    }
    return Buffer.from(hex, "hex");
  },
};
