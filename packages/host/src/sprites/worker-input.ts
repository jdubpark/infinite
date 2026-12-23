import type { AnswerResult, Prompt } from "@infinite/attention";
import { sameRevision } from "../prompt-revision.js";
import type { Event, Receipt } from "../types.js";
import type { FrameReceipt } from "./link-client.js";

export type StoredReceipt = Receipt & { digest: string; result?: AnswerResult };
export type AcceptedRequest = { prompt: Prompt; open(): Prompt | undefined };
type Append = (type: Event["type"], data: Event["data"]) => Event;
type Delivery = {
  receipt: StoredReceipt;
  message?: string;
  frame?: number;
  final?: boolean;
};

function record(append: Append, { receipt, frame, final, message }: Delivery, state: Receipt["state"], retired = false) {
  const event = append("input-result", {
    requestId: receipt.requestId, state, spriteFrame: frame, spriteFinal: final,
    ...(retired ? { spriteRetired: true } : {}),
    ...(receipt.result !== undefined ? { result: receipt.result } : {}),
    ...(state === "delivered" && message !== undefined ? { message } : {}),
  });
  receipt.seq = event.seq;
  receipt.state = state;
}

export function spriteKeyEcho(before: string, after: string, key: string) {
  return after.endsWith(key) && after.slice(0, -key.length).trimEnd() === before;
}

export class SpriteInputs {
  readonly receipts = new Map<string, StoredReceipt>();
  private readonly restored = new Map<string, Delivery>();
  private readonly stops = new Set<string>();
  private readonly waiting = new Set<() => void>();

  offline() {
    for (const release of this.waiting) release();
  }

  restore({ type, data, seq }: Event, digest: (data: Event["data"]) => string) {
    const { requestId, spriteFrame, result } = data;
    if (typeof requestId !== "string") return;
    if (type === "input-intent") {
      const receipt: StoredReceipt = {
        requestId, seq, state: "uncertain",
        digest: typeof data.spriteDigest === "string" ? data.spriteDigest : data.op === "answer" ? "" : digest(data),
      };
      const message = data.op === "input" && data.submit && typeof data.text === "string" ? data.text : undefined;
      this.receipts.set(requestId, receipt);
      this.restored.set(requestId, { receipt, message });
      if (data.op === "stop") this.stops.add(requestId);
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
      return;
    }
    if (data.spriteRetired === true) {
      receipt.state = "uncertain";
      this.restored.delete(requestId);
      return;
    }
    if (typeof spriteFrame === "number" && Number.isSafeInteger(spriteFrame) && spriteFrame > 0) {
      pending.frame = spriteFrame;
      pending.final = data.spriteFinal === true;
      if (pending.final && data.state === "delivered") receipt.state = "delivered";
    }
  }

  welcome(lastApplied: number, append: Append) {
    for (const [id, pending] of this.restored) {
      const { receipt, frame, final } = pending;
      if (frame !== undefined && final && frame <= lastApplied) {
        if (receipt.state !== "delivered") record(append, pending, "delivered");
        this.stops.delete(id);
      } else if (frame !== undefined) {
        record(append, pending, "uncertain", true);
        append("lifecycle", { requestId: id, text: "The Sprite runner did not confirm the entire input. Delivery remains uncertain." });
      }
      this.restored.delete(id);
    }
  }

  retryStop(id: string) { return this.stops.has(id); }

  begin(receipt: StoredReceipt, append: Append, message?: string, screenCursor?: number, accepted?: AcceptedRequest) {
    this.stops.delete(receipt.requestId);
    const waiting = this.waiting;
    const pending: Delivery = { receipt, message };
    let issued = false, applied = false, finished = false, retired = false;
    let notify: (() => void) | undefined;
    function confirm() {
      if (!finished || !applied || retired) return;
      record(append, pending, "delivered");
      notify?.();
    }
    function keep(sameScreen: boolean, reviewed: boolean) {
      if (!retired && sameScreen && (!reviewed || !accepted || sameRevision(accepted.open(), accepted.prompt))) return true;
      if (!retired) {
        retired = true;
        record(append, pending, "uncertain", true);
        notify?.();
      }
      return false;
    }
    return {
      frame(final: boolean, reviewed = true): FrameReceipt {
        issued = true;
        return {
          numbered(n) {
            pending.frame = n;
            pending.final = final;
            record(append, pending, "uncertain");
          },
          current: () => keep(true, reviewed),
          replay: lastOut => keep(screenCursor !== undefined && screenCursor === lastOut, reviewed),
          applied() {
            if (final) { applied = true; confirm(); }
          },
        };
      },
      async finish(result?: AnswerResult, wait = true) {
        if (!issued && result === undefined) {
          receipt.seq = append("input-result", { requestId: receipt.requestId, state: "delivered", spriteLocal: true }).seq;
          receipt.state = "delivered";
          return;
        }
        finished = true;
        if (result !== undefined) receipt.result = result;
        if (retired) return;
        if (applied) return confirm();
        if (result !== undefined) record(append, pending, "uncertain");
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
