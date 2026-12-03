import { z } from "zod";
import type { UsageCoverage, UsageCoverageReason } from "./transcript-usage.js";
import type { UsageRecord, UsageTokens } from "./usage.js";

const count = z.number().int().nonnegative();
const tokenCounts = {
  input_tokens: count,
  output_tokens: count,
  cache_read_tokens: count,
};
const conversationId = z.uuid();
const streamCounts = z.object({
  ...tokenCounts,
  thinking_tokens: count,
  total_tokens: count,
}).refine(usage => usage.thinking_tokens <= usage.output_tokens && usage.input_tokens + usage.output_tokens === usage.total_tokens);
const streamEvent = z.discriminatedUnion("event", [
  z.object({ event: z.literal("init"), conversation_id: conversationId }),
  z.object({ event: z.literal("step_update"), step_update: z.object({
    conversation_id: conversationId,
    state: z.string(),
    step_index: count,
    step_type: z.string().optional(),
    usage: z.unknown().optional(),
    subagent_info: z.object({ subagents: z.array(z.unknown()) }).optional(),
  }) }),
  z.object({ event: z.literal("result"), result: z.object({
    conversation_id: z.union([conversationId, z.literal("")]).optional(),
    status: z.string(),
    error: z.string().optional(),
    usage: z.unknown().optional(),
  }) }),
]);

const transcriptStep = z.object({
  created_at: z.iso.datetime({ offset: true }),
  step_index: count,
  model: z.string().min(1).max(200).nullish(),
  ...tokenCounts,
});

function recordOf(id: string, step: number, completedAt: string, modelId: string | undefined, modelSource: "requested" | "reported", tokens: UsageTokens): UsageRecord {
  return {
    provider: "antigravity",
    providerId: "antigravity",
    modelId: modelId ?? "unknown",
    modelSource: modelId ? modelSource : "unknown",
    completedAt,
    messageId: `${id}:${step}`,
    partId: "",
    nativeId: id,
    tokens,
    reportedCost: 0,
  };
}

export function antigravityTranscriptUsage(row: Record<string, unknown>, nativeId: string): UsageRecord | "no-usage-fields" | "row-dropped" {
  if (!Object.keys(tokenCounts).some(key => Object.hasOwn(row, key))) return "no-usage-fields";
  const parsed = transcriptStep.safeParse(row);
  if (!parsed.success) return "row-dropped";
  const { created_at: completedAt, step_index: step, model, input_tokens: input, output_tokens: output, cache_read_tokens: cacheRead } = parsed.data;
  return recordOf(nativeId, step, completedAt, model ?? undefined, "reported", { input, output, reasoning: 0, cacheRead, cacheWrite: 0 });
}

export class AntigravityStreamUsage {
  private id?: string;
  private readonly steps = new Set<number>();
  private readonly totals: UsageTokens = { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 };
  private result?: "complete" | "mismatch" | "error";
  private dropped = false;
  private childThreads = false;

  observe(event: unknown, requestedModel: string | undefined, completedAt: string): { usage?: UsageRecord; nativeSessionId?: string; error?: string } {
    const parsed = streamEvent.safeParse(event);
    if (!parsed.success) return {};
    const value = parsed.data;
    if (value.event === "init") {
      if (this.id === undefined) this.id = value.conversation_id;
      return value.conversation_id === this.id ? { nativeSessionId: this.id } : {};
    }
    if (value.event === "result") {
      const { status, usage, error } = value.result;
      const id = value.result.conversation_id || undefined;
      if (id !== undefined && id !== this.id) return {};
      if (status === "ERROR") {
        this.result = "error";
        return typeof error === "string" ? { error } : {};
      }
      if (status === "SUCCESS" && id !== undefined) {
        const total = streamCounts.safeParse(usage);
        const matches = total.success
          && total.data.input_tokens === this.totals.input
          && total.data.output_tokens === this.totals.output + this.totals.reasoning
          && total.data.thinking_tokens === this.totals.reasoning
          && total.data.cache_read_tokens === this.totals.cacheRead;
        this.result = matches ? "complete" : "mismatch";
      }
      return {};
    }
    const step = value.step_update;
    if (step.conversation_id !== this.id) return {};
    if (step.subagent_info?.subagents.length) this.childThreads = true;
    if (this.steps.has(step.step_index)) return {};
    this.result = undefined;
    if (step.state !== "DONE" || step.usage === undefined) return {};
    const finished = streamCounts.safeParse(step.usage);
    if (!finished.success) {
      this.dropped = true;
      return {};
    }
    const { input_tokens: input, output_tokens: output, thinking_tokens: reasoning, cache_read_tokens: cacheRead, total_tokens: total } = finished.data;
    if (total === 0 && cacheRead === 0) return {};
    const tokens = { input, output: output - reasoning, reasoning, cacheRead, cacheWrite: 0 };
    const model = step.step_type === "checkpoint" ? undefined : requestedModel;
    this.steps.add(step.step_index);
    this.totals.input += tokens.input;
    this.totals.output += tokens.output;
    this.totals.reasoning += tokens.reasoning;
    this.totals.cacheRead += tokens.cacheRead;
    return { usage: recordOf(step.conversation_id, step.step_index, completedAt, model, "requested", tokens) };
  }

  coverage(): { coverage: UsageCoverage; reason?: UsageCoverageReason } {
    if (this.steps.size === 0) return { coverage: "none", reason: "no-usage-fields" };
    if (this.dropped || this.result === "mismatch") return { coverage: "partial", reason: "row-dropped" };
    if (this.childThreads) return { coverage: "partial", reason: "child-threads" };
    return this.result === "complete" ? { coverage: "complete" } : { coverage: "partial", reason: "drain-incomplete" };
  }
}
