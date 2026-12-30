import { randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { dirname, join } from "node:path";
import type express from "express";
import { z } from "zod";
import { HEX_32, HEX_64, LOWER_UUID } from "@infinite/remote/protocol";
import { EnrollmentError, type DeviceEnrollmentService } from "./device-enrollment.js";
import { HostDeviceRegistryError, type HostDeviceRegistry } from "./device-registry.js";
import type { HostIdentityKey } from "./remote-host-key.js";
import { isLoopbackAddress } from "./remote-loopback-bridge.js";
import type { Config, Role } from "./types.js";

const HOST_CLI_IPC_PREFIX = "InfiniteHostCli ";
const HOST_CLI_IPC_FILENAME = "host-cli-enrollment.json";

const upgradeV2BodySchema = z.object({
  requestId: z.string().regex(LOWER_UUID),
  publicKey: z.string().regex(HEX_32),
  signature: z.string().regex(HEX_64),
}).strict();

const createEnrollmentBodySchema = z.object({
  requestId: z.string().regex(LOWER_UUID),
  role: z.enum(["owner", "controller", "viewer"]),
  label: z.string().trim().min(1).max(80).regex(/^[^\x00-\x1f\x7f-\x9f]+$/),
  sessionId: z.string().regex(HEX_32),
  authorizerEphemeralPub: z.string().regex(HEX_32),
}).strict();

const commitEnrollmentBodySchema = z.object({
  requestId: z.string().regex(LOWER_UUID),
  sessionId: z.string().regex(HEX_32),
  deviceId: z.string().regex(LOWER_UUID),
  devicePublicKey: z.string().regex(HEX_32),
  transcriptHash: z.string().regex(HEX_32),
  targetCommitSig: z.string().regex(HEX_64),
}).strict();

const abortEnrollmentBodySchema = z.object({
  reason: z.enum(["sas_mismatch", "user_denied", "timeout", "protocol_error"]),
}).strict();

export interface HostCliEnrollmentEndpoint {
  origin: string;
  token: string;
  pid: number;
}

export function hostCliEnrollmentIpcPath(config: Pick<Config, "runDir">): string {
  return join(config.runDir, HOST_CLI_IPC_FILENAME);
}

export function readHostCliEnrollmentEndpoint(config: Pick<Config, "runDir">): HostCliEnrollmentEndpoint {
  const file = hostCliEnrollmentIpcPath(config);
  if (!existsSync(file)) {
    throw new Error("Host API is not running. Start `infinite serve` before running interactive device enrollment.");
  }
  if (process.platform !== "win32" && (statSync(file).mode & 0o077) !== 0) {
    throw new Error("Host CLI enrollment IPC file must be private (mode 0600)");
  }
  const parsed = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  if (
    typeof parsed.origin !== "string"
    || !/^http:\/\/127\.0\.0\.1:\d+$/.test(parsed.origin)
    || typeof parsed.token !== "string"
    || !HEX_32.test(parsed.token)
    || typeof parsed.pid !== "number"
  ) {
    throw new Error("Invalid host CLI enrollment IPC endpoint");
  }
  return { origin: parsed.origin, token: parsed.token, pid: parsed.pid };
}

function sendDeviceError(res: express.Response, error: unknown): boolean {
  if (error instanceof HostDeviceRegistryError || error instanceof EnrollmentError) {
    res.status(error.status).json({ error: error.message, code: error.code });
    return true;
  }
  return false;
}

export function createHostCliEnrollmentIpc(
  config: Config,
  enrollment?: DeviceEnrollmentService,
): {
  authorize(req: express.Request): boolean;
  registerRoutes(app: express.Express): void;
  publishListening(address: string | AddressInfo | null): void;
  cleanup(): void;
} {
  const tokenHex = randomBytes(32).toString("hex");
  const tokenBuf = Buffer.from(tokenHex, "hex");
  const file = hostCliEnrollmentIpcPath(config);
  let published = false;

  const authorize = (req: express.Request): boolean => {
    if (!enrollment) return false;
    if (req.headers.origin !== undefined) return false;
    if (!isLoopbackAddress(req.socket?.remoteAddress)) return false;
    const header = req.headers.authorization;
    if (typeof header !== "string" || !header.startsWith(HOST_CLI_IPC_PREFIX)) return false;
    const candidate = header.slice(HOST_CLI_IPC_PREFIX.length).trim();
    if (!HEX_32.test(candidate)) return false;
    return timingSafeEqual(Buffer.from(candidate, "hex"), tokenBuf);
  };

  const guard: express.RequestHandler = (req, res, next) => {
    if (!authorize(req)) {
      return void res.status(401).json({ error: "Host CLI enrollment authorization failed" });
    }
    next();
  };

  return {
    authorize,
    registerRoutes(app: express.Express) {
      app.post("/api/internal/host-cli/enrollments", guard, (req, res) => {
        if (!enrollment) {
          return void res.status(409).json({ error: "Device enrollment requires remote access to be enabled", code: "enrollment-unavailable" });
        }
        try {
          const body = createEnrollmentBodySchema.parse(req.body);
          res.status(201).json(enrollment.createTicket(body, "host-cli"));
        } catch (error) {
          if (!sendDeviceError(res, error)) throw error;
        }
      });

      app.get("/api/internal/host-cli/enrollments/:ticketId", guard, (req, res) => {
        if (!enrollment) {
          return void res.status(409).json({ error: "Device enrollment requires remote access to be enabled", code: "enrollment-unavailable" });
        }
        try {
          const ticketId = z.string().regex(LOWER_UUID).parse(req.params.ticketId);
          res.json(enrollment.getTicketStatus(ticketId, "host-cli"));
        } catch (error) {
          if (!sendDeviceError(res, error)) throw error;
        }
      });

      app.post("/api/internal/host-cli/enrollments/:ticketId/commit", guard, (req, res) => {
        if (!enrollment) {
          return void res.status(409).json({ error: "Device enrollment requires remote access to be enabled", code: "enrollment-unavailable" });
        }
        try {
          const ticketId = z.string().regex(LOWER_UUID).parse(req.params.ticketId);
          const body = commitEnrollmentBodySchema.parse(req.body);
          res.json(enrollment.commitTicket(ticketId, body, "host-cli"));
        } catch (error) {
          if (!sendDeviceError(res, error)) throw error;
        }
      });

      app.post("/api/internal/host-cli/enrollments/:ticketId/abort", guard, (req, res) => {
        if (!enrollment) {
          return void res.status(409).json({ error: "Device enrollment requires remote access to be enabled", code: "enrollment-unavailable" });
        }
        try {
          const ticketId = z.string().regex(LOWER_UUID).parse(req.params.ticketId);
          const body = abortEnrollmentBodySchema.parse(req.body);
          const status = enrollment.abortTicket(ticketId, body.reason, "host-cli");
          res.json({ aborted: true, ticketId: status.ticketId, state: status.state });
        } catch (error) {
          if (!sendDeviceError(res, error)) throw error;
        }
      });
    },
    publishListening(address: string | AddressInfo | null) {
      if (!enrollment || !address || typeof address === "string") return;
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
      writeFileSync(
        file,
        JSON.stringify({ origin: `http://127.0.0.1:${address.port}`, token: tokenHex, pid: process.pid }) + "\n",
        { mode: 0o600 },
      );
      published = true;
    },
    cleanup() {
      if (!published) return;
      published = false;
      try {
        if (existsSync(file)) unlinkSync(file);
      } catch {}
    },
  };
}

export function registerDeviceRoutes(
  app: express.Express,
  deps: {
    config: Config;
    registry: HostDeviceRegistry;
    hostKey?: HostIdentityKey;
    enrollment?: DeviceEnrollmentService;
    requireRole: (roles: Role[]) => express.RequestHandler;
  },
): void {
  const { config, registry, hostKey, enrollment, requireRole } = deps;

  app.get("/api/devices", requireRole(["owner"]), (_req, res) => {
    try {
      registry.refreshIfChanged();
      if (!registry.isHealthy()) {
        return void res.status(503).json({ error: "Device registry unavailable", code: "corrupt-registry" });
      }
      const devices = registry.listActive().map(device => ({
        id: device.id,
        label: device.label,
        role: device.role,
        minProtocolVersion: device.minProtocolVersion ?? 1,
        hasPublicKey: Boolean(device.publicKey),
        ...(device.publicKey ? { publicKey: device.publicKey } : {}),
        ...(device.createdAt ? { createdAt: device.createdAt } : {}),
        ...(device.enrolledVia ? { enrolledVia: device.enrolledVia } : {}),
      }));
      res.json({ devices });
    } catch (error) {
      if (!sendDeviceError(res, error)) throw error;
    }
  });

  app.delete("/api/devices/:deviceId", requireRole(["owner"]), (req, res) => {
    try {
      const targetId = String(req.params.deviceId);
      registry.revokeDevice(targetId, String(res.locals.deviceId), "device");
      res.json({ revoked: true, deviceId: targetId });
    } catch (error) {
      if (!sendDeviceError(res, error)) throw error;
    }
  });

  app.post("/api/devices/self/upgrade-v2", (req, res) => {
    if (!hostKey) {
      return void res.status(409).json({ error: "Remote v2 transport is not enabled on this host", code: "remote-v2-unavailable" });
    }
    try {
      const body = upgradeV2BodySchema.parse(req.body);
      const upgraded = registry.upgradeV1Device({
        deviceId: String(res.locals.deviceId),
        machineId: hostKey.machineId,
        requestId: body.requestId,
        publicKey: body.publicKey,
        signature: body.signature,
      });
      res.json({
        deviceId: upgraded.deviceId,
        machineId: upgraded.machineId,
        hostPublicKey: hostKey.publicKey,
        ...(config.remote?.checkpointPublicKey ? { checkpointPublicKey: config.remote.checkpointPublicKey } : {}),
        minProtocolVersion: upgraded.minProtocolVersion,
      });
    } catch (error) {
      if (!sendDeviceError(res, error)) throw error;
    }
  });

  app.post("/api/devices/enrollments", requireRole(["owner"]), (req, res) => {
    if (!enrollment) {
      return void res.status(409).json({ error: "Device enrollment requires remote access to be enabled", code: "enrollment-unavailable" });
    }
    try {
      const body = createEnrollmentBodySchema.parse(req.body);
      const ticket = enrollment.createTicket(body, String(res.locals.deviceId));
      res.status(201).json(ticket);
    } catch (error) {
      if (!sendDeviceError(res, error)) throw error;
    }
  });

  app.get("/api/devices/enrollments/:ticketId", requireRole(["owner"]), (req, res) => {
    if (!enrollment) {
      return void res.status(409).json({ error: "Device enrollment requires remote access to be enabled", code: "enrollment-unavailable" });
    }
    try {
      const ticketId = z.string().regex(LOWER_UUID).parse(req.params.ticketId);
      res.json(enrollment.getTicketStatus(ticketId, String(res.locals.deviceId)));
    } catch (error) {
      if (!sendDeviceError(res, error)) throw error;
    }
  });

  app.post("/api/devices/enrollments/:ticketId/commit", requireRole(["owner"]), (req, res) => {
    if (!enrollment) {
      return void res.status(409).json({ error: "Device enrollment requires remote access to be enabled", code: "enrollment-unavailable" });
    }
    try {
      const ticketId = z.string().regex(LOWER_UUID).parse(req.params.ticketId);
      const body = commitEnrollmentBodySchema.parse(req.body);
      res.json(enrollment.commitTicket(ticketId, body, String(res.locals.deviceId)));
    } catch (error) {
      if (!sendDeviceError(res, error)) throw error;
    }
  });

  app.post("/api/devices/enrollments/:ticketId/abort", requireRole(["owner"]), (req, res) => {
    if (!enrollment) {
      return void res.status(409).json({ error: "Device enrollment requires remote access to be enabled", code: "enrollment-unavailable" });
    }
    try {
      const ticketId = z.string().regex(LOWER_UUID).parse(req.params.ticketId);
      const body = abortEnrollmentBodySchema.parse(req.body);
      const status = enrollment.abortTicket(ticketId, body.reason, String(res.locals.deviceId));
      res.json({ aborted: true, ticketId: status.ticketId, state: status.state });
    } catch (error) {
      if (!sendDeviceError(res, error)) throw error;
    }
  });
}
