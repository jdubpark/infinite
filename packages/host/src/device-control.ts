import { createHash } from "node:crypto";
import type { ProtocolVersion } from "@infinite/remote/protocol";
import type { ControlActor, Role } from "./types.js";

export interface PairedDevice {
  id: string;
  label: string;
  role: Role;
  hash?: string;
  publicKey?: string;
  minProtocolVersion?: ProtocolVersion;
  directOnly?: boolean;
  createdAt?: string;
  enrolledVia?: "cli" | "ticket" | "v1-upgrade";
  ticketId?: string;
}

export function devicePrincipalKey(device: PairedDevice): string {
  if (device.hash) return device.hash;
  if (device.publicKey) return `ed25519:${device.publicKey}`;
  return `device:${device.id}`;
}

export function controlActor(device: PairedDevice, instance: string): ControlActor {
  return {
    id: createHash("sha256").update(`${devicePrincipalKey(device)}\0${instance}`).digest("hex"),
    label: device.label.replace(/[\x00-\x1f\x7f-\x9f]/g, " ").trim().slice(0, 120) || "Paired device",
  };
}
