import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  applyReadEvent, emptyReadsState,
  type ReadRequestState, type ReadStepState, type ReadTransition, type ReadsState,
} from "./read-phases.js";
import {
  expandedTotal, readRequestSchema, readResultSchema, stepKey, validateReadRequest,
  type ReadGrant, type ReadOutput, type ReadRequest, type ReadRequestError, type ReadResult, type ReadStep,
} from "./read-request.js";
import { autoPinned, coversPoint, plannerReadsClosed, READ_CORRECTIONS, scoutPool, type TeamAssignment, type TeamEvidence, type TeamMember, type TeamReport, type TeamRun, type TeamScout } from "./team-types.js";
import { memberEntryEnvelopeSchema, memberEntryId, postAllowed } from "./evidence/member-entry.js";
import { pathsOverlap } from "./evidence/entry-reads.js";
import { unseal } from "./vault.js";
import { credentialReason, readCredentialRefusal, readStepRefusal, refusedReadStop, type CredentialRefusal, type ReadStopReport } from "./team-plan-credentials.js";

export const READ_POOL_LIMITS = {
  concurrency: 3, listConcurrency: 8, runConcurrency: 8, hostConcurrency: 12, runAttempts: 40, requestAttempts: 40,
} as const;

export function readEffortCaps(effort: ReadStep["effort"] = "standard") {
  const caps = { small: [12, 8], standard: [25, 15], large: [50, 30] } as const;
  const [turns, minutes] = caps[effort];
  return { turns, minutes, attempts: 2 };
}

export type ReadStepSpec = ReadStep & { requestConcurrency?: number };

type ReadHolder = {
  run: TeamRun;
  prepared?: boolean;
  readSpecs?: Record<string, Record<string, ReadStepSpec>>;
  readFindings?: Record<string, ReadStepFinding>;
};

type ListItem = Extract<ReadResult, { output: "list" }>["items"][number];

export interface ReadyReadStep {
  requestId: string;
  phaseId: string;
  step: ReadStepState;
  spec: ReadStepSpec;
  item?: ListItem | TeamEvidence;
  childFeedback?: string;
}

export interface ReadPoolAdmitInput {
  requestId: string;
  requester: { role: "project-manager" | "scout-lead"; memberId: string };
  request: ReadRequest;
  allowanceLeft?: number;
  grant?: ReadGrant;
}

export type ReadPoolAdmitResult = ReadTransition | { ok: false; code: "invalid-request"; message: string; errors: ReadRequestError[] };

export interface ReadStepFinding {
  requestId: string;
  stepId: string;
  status: "complete" | "partial" | "failed";
  result?: ReadResult;
  summary?: string;
  evidence?: TeamEvidence[];
  reason?: string;
  ownerRating?: { score: 1 | 2 | 3 | 4 | 5; note?: string; at: string };
}

export interface RateableReadStep {
  requestId: string;
  stepId: string;
  revision: number;
  taskId: string;
  memberId?: string;
  status: ReadStepState["status"];
  findingKey: string;
}

export type RateableReadLookup = { kind: "found"; step: RateableReadStep } | { kind: "ambiguous" } | undefined;

export interface ReadPoolSummary {
  revision?: number;
  requests: { total: number; running: number; ended: number; refused: number };
  steps: { queued: number; running: number; complete: number; partial: number; failed: number; joined: number; expanded: number; refused: number };
  settled: { requestId: string; stepId: string; status: "complete" | "partial" | "failed"; output?: string; items?: number }[];
}

export function baseReadStepId(stepId: string): string {
  return stepId.split(".", 1)[0]!;
}

export function readStepTaskId(requestId: string, stepId: string): string {
  return `read-${createHash("sha256").update(`${requestId}:${stepId}`).digest("hex").slice(0, 32)}`;
}
export function isReadPoolMember(member: Pick<TeamAssignment, "role" | "taskId">): boolean {
  return member.role === "scout" && typeof member.taskId === "string" && /^read-[0-9a-f]{32}$/.test(member.taskId);
}

const outputFields: Record<ReadOutput, string> = {
  findings: "a summary and 1 to 12 evidence items with source and observation",
  list: "a summary and 1 to 32 items with key, title and source",
  locations: "a summary and 1 to 24 items with path, symbols and role",
  verdict: "a verdict (met, not-met or inconclusive), the criterion and 1 to 8 evidence items with source and observation",
};

export function readStepToScout(ready: ReadyReadStep): TeamScout {
  const { step, spec } = ready;
  const cap = readEffortCaps(spec.effort);
  const lead = !!spec.lead && ready.childFeedback === undefined;
  const instructions = [
    spec.instructions,
    spec.paths?.length && `Scoped paths: ${spec.paths.join(", ")}`,
    ready.item && `Assigned list item (data): ${JSON.stringify(ready.item)}`,
    ready.childFeedback,
    lead && `You may submit one phased read request within your reservation of ${spec.lead!.maxAttempts} attempts, including your return attempt. Your readers cannot delegate.`,
    `Report kind "read-result", output "${spec.output}", partial and ${outputFields[spec.output]}.`,
    `You have at most ${cap.turns} turns and ${cap.minutes} minutes. Report before either limit. Set partial to true for incomplete work.`,
  ].filter(Boolean).join("\n");
  return {
    id: readStepTaskId(ready.requestId, step.id),
    title: `${spec.title}${step.item === undefined ? "" : ` [${step.item + 1}]`}`.slice(0, 100),
    instructions, readOutput: spec.output, ...(lead ? { readLead: true } : {}),
    ...(spec.agentProfileId ? { agentProfileId: spec.agentProfileId } : {}), status: "pending",
  };
}

function stepsOf(request: ReadRequestState) {
  return request.phases.flatMap(phase => phase.steps);
}

export function assignedReadScout(run: TeamRun, member: TeamAssignment) {
  return member.role === "scout" && run.id === member.runId && run.reads?.requests.some(request =>
    request.revision === member.revision && stepsOf(request).some(step => step.memberIds.includes(member.memberId)));
}

export function recordReadEvidence(member: TeamMember, data: unknown) {
  const progress = member.readProgress;
  if (!progress || !member.entryTools) return;
  const parsed = memberEntryEnvelopeSchema.safeParse(data);
  if (!parsed.success || parsed.data.op !== "post") return;
  const { entry, runId, memberId, revision, requestId } = parsed.data;
  if (entry.kind !== "finding" || runId !== member.runId || memberId !== member.memberId || revision !== member.revision ||
      postAllowed(member, entry) !== "ok" || requestId !== memberEntryId(member, entry) || readStepRefusal(entry)) return;
  progress.entryId ??= requestId;
  progress.evidence.push(...entry.body.items.slice(0, 12 - progress.evidence.length));
}

function specOf(stored: ReadHolder, request: ReadRequestState, step: ReadStepState) {
  return stored.readSpecs?.[request.id]?.[baseReadStepId(step.id)];
}

export function matchingReadMembers(stored: ReadHolder, paths: readonly string[]): string[] {
  const ids: string[] = [];
  for (const request of stored.run.reads?.requests ?? []) {
    if (request.revision !== stored.run.revision) continue;
    for (const step of stepsOf(request)) {
      if (step.status !== "complete" && step.status !== "partial") continue;
      const memberId = step.memberIds.at(-1);
      const assigned = specOf(stored, request, step)?.paths;
      if (memberId && assigned?.length && pathsOverlap(assigned, paths)) ids.push(memberId);
    }
  }
  return ids;
}

function childrenOf(run: TeamRun, request: ReadRequestState, step: ReadStepState) {
  return request.depth === 1 ? run.reads?.requests.find(child => child.revision === request.revision
    && child.depth === 2 && step.memberIds.includes(child.requester.memberId)) : undefined;
}

function pendingStep(step: ReadStepState) {
  return step.status === "pending" || step.status === "queued" || step.status === "running";
}

function requestCharge(stored: ReadHolder, request: ReadRequestState): number {
  let charge = 0;
  for (const step of stepsOf(request)) {
    const live = request.revision === stored.run.revision && pendingStep(step) && !step.join;
    const spec = specOf(stored, request, step);
    if (step.forEach) {
      if (live) charge += step.forEach.maxItems * (1 + (spec?.lead?.maxAttempts ?? 0));
      continue;
    }
    const attempts = live ? Math.max(1, step.memberIds.length) : step.memberIds.length;
    const child = childrenOf(stored.run, request, step);
    const resuming = child ? step.memberIds.length - 1 - step.memberIds.indexOf(child.requester.memberId) : 0;
    const childCost = child ? requestCharge(stored, child) : 0;
    const reserve = live ? spec?.lead?.maxAttempts ?? 0 : 0;
    charge += attempts + Math.max(childCost, reserve - resuming);
  }
  return charge;
}

function allowanceLeft(stored: ReadHolder) {
  const requests = stored.run.reads?.requests ?? [];
  const committed = requests.filter(request => request.depth === 1).reduce((sum, request) => sum + requestCharge(stored, request), 0);
  return Math.max(0, READ_POOL_LIMITS.runAttempts - committed - (stored.run.setAsideReadAttempts ?? 0));
}

function activeSteps(run: TeamRun): ReadGrant["activeSteps"] {
  const keys = new Map<string, string>();
  for (const request of run.reads?.requests ?? []) {
    if (request.revision !== run.revision) continue;
    for (const step of stepsOf(request)) {
      if (["pending", "queued", "running", "complete", "partial"].includes(step.status)) keys.set(step.key, baseReadStepId(step.id));
    }
  }
  if (run.discovery?.revision === run.revision) {
    for (const task of run.discovery.tasks) {
      if (task.status === "running" || task.status === "complete") {
        keys.set(stepKey({ ...task, output: "findings" }), task.id);
      }
    }
  }
  return [...keys].map(([key, stepId]) => ({ key, stepId }));
}

function refusal(errors: ReadRequestError[]): Extract<ReadPoolAdmitResult, { ok: false }> {
  return { ok: false, code: "invalid-request", errors: errors.slice(0, 32), message: errors[0]!.message };
}

function denied(path: string, message: string, fix: string) {
  return refusal([{ code: "not-granted", path, message, fix }]);
}

export function deniedReadCredentials(rejected: CredentialRefusal) {
  return denied(rejected.field, `The host flagged this field (${rejected.credential}).`, "Remove credential-shaped text.");
}

function requestInput(input: ReadHolder | TeamRun): ReadHolder {
  return "run" in input ? input : { run: input };
}

function checkPoolRequest(request: ReadRequest, grant: ReadGrant) {
  const checked = validateReadRequest(request, grant);
  if (checked.ok && request.phases.some(phase => phase.steps.some(step => step.verify))) {
    const errors: ReadRequestError[] = [{ code: "not-granted", path: "verify", message: "An artifact-only verifier is unavailable for this run.", fix: "Remove verify and request an ordinary repository read." }];
    return { ok: false as const, errors };
  }
  return checked;
}

function readAssignment(stateDir: string, key: Buffer, team: TeamAssignment | undefined, sessionId: string) {
  if (!team || (team.role !== "project-manager" && team.role !== "scout") || !/^[a-f0-9-]{36}$/i.test(team.runId)) return;
  try {
    const stored = unseal<ReadHolder>(key, `team:${team.runId}`, readFileSync(join(stateDir, "teams", `${team.runId}.sealed`), "utf8"));
    if (stored.run.id !== team.runId || stored.run.revision !== team.revision || !stored.run.members.some(member =>
      member.runId === team.runId && member.revision === team.revision && member.memberId === team.memberId &&
      member.sessionId === sessionId && member.role === team.role && member.taskId === team.taskId)) return;
    const pool = new TeamReadPool();
    return { grant: pool.grantFor(stored, team.memberId), output: pool.expectedOutput(stored, team.memberId), reader: assignedReadScout(stored.run, team) };
  } catch { return; }
}

export function workerReadReportGuard(stateDir: string, key: Buffer, team: TeamAssignment | undefined, sessionId: string) {
  const assignment = readAssignment(stateDir, key, team, sessionId);
  let corrections = 0;
  return (report: TeamReport): string | CredentialRefusal | ReadStopReport | undefined => {
    if (report.kind === "read") {
      if (!assignment) return "The host could not confirm this member's read grant. Report the blocker or continue with the available evidence.";
      const rejected = readCredentialRefusal(report, false);
      if (rejected) return rejected;
      if (corrections < READ_CORRECTIONS) {
        const checked = checkPoolRequest(report, assignment.grant);
        if (!checked.ok) {
          corrections++;
          return ("Correct your read request and resubmit it here.\n" + checked.errors.map(error =>
            `${error.code} at ${error.path}: ${error.message} ${error.fix}`).join("\n")).slice(0, 2000);
        }
      }
    } else if (team?.role === "scout" && (report.kind === "blocked" || report.kind === "question")) {
      const current = assignment ?? readAssignment(stateDir, key, team, sessionId);
      if (current?.reader) return refusedReadStop(report);
      if (!current && readStepRefusal(report)) return "The host could not confirm this scout's read assignment. Remove credential-shaped text and report again.";
    } else if (report.kind === "findings" && !assignment && team && isReadPoolMember(team)) {
      return readCredentialRefusal(report, true);
    } else if (report.kind === "read-result" || report.kind === "findings" && assignment?.output) {
      if (!assignment?.output) return "Only a scout assigned to a read step can return its result.";
      if ((report.kind === "findings" ? "findings" : report.output) !== assignment.output)
        return `Return the output assigned to this scout: ${assignment.output}.`;
      return readCredentialRefusal(report, true);
    }
  };
}

export class TeamReadPool {
  defaultProfile(run: TeamRun): string | undefined {
    if (autoPinned(run) && coversPoint(run, "scout")) return undefined;
    const profiles = scoutPool(run);
    return (profiles.find(profile => profile.tier === "light") ?? profiles[0])?.id;
  }

  grantFor(stored: ReadHolder, memberId: string): ReadGrant {
    const { run } = stored;
    const member = run.members.find(member => member.memberId === memberId && member.runId === run.id && member.revision === run.revision);
    const parent = member?.role === "scout" ? this.findMemberStep(run, memberId) : undefined;
    const reservation = parent?.request.depth === 1 ? specOf(stored, parent.request, parent.step)?.lead?.maxAttempts : undefined;
    const requester = member?.role === "project-manager" ? "project-manager" : reservation ? "scout-lead" : "reader";
    const requests = run.reads?.requests.filter(request => request.revision === run.revision) ?? [];
    const requestsSent = requests.filter(request => requester === "project-manager" ? request.depth === 1
      : parent?.step.memberIds.includes(request.requester.memberId)).length;
    return {
      requester, poolOn: !run.replay && stored.prepared !== false && !(requester === "project-manager" && plannerReadsClosed(run)),
      profiles: scoutPool(run).map(profile => profile.id),
      routerCoversScout: !run.lineup || (autoPinned(run) && coversPoint(run, "scout")),
      limits: { concurrency: READ_POOL_LIMITS.concurrency, listConcurrency: READ_POOL_LIMITS.listConcurrency,
        requestAttempts: READ_POOL_LIMITS.requestAttempts, outside: false },
      outsideProfiles: [], allowanceLeft: allowanceLeft(stored), reservation, requestsSent,
      activeSteps: activeSteps(run),
    };
  }

  admit(stored: ReadHolder, input: ReadPoolAdmitInput): ReadPoolAdmitResult {
    const rejected = readCredentialRefusal(input.request, false);
    if (rejected) return deniedReadCredentials(rejected);
    const grant = this.grantFor(stored, input.requester.memberId);
    const current = stored.run.reads ?? emptyReadsState();
    const existing = current.requests.find(request => request.id === input.requestId);
    if (existing && existing.revision === stored.run.revision && existing.requester.memberId === input.requester.memberId
        && existing.requester.role === input.requester.role && stored.run.members.some(member => member.memberId === input.requester.memberId
          && member.runId === stored.run.id && member.revision === existing.revision && member.role === (existing.depth === 1 ? "project-manager" : "scout"))) {
      const parsed = readRequestSchema.safeParse(input.request);
      if (!parsed.success) return denied("request", "The request differs from its recorded admission.", "Use the original request.");
      const steps = parsed.data.phases.flatMap(phase => phase.steps);
      return applyReadEvent(current, { type: "admit", requestId: input.requestId, revision: existing.revision,
        requester: input.requester, request: parsed.data, keys: Object.fromEntries(steps.map(step => [step.id, stepKey(step)])),
        phaseTotals: expandedTotal(parsed.data).phases, allowanceLeft: 0 });
    }
    if (grant.requester !== input.requester.role) {
      return denied("requester", "Only the assigned project manager or scout lead may request these reads.", "Report from the assigned requester.");
    }
    const checked = checkPoolRequest(input.request, grant);
    if (!checked.ok) return refusal(checked.errors);
    const request = readRequestSchema.parse(input.request);
    const steps = request.phases.flatMap(phase => phase.steps);
    const transition = applyReadEvent(current, {
      type: "admit", requestId: input.requestId, revision: stored.run.revision, requester: input.requester,
      request, keys: checked.keys, phaseTotals: checked.phases, allowanceLeft: checked.total,
    });
    if (transition.ok && transition.changed) {
      (stored.readSpecs ??= {})[input.requestId] = Object.fromEntries(steps.map(step => [step.id,
        request.concurrency === undefined ? step : { ...step, requestConcurrency: request.concurrency }]));
      stored.run.reads = transition.state;
    }
    return transition;
  }

  private ready(stored: ReadHolder, request: ReadRequestState, phaseId: string, step: ReadStepState): ReadyReadStep | undefined {
    const spec = specOf(stored, request, step);
    if (!spec) return undefined;
    const source = spec.forEach && stepsOf(request).find(candidate => candidate.id === spec.forEach?.step);
    const target = source && (source.join ?? { requestId: request.id, stepId: source.id });
    const prior = target && stored.readFindings?.[`${target.requestId}:${target.stepId}`];
    const item = step.item === undefined ? undefined : prior?.result?.output === "list"
      ? prior.result.items[step.item] : prior?.evidence?.[step.item];
    const child = childrenOf(stored.run, request, step);
    return { requestId: request.id, phaseId, step, spec, item,
      ...(child ? { childFeedback: this.feedback(stored, [child], "Your readers have finished. Report the assigned read result.") } : {}) };
  }

  private dispatchable(input: ReadHolder | TeamRun, revision?: number): ReadyReadStep[] {
    const stored = requestInput(input);
    const rev = revision ?? stored.run.revision;
    const requests = stored.run.reads?.requests.filter(request => request.revision === rev && request.status === "running") ?? [];
    const active = new Map<string, number>();
    const owner = (request: ReadRequestState) => request.depth === 1 ? "project-manager" : request.requester.memberId;
    let slots = READ_POOL_LIMITS.runConcurrency as number;
    for (const request of requests) {
      for (const step of stepsOf(request)) {
        if (step.status !== "running") continue;
        if (childrenOf(stored.run, request, step)?.requester.memberId === step.memberIds.at(-1)) continue;
        active.set(owner(request), (active.get(owner(request)) ?? 0) + 1);
        slots--;
      }
    }
    const ready: ReadyReadStep[] = [];
    for (const request of requests) {
      for (const phase of request.phases.filter(phase => phase.status === "started")) {
        const ceiling = phase.steps.some(step => step.forEach) ? READ_POOL_LIMITS.listConcurrency : READ_POOL_LIMITS.concurrency;
        for (const step of phase.steps) {
          if (slots <= 0) return ready;
          const child = childrenOf(stored.run, request, step);
          const resume = step.status === "running" && child && child.status !== "running" && child.requester.memberId === step.memberIds.at(-1);
          if (step.status !== "queued" && !resume) continue;
          const next = this.ready(stored, request, phase.id, step);
          if (!next) continue;
          const count = active.get(owner(request)) ?? 0;
          if (count >= Math.min(next.spec.requestConcurrency ?? ceiling, ceiling)) continue;
          ready.push(next);
          active.set(owner(request), count + 1);
          slots--;
        }
      }
    }
    return ready;
  }

  nextReadySteps(input: ReadHolder | TeamRun, revision?: number): ReadyReadStep[] {
    return this.dispatchable(input, revision).filter(step => step.step.status === "queued");
  }

  nextLeadResume(stored: ReadHolder): ReadyReadStep | undefined {
    return this.dispatchable(stored).find(step => step.step.status === "running");
  }

  canRetry(stored: ReadHolder, memberId: string): boolean {
    const match = this.findMemberStep(stored.run, memberId);
    if (!match) return false;
    const { request, step } = match;
    const child = childrenOf(stored.run, request, step);
    if (child) {
      const resumed = step.memberIds.length - 1 - step.memberIds.indexOf(child.requester.memberId);
      const reservation = specOf(stored, request, step)?.lead?.maxAttempts ?? 0;
      return child.status !== "running" && resumed > 0 && resumed < 2 && requestCharge(stored, child) + resumed < reservation;
    }
    if (step.memberIds.length >= 2) return false;
    if (request.depth === 1) return allowanceLeft(stored) > 0;
    const parent = this.findMemberStep(stored.run, request.requester.memberId);
    const reserve = parent && specOf(stored, parent.request, parent.step)?.lead?.maxAttempts;
    return reserve !== undefined && requestCharge(stored, request) + 1 < reserve;
  }

  markStarted(stored: ReadHolder, requestId: string, stepId: string, memberId: string): ReadTransition {
    const current = stored.run.reads ?? emptyReadsState();
    const request = current.requests.find(candidate => candidate.id === requestId);
    const step = request && stepsOf(request).find(candidate => candidate.id === stepId);
    if (step?.memberIds.includes(memberId)) return { ok: true, changed: false, state: current };
    const prior = step?.memberIds.at(-1);
    const eligible = this.dispatchable(stored).some(next => next.requestId === requestId && next.step.id === stepId)
      || (prior && this.canRetry(stored, prior));
    if (!eligible || current.requests.some(candidate => stepsOf(candidate).some(other => other.memberIds.includes(memberId)))) {
      return { ok: false, code: "not-startable", message: "No read slot or funded attempt is available for this step." };
    }
    const transition = applyReadEvent(current, { type: "start", requestId, stepId, memberId });
    if (transition.ok && transition.changed) stored.run.reads = transition.state;
    return transition;
  }

  assignedStep(stored: ReadHolder, memberId: string) {
    const match = this.findMemberStep(stored.run, memberId);
    return match && specOf(stored, match.request, match.step);
  }

  expectedOutput(stored: ReadHolder, memberId: string): ReadOutput | undefined {
    return this.assignedStep(stored, memberId)?.output;
  }

  memberCaps(stored: ReadHolder, memberId: string) {
    const match = this.findMemberStep(stored.run, memberId);
    return match && readEffortCaps(specOf(stored, match.request, match.step)?.effort);
  }

  settleResult(stored: ReadHolder, memberId: string, resultInput: ReadResult, output: string): ReadTransition {
    const parsed = readResultSchema.safeParse(resultInput);
    const match = this.findMemberStep(stored.run, memberId, stored.run.revision, true);
    if (!parsed.success || !match || specOf(stored, match.request, match.step)?.output !== parsed.data.output) {
      return { ok: false, code: "invalid-result", message: "The read result must match the output assigned to this member." };
    }
    const child = childrenOf(stored.run, match.request, match.step);
    if (child?.requester.memberId === memberId) {
      return { ok: false, code: "not-running", message: "The requesting scout lead must wait for its return attempt." };
    }
    const result = parsed.data;
    const rejected = readCredentialRefusal(result, true);
    if (rejected) return { ok: false, code: "invalid-result", message: credentialReason(rejected) };
    const saved = stored.readFindings?.[`${match.request.id}:${match.step.id}`]?.result;
    if (saved && !isDeepStrictEqual(saved, result)) {
      return { ok: false, code: "conflicting-settle", message: "This read already recorded a different result." };
    }
    const summary = result.output === "verdict" ? `${result.verdict}: ${result.criterion}` : result.summary;
    return this.settleStep(stored, match.request.id, match.step.id, result.partial ? "partial" : "complete",
      output, result.output === "list" ? result.items.length : undefined,
      { summary, ...("evidence" in result ? { evidence: result.evidence } : {}), result });
  }

  settleStep(stored: ReadHolder, requestId: string, stepId: string, status: ReadStepFinding["status"], output?: string, items?: number,
    detail?: Pick<ReadStepFinding, "summary" | "evidence" | "reason" | "result">): ReadTransition {
    const current = stored.run.reads ?? emptyReadsState();
    const reason = detail && readStepRefusal(detail);
    if (reason) {
      status = "failed";
      output = undefined;
      items = undefined;
      detail = { reason };
    }
    const transition = applyReadEvent(current, { type: "settle", requestId, stepId, status, output, items });
    if (transition.ok && transition.changed) {
      stored.run.reads = transition.state;
      if (detail) (stored.readFindings ??= {})[`${requestId}:${stepId}`] = { requestId, stepId, status, ...detail };
    }
    return transition;
  }

  failMemberStep(stored: ReadHolder, memberId: string, reason: string): boolean {
    const match = this.findMemberStep(stored.run, memberId);
    return !!match && this.settleStep(stored, match.request.id, match.step.id, "failed", undefined, undefined, { reason }).ok;
  }

  private feedback(stored: ReadHolder, requests: ReadRequestState[], heading: string): string {
    const lines = [heading];
    for (const request of requests) {
      for (const step of stepsOf(request)) {
        const source = step.join ?? { requestId: request.id, stepId: step.id };
        const finding = stored.readFindings?.[`${source.requestId}:${source.stepId}`];
        if (!finding) continue;
        const full = finding.result ? JSON.stringify(finding.result) : [finding.summary, finding.reason,
          ...(finding.evidence ?? []).map(entry => `${entry.source}: ${entry.observation}`)].filter(Boolean).join(" ");
        lines.push(`${step.id} (${finding.status}): ${full.slice(0, 1000)}`);
      }
    }
    return lines.join("\n").slice(0, 4096);
  }

  formatFindingsFeedback(stored: ReadHolder, revision = stored.run.revision, requestId?: string): string | undefined {
    const requests = stored.run.reads?.requests.filter(request => request.revision === revision
      && (requestId === undefined ? request.depth === 1 : request.id === requestId)) ?? [];
    return requests.length ? this.feedback(stored, requests, `Read-only discovery pool findings (revision ${revision}):`) : undefined;
  }

  findMemberStep(run: TeamRun, memberId: string, revision = run.revision, includeSettled = false) {
    for (const request of run.reads?.requests ?? []) {
      if (request.revision !== revision) continue;
      for (const phase of request.phases) {
        const step = phase.steps.find(candidate => candidate.memberIds.at(-1) === memberId && (includeSettled || candidate.status === "running"));
        if (step) return { request, phaseId: phase.id, step };
      }
    }
    return undefined;
  }

  findScoutTask(input: ReadHolder | TeamRun, id: string, revision?: number): TeamScout | undefined {
    const stored = requestInput(input);
    const requests = stored.run.reads?.requests.filter(request => request.revision === (revision ?? stored.run.revision)) ?? [];
    for (const request of requests) {
      for (const phase of request.phases) {
        const step = phase.steps.find(candidate => readStepTaskId(request.id, candidate.id) === id
          || (candidate.id === id && candidate.memberIds.some(memberId => stored.run.members.some(member => member.memberId === memberId && member.taskId === id))));
        if (step) {
          const ready = this.ready(stored, request, phase.id, step);
          if (ready) return readStepToScout(ready);
        }
      }
    }
    return undefined;
  }

  findRateableStep(stored: ReadHolder, id: string): RateableReadLookup {
    const requests = stored.run.reads?.requests ?? [];
    const current = requests.filter(request => request.revision === stored.run.revision);
    const resolve = (request: ReadRequestState, step: ReadStepState): RateableReadStep => {
      const targetReq = step.join ? requests.find(candidate => candidate.id === step.join!.requestId) ?? request : request;
      const targetStep = step.join ? stepsOf(targetReq).find(candidate => candidate.id === step.join!.stepId) ?? step : step;
      return {
        requestId: targetReq.id,
        stepId: targetStep.id,
        revision: targetReq.revision,
        taskId: readStepTaskId(targetReq.id, targetStep.id),
        memberId: targetStep.memberIds.at(-1),
        status: targetStep.status,
        findingKey: `${targetReq.id}:${targetStep.id}`,
      };
    };
    for (const request of current) {
      for (const step of stepsOf(request)) {
        if (readStepTaskId(request.id, step.id) === id || `${request.id}:${step.id}` === id) {
          return { kind: "found", step: resolve(request, step) };
        }
      }
    }
    const matches = new Map<string, RateableReadStep>();
    for (const request of current) {
      for (const step of stepsOf(request)) {
        if (step.id !== id) continue;
        const resolved = resolve(request, step);
        matches.set(resolved.findingKey, resolved);
      }
    }
    if (matches.size > 1) return { kind: "ambiguous" };
    const only = matches.values().next().value;
    return only ? { kind: "found", step: only } : undefined;
  }

  summary(state: ReadsState | undefined, revision?: number): ReadPoolSummary {
    const requests = (state?.requests ?? []).filter(request => revision === undefined || request.revision === revision);
    const steps: ReadPoolSummary["steps"] = { queued: 0, running: 0, complete: 0, partial: 0, failed: 0, joined: 0, expanded: 0, refused: 0 };
    const settled: ReadPoolSummary["settled"] = [];
    for (const request of requests) {
      for (const phase of request.phases) {
        for (const step of phase.steps) {
          if (step.status !== "pending") steps[step.status]++;
          if (step.status === "complete" || step.status === "partial" || step.status === "failed") {
            settled.push({
              requestId: request.id,
              stepId: step.id,
              status: step.status,
              ...(step.output !== undefined ? { output: step.output } : {}),
              ...(step.items !== undefined ? { items: step.items } : {}),
            });
          }
        }
      }
    }
    return {
      ...(revision !== undefined ? { revision } : {}),
      requests: {
        total: requests.length,
        running: requests.filter(r => r.status === "running").length,
        ended: requests.filter(r => r.status === "ended").length,
        refused: requests.filter(r => r.status === "refused").length,
      },
      steps,
      settled,
    };
  }
}
