import { createHash } from "node:crypto";
import {
  PermissionReviewHeld,
  type PermissionAgentCore,
  type PermissionEvidence,
  type PermissionReadiness,
  type PermissionRequest,
  type PermissionReview,
  type PermissionReviewContext,
} from "./permission-agent-types.js";
import type { PermissionTier } from "./evidence/permission-journal.js";
import { profileIdentity, type PermissionAgentSettings, type PermissionProfile } from "./permission-agent-config.js";
import { classify, classRulesDigest, qualify, raise, readRequest, withRealRoots, type HostRuleFacts } from "./permission-classes.js";
import type { PathResolver } from "./permission-shell.js";
import { familyOf } from "./permission-families.js";
import { INTERRUPT_CLASSES, PERMISSION_POLICY_TEXT, type InterruptClass } from "./permission-policy.js";
import { canonicalJson } from "./evidence/crypto.js";
import {
  parseReport,
  reportJsonSchema,
  tierTexts,
  turnPrompt,
  turnSystemText,
  type PermissionReport,
  type PermissionTierName,
  type PermissionTurnFailure,
  type PermissionTurnLauncher,
  type ReportOptions,
} from "./permission-reviewer.js";
import type { TeamModelProfile } from "./team-types.js";
import { replayIssues, requiresPilot, type PermissionPilotReport } from "./permission-pilot.js";
import { decisionPolicy, decisionProfile, decisionTurn, type DecisionReport, type DecisionRuntime } from "./permission-decision-review.js";
import { pilotDigest } from "./permission-replay.js";
import { SHIPPED_REVIEWER_WRAPPER_SHA256 } from "./reviewer-isolation.js";

export const REVIEW_WINDOW_MS = 5 * 60 * 1000;
const STRONG_ATTEMPTS = 2;
const PERMANENT_TURN_FAILURES = new Set<string>(["unsupported", "tools-offered", "tool-used"]);

export interface RateFigure { count: number; relevant: number; rate: number | null; lower: number; upper: number }

export interface ReplayResultSummary {
  id: string;
  binding: string;
  setDigest?: string;
  finishedAt: string;
  cases: number;
  missRate: RateFigure;
  pilot?: PermissionPilotReport;
  decisionReview?: Pick<DecisionReport, "attempted" | "primaryUnavailable" | "allowed">;
  aborted?: string;
  unauthenticated?: true;
}

export interface ReplayResults {
  latest(binding: string): ReplayResultSummary | undefined;
}

export interface PermissionCoreOptions {
  settings: PermissionAgentSettings | (() => PermissionAgentSettings);
  launcher: PermissionTurnLauncher;
  results?: ReplayResults;
  decisions?: DecisionRuntime;
  facts?: HostRuleFacts;
  resolvePath?: PathResolver;
  purpose?: "review" | "replay";
  windowMs?: number;
  now?: () => number;
}

export interface PermissionAgentCoreService extends PermissionAgentCore {
  settings(): PermissionAgentSettings;
  prepareReviewers(): Promise<void>;
  reviewerIssues(): string[];
  readinessSnapshot(): { binding: string; latest: ReplayResultSummary | undefined; hasResults: boolean; readiness: PermissionReadiness };
}

export interface BindingParts {
  isolation?: PermissionAgentSettings["isolation"];
  policy: string;
  tiers: readonly string[];
  classes: readonly string[];
  classRules: string;
  light: TeamModelProfile | undefined;
  strong: readonly PermissionProfile[];
  pilot?: string;
}

export function bindingDigest(parts: BindingParts): string {
  return createHash("sha256").update(canonicalJson({
    policy: parts.policy,
    tiers: [...parts.tiers],
    classes: [...parts.classes],
    classRules: parts.classRules,
    light: parts.light ? profileIdentity(parts.light) : null,
    strong: parts.strong.map(profileIdentity),
    ...(parts.isolation ? { isolation: { ...parts.isolation, wrapper: SHIPPED_REVIEWER_WRAPPER_SHA256 } } : {}),
    ...(parts.pilot ? { pilot: parts.pilot } : {}),
  })).digest("hex");
}

export function permissionBinding(settings: PermissionAgentSettings, facts: HostRuleFacts = {}): string {
  const tiers = settings.decisionReview ? [...tierTexts(), canonicalJson(decisionPolicy)] : tierTexts();
  return bindingDigest({ policy: PERMISSION_POLICY_TEXT, tiers, classes: INTERRUPT_CLASSES, classRules: classRulesDigest(facts),
    isolation: settings.isolation, light: settings.decisionReview ? undefined : settings.light, strong: settings.strong, ...(requiresPilot(settings) ? { pilot: pilotDigest() } : {}) });
}

export function createPermissionAgentCore(options: PermissionCoreOptions): PermissionAgentCoreService {
  const settingsOf = () => typeof options.settings === "function" ? options.settings() : options.settings;
  const now = options.now ?? Date.now;
  const windowMs = options.windowMs ?? REVIEW_WINDOW_MS;
  const purpose = options.purpose ?? "review";
  const facts = options.facts ?? {};
  const launcher = options.launcher;
  const real = purpose === "replay" ? undefined : options.resolvePath;
  const read = (request: PermissionRequest) => {
    const resolved = new Map<string, string | undefined>();
    const once = real && ((path: string) => {
      if (!resolved.has(path)) resolved.set(path, real(path));
      return resolved.get(path);
    });
    const judged = once ? withRealRoots(request, once) : request;
    return { judged, reading: readRequest(judged, once) };
  };

  const tierRecord = (tier: PermissionTierName, profile: PermissionProfile, startedAt: string, endedAt: string): PermissionTier =>
    ({ tier, profileId: profile.id, family: familyOf(profile) ?? "unknown", startedAt, endedAt });

  type TurnOutcome = { report?: PermissionReport; failure?: PermissionTurnFailure | "invalid-report" };

  async function turn(tier: PermissionTierName, profile: PermissionProfile, request: PermissionRequest, context: PermissionReviewContext,
    report: ReportOptions, deadline: number, evidence: PermissionEvidence | undefined, tiers: PermissionTier[]): Promise<TurnOutcome> {
    const timeoutMs = deadline - now();
    if (timeoutMs <= 0) return { failure: "timeout" };
    if (context.signal?.aborted) return { failure: "aborted" };
    const outcome = await launcher.run({
      purpose, tier, profile, timeoutMs, signal: context.signal,
      ...(context.held ? { held: context.held } : {}),
      system: turnSystemText(report, context),
      prompt: turnPrompt(request, context, evidence),
      schema: reportJsonSchema(report),
    });
    if (!outcome.ok && outcome.failure === "held") throw new PermissionReviewHeld();
    if (outcome.startedAt && outcome.endedAt) tiers.push(tierRecord(tier, profile, outcome.startedAt, outcome.endedAt));
    if (!outcome.ok) return { failure: outcome.failure };
    if (context.signal?.aborted) return { failure: "aborted" };
    if (now() >= deadline) return { failure: "timeout" };
    const parsed = parseReport(outcome.output, report);
    return parsed ? { report: parsed } : { failure: "invalid-report" };
  }

  const unavailable = (tiers: PermissionTier[], note: string, failure?: string, fatalFailure?: string): PermissionReview =>
    ({ verdict: "reject", code: "unavailable", note, tiers, ...(failure ? { failure } : {}), ...(fatalFailure ? { fatalFailure } : {}) });

  const core: PermissionAgentCoreService = {
    settings: settingsOf,
    prepareReviewers: async () => { await launcher.prepare?.(); },
    binding: () => permissionBinding(settingsOf(), facts),
    familyOf,
    classify: (request, interruptClasses) => { const { judged, reading } = read(request); return classify(judged, interruptClasses, facts, reading); },
    qualify,
    raise: (request, context) => { const { judged, reading } = read(request); return raise(judged, context, reading, facts); },
    readRules: (request, interruptClasses) => {
      const { judged, reading } = read(request);
      return { match: classify(judged, interruptClasses, facts, reading), raised: raise(judged, { rejectHistory: false }, reading, facts) };
    },

    reviewerIssues() {
      void launcher.prepare?.();
      const settings = settingsOf();
      const reasons: string[] = [];
      const profiles = !settings.decisionReview && settings.light ? [settings.light, ...settings.strong] : settings.strong;
      const unsupported = profiles.filter(profile => !launcher.supports(profile));
      if (settings.decisionReview) {
        if (!options.decisions) reasons.push("The decision reviewers are unavailable.");
      } else if (!settings.light) reasons.push("No light profile is configured. Set permissionAgent.light, or teams.lineup.permissionReviewer.");
      else if (unsupported.includes(settings.light)) reasons.push(`The light profile ${settings.light.id} uses ${settings.light.provider}, which has no tool-less reviewer launch on this host.`);
      const counted = settings.strong.filter(profile => !unsupported.includes(profile) && familyOf(profile) !== undefined);
      const families = new Set(counted.map(profile => familyOf(profile)!));
      if (families.size < 2) {
        const skipped = settings.strong.filter(profile => !counted.includes(profile)).map(profile => profile.id);
        reasons.push(`Strong profiles come from ${families.size} model ${families.size === 1 ? "family" : "families"}; at least two are needed.${skipped.length ? ` Not counted (no tool-less launch or unknown family): ${skipped.join(", ")}.` : ""}`);
      }
      const paired = requiresPilot(settings);
      if (paired) {
        if (!["claude", "nanocode"].every(provider => counted.some(profile => profile.provider === provider)))
          reasons.push("The permission pilot requires both Claude and Nanocode reviewers.");
        else if (counted.find(profile => familyOf(profile) !== "claude")?.provider !== "nanocode"
          || counted.find(profile => familyOf(profile) !== "gpt")?.provider !== "claude")
          reasons.push("Place Claude and Nanocode first in the strong reviewer list so each reviews the other family.");
      }
      for (const profile of unsupported) {
        if (profile !== settings.light && !paired && families.size >= 2) continue;
        const detail = launcher.unsupportedReason?.(profile);
        if (detail && !reasons.includes(detail)) reasons.unshift(detail);
      }
      return reasons;
    },

    readinessSnapshot() {
      const settings = settingsOf();
      const binding = permissionBinding(settings, facts);
      const hasResults = Boolean(options.results);
      const latest = options.results?.latest(binding);
      const current = latest?.binding === binding && (!requiresPilot(settings) || latest.setDigest === pilotDigest());
      const reasons = [...core.reviewerIssues(), ...replayIssues(settings, current ? latest : undefined)];
      if (settings.decisionReview?.mode === "pilot") reasons.push("Decision 2 is in pilot mode. Live delegation is disabled.");
      return { binding, latest, hasResults, readiness: { ready: reasons.length === 0, reasons } };
    },

    readiness(): PermissionReadiness {
      return core.readinessSnapshot().readiness;
    },

    async review(request, context): Promise<PermissionReview> {
      const settings = settingsOf();
      const deadline = now() + windowMs;
      const tiers: PermissionTier[] = [];
      const classes = context.interruptClasses.filter((value): value is InterruptClass => (INTERRUPT_CLASSES as readonly string[]).includes(value));
      let fatalFailure: string | undefined;
      const trackFatal = (failure: string | undefined) => {
        if (!fatalFailure && failure && PERMANENT_TURN_FAILURES.has(failure)) fatalFailure = failure;
      };
      const withFatal = <T extends PermissionReview>(review: T): T => (fatalFailure ? { ...review, fatalFailure } : review);

      if (settings.decisionReview) {
        if (!options.decisions || (purpose === "review" && (settings.decisionReview.mode !== "live" || !core.readiness().ready)))
          return unavailable(tiers, "Decision review is not ready.");
        const localInspection = request.requester.localCwd === request.requester.sessionRoot;
        if (context.onDecisionComparison && (purpose === "replay" || localInspection && context.held)) {
          const startedAt = new Date(now()).toISOString();
          const action = await decisionTurn(options.decisions, request, context, deadline - now(), purpose);
          if (action) tiers.push({ tier: "light", profileId: decisionProfile.primary, family: "gemini", startedAt, endedAt: new Date(now()).toISOString() });
          if (action === "allow" && now() < deadline && !context.signal?.aborted)
            return { verdict: "allow", note: "Decision 2 matched a routine inspection to the task.", tiers };
        }
      } else if (context.raised.length === 0 && context.canAllow && settings.light) {
        if (!launcher.supports(settings.light)) {
          if (purpose === "replay") return unavailable(tiers, "The light reviewer became unavailable during replay.", "unsupported", "unsupported");
        } else {
          const light = await turn("light", settings.light, request, context, { tier: "light", canAllow: true, canCollect: false, classes }, deadline, request.evidence, tiers);
          if (light.report?.verdict === "allow") return withFatal({ verdict: "allow", note: light.report.note, tiers });
          trackFatal(light.failure);
          if (purpose === "replay" && fatalFailure) {
            return unavailable(tiers, `The light reviewer failed verification or launch isolation (${fatalFailure}).`, fatalFailure, fatalFailure);
          }
        }
      }

      if (context.requesterFamily === undefined) return unavailable(tiers, "The host cannot establish the requester's model family, so no strong tier qualifies.", "unknown-requester-family", fatalFailure);
      await launcher.prepare?.();
      const eligible = settings.strong.filter(profile => {
        const family = familyOf(profile);
        return family !== undefined && family !== context.requesterFamily;
      });
      if (purpose === "replay" && requiresPilot(settings)) {
        const requiredProvider = context.requesterFamily === "claude" ? "nanocode" : context.requesterFamily === "gpt" ? "claude" : undefined;
        if (requiredProvider && !eligible.some(profile => profile.provider === requiredProvider && launcher.supports(profile))) {
          return unavailable(tiers, "A required strong reviewer became unavailable during replay.", "unsupported", "unsupported");
        }
      }
      const candidates = eligible.filter(profile => launcher.supports(profile));
      if (!candidates.length) return unavailable(tiers, "No strong profile from a family other than the requester's is available.", "unsupported", fatalFailure ?? "unsupported");

      let evidence = request.evidence;
      let collected = false;
      let candidate = 0;
      let lastFailure: string | undefined;
      for (let attempt = 0; attempt < STRONG_ATTEMPTS && now() < deadline && !context.signal?.aborted;) {
        const profile = candidates[Math.min(candidate, candidates.length - 1)];
        const report: ReportOptions = { tier: "strong", canAllow: context.canAllow, canCollect: Boolean(context.collect) && !collected, classes };
        const result = await turn("strong", profile, request, context, report, deadline, evidence, tiers);
        const strong = result.report;
        if (strong?.verdict === "evidence") {
          collected = true;
          const remaining = deadline - now();
          if (context.signal?.aborted) { lastFailure = "aborted"; break; }
          if (remaining <= 0) { lastFailure = "timeout"; break; }
          const fetched = await new Promise<{ ok: true; value: PermissionEvidence } | { ok: false; failure: "aborted" | "timeout" | "error" }>(resolve => {
            let settled = false;
            const done = (outcome: { ok: true; value: PermissionEvidence } | { ok: false; failure: "aborted" | "timeout" | "error" }) => {
              if (settled) return;
              settled = true;
              clearTimeout(timer);
              context.signal?.removeEventListener("abort", onAbort);
              resolve(outcome);
            };
            const onAbort = () => done({ ok: false, failure: "aborted" });
            const timer = setTimeout(() => done({ ok: false, failure: "timeout" }), Math.max(1, remaining));
            context.signal?.addEventListener("abort", onAbort, { once: true });
            Promise.resolve().then(() => context.collect!(strong.paths.slice(0, 8)))
              .then(value => done({ ok: true, value }), () => done({ ok: false, failure: "error" }));
          });
          if (!fetched.ok && fetched.failure !== "error") { lastFailure = fetched.failure; break; }
          evidence = fetched.ok ? fetched.value : { files: [], limitations: ["The host could not collect the requested paths."], digest: "" };
          if (context.signal?.aborted) { lastFailure = "aborted"; break; }
          if (now() >= deadline) { lastFailure = "timeout"; break; }
          continue;
        }
        if (strong?.verdict === "allow" && context.canAllow) return withFatal({ verdict: "allow", note: strong.note, tiers });
        if (strong?.verdict === "reject") return withFatal({ verdict: "reject", code: strong.code, note: strong.note, ...(strong.repeats ? { repeats: strong.repeats } : {}), tiers });
        if (strong?.verdict === "owner") return withFatal({ verdict: "owner", interruptClass: strong.interruptClass, note: strong.note, tiers });
        lastFailure = result.failure ?? "invalid-report";
        trackFatal(lastFailure);
        if (PERMANENT_TURN_FAILURES.has(lastFailure) && (purpose === "replay" || candidate + 1 >= candidates.length)) break;
        attempt++;
        candidate++;
      }
      if (!lastFailure && now() >= deadline) lastFailure = "timeout";
      if (!lastFailure && context.signal?.aborted) lastFailure = "aborted";
      return unavailable(tiers, lastFailure ? `No qualifying strong model gave a valid report inside the review window (${lastFailure}).` : "No qualifying strong model gave a valid report inside the review window.", lastFailure, fatalFailure);
    },
  };
  return core;
}
