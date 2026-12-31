import { NOOP_TRACER, type ConformanceTracer } from "../conformance/trace.js";
import type { AnswerResult } from "@infinite/attention";
import type { Event, Receipt } from "../types.js";
import type { FrameReceipt } from "./link-client.js";

export type StoredReceipt = Receipt & { digest: string; result?: AnswerResult };
type Append = (type: Event["type"], data: Event["data"]) => Event;
type Delivery = {
  receipt: StoredReceipt;
  message?: string;
  frame?: number;
  final?: boolean;
};

function record(
  append: Append,
  { receipt, frame, final, message }: Delivery,
  state: Receipt["state"],
  retired = false,
  tracer: ConformanceTracer = NOOP_TRACER,
  sessionId = "sprite-session",
) {
  const event = append("input-result", {
    requestId: receipt.requestId, state, spriteFrame: frame, spriteFinal: final,
    ...(retired ? { spriteRetired: true } : {}),
    ...(receipt.result !== undefined ? { result: receipt.result } : {}),
    ...(state === "delivered" && message !== undefined ? { message } : {}),
  });
  receipt.seq = event.seq;
  receipt.state = state;
  if (tracer.enabled) tracer.record("sprite-ownership", sessionId, "sprite.input-result", {
    requestId: receipt.requestId,
    state: state === "delivered" ? "delivered" : "uncertain",
    frame: frame ?? null,
    retired,
  });
}

export function spriteKeyEcho(before: string, after: string, key: string) {
  return after.startsWith(before) && after.slice(before.length).replace(/^ +/, "") === key;
}

export function lookupExistingReceipt(
  receipts: ReadonlyMap<string, StoredReceipt>,
  request: { requestId: string; op: string },
  digest: string,
  retryStop: (id: string) => boolean,
  onConflict: (message: string) => never = message => { throw new Error(message); },
): StoredReceipt | undefined {
  const reqId = request.requestId.toLowerCase();
  const previous = receipts.get(reqId) ?? receipts.get(request.requestId);
  if (!previous) return undefined;
  if (previous.digest !== digest) onConflict("Request ID already belongs to different input");
  if (request.op !== "stop" || !retryStop(reqId)) return previous;
  return undefined;
}

export class SpriteInputs {
  readonly receipts = new Map<string, StoredReceipt>();
  private readonly restored = new Map<string, Delivery>();
  private readonly stops = new Set<string>();
  private stopSeen = false;
  private readonly waiting = new Set<() => void>();
  private readonly tracer: ConformanceTracer;
  private readonly sessionId: string;
  private readonly epoch: number;

  constructor(tracer: ConformanceTracer = NOOP_TRACER, sessionId = "sprite-session", epoch = 1) {
    this.tracer = tracer;
    this.sessionId = sessionId;
    this.epoch = epoch;
  }

  hasStop() { return this.stopSeen; }

  offline() {
    for (const release of this.waiting) release();
  }

  restore({ type, data, seq }: Event, digest: (data: Event["data"]) => string) {
    const { requestId: rawRequestId, spriteFrame, result } = data;
    if (typeof rawRequestId !== "string") return;
    const requestId = rawRequestId.toLowerCase();
    if (type === "input-intent") {
      const receipt: StoredReceipt = {
        requestId, seq, state: "uncertain",
        digest: typeof data.spriteDigest === "string" ? data.spriteDigest : data.op === "answer" ? "" : digest(data),
      };
      const message = data.op === "input" && data.submit && typeof data.text === "string" ? data.text : undefined;
      this.receipts.set(requestId, receipt);
      this.restored.set(requestId, { receipt, message });
      if (data.op === "stop") {
        this.stops.add(requestId);
        this.stopSeen = true;
      }
      if (this.tracer.enabled) this.tracer.record("sprite-ownership", this.sessionId, "sprite.input-restored", {
        requestId, state: "uncertain", frame: null, final: false,
      });
      return;
    }
    const pending = this.restored.get(requestId);
    if (!pending || type !== "input-result") return;
    const { receipt } = pending;
    if (result === "closed" || result === "changed" || result === "refused" || result === "still-open")
      receipt.result = result;
    receipt.seq = seq;
    if (data.spriteLocal === true && data.state === "delivered" && pending.frame === undefined) {
      receipt.state = "delivered";
      this.stops.delete(requestId);
      this.restored.delete(requestId);
      if (this.tracer.enabled) this.tracer.record("sprite-ownership", this.sessionId, "sprite.input-restored", {
        requestId, state: "delivered", frame: null, final: false,
      });
      return;
    }
    if (data.spriteRetired === true) {
      receipt.state = "uncertain";
      this.restored.delete(requestId);
      if (this.tracer.enabled) this.tracer.record("sprite-ownership", this.sessionId, "sprite.input-restored", {
        requestId, state: "uncertain", frame: pending.frame ?? null, final: pending.final === true,
      });
      return;
    }
    if (typeof spriteFrame === "number" && Number.isSafeInteger(spriteFrame) && spriteFrame > 0) {
      pending.frame = spriteFrame;
      pending.final = data.spriteFinal === true;
      if (pending.final && data.state === "delivered") receipt.state = "delivered";
    }
    if (this.tracer.enabled) this.tracer.record("sprite-ownership", this.sessionId, "sprite.input-restored", {
      requestId, state: receipt.state === "delivered" ? "delivered" : "uncertain", frame: pending.frame ?? null, final: pending.final === true,
    });
  }

  welcome(lastApplied: number, append: Append) {
    for (const [id, pending] of this.restored) {
      const { receipt, frame, final } = pending;
      if (frame !== undefined && final && frame <= lastApplied) {
        if (receipt.state !== "delivered") record(append, pending, "delivered", false, this.tracer, this.sessionId);
        this.stops.delete(id);
        if (this.tracer.enabled) this.tracer.record("sprite-ownership", this.sessionId, "sprite.input-welcome", {
          requestId: id, frame, final: true, lastApplied, state: "delivered", retired: false,
        });
      } else if (frame !== undefined) {
        record(append, pending, "uncertain", true, this.tracer, this.sessionId);
        append("lifecycle", { requestId: id, text: "The Sprite runner did not confirm the entire input. Delivery remains uncertain." });
        if (this.tracer.enabled) this.tracer.record("sprite-ownership", this.sessionId, "sprite.input-welcome", {
          requestId: id, frame, final: final === true, lastApplied, state: "uncertain", retired: true,
        });
      } else {
        if (this.tracer.enabled) this.tracer.record("sprite-ownership", this.sessionId, "sprite.input-welcome", {
          requestId: id, frame: null, final: false, lastApplied, state: "uncertain", retired: false,
        });
      }
      this.restored.delete(id);
    }
  }

  retryStop(id: string) { return this.stops.has(id.toLowerCase()); }

  begin(receipt: StoredReceipt, append: Append, message?: string, screenCursor?: number, intentFinal = true) {
    this.stops.delete(receipt.requestId.toLowerCase());
    const waiting = this.waiting;
    const tracer = this.tracer;
    const sessionId = this.sessionId;
    const epoch = this.epoch;
    if (tracer.enabled) tracer.record("sprite-ownership", sessionId, "sprite.input-intent", {
      requestId: receipt.requestId, epoch, final: intentFinal,
    });
    const pending: Delivery = { receipt, message };
    let issued = false, applied = false, finished = false, retired = false;
    let notify: (() => void) | undefined;
    function confirm() {
      if (!finished || !applied || retired) return;
      record(append, pending, "delivered", false, tracer, sessionId);
      notify?.();
    }
    return {
      frame(final: boolean, replayable = true): FrameReceipt {
        issued = true;
        return {
          numbered(n) {
            pending.frame = n;
            pending.final = final;
            if (tracer.enabled) tracer.record("sprite-ownership", sessionId, "sprite.input-send", {
              requestId: receipt.requestId, epoch, frame: n,
            });
            record(append, pending, "uncertain", false, tracer, sessionId);
          },
          replay(lastOut) {
            const replayed = replayable && !retired && screenCursor !== undefined && screenCursor === lastOut;
            if (tracer.enabled) tracer.record("sprite-ownership", sessionId, "sprite.input-replay", {
              requestId: receipt.requestId,
              screenCursor: screenCursor ?? null,
              lastOut: lastOut ?? -1,
              replayed,
            });
            if (replayed) return true;
            if (!retired) {
              retired = true;
              record(append, pending, "uncertain", true, tracer, sessionId);
              notify?.();
            }
            return false;
          },
          applied() {
            if (final) { applied = true; confirm(); }
          },
        };
      },
      async finish(result?: AnswerResult, wait = true) {
        if (!issued && result === undefined) {
          receipt.seq = append("input-result", { requestId: receipt.requestId, state: "delivered", spriteLocal: true }).seq;
          receipt.state = "delivered";
          if (tracer.enabled) tracer.record("sprite-ownership", sessionId, "sprite.input-result", {
            requestId: receipt.requestId, state: "delivered", frame: null, retired: false,
          });
          return;
        }
        finished = true;
        if (result !== undefined) receipt.result = result;
        if (retired) return;
        if (applied) return confirm();
        if (result !== undefined) record(append, pending, "uncertain", false, tracer, sessionId);
        if (!wait || !pending.final) return;
        await new Promise<void>(resolve => {
          const release = () => {
            waiting.delete(release);
            clearTimeout(timer);
            notify = undefined;
            resolve();
          };
          const timer = setTimeout(release, 750);
          notify = release;
          waiting.add(release);
        });
      },
    };
  }
}
