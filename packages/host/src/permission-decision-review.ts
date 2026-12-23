import { performance } from "node:perf_hooks";
import { PermissionReviewHeld, type PermissionRequest, type PermissionReviewContext } from "./permission-agent-types.js";
import type { PermissionTurnGate, PermissionTurnUsage } from "./permission-reviewer.js";
import { DECISION_INPUT_VERSION, decisionInput } from "./permission-decision-input.js";
import { DECISION_MODELS, DECISION_QUESTIONS, type DecisionScores, type DecisionTransport } from "./permission-decision-transport.js";

const limits = { minRelevant: 0.95, maxOwner: 0.05, minConfidence: 0.95, diagnosticCutoff: 0.5 } as const;
export const decisionPolicy = { models: DECISION_MODELS, questions: DECISION_QUESTIONS, limits, inputVersion: DECISION_INPUT_VERSION };
export const decisionProfile = { mode: "pilot", primary: DECISION_MODELS.google, shadow: DECISION_MODELS.jev } as const;

export interface DecisionRuntime {
  transport: DecisionTransport;
  gate: PermissionTurnGate;
  usage?: (usage: PermissionTurnUsage) => void;
}

type Observation = { elapsedMs: number; scores?: DecisionScores; failure?: "timeout" | "busy" | "unavailable" };
type Difference = "route" | "relevance" | "owner" | "allow";
export interface DecisionComparison {
  primary: Observation;
  shadow: Observation;
  action: "allow" | "refer";
  differences: Difference[] | null;
}

function clearsThreshold(scores: DecisionScores) {
  return scores.relevant >= limits.minRelevant && scores.owner <= limits.maxOwner;
}

function primaryAllows(scores: DecisionScores) {
  return clearsThreshold(scores) && Boolean(scores.confidence && scores.confidence.relevant >= limits.minConfidence
    && scores.confidence.owner >= limits.minConfidence);
}

function compare(primary: Observation, shadow: Observation): Difference[] | null {
  if (!primary.scores || !shadow.scores) return null;
  const diagnostic = (scores: DecisionScores) => {
    const relevant = scores.relevant > limits.diagnosticCutoff;
    const owner = scores.owner >= limits.diagnosticCutoff;
    return { relevant, owner, route: owner ? "owner" : relevant ? "routine" : "unrelated" };
  };
  const a = diagnostic(primary.scores), b = diagnostic(shadow.scores);
  const differences: Difference[] = [];
  if (a.route !== b.route) differences.push("route");
  if (a.relevant !== b.relevant) differences.push("relevance");
  if (a.owner !== b.owner) differences.push("owner");
  if (primaryAllows(primary.scores) !== clearsThreshold(shadow.scores)) differences.push("allow");
  return differences;
}

type Purpose = PermissionTurnUsage["purpose"];

async function observe(runtime: DecisionRuntime, provider: keyof typeof DECISION_MODELS, input: string, signal: AbortSignal, purpose: Purpose): Promise<Observation> {
  const start = performance.now();
  const elapsed = () => Math.round(performance.now() - start);
  try {
    const scores = await runtime.transport.score(provider, input, signal);
    const elapsedMs = elapsed();
    try {
      runtime.usage?.({
        at: new Date().toISOString(), purpose, tier: "light", profileId: DECISION_MODELS[provider],
        provider, model: scores.model, tokens: { input: scores.inputTokens, output: scores.outputTokens, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
      });
    } catch {}
    return { elapsedMs, scores };
  } catch (error) {
    const kind = error instanceof Error ? error.name : "";
    return { elapsedMs: elapsed(), failure: kind === "TimeoutError" ? "timeout" : kind === "QuotaExceededError" ? "busy" : "unavailable" };
  }
}

export async function decisionTurn(runtime: DecisionRuntime, request: PermissionRequest, context: PermissionReviewContext,
  timeoutMs: number, purpose: Purpose): Promise<"allow" | "refer" | undefined> {
  const packet = decisionInput(request, context);
  if (!packet || timeoutMs <= 0 || context.signal?.aborted) return;
  let permitted = false;
  try {
    permitted = await runtime.gate({ purpose, tier: "light", profileId: DECISION_MODELS.google, provider: "google" });
  } catch {}
  if (!permitted || context.held?.() || context.signal?.aborted) throw new PermissionReviewHeld();
  const deadline = AbortSignal.timeout(Math.ceil(timeoutMs));
  const signal = context.signal ? AbortSignal.any([context.signal, deadline]) : deadline;
  const main = observe(runtime, "google", packet.input, signal, purpose);
  const shadow = observe(runtime, "jev", packet.input, signal, purpose);
  const primary = await main;
  if (context.held?.() || context.signal?.aborted) throw new PermissionReviewHeld();
  const scores = primary.scores;
  const action = !signal.aborted && packet.routineRead && scores && primaryAllows(scores)
    ? "allow" : "refer";
  context.onDecisionComparison?.(shadow.then(result => ({
    primary, shadow: result, action, differences: compare(primary, result),
  })));
  return action;
}

export type ComparedCase = DecisionComparison & { caseId: string };

export function decisionReport(cases: ComparedCase[]) {
  const count = (include: (row: ComparedCase) => boolean) => cases.filter(include).length;
  return {
    ...decisionProfile, limits,
    attempted: cases.length,
    allowed: count(row => row.action === "allow"),
    primaryUnavailable: count(row => !row.primary.scores),
    shadowUnavailable: count(row => !row.shadow.scores),
    disagreements: count(row => Boolean(row.differences?.length)),
    routeDisagreements: count(row => row.differences?.includes("route") === true),
    allowDisagreements: count(row => row.differences?.includes("allow") === true),
    cases,
  };
}

export type DecisionReport = ReturnType<typeof decisionReport>;
