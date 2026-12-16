import { detectLimit, type Signal, type SignalData } from "@infinite/attention";
import { antigravityHook } from "./antigravity-hooks.js";
import { AntigravityStreamUsage } from "./antigravity-usage.js";
import { HookPayloadError, type HookReply } from "./hooks.js";
import { JsonLineAssembler, nestedToolsFromRunLine, toolFromRunLine, usageFromRunLine } from "./opencode-usage.js";
import type { SpriteWorkerTelemetry } from "./sprites/worker-telemetry.js";
import type { TranscriptWatch } from "./transcript-watch.js";
import type { Event, Session, WorkerState } from "./types.js";
import type { WorkerLimitWatch } from "./worker-screen-activity.js";

interface TelemetryOptions {
  session: Session;
  restored?: SpriteWorkerTelemetry;
  transcriptWatch: TranscriptWatch;
  limitTracker: WorkerLimitWatch;
  state: () => WorkerState;
  persist: () => void;
  append: (type: Event["type"], data: Event["data"]) => void;
  record: (signal: Signal, source: SignalData["source"]) => void;
}

export class WorkerProviderTelemetry {
  private readonly lines?: JsonLineAssembler;
  private readonly antigravity?: AntigravityStreamUsage;
  private conversationChanged = false;
  private hooksReady = false;

  constructor(private readonly options: TelemetryOptions) {
    const { session, restored } = options;
    this.hooksReady = restored?.hooksReady ?? false;
    if (session.team && (session.provider === "opencode" || session.provider === "antigravity")) {
      this.lines = restored?.stream?.lines ?? new JsonLineAssembler();
      if (session.provider === "antigravity") this.antigravity = restored?.stream?.usage ?? new AntigravityStreamUsage();
    }
  }

  ready(event: string, linkOnly = false) {
    if (this.hooksReady) return;
    this.hooksReady = true;
    if (!linkOnly) this.options.record({ kind: "hooks-ready", event: event.slice(0, 60) }, "hook");
  }

  private bind(id: string, source: "hook" | "protocol") {
    const state = this.options.state();
    if (state.nativeSession?.id === id) return;
    state.nativeSession = { id, source };
    this.options.persist();
  }

  antigravityHook(body: unknown): HookReply | void {
    const { session, state, transcriptWatch, persist, limitTracker } = this.options;
    if (session.provider !== "antigravity" || session.team) return;
    const parsed = antigravityHook.safeParse(body);
    if (!parsed.success || parsed.data.cwd !== session.cwd) throw new HookPayloadError(400);
    const { conversationId, hookEventName, fullyIdle, terminationReason, error } = parsed.data;
    if (this.conversationChanged) return;
    const current = state();
    if (current.nativeSession && current.nativeSession.id !== conversationId) {
      if (hookEventName === "SessionStart") {
        this.conversationChanged = true;
        delete current.nativeSession;
        transcriptWatch.invalidateBinding();
        persist();
      }
      return;
    }
    if (!current.nativeSession && hookEventName !== "SessionStart") return;
    this.bind(conversationId, "hook");
    this.ready(hookEventName);
    if (hookEventName === "Stop" && terminationReason === "ERROR" && error) {
      const limit = detectLimit(error.split(/\r?\n/), "antigravity", new Date());
      if (limit) limitTracker.fromHook({ kind: "provider-limit", confidence: "corroborated", ...limit });
    }
    const started = transcriptWatch.hook({
      subagent: false,
      turnEnd: hookEventName === "Stop" && fullyIdle === true && terminationReason === "NO_TOOL_CALL",
      transcript: { provider: "antigravity", path: `antigravity:${conversationId}`, nativeId: conversationId },
    });
    return started ? { transcript: started } : undefined;
  }

  output(data: string) {
    if (!this.lines) return;
    const { session, append, record, limitTracker } = this.options;
    const model = session.teamModelProfile?.model;
    for (const event of this.lines.push(data)) {
      if (this.antigravity) {
        const now = new Date();
        const { usage, nativeSessionId, error } = this.antigravity.observe(event, model, now.toISOString());
        if (usage && !this.options.restored?.hasUsage(usage)) append("usage", { ...usage });
        if (nativeSessionId) this.bind(nativeSessionId, "protocol");
        if (error) {
          const limit = detectLimit(error.split(/\r?\n/), "antigravity", now);
          if (limit) limitTracker.fromProtocol({ kind: "provider-limit", confidence: "corroborated", ...limit });
        }
      } else {
        const usage = model ? usageFromRunLine(event, model) : undefined;
        if (usage) append("usage", { ...usage });
        const tool = toolFromRunLine(event);
        for (const call of [...(tool ? [tool] : []), ...nestedToolsFromRunLine(event)]) {
          record({ kind: "tool-start", tool: call.tool, ...(call.toolUseId ? { toolUseId: call.toolUseId } : {}), input: {}, quiet: true }, "protocol");
          record({ kind: "tool-end", ...call }, "protocol");
        }
      }
    }
  }

  finish() {
    const { session, append, transcriptWatch } = this.options;
    if (this.antigravity) append("usage-coverage", { ...this.antigravity.coverage() });
    else if (session.provider !== "opencode") append("usage-coverage", { ...transcriptWatch.finish(this.hooksReady, true) });
  }
}
