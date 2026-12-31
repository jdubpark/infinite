import { createHash, randomUUID } from "node:crypto";
import {
  normalizeWorkerControlRequest, workerControlRequestSchema,
  type ControlActor, type ControlLease, type InputControl, type WorkerRequest,
} from "./types.js";

const CONTROL_TTL_MS = 30_000;

export function validActor(actor: ControlActor | undefined): actor is ControlActor {
  return Boolean(actor && typeof actor.id === "string" && actor.id.length >= 1 && actor.id.length <= 128 &&
    typeof actor.label === "string" && actor.label.length >= 1 && actor.label.length <= 120 &&
    !/[\x00-\x1f\x7f]/.test(actor.id + actor.label));
}

export function requestDigest(request: unknown): string {
  const { actor: _actor, leaseId: _leaseId, operationIdentity: _operationIdentity, ...raw } = request as Record<string, unknown>;
  const input = typeof raw.requestId === "string" ? { ...raw, requestId: raw.requestId.toLowerCase() } : raw;
  return createHash("sha256").update(JSON.stringify(input)).digest("hex");
}

export function createWorkerControl(deps: {
  onControlChange: (lease: ControlLease | null) => void;
  getAnsweringLease: () => string | undefined;
  refuse: (code: "control-lost" | "control-busy") => never;
}) {
  let controller: { actorId: string; lease: ControlLease } | null = null;
  let changeGeneration = 0;

  const currentControl = (): ControlLease | null => {
    if (controller && controller.lease.expiresAt <= Date.now()) {
      controller = null;
      deps.onControlChange(null);
    }
    return controller?.lease ?? null;
  };

  const validateControl = (request: InputControl) => {
    if ((request.actor !== undefined && !validActor(request.actor)) ||
      (request.leaseId !== undefined && (typeof request.leaseId !== "string" || request.leaseId.length > 80)))
      throw new Error("Invalid session control");
  };

  const changeControl = (rawRequest: Extract<WorkerRequest, { op: "control" }>): ControlLease | null => {
    const normalized = normalizeWorkerControlRequest(rawRequest);
    if ((normalized.action === "renew" || normalized.action === "release") && normalized.leaseId === undefined && validActor(normalized.actor) && (normalized as { takeover?: unknown }).takeover === undefined) deps.refuse("control-lost");
    const parsed = workerControlRequestSchema.safeParse(normalized);
    if (!parsed.success) throw new Error("Invalid session control");
    const request = parsed.data;
    const active = currentControl();
    const owns = active && controller?.actorId === request.actor.id && active.id === request.leaseId;
    const reconnecting = active && controller?.actorId === request.actor.id && request.leaseId === undefined;
    if (request.action === "claim") {
      if (active && !owns && !reconnecting && !request.takeover) deps.refuse("control-busy");
      if (!active || reconnecting || request.takeover) {
        controller = {
          actorId: request.actor.id,
          lease: { id: randomUUID(), label: request.actor.label, expiresAt: Date.now() + CONTROL_TTL_MS },
        };
        changeGeneration++;
      } else controller!.lease.expiresAt = Date.now() + CONTROL_TTL_MS;
    } else {
      if (!owns) deps.refuse("control-lost");
      if (request.action === "release") {
        controller = null;
        if (request.leaseId !== deps.getAnsweringLease()) changeGeneration++;
      } else controller!.lease.expiresAt = Date.now() + CONTROL_TTL_MS;
    }
    const next = controller?.lease ?? null;
    deps.onControlChange(next);
    return next;
  };

  const checkControl = (request: InputControl) => {
    validateControl(request);
    const active = currentControl();
    if (request.leaseId !== undefined) {
      if (!request.actor || !active || active.id !== request.leaseId || controller?.actorId !== request.actor.id)
        deps.refuse("control-lost");
    } else if (active) deps.refuse("control-busy");
  };

  const refreshControl = (request: InputControl) => {
    if (currentControl() && controller && request.leaseId === controller.lease.id && request.actor?.id === controller.actorId)
      controller.lease.expiresAt = Date.now() + CONTROL_TTL_MS;
  };

  const clearIfActor = (actorId: string) => {
    if (controller?.actorId !== actorId) return;
    controller = null;
    changeGeneration++;
    deps.onControlChange(null);
  };

  return {
    currentControl,
    changeControl,
    checkControl,
    refreshControl,
    clearIfActor,
    clear: () => { controller = null; },
    generation: () => changeGeneration,
  };
}
