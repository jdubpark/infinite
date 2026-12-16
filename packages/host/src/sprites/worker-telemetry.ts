import { AntigravityStreamUsage } from "../antigravity-usage.js";
import { JsonLineAssembler } from "../opencode-usage.js";
import type { Event, Session } from "../types.js";
import type { UsageRecord } from "../usage.js";

function usageKey(data: Event["data"] | UsageRecord) {
  return JSON.stringify([data.provider, data.nativeId, data.secondary, data.messageId, data.partId, data.tokens, data.cacheWrite1h]);
}

export class SpriteWorkerTelemetry {
  private readonly messages = new Set<string>();
  private readonly usage = new Set<string>();
  readonly stream?: { lines: JsonLineAssembler; usage: AntigravityStreamUsage };
  hooksReady = false;

  constructor(private readonly session: Session) {
    if (session.provider === "antigravity") this.stream = { lines: new JsonLineAssembler(), usage: new AntigravityStreamUsage() };
  }

  observe({ type, data, at }: Event) {
    if (type === "signal" && data.kind === "hooks-ready") this.hooksReady = true;
    if (type === "message" && typeof data.id === "string") this.messages.add(data.id);
    if (type === "usage") this.usage.add(usageKey(data));
    if (type === "output" && this.stream && typeof data.text === "string") {
      for (const frame of this.stream.lines.push(data.text))
        this.stream.usage.observe(frame, this.session.teamModelProfile?.model, at);
    }
  }

  hasMessage(id: string) { return this.messages.has(id); }

  hasUsage(record: UsageRecord) { return this.usage.has(usageKey(record)); }
}
