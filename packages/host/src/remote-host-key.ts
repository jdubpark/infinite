import { randomBytes } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  ed25519PublicKeyFromSeed,
  generateEd25519KeyPair,
  HEX_32,
  isValidEd25519PublicKeyHex,
  LOWER_UUID,
  type RemoteCryptoProvider,
} from "@infinite/remote/protocol";
import { assertPrivateCredentialFile } from "./config.js";
import { nodeRemoteCrypto } from "./remote-crypto.js";
import type { Config } from "./types.js";

export interface HostIdentityKey {
  version: 2;
  machineId: string;
  publicKey: string;
  privateKeySeed: string;
  createdAt: string;
}

const HOST_KEY_MESSAGE =
  "Remote host identity key must be an absolute private 0600 file outside stateDir, runDir, socketDir, and project workspaces";

export function defaultHostKeyFile(config: Pick<Config, "keyFile" | "remote">): string {
  return config.remote?.hostKeyFile ?? join(dirname(config.keyFile), "remote-host-ed25519.key");
}

export function validateHostIdentityKey(
  raw: unknown,
  expectedMachineId: string,
  crypto: RemoteCryptoProvider = nodeRemoteCrypto,
): HostIdentityKey {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Invalid remote host identity key");
  }
  const value = raw as Record<string, unknown>;
  if (
    Object.keys(value).length !== 5
    || value.version !== 2
    || typeof value.machineId !== "string"
    || !LOWER_UUID.test(value.machineId)
    || value.machineId !== expectedMachineId.toLowerCase()
    || typeof value.publicKey !== "string"
    || !HEX_32.test(value.publicKey)
    || typeof value.privateKeySeed !== "string"
    || !HEX_32.test(value.privateKeySeed)
    || typeof value.createdAt !== "string"
    || !Number.isFinite(Date.parse(value.createdAt))
  ) {
    throw new Error("Invalid remote host identity key schema or machine binding");
  }
  if (!isValidEd25519PublicKeyHex(value.publicKey, crypto)) {
    throw new Error("Remote host identity public key is invalid or small-order");
  }
  if (ed25519PublicKeyFromSeed(value.privateKeySeed, crypto) !== value.publicKey) {
    throw new Error("Remote host identity keypair mismatch");
  }
  return value as unknown as HostIdentityKey;
}

export function readHostIdentityKey(config: Config, crypto: RemoteCryptoProvider = nodeRemoteCrypto): HostIdentityKey {
  const machineId = config.machine?.id;
  if (!machineId || !LOWER_UUID.test(machineId.toLowerCase())) {
    throw new Error("Remote host identity key requires a stable machine identifier");
  }
  const file = defaultHostKeyFile(config);
  assertPrivateCredentialFile(config, file, HOST_KEY_MESSAGE);
  const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
  return validateHostIdentityKey(parsed, machineId.toLowerCase(), crypto);
}

export function ensureHostIdentityKey(config: Config, crypto: RemoteCryptoProvider = nodeRemoteCrypto): HostIdentityKey {
  const machineId = config.machine?.id;
  if (!machineId || !LOWER_UUID.test(machineId.toLowerCase())) {
    throw new Error("Remote host identity key requires a stable machine identifier");
  }
  const file = defaultHostKeyFile(config);
  if (existsSync(file)) return readHostIdentityKey(config, crypto);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const pair = generateEd25519KeyPair(n => randomBytes(n), crypto);
  const record: HostIdentityKey = {
    version: 2,
    machineId: machineId.toLowerCase(),
    publicKey: pair.publicKey,
    privateKeySeed: pair.privateKeySeed,
    createdAt: new Date().toISOString(),
  };
  try {
    const fd = openSync(file, "wx", 0o600);
    try {
      const bytes = Buffer.from(JSON.stringify(record, null, 2) + "\n", "utf8");
      let offset = 0;
      while (offset < bytes.length) offset += writeSync(fd, bytes, offset);
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  return readHostIdentityKey(config, crypto);
}

export function createEphemeralHostIdentityKey(
  machineId: string,
  crypto: RemoteCryptoProvider = nodeRemoteCrypto,
): HostIdentityKey {
  const pair = generateEd25519KeyPair(n => randomBytes(n), crypto);
  return {
    version: 2,
    machineId: machineId.toLowerCase(),
    publicKey: pair.publicKey,
    privateKeySeed: pair.privateKeySeed,
    createdAt: new Date().toISOString(),
  };
}
