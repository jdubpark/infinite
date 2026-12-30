import { existsSync } from "node:fs";
import type { Express } from "express";
import { z } from "zod";
import type { Config } from "./types.js";
import { isExpoToken, PushStore } from "./push.js";
import { SealedDeviceAuditLog } from "./device-audit.js";
import { DeviceEnrollmentService } from "./device-enrollment.js";
import { HostDeviceRegistry } from "./device-registry.js";
import { createHostCliEnrollmentIpc } from "./device-routes.js";
import {
  createEphemeralHostIdentityKey,
  defaultHostKeyFile,
  ensureHostIdentityKey,
  readHostIdentityKey,
  type HostIdentityKey,
} from "./remote-host-key.js";
import { createRemoteLoopbackBridge, type RemoteLoopbackBridge } from "./remote-loopback-bridge.js";

export interface DeviceRuntime {
  readonly pushStore: PushStore;
  readonly deviceAudit: SealedDeviceAuditLog;
  readonly deviceRegistry: HostDeviceRegistry;
  readonly remoteBridge: RemoteLoopbackBridge;
  readonly hostKey?: HostIdentityKey;
  readonly enrollmentService?: DeviceEnrollmentService;
  readonly hostCliEnrollmentIpc: ReturnType<typeof createHostCliEnrollmentIpc>;
}

export function createDeviceRuntime(
  config: Config,
  key: Buffer,
  options: { onDeviceAuthChanged?: () => void; checkpointPublicKey?: string } = {},
): DeviceRuntime {
  const deviceAudit = new SealedDeviceAuditLog(config, key);
  let enrollmentService: DeviceEnrollmentService | undefined;
  let remoteBridge!: RemoteLoopbackBridge;
  let deviceRegistry!: HostDeviceRegistry;
  const activeDeviceIds = (): ReadonlySet<string> | undefined => {
    if (!deviceRegistry.refreshIfChanged() || !deviceRegistry.isHealthy()) return undefined;
    return new Set(deviceRegistry.listActive().map(device => device.id));
  };
  const pushStore = new PushStore(config.stateDir, key, {
    lifetimeDays: config.push?.registrationDays,
    devices: activeDeviceIds,
  });
  deviceRegistry = new HostDeviceRegistry(config, key, {
    audit: event => deviceAudit.append(event),
    onRevoke(deviceId) {
      remoteBridge.revokeAllForDevice(deviceId);
      pushStore.removeForDevice(deviceId);
      enrollmentService?.abortForAuthorizer(deviceId);
      options.onDeviceAuthChanged?.();
    },
  });
  remoteBridge = createRemoteLoopbackBridge(deviceRegistry);
  try {
    pushStore.migrate();
    const ids = activeDeviceIds();
    if (ids) pushStore.retainDevices(ids);
  } catch (error) {
    console.warn(`push: registrations not normalized (${(error as Error).message})`);
  }
  const hostKey = config.remote?.enabled
    ? config.keyFile && (config.remote.hostKeyFile || existsSync(defaultHostKeyFile(config)))
      ? readHostIdentityKey(config)
      : config.keyFile
        ? ensureHostIdentityKey(config)
        : createEphemeralHostIdentityKey(config.machine!.id)
    : undefined;
  enrollmentService = hostKey
    ? new DeviceEnrollmentService(config, key, deviceRegistry, hostKey, {
      audit: event => deviceAudit.append(event),
      ...(options.checkpointPublicKey ? { checkpointPublicKey: options.checkpointPublicKey } : {}),
    })
    : undefined;
  const hostCliEnrollmentIpc = createHostCliEnrollmentIpc(config, enrollmentService);
  return { pushStore, deviceAudit, deviceRegistry, remoteBridge, hostKey, enrollmentService, hostCliEnrollmentIpc };
}

export function registerPushRoutes(app: Pick<Express, "post" | "delete">, config: Config, pushStore: PushStore): void {
  app.post("/api/devices/push", (req, res) => {
    const body = z
      .object({
        token: z.string().max(200).refine(isExpoToken, "Not an Expo push token"),
        platform: z.enum(["android", "ios"]),
      })
      .strict()
      .parse(req.body);
    pushStore.add(String(res.locals.deviceId), body.token, body.platform);
    res.json({ ok: true, push: Boolean(config.push?.enabled) });
  });
  app.delete("/api/devices/push", (req, res) => {
    const body = z
      .object({ token: z.string().max(200) })
      .strict()
      .parse(req.body);
    pushStore.removeForDevice(String(res.locals.deviceId), body.token);
    res.json({ ok: true });
  });
}
