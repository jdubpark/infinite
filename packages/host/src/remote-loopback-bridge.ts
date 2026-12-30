import { randomBytes } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { ProtocolVersion } from "@infinite/remote/protocol";
import type { PairedDevice } from "./device-control.js";
import type { HostDeviceRegistry } from "./device-registry.js";

export interface RemoteSessionPrincipal {
  readonly capability: string;
  readonly deviceId: string;
  readonly protocolVersion: ProtocolVersion;
}

export interface RemoteLoopbackBridge {
  openSession(deviceId: string, protocolVersion: ProtocolVersion): string;
  resolve(capability: string): PairedDevice | undefined;
  revokeSession(capability: string): void;
  revokeAllForDevice(deviceId: string): void;
  authenticateLoopbackHeader(req: IncomingMessage): PairedDevice | undefined;
  authenticateLoopbackTerminal(req: IncomingMessage, remoteCapability: string): PairedDevice | undefined;
}

const LOOPBACK_ADDRESSES = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);
const CAPABILITY_HEADER = /^InfiniteRemote ([A-Za-z0-9_-]{32,128})$/;

export function isLoopbackAddress(address: string | undefined): boolean {
  return typeof address === "string" && LOOPBACK_ADDRESSES.has(address);
}

export function createRemoteLoopbackBridge(registry: Pick<HostDeviceRegistry, "findById">): RemoteLoopbackBridge {
  const sessions = new Map<string, RemoteSessionPrincipal>();
  const resolve = (capability: string): PairedDevice | undefined => {
    const principal = sessions.get(capability);
    if (!principal) return undefined;
    return registry.findById(principal.deviceId);
  };
  return {
    openSession(deviceId, protocolVersion) {
      const capability = randomBytes(32).toString("base64url");
      sessions.set(capability, { capability, deviceId, protocolVersion });
      return capability;
    },
    resolve,
    revokeSession(capability) {
      sessions.delete(capability);
    },
    revokeAllForDevice(deviceId) {
      for (const [cap, principal] of sessions) {
        if (principal.deviceId === deviceId) sessions.delete(cap);
      }
    },
    authenticateLoopbackHeader(req) {
      const match = req.headers.authorization?.match(CAPABILITY_HEADER);
      if (!match) return undefined;
      if (!isLoopbackAddress(req.socket.remoteAddress) || req.headers.origin !== undefined) return undefined;
      return resolve(match[1]);
    },
    authenticateLoopbackTerminal(req, remoteCapability) {
      if (!/^[A-Za-z0-9_-]{32,128}$/.test(remoteCapability)) return undefined;
      if (!isLoopbackAddress(req.socket.remoteAddress) || req.headers.origin !== undefined) return undefined;
      return resolve(remoteCapability);
    },
  };
}
