import {
  ENROLL_DEDUP_CAP,
  ENROLL_DEDUP_TTL_MS,
  ENROLL_MAX_FRAME_BYTES,
  ENROLL_MAX_FRAMES_PER_CONN,
  parseEnrollmentWireFrame,
  type EnrollmentSendFrame,
  type EnrollmentWireFrame,
} from "@infinite/remote/enrollment";
import type { DeviceEnrollmentService } from "./device-enrollment.js";

export interface EnrollmentChannel {
  receive(text: string): void;
  close(): void;
}

interface SubscriberHandle {
  sessionId: string;
  subscriberPub: string;
  send: (text: string) => boolean;
  close: () => void;
}

interface SessionSlot {
  authorizer?: SubscriberHandle;
  target?: SubscriberHandle;
  pendingForAuthorizer?: string;
  pendingForTarget?: string;
  finalDelivered?: boolean;
}

export class EnrollmentMailbox {
  private readonly service: DeviceEnrollmentService;
  private readonly now: () => number;
  private readonly sessions = new Map<string, SessionSlot>();
  private readonly dedup = new Map<string, number>();

  constructor(service: DeviceEnrollmentService, options: { now?: () => number } = {}) {
    this.service = service;
    this.now = options.now ?? (() => Date.now());
  }

  private admitMsgId(msgId: string): boolean {
    const current = this.now();
    for (const [id, seenAt] of this.dedup) {
      if (current - seenAt >= ENROLL_DEDUP_TTL_MS) this.dedup.delete(id);
    }
    if (this.dedup.has(msgId)) return false;
    if (this.dedup.size >= ENROLL_DEDUP_CAP) return false;
    this.dedup.set(msgId, current);
    return true;
  }

  private unregister(handle: SubscriberHandle): void {
    const slot = this.sessions.get(handle.sessionId);
    if (!slot) return;
    if (slot.authorizer === handle) slot.authorizer = undefined;
    if (slot.target === handle) slot.target = undefined;
    if (!slot.authorizer && !slot.target) this.sessions.delete(handle.sessionId);
  }

  attach(send: (text: string) => boolean, terminate: () => void): EnrollmentChannel {
    let closed = false;
    let frames = 0;
    let subscribed: SubscriberHandle | undefined;
    let deadline: ReturnType<typeof setTimeout> | undefined;

    const close = () => {
      if (closed) return;
      closed = true;
      clearTimeout(deadline);
      if (subscribed) {
        this.unregister(subscribed);
        subscribed = undefined;
      }
      terminate();
    };

    const armDeadline = (expiresAt: number) => {
      clearTimeout(deadline);
      const remaining = Math.max(0, expiresAt - this.now());
      deadline = setTimeout(close, remaining);
      deadline.unref();
    };

    const forwardSend = (frame: EnrollmentSendFrame, rawText: string) => {
      const ticket = this.service.getMailboxTicketBySessionId(frame.sessionId);
      if (!ticket) {
        close();
        return;
      }
      armDeadline(ticket.expiresAt);
      const isActive = ticket.state === "waiting-offer" || ticket.state === "offer-locked";
      const toAuthorizer = frame.recipientPub === ticket.authorizerEphemeralPub;
      const fromAuthorizer = frame.senderPub === ticket.authorizerEphemeralPub;
      if (toAuthorizer === fromAuthorizer) return;
      if (!isActive) {
        const slot = this.sessions.get(frame.sessionId);
        if (
          !fromAuthorizer
          || !slot
          || subscribed !== slot.authorizer
          || !ticket.lockedTargetEphemeralPub
          || frame.recipientPub !== ticket.lockedTargetEphemeralPub
          || slot.finalDelivered
        ) {
          close();
          return;
        }
        if (!this.admitMsgId(frame.msgId)) {
          close();
          return;
        }
        slot.finalDelivered = true;
        const targetHandle = slot.target;
        const authHandle = slot.authorizer;
        if (targetHandle && targetHandle.subscriberPub === frame.recipientPub) {
          if (!targetHandle.send(rawText)) targetHandle.close();
        }
        setTimeout(() => {
          authHandle?.close();
          targetHandle?.close();
        }, 50).unref();
        return;
      }
      if (!this.admitMsgId(frame.msgId)) return;
      if (toAuthorizer) {
        const locked = this.service.lockOffer(frame.sessionId, frame.senderPub);
        if (!locked) return;
        const slot = this.sessions.get(frame.sessionId);
        if (slot?.authorizer) {
          if (!slot.authorizer.send(rawText)) slot.authorizer.close();
        } else {
          const next = slot ?? {};
          next.pendingForAuthorizer = rawText;
          this.sessions.set(frame.sessionId, next);
        }
        return;
      }
      if (ticket.lockedTargetEphemeralPub && frame.recipientPub !== ticket.lockedTargetEphemeralPub) return;
      const slot = this.sessions.get(frame.sessionId);
      if (slot?.target && slot.target.subscriberPub === frame.recipientPub) {
        if (!slot.target.send(rawText)) slot.target.close();
      } else {
        const next = slot ?? {};
        next.pendingForTarget = rawText;
        this.sessions.set(frame.sessionId, next);
      }
    };

    const receive = (text: string) => {
      if (closed) return;
      if (Buffer.byteLength(text, "utf8") > ENROLL_MAX_FRAME_BYTES) {
        close();
        return;
      }
      if (++frames > ENROLL_MAX_FRAMES_PER_CONN) {
        close();
        return;
      }
      let frame: EnrollmentWireFrame;
      try {
        frame = parseEnrollmentWireFrame(JSON.parse(text));
      } catch {
        close();
        return;
      }
      if (frame.type === "enroll-subscribe") {
        const ticket = this.service.getActiveTicketBySessionId(frame.sessionId);
        if (!ticket) {
          close();
          return;
        }
        armDeadline(ticket.expiresAt);
        const isAuthorizer = frame.subscriberPub === ticket.authorizerEphemeralPub;
        if (!isAuthorizer && ticket.lockedTargetEphemeralPub && ticket.lockedTargetEphemeralPub !== frame.subscriberPub) {
          close();
          return;
        }
        const slot = this.sessions.get(frame.sessionId) ?? {};
        const handle: SubscriberHandle = {
          sessionId: frame.sessionId,
          subscriberPub: frame.subscriberPub,
          send,
          close,
        };
        if (isAuthorizer) {
          if (slot.authorizer && slot.authorizer !== handle) {
            close();
            return;
          }
          slot.authorizer = handle;
          subscribed = handle;
          this.sessions.set(frame.sessionId, slot);
          if (slot.pendingForAuthorizer) {
            const pending = slot.pendingForAuthorizer;
            slot.pendingForAuthorizer = undefined;
            if (!send(pending)) close();
          }
        } else {
          if (slot.target && slot.target !== handle) {
            close();
            return;
          }
          slot.target = handle;
          subscribed = handle;
          this.sessions.set(frame.sessionId, slot);
          if (slot.pendingForTarget) {
            const pending = slot.pendingForTarget;
            slot.pendingForTarget = undefined;
            if (!send(pending)) close();
          }
        }
        return;
      }
      forwardSend(frame, text);
    };

    return { receive, close };
  }

  closeAll(): void {
    for (const slot of [...this.sessions.values()]) {
      slot.authorizer?.close();
      slot.target?.close();
    }
    this.sessions.clear();
    this.dedup.clear();
  }
}
