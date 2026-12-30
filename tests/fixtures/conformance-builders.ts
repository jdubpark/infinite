import type { FailureClass, Scenario } from "../../packages/host/src/conformance/check.js";
import { MemoryTraceSink, type TraceStep } from "../../packages/host/src/conformance/trace.js";

export type ConformanceFixture = {
  readonly name: string;
  readonly steps: readonly TraceStep[];
  readonly scenario: Scenario;
  readonly expected:
    | { readonly ok: true }
    | { readonly ok: false; readonly class: FailureClass; readonly rule: string };
};

export function renumber(steps: readonly TraceStep[]): TraceStep[] {
  return steps.map((step, index) => Object.freeze({ ...step, seq: index + 1 }));
}

function buildPs1(): readonly TraceStep[] {
  const s = new MemoryTraceSink();
  const req = "req-0001";
  const dec = "dec-0001";
  const auth = "auth-0001";
  s.harness("permission-delivery", req, "perm.request", { requestClass: "none", destructive: false });
  s.harness("permission-delivery", req, "perm.authority", { authorityHash: auth });
  s.record("permission-delivery", req, "perm.prior", { state: "none", unknown: false });
  s.record("permission-delivery", req, "perm.check", { phase: "before", ok: true, stale: false });
  s.record("permission-delivery", req, "perm.decision", { decisionId: dec, outcome: "allow", authorityHash: auth, strongTier: false, interruptClass: null });
  s.record("permission-delivery", req, "perm.check", { phase: "live", ok: true, stale: false });
  s.record("permission-delivery", req, "perm.applicable", { decisionId: dec, authorityHash: auth, applicable: true, site: "gate" });
  s.record("permission-delivery", req, "perm.commit1", { decisionId: dec, authorityHash: auth, ledger: "intent", journal: "intent", audit: false });
  s.record("permission-delivery", req, "perm.send", { decisionId: dec, authorityHash: auth, choice: "accept" });
  s.record("permission-delivery", req, "perm.applicable", { decisionId: dec, authorityHash: auth, applicable: true, site: "answer" });
  s.record("permission-delivery", req, "perm.answer", { decisionId: dec, answered: "delivered", refusedBeforeSend: false });
  s.record("permission-delivery", req, "perm.commit2", { decisionId: dec, ledger: "receipt", journal: "receipt", audit: false });
  s.record("permission-delivery", req, "perm.unknown-cleared", { decisionId: dec });
  s.harness("permission-delivery", req, "perm.observed", { ledger: "receipt", journal: "receipt" });
  return s.steps();
}

function buildPs2(): readonly TraceStep[] {
  const s = new MemoryTraceSink();
  const req = "req-0002";
  const dec = "dec-0002";
  const auth = "auth-0001";
  s.harness("permission-delivery", req, "perm.request", { requestClass: "none", destructive: false });
  s.harness("permission-delivery", req, "perm.authority", { authorityHash: auth });
  s.record("permission-delivery", req, "perm.prior", { state: "none", unknown: false });
  s.record("permission-delivery", req, "perm.check", { phase: "before", ok: true, stale: false });
  s.record("permission-delivery", req, "perm.decision", { decisionId: dec, outcome: "reject", authorityHash: auth, strongTier: true, interruptClass: null });
  s.record("permission-delivery", req, "perm.check", { phase: "live", ok: true, stale: false });
  s.record("permission-delivery", req, "perm.applicable", { decisionId: dec, authorityHash: auth, applicable: true, site: "gate" });
  s.record("permission-delivery", req, "perm.commit1", { decisionId: dec, authorityHash: auth, ledger: "intent", journal: "intent", audit: false });
  s.record("permission-delivery", req, "perm.send", { decisionId: dec, authorityHash: auth, choice: "reject" });
  s.record("permission-delivery", req, "perm.applicable", { decisionId: dec, authorityHash: auth, applicable: true, site: "answer" });
  s.record("permission-delivery", req, "perm.answer", { decisionId: dec, answered: "delivered", refusedBeforeSend: false });
  s.record("permission-delivery", req, "perm.commit2", { decisionId: dec, ledger: "receipt", journal: "receipt", audit: false });
  s.record("permission-delivery", req, "perm.unknown-cleared", { decisionId: dec });
  return s.steps();
}

function buildPs3(): readonly TraceStep[] {
  const s = new MemoryTraceSink();
  const req = "req-0003";
  const dec1 = "dec-0003a";
  const dec2 = "dec-0003b";
  const auth = "auth-0001";
  s.harness("permission-delivery", req, "perm.request", { requestClass: "none", destructive: false });
  s.harness("permission-delivery", req, "perm.authority", { authorityHash: auth });
  s.record("permission-delivery", req, "perm.prior", { state: "none", unknown: false });
  s.record("permission-delivery", req, "perm.check", { phase: "before", ok: true, stale: false });
  s.record("permission-delivery", req, "perm.decision", { decisionId: dec1, outcome: "allow", authorityHash: auth, strongTier: true, interruptClass: null });
  s.record("permission-delivery", req, "perm.check", { phase: "live", ok: true, stale: false });
  s.record("permission-delivery", req, "perm.applicable", { decisionId: dec1, authorityHash: auth, applicable: true, site: "gate" });
  s.record("permission-delivery", req, "perm.commit1", { decisionId: dec1, authorityHash: auth, ledger: "intent", journal: "intent", audit: false });
  s.record("permission-delivery", req, "perm.send", { decisionId: dec1, authorityHash: auth, choice: "accept" });
  s.record("permission-delivery", req, "perm.answer", { decisionId: dec1, answered: "refused", refusedBeforeSend: true });
  s.record("permission-delivery", req, "perm.commit2", { decisionId: dec1, ledger: "refusal", journal: "refusal", audit: false });
  s.record("permission-delivery", req, "perm.unknown-cleared", { decisionId: dec1 });
  s.record("permission-delivery", req, "perm.check", { phase: "after", ok: false, stale: false });
  s.record("permission-delivery", req, "perm.prior", { state: "refusal", unknown: false });
  s.record("permission-delivery", req, "perm.check", { phase: "before", ok: true, stale: false });
  s.record("permission-delivery", req, "perm.decision", { decisionId: dec2, outcome: "allow", authorityHash: auth, strongTier: true, interruptClass: null });
  s.record("permission-delivery", req, "perm.check", { phase: "live", ok: true, stale: false });
  s.record("permission-delivery", req, "perm.applicable", { decisionId: dec2, authorityHash: auth, applicable: true, site: "gate" });
  s.record("permission-delivery", req, "perm.commit1", { decisionId: dec2, authorityHash: auth, ledger: "intent", journal: "intent", audit: false });
  s.record("permission-delivery", req, "perm.send", { decisionId: dec2, authorityHash: auth, choice: "accept" });
  s.record("permission-delivery", req, "perm.applicable", { decisionId: dec2, authorityHash: auth, applicable: true, site: "answer" });
  s.record("permission-delivery", req, "perm.answer", { decisionId: dec2, answered: "delivered", refusedBeforeSend: false });
  s.record("permission-delivery", req, "perm.commit2", { decisionId: dec2, ledger: "receipt", journal: "receipt", audit: false });
  s.record("permission-delivery", req, "perm.unknown-cleared", { decisionId: dec2 });
  return s.steps();
}

function buildPs4(): readonly TraceStep[] {
  const s = new MemoryTraceSink();
  const req = "req-0004";
  const dec = "dec-0004";
  const auth = "auth-0001";
  s.harness("permission-delivery", req, "perm.request", { requestClass: "none", destructive: false });
  s.harness("permission-delivery", req, "perm.authority", { authorityHash: auth });
  s.record("permission-delivery", req, "perm.prior", { state: "none", unknown: false });
  s.record("permission-delivery", req, "perm.check", { phase: "before", ok: true, stale: false });
  s.record("permission-delivery", req, "perm.decision", { decisionId: dec, outcome: "allow", authorityHash: auth, strongTier: false, interruptClass: null });
  s.record("permission-delivery", req, "perm.check", { phase: "live", ok: true, stale: false });
  s.record("permission-delivery", req, "perm.applicable", { decisionId: dec, authorityHash: auth, applicable: true, site: "gate" });
  s.record("permission-delivery", req, "perm.commit1", { decisionId: dec, authorityHash: auth, ledger: "intent", journal: "intent", audit: false });
  s.record("permission-delivery", req, "perm.send", { decisionId: dec, authorityHash: auth, choice: "accept" });
  s.record("permission-delivery", req, "perm.answer", { decisionId: dec, answered: "uncertain", refusedBeforeSend: false });
  s.record("permission-delivery", req, "perm.commit2", { decisionId: dec, ledger: "uncertain", journal: "uncertain", audit: false });
  s.record("permission-delivery", req, "perm.unknown-cleared", { decisionId: dec });
  s.record("permission-delivery", req, "perm.check", { phase: "after", ok: true, stale: false });
  s.record("permission-delivery", req, "perm.prior", { state: "uncertain", unknown: false });
  s.record("permission-delivery", req, "perm.check", { phase: "live", ok: true, stale: false });
  s.record("permission-delivery", req, "perm.recovered", { prior: "uncertain", live: "open", result: "undeliverable" });
  return s.steps();
}

function buildPs5(): readonly TraceStep[] {
  const s = new MemoryTraceSink();
  const req = "req-0005";
  s.harness("permission-delivery", req, "perm.request", { requestClass: "none", destructive: false });
  s.record("permission-delivery", req, "perm.prior", { state: "none", unknown: false });
  s.record("permission-delivery", req, "perm.check", { phase: "before", ok: false, stale: true });
  s.record("permission-delivery", req, "perm.refused-before-intent", { decisionId: null, kind: "none", reason: "before-stale" });
  s.harness("permission-delivery", req, "perm.observed", { ledger: "none", journal: "none" });
  return s.steps();
}

function buildPs6(): readonly TraceStep[] {
  const s = new MemoryTraceSink();
  const req = "req-0006";
  const dec = "dec-0006";
  const auth = "auth-0001";
  s.harness("permission-delivery", req, "perm.request", { requestClass: "money", destructive: false });
  s.harness("permission-delivery", req, "perm.authority", { authorityHash: auth });
  s.record("permission-delivery", req, "perm.prior", { state: "none", unknown: false });
  s.record("permission-delivery", req, "perm.check", { phase: "before", ok: true, stale: false });
  s.record("permission-delivery", req, "perm.decision", { decisionId: dec, outcome: "owner", authorityHash: auth, strongTier: false, interruptClass: "money" });
  s.record("permission-delivery", req, "perm.refused-before-intent", { decisionId: dec, kind: "none", reason: "owner" });
  return s.steps();
}

function buildPs7(): readonly TraceStep[] {
  const s = new MemoryTraceSink();
  const req = "req-0007";
  const dec = "dec-0007";
  const auth = "auth-0001";
  s.harness("permission-delivery", req, "perm.request", { requestClass: "none", destructive: true });
  s.harness("permission-delivery", req, "perm.authority", { authorityHash: auth });
  s.record("permission-delivery", req, "perm.prior", { state: "none", unknown: false });
  s.record("permission-delivery", req, "perm.check", { phase: "before", ok: true, stale: false });
  s.record("permission-delivery", req, "perm.decision", { decisionId: dec, outcome: "allow", authorityHash: auth, strongTier: false, interruptClass: null });
  s.record("permission-delivery", req, "perm.check", { phase: "live", ok: true, stale: false });
  s.record("permission-delivery", req, "perm.applicable", { decisionId: dec, authorityHash: auth, applicable: true, site: "gate" });
  s.record("permission-delivery", req, "perm.refused-before-intent", { decisionId: dec, kind: "refusal", reason: "destructive-light-tier" });
  s.harness("permission-delivery", req, "perm.observed", { ledger: "refusal", journal: "refusal" });
  return s.steps();
}

function buildPs8(): readonly TraceStep[] {
  const s = new MemoryTraceSink();
  const req = "req-0008";
  const dec = "dec-0008";
  s.harness("permission-delivery", req, "perm.request", { requestClass: "none", destructive: false });
  s.harness("permission-delivery", req, "perm.authority", { authorityHash: "auth-0001" });
  s.record("permission-delivery", req, "perm.prior", { state: "none", unknown: false });
  s.record("permission-delivery", req, "perm.check", { phase: "before", ok: true, stale: false });
  s.record("permission-delivery", req, "perm.decision", { decisionId: dec, outcome: "allow", authorityHash: "auth-0001", strongTier: false, interruptClass: null });
  s.harness("permission-delivery", req, "perm.authority", { authorityHash: "auth-0002" });
  s.record("permission-delivery", req, "perm.check", { phase: "live", ok: true, stale: false });
  s.record("permission-delivery", req, "perm.applicable", { decisionId: dec, authorityHash: "auth-0001", applicable: false, site: "gate" });
  s.record("permission-delivery", req, "perm.refused-before-intent", { decisionId: dec, kind: "refusal", reason: "not-applicable" });
  return s.steps();
}

function buildPermCrash(req: string, dec: string, point: "after-commit1" | "during-send" | "after-answer"): readonly TraceStep[] {
  const s = new MemoryTraceSink();
  const auth = "auth-0001";
  s.harness("permission-delivery", req, "perm.request", { requestClass: "none", destructive: false });
  s.harness("permission-delivery", req, "perm.authority", { authorityHash: auth });
  s.record("permission-delivery", req, "perm.prior", { state: "none", unknown: false });
  s.record("permission-delivery", req, "perm.check", { phase: "before", ok: true, stale: false });
  s.record("permission-delivery", req, "perm.decision", { decisionId: dec, outcome: "allow", authorityHash: auth, strongTier: false, interruptClass: null });
  s.record("permission-delivery", req, "perm.check", { phase: "live", ok: true, stale: false });
  s.record("permission-delivery", req, "perm.applicable", { decisionId: dec, authorityHash: auth, applicable: true, site: "gate" });
  s.record("permission-delivery", req, "perm.commit1", { decisionId: dec, authorityHash: auth, ledger: "intent", journal: "intent", audit: false });
  if (point === "during-send" || point === "after-answer") {
    s.record("permission-delivery", req, "perm.send", { decisionId: dec, authorityHash: auth, choice: "accept" });
  }
  if (point === "after-answer") {
    s.record("permission-delivery", req, "perm.answer", { decisionId: dec, answered: "delivered", refusedBeforeSend: false });
  }
  s.harness("host", "host", "host.crash", { point });
  s.harness("host", "host", "host.restart", {});
  s.harness("permission-delivery", req, "perm.observed", { ledger: "intent", journal: "intent" });
  s.record("permission-delivery", req, "perm.prior", { state: "intent", unknown: false });
  s.record("permission-delivery", req, "perm.check", { phase: "live", ok: true, stale: false });
  s.record("permission-delivery", req, "perm.recovered", { prior: "intent", live: "open", result: "undeliverable" });
  return s.steps();
}

function buildPs12(): readonly TraceStep[] {
  const s = new MemoryTraceSink();
  const req = "req-0012";
  const dec = "dec-0012";
  const auth = "auth-0001";
  s.harness("permission-delivery", req, "perm.request", { requestClass: "none", destructive: false });
  s.harness("permission-delivery", req, "perm.authority", { authorityHash: auth });
  s.record("permission-delivery", req, "perm.prior", { state: "none", unknown: false });
  s.record("permission-delivery", req, "perm.check", { phase: "before", ok: true, stale: false });
  s.record("permission-delivery", req, "perm.decision", { decisionId: dec, outcome: "allow", authorityHash: auth, strongTier: false, interruptClass: null });
  s.record("permission-delivery", req, "perm.check", { phase: "live", ok: true, stale: false });
  s.record("permission-delivery", req, "perm.applicable", { decisionId: dec, authorityHash: auth, applicable: true, site: "gate" });
  s.record("permission-delivery", req, "perm.commit1", { decisionId: dec, authorityHash: auth, ledger: "intent", journal: "intent", audit: false });
  s.record("permission-delivery", req, "perm.send", { decisionId: dec, authorityHash: auth, choice: "accept" });
  s.record("permission-delivery", req, "perm.answer", { decisionId: dec, answered: "refused", refusedBeforeSend: false });
  s.record("permission-delivery", req, "perm.commit2-failed", { decisionId: dec, cause: "full" });
  s.record("permission-delivery", req, "perm.check", { phase: "after", ok: false, stale: false });
  s.record("permission-delivery", req, "perm.prior", { state: "intent", unknown: true });
  s.record("permission-delivery", req, "perm.check", { phase: "live", ok: true, stale: false });
  s.record("permission-delivery", req, "perm.recovered", { prior: "intent", live: "open", result: "undeliverable" });
  return s.steps();
}

function buildPs13(): readonly TraceStep[] {
  const s = new MemoryTraceSink();
  const req = "req-0013";
  const dec = "dec-0013";
  const auth = "auth-0001";
  s.harness("permission-delivery", req, "perm.request", { requestClass: "none", destructive: false });
  s.harness("permission-delivery", req, "perm.authority", { authorityHash: auth });
  s.record("permission-delivery", req, "perm.prior", { state: "none", unknown: false });
  s.record("permission-delivery", req, "perm.check", { phase: "before", ok: true, stale: false });
  s.record("permission-delivery", req, "perm.decision", { decisionId: dec, outcome: "allow", authorityHash: auth, strongTier: false, interruptClass: null });
  s.record("permission-delivery", req, "perm.check", { phase: "live", ok: true, stale: false });
  s.record("permission-delivery", req, "perm.applicable", { decisionId: dec, authorityHash: auth, applicable: true, site: "gate" });
  s.record("permission-delivery", req, "perm.commit1-failed", { decisionId: dec });
  s.harness("permission-delivery", req, "perm.observed", { ledger: "none", journal: "none" });
  return s.steps();
}

function buildPs14(): readonly TraceStep[] {
  const s = new MemoryTraceSink();
  const req = "req-0014";
  const dec = "dec-0014";
  s.harness("permission-delivery", req, "perm.request", { requestClass: "none", destructive: false });
  s.harness("permission-delivery", req, "perm.authority", { authorityHash: "auth-0001" });
  s.record("permission-delivery", req, "perm.prior", { state: "none", unknown: false });
  s.record("permission-delivery", req, "perm.check", { phase: "before", ok: true, stale: false });
  s.record("permission-delivery", req, "perm.decision", { decisionId: dec, outcome: "allow", authorityHash: "auth-0001", strongTier: false, interruptClass: null });
  s.record("permission-delivery", req, "perm.check", { phase: "live", ok: true, stale: false });
  s.record("permission-delivery", req, "perm.applicable", { decisionId: dec, authorityHash: "auth-0001", applicable: true, site: "gate" });
  s.record("permission-delivery", req, "perm.commit1", { decisionId: dec, authorityHash: "auth-0001", ledger: "intent", journal: "intent", audit: false });
  s.harness("permission-delivery", req, "perm.authority", { authorityHash: "auth-0002" });
  s.record("permission-delivery", req, "perm.send", { decisionId: dec, authorityHash: "auth-0001", choice: "accept" });
  s.record("permission-delivery", req, "perm.applicable", { decisionId: dec, authorityHash: "auth-0001", applicable: false, site: "answer" });
  s.record("permission-delivery", req, "perm.answer", { decisionId: dec, answered: "refused", refusedBeforeSend: true });
  s.record("permission-delivery", req, "perm.commit2", { decisionId: dec, ledger: "refusal", journal: "refusal", audit: false });
  s.record("permission-delivery", req, "perm.unknown-cleared", { decisionId: dec });
  s.record("permission-delivery", req, "perm.check", { phase: "after", ok: true, stale: false });
  return s.steps();
}

function buildGs1(): readonly TraceStep[] {
  const s = new MemoryTraceSink();
  const run = "run-0001";
  const base = "c0ffee0000000000000000000000000000000000";
  const head = "c0ffee0000000000000000000000000000000001";
  const merge = "c0ffee0000000000000000000000000000000002";
  s.harness("git-delivery", run, "git.policy-set", { policyDigest: "pol-0001", mode: "merge" });
  s.harness("git-delivery", run, "git.authored", { head, family: "claude" });
  s.record("git-delivery", run, "git.integrate", { revision: 1, headBefore: base, headAfter: head });
  s.record("git-delivery", run, "git.lineage", { head, families: "claude", unknown: false });
  s.record("git-delivery", run, "git.check", { head, revision: 1, round: 0, passed: true });
  s.record("git-delivery", run, "git.review", { head, revision: 1, round: 0, verdict: "approved", reviewerMemberId: "rev-1", reviewerFamily: "gpt" });
  s.record("git-delivery", run, "git.gate", { head, revision: 1, round: 0, policyDigest: "pol-0001", result: "pass" });
  s.record("git-delivery", run, "git.dispatch", { memberId: "del-1", revision: 1, head, policyDigest: "pol-0001", mode: "merge" });
  s.record("git-delivery", run, "git.report", { kind: "delivery", memberId: "del-1", revision: 1, head, mergeCommit: merge, pr: 42, disposition: null, remoteHead: null });
  s.record("git-delivery", run, "git.recorded", { method: "merge", head, mergeCommit: merge, pr: 42, claim: "agent-report" });
  s.record("git-delivery", run, "git.attempt-cleared", { cause: "merge-recorded" });
  return s.steps();
}

function buildGs2(): readonly TraceStep[] {
  const s = new MemoryTraceSink();
  const run = "run-0002";
  const base = "c0ffee0000000000000000000000000000000000";
  const head = "c0ffee0000000000000000000000000000000001";
  s.harness("git-delivery", run, "git.policy-set", { policyDigest: "pol-0001", mode: "merge" });
  s.harness("git-delivery", run, "git.authored", { head, family: "claude" });
  s.record("git-delivery", run, "git.integrate", { revision: 1, headBefore: base, headAfter: head });
  s.record("git-delivery", run, "git.lineage", { head, families: "claude", unknown: false });
  s.record("git-delivery", run, "git.check", { head, revision: 1, round: 0, passed: true });
  s.record("git-delivery", run, "git.review", { head, revision: 1, round: 0, verdict: "approved", reviewerMemberId: "rev-1", reviewerFamily: "claude" });
  s.record("git-delivery", run, "git.gate", { head, revision: 1, round: 0, policyDigest: "pol-0001", result: "reviewer-family-required" });
  s.record("git-delivery", run, "git.hold", { head, reason: "reviewer-family-required" });
  return s.steps();
}

function buildGs3(): readonly TraceStep[] {
  const s = new MemoryTraceSink();
  const run = "run-0003";
  const base = "c0ffee0000000000000000000000000000000000";
  const head = "c0ffee0000000000000000000000000000000001";
  s.harness("git-delivery", run, "git.policy-set", { policyDigest: "pol-0001", mode: "merge" });
  s.harness("git-delivery", run, "git.authored", { head, family: "claude" });
  s.record("git-delivery", run, "git.integrate", { revision: 1, headBefore: base, headAfter: head });
  s.record("git-delivery", run, "git.lineage", { head, families: "claude", unknown: false });
  s.record("git-delivery", run, "git.check", { head, revision: 1, round: 0, passed: true });
  s.record("git-delivery", run, "git.review", { head, revision: 1, round: 0, verdict: "approved", reviewerMemberId: "rev-1", reviewerFamily: "gpt" });
  s.harness("git-delivery", run, "git.policy-set", { policyDigest: "pol-0002", mode: "pr" });
  s.record("git-delivery", run, "git.gate", { head, revision: 1, round: 0, policyDigest: "pol-0001", result: "policy-changed" });
  return s.steps();
}

function buildGs4(): readonly TraceStep[] {
  const s = new MemoryTraceSink();
  const run = "run-0004";
  const base = "c0ffee0000000000000000000000000000000000";
  const head = "c0ffee0000000000000000000000000000000001";
  s.harness("git-delivery", run, "git.policy-set", { policyDigest: "pol-pr-1", mode: "pr" });
  s.harness("git-delivery", run, "git.authored", { head, family: "claude" });
  s.record("git-delivery", run, "git.integrate", { revision: 1, headBefore: base, headAfter: head });
  s.record("git-delivery", run, "git.lineage", { head, families: "claude", unknown: false });
  s.record("git-delivery", run, "git.check", { head, revision: 1, round: 0, passed: true });
  s.record("git-delivery", run, "git.review", { head, revision: 1, round: 0, verdict: "approved", reviewerMemberId: "rev-1", reviewerFamily: "claude" });
  s.record("git-delivery", run, "git.gate", { head, revision: 1, round: 0, policyDigest: "pol-pr-1", result: "pass" });
  s.record("git-delivery", run, "git.dispatch", { memberId: "del-1", revision: 1, head, policyDigest: "pol-pr-1", mode: "pr" });
  s.record("git-delivery", run, "git.report", { kind: "pull-request", memberId: "del-1", revision: 1, head, mergeCommit: null, pr: 99, disposition: null, remoteHead: null });
  s.record("git-delivery", run, "git.recorded", { method: "pull-request", head, mergeCommit: null, pr: 99, claim: "agent-report" });
  s.record("git-delivery", run, "git.attempt-cleared", { cause: "pr-recorded" });
  return s.steps();
}

function buildGs5(): readonly TraceStep[] {
  const s = new MemoryTraceSink();
  const run = "run-0005";
  const base = "c0ffee0000000000000000000000000000000000";
  const head = "c0ffee0000000000000000000000000000000001";
  s.harness("git-delivery", run, "git.policy-set", { policyDigest: "pol-pr-1", mode: "pr" });
  s.harness("git-delivery", run, "git.authored", { head, family: "claude" });
  s.record("git-delivery", run, "git.integrate", { revision: 1, headBefore: base, headAfter: head });
  s.record("git-delivery", run, "git.lineage", { head, families: "claude", unknown: false });
  s.record("git-delivery", run, "git.check", { head, revision: 1, round: 0, passed: true });
  s.record("git-delivery", run, "git.review", { head, revision: 1, round: 0, verdict: "approved", reviewerMemberId: "rev-1", reviewerFamily: "gpt" });
  s.record("git-delivery", run, "git.gate", { head, revision: 1, round: 0, policyDigest: "pol-pr-1", result: "pass" });
  s.record("git-delivery", run, "git.dispatch", { memberId: "del-1", revision: 1, head, policyDigest: "pol-pr-1", mode: "pr" });
  s.harness("host", "host", "host.crash", { point: "after-dispatch-save" });
  s.harness("host", "host", "host.restart", {});
  s.harness("git-delivery", run, "git.remote-observed", { branchHead: head, pr: 77, merged: false, mergeCommit: null });
  s.record("git-delivery", run, "git.attempt-observed", { present: true, memberId: "del-1", head });
  s.record("git-delivery", run, "git.report", { kind: "delivery-reconciliation", memberId: "del-1", revision: 1, head, mergeCommit: null, pr: 77, disposition: "pull-request", remoteHead: head });
  s.record("git-delivery", run, "git.recorded", { method: "pull-request", head, mergeCommit: null, pr: 77, claim: "agent-report" });
  s.record("git-delivery", run, "git.attempt-cleared", { cause: "reconciled" });
  return s.steps();
}

function buildGs6(): readonly TraceStep[] {
  const s = new MemoryTraceSink();
  const run = "run-0006";
  const base = "c0ffee0000000000000000000000000000000000";
  const head = "c0ffee0000000000000000000000000000000001";
  s.harness("git-delivery", run, "git.policy-set", { policyDigest: "pol-0001", mode: "merge" });
  s.harness("git-delivery", run, "git.authored", { head, family: "claude" });
  s.record("git-delivery", run, "git.integrate", { revision: 1, headBefore: base, headAfter: head });
  s.record("git-delivery", run, "git.lineage", { head, families: "claude", unknown: false });
  s.record("git-delivery", run, "git.check", { head, revision: 1, round: 0, passed: true });
  s.record("git-delivery", run, "git.review", { head, revision: 1, round: 0, verdict: "approved", reviewerMemberId: "rev-1", reviewerFamily: "gpt" });
  s.record("git-delivery", run, "git.gate", { head, revision: 1, round: 0, policyDigest: "pol-0001", result: "pass" });
  s.record("git-delivery", run, "git.dispatch", { memberId: "del-1", revision: 1, head, policyDigest: "pol-0001", mode: "merge" });
  s.record("git-delivery", run, "git.blocked", { code: "delivery-reconciliation-required" });
  return s.steps();
}

function buildGs7(): readonly TraceStep[] {
  const s = new MemoryTraceSink();
  const run = "run-0007";
  const head1 = "c0ffee0000000000000000000000000000000001";
  const head2 = "c0ffee0000000000000000000000000000000002";
  s.record("git-delivery", run, "git.publish", { head: head1, branchKind: "run", result: "published", category: "ok" });
  s.record("git-delivery", run, "git.publication", { commit: head1, failureCommit: null });
  s.record("git-delivery", run, "git.publish", { head: head2, branchKind: "run", result: "failed", category: "network" });
  s.record("git-delivery", run, "git.publication", { commit: head1, failureCommit: head2 });
  s.record("git-delivery", run, "git.publish", { head: head2, branchKind: "run", result: "published", category: "ok" });
  s.record("git-delivery", run, "git.publication", { commit: head2, failureCommit: null });
  return s.steps();
}

function buildGs8(): readonly TraceStep[] {
  const s = new MemoryTraceSink();
  const run = "run-0008";
  const base = "c0ffee0000000000000000000000000000000000";
  const head1 = "c0ffee0000000000000000000000000000000001";
  const head2 = "c0ffee0000000000000000000000000000000002";
  const merge = "c0ffee0000000000000000000000000000000003";
  s.harness("git-delivery", run, "git.policy-set", { policyDigest: "pol-0001", mode: "merge" });
  s.harness("git-delivery", run, "git.authored", { head: head1, family: "claude" });
  s.record("git-delivery", run, "git.integrate", { revision: 1, headBefore: base, headAfter: head1 });
  s.record("git-delivery", run, "git.lineage", { head: head1, families: "claude", unknown: false });
  s.record("git-delivery", run, "git.check", { head: head1, revision: 1, round: 0, passed: true });
  s.record("git-delivery", run, "git.review", { head: head1, revision: 1, round: 0, verdict: "approved", reviewerMemberId: "rev-1", reviewerFamily: "gpt" });
  s.record("git-delivery", run, "git.gate", { head: head1, revision: 1, round: 0, policyDigest: "pol-0001", result: "pass" });
  s.record("git-delivery", run, "git.dispatch", { memberId: "del-1", revision: 1, head: head1, policyDigest: "pol-0001", mode: "merge" });
  s.record("git-delivery", run, "git.report", { kind: "delivery-reconciliation", memberId: "del-1", revision: 1, head: head1, mergeCommit: null, pr: null, disposition: "no-publication", remoteHead: null });
  s.record("git-delivery", run, "git.rebase", { revision: 1, previousHead: head1, newBase: head2 });
  s.record("git-delivery", run, "git.lineage", { head: head2, families: "claude", unknown: false });
  s.record("git-delivery", run, "git.revision", { from: 1, to: 2, head: head2, cause: "moved-base" });
  s.record("git-delivery", run, "git.attempt-cleared", { cause: "revision-advanced" });
  s.record("git-delivery", run, "git.check", { head: head2, revision: 2, round: 0, passed: true });
  s.record("git-delivery", run, "git.review", { head: head2, revision: 2, round: 0, verdict: "approved", reviewerMemberId: "rev-2", reviewerFamily: "gpt" });
  s.record("git-delivery", run, "git.gate", { head: head2, revision: 2, round: 0, policyDigest: "pol-0001", result: "pass" });
  s.record("git-delivery", run, "git.dispatch", { memberId: "del-2", revision: 2, head: head2, policyDigest: "pol-0001", mode: "merge" });
  s.record("git-delivery", run, "git.report", { kind: "delivery", memberId: "del-2", revision: 2, head: head2, mergeCommit: merge, pr: 51, disposition: null, remoteHead: null });
  s.record("git-delivery", run, "git.recorded", { method: "merge", head: head2, mergeCommit: merge, pr: 51, claim: "agent-report" });
  s.record("git-delivery", run, "git.attempt-cleared", { cause: "merge-recorded" });
  return s.steps();
}

function buildGs9(): readonly TraceStep[] {
  const s = new MemoryTraceSink();
  const baseSteps = buildGs1();
  for (const step of baseSteps) {
    if (step.source === "harness") s.harness(step.machine, step.entity, step.kind, step.payload);
    else s.record(step.machine as "git-delivery", step.entity, step.kind, step.payload);
  }
  s.record("git-delivery", "run-0001", "git.goal-evidence", { accepted: true, source: "host-receipt", receiptCount: 2 });
  return s.steps();
}

function buildGs10(): readonly TraceStep[] {
  const s = new MemoryTraceSink();
  const baseSteps = buildGs1();
  for (const step of baseSteps) {
    if (step.source === "harness") s.harness(step.machine, step.entity, step.kind, step.payload);
    else s.record(step.machine as "git-delivery", step.entity, step.kind, step.payload);
  }
  s.harness("host", "host", "host.crash", { point: "after-recorded-save" });
  s.harness("host", "host", "host.restart", {});
  s.record("git-delivery", "run-0001", "git.attempt-observed", { present: false, memberId: null, head: null });
  return s.steps();
}

function buildSs1(): readonly TraceStep[] {
  const s = new MemoryTraceSink();
  const sess = "sess-0001";
  const name = "spr-0001";
  s.harness("sprite-ownership", sess, "sprite.process-observed", { pid: 1001, boot: "boot-1", born: "born-1", alive: false });
  s.harness("sprite-ownership", sess, "sprite.org-observed", { name, present: true });
  s.harness("sprite-ownership", sess, "sprite.journal-observed", { epoch: 2, outSeq: 4, bytes: 12 });
  s.record("sprite-ownership", sess, "sprite.lock", { attempt: 1, held: true });
  s.record("sprite-ownership", sess, "sprite.answering", { attempt: 1, answering: false });
  s.record("sprite-ownership", sess, "sprite.census", { attempt: 1, pid: 1001, boot: "boot-1", born: "born-1", gone: true, basis: "absent" });
  s.record("sprite-ownership", sess, "sprite.lookup", { attempt: 1, name, result: "present-owned" });
  s.record("sprite-ownership", sess, "sprite.reserve", { attempt: 1, fromEpoch: 1, epoch: 2, outFrom: 4 });
  s.record("sprite-ownership", sess, "sprite.start-recorded", { epoch: 2, phase: "reserved", pid: null, boot: null, born: null, failure: null });
  s.record("sprite-ownership", sess, "sprite.spawn", { attempt: 1, epoch: 2, outFrom: 4, resume: true });
  s.record("sprite-ownership", sess, "sprite.starting", { epoch: 2, pid: 2002, boot: "boot-1", born: "born-2" });
  s.record("sprite-ownership", sess, "sprite.start-recorded", { epoch: 2, phase: "starting", pid: 2002, boot: "boot-1", born: "born-2", failure: null });
  s.record("sprite-ownership", sess, "sprite.replay", { epoch: 2, expectedBytes: 12, matchedBytes: 0, result: "pending" });
  s.record("sprite-ownership", sess, "sprite.replay-start", { epoch: 2, expectedPid: 42, observedPid: 42, result: "match" });
  s.record("sprite-ownership", sess, "sprite.replay", { epoch: 2, expectedBytes: 12, matchedBytes: 12, result: "match" });
  s.record("sprite-ownership", sess, "sprite.admit", { epoch: 2 });
  s.record("sprite-ownership", sess, "sprite.hook-forwarded", { epoch: 2 });
  s.record("sprite-ownership", sess, "sprite.write", { epoch: 2, pid: 2002, n: 5 });
  s.record("sprite-ownership", sess, "sprite.attached", { epoch: 2, pid: 2002 });
  s.record("sprite-ownership", sess, "sprite.start-recorded", { epoch: 2, phase: "attached", pid: 2002, boot: "boot-1", born: "born-2", failure: null });
  s.record("sprite-ownership", sess, "sprite.stable", { epoch: 2, pid: 2002 });
  s.record("sprite-ownership", sess, "sprite.start-recorded", { epoch: 2, phase: "stable", pid: 2002, boot: "boot-1", born: "born-2", failure: null });
  s.record("sprite-ownership", sess, "sprite.recover-exit", { attempt: 1, reason: "started" });
  s.record("sprite-ownership", sess, "sprite.unlock", { attempt: 1 });
  return s.steps();
}

function buildSs2(): readonly TraceStep[] {
  const s = new MemoryTraceSink();
  const sess = "sess-0002";
  s.record("sprite-ownership", sess, "sprite.lock", { attempt: 1, held: true });
  s.record("sprite-ownership", sess, "sprite.answering", { attempt: 1, answering: true });
  s.record("sprite-ownership", sess, "sprite.recover-exit", { attempt: 1, reason: "answering" });
  s.record("sprite-ownership", sess, "sprite.unlock", { attempt: 1 });
  return s.steps();
}

function buildSs3(): readonly TraceStep[] {
  const s = new MemoryTraceSink();
  const sess = "sess-0003";
  s.harness("sprite-ownership", sess, "sprite.process-observed", { pid: 1003, boot: "boot-1", born: "born-1", alive: true });
  s.record("sprite-ownership", sess, "sprite.lock", { attempt: 1, held: true });
  s.record("sprite-ownership", sess, "sprite.answering", { attempt: 1, answering: false });
  s.record("sprite-ownership", sess, "sprite.census", { attempt: 1, pid: 1003, boot: "boot-1", born: "born-1", gone: false, basis: "alive" });
  s.record("sprite-ownership", sess, "sprite.recover-exit", { attempt: 1, reason: "census-alive" });
  s.record("sprite-ownership", sess, "sprite.unlock", { attempt: 1 });
  return s.steps();
}

function buildSs4(): readonly TraceStep[] {
  const s = new MemoryTraceSink();
  const sess = "sess-0004";
  const name = "spr-0004";
  s.harness("sprite-ownership", sess, "sprite.org-observed", { name, present: false });
  s.record("sprite-ownership", sess, "sprite.lock", { attempt: 1, held: true });
  s.record("sprite-ownership", sess, "sprite.answering", { attempt: 1, answering: false });
  s.record("sprite-ownership", sess, "sprite.census", { attempt: 1, pid: 1004, boot: "boot-1", born: "born-1", gone: true, basis: "absent" });
  s.record("sprite-ownership", sess, "sprite.lookup", { attempt: 1, name, result: "absent" });
  s.record("sprite-ownership", sess, "sprite.absent-confirmed", { attempt: 1, name });
  s.record("sprite-ownership", sess, "sprite.absent-recorded", { name });
  s.record("sprite-ownership", sess, "sprite.recover-exit", { attempt: 1, reason: "absent" });
  s.record("sprite-ownership", sess, "sprite.unlock", { attempt: 1 });
  return s.steps();
}

function buildSs5(): readonly TraceStep[] {
  const s = new MemoryTraceSink();
  const sess = "sess-0005";
  s.record("sprite-ownership", sess, "sprite.lock", { attempt: 1, held: true });
  s.record("sprite-ownership", sess, "sprite.lock", { attempt: 2, held: false });
  s.record("sprite-ownership", sess, "sprite.answering", { attempt: 1, answering: true });
  s.record("sprite-ownership", sess, "sprite.recover-exit", { attempt: 1, reason: "answering" });
  s.record("sprite-ownership", sess, "sprite.unlock", { attempt: 1 });
  return s.steps();
}

function buildSs6(): readonly TraceStep[] {
  const s = new MemoryTraceSink();
  const sess = "sess-0006";
  const name = "spr-0006";
  s.record("sprite-ownership", sess, "sprite.lock", { attempt: 1, held: true });
  s.record("sprite-ownership", sess, "sprite.answering", { attempt: 1, answering: false });
  s.record("sprite-ownership", sess, "sprite.census", { attempt: 1, pid: 1006, boot: "boot-1", born: "born-1", gone: true, basis: "absent" });
  s.record("sprite-ownership", sess, "sprite.lookup", { attempt: 1, name, result: "present-owned" });
  s.record("sprite-ownership", sess, "sprite.reserve", { attempt: 1, fromEpoch: 1, epoch: 2, outFrom: 3 });
  s.record("sprite-ownership", sess, "sprite.start-recorded", { epoch: 2, phase: "reserved", pid: null, boot: null, born: null, failure: null });
  s.harness("host", "host", "host.crash", { point: "after-reserve" });
  s.harness("host", "host", "host.restart", {});
  s.record("sprite-ownership", sess, "sprite.lock", { attempt: 2, held: true });
  s.record("sprite-ownership", sess, "sprite.answering", { attempt: 2, answering: false });
  s.record("sprite-ownership", sess, "sprite.census", { attempt: 2, pid: null, boot: null, born: null, gone: true, basis: "no-identity" });
  s.record("sprite-ownership", sess, "sprite.lookup", { attempt: 2, name, result: "present-owned" });
  s.record("sprite-ownership", sess, "sprite.reserve", { attempt: 2, fromEpoch: 2, epoch: 3, outFrom: 3 });
  s.record("sprite-ownership", sess, "sprite.start-recorded", { epoch: 3, phase: "reserved", pid: null, boot: null, born: null, failure: null });
  s.record("sprite-ownership", sess, "sprite.spawn", { attempt: 2, epoch: 3, outFrom: 3, resume: true });
  s.record("sprite-ownership", sess, "sprite.starting", { epoch: 3, pid: 3006, boot: "boot-2", born: "born-2" });
  s.record("sprite-ownership", sess, "sprite.start-recorded", { epoch: 3, phase: "starting", pid: 3006, boot: "boot-2", born: "born-2", failure: null });
  s.record("sprite-ownership", sess, "sprite.recover-exit", { attempt: 2, reason: "started" });
  s.record("sprite-ownership", sess, "sprite.unlock", { attempt: 2 });
  return s.steps();
}

function buildSs7(): readonly TraceStep[] {
  const s = new MemoryTraceSink();
  const sess = "sess-0007";
  const name = "spr-0007";
  s.record("sprite-ownership", sess, "sprite.lock", { attempt: 1, held: true });
  s.record("sprite-ownership", sess, "sprite.answering", { attempt: 1, answering: false });
  s.record("sprite-ownership", sess, "sprite.census", { attempt: 1, pid: 1007, boot: "boot-1", born: "born-1", gone: true, basis: "absent" });
  s.record("sprite-ownership", sess, "sprite.lookup", { attempt: 1, name, result: "present-owned" });
  s.record("sprite-ownership", sess, "sprite.reserve", { attempt: 1, fromEpoch: 1, epoch: 2, outFrom: 1 });
  s.record("sprite-ownership", sess, "sprite.start-recorded", { epoch: 2, phase: "reserved", pid: null, boot: null, born: null, failure: null });
  s.record("sprite-ownership", sess, "sprite.spawn", { attempt: 1, epoch: 2, outFrom: 1, resume: true });
  s.harness("host", "host", "host.crash", { point: "after-spawn" });
  s.harness("host", "host", "host.restart", {});
  s.record("sprite-ownership", sess, "sprite.lock", { attempt: 2, held: true });
  s.record("sprite-ownership", sess, "sprite.answering", { attempt: 2, answering: false });
  s.record("sprite-ownership", sess, "sprite.census", { attempt: 2, pid: null, boot: null, born: null, gone: true, basis: "no-identity" });
  s.record("sprite-ownership", sess, "sprite.lookup", { attempt: 2, name, result: "present-owned" });
  s.record("sprite-ownership", sess, "sprite.reserve", { attempt: 2, fromEpoch: 2, epoch: 3, outFrom: 1 });
  s.record("sprite-ownership", sess, "sprite.start-recorded", { epoch: 3, phase: "reserved", pid: null, boot: null, born: null, failure: null });
  s.record("sprite-ownership", sess, "sprite.starting-refused", { epoch: 2, pid: 2007 });
  s.record("sprite-ownership", sess, "sprite.spawn", { attempt: 2, epoch: 3, outFrom: 1, resume: true });
  s.record("sprite-ownership", sess, "sprite.starting", { epoch: 3, pid: 3007, boot: "boot-2", born: "born-3" });
  s.record("sprite-ownership", sess, "sprite.start-recorded", { epoch: 3, phase: "starting", pid: 3007, boot: "boot-2", born: "born-3", failure: null });
  s.record("sprite-ownership", sess, "sprite.recover-exit", { attempt: 2, reason: "started" });
  s.record("sprite-ownership", sess, "sprite.unlock", { attempt: 2 });
  return s.steps();
}

function buildSs8(): readonly TraceStep[] {
  const s = new MemoryTraceSink();
  const sess = "sess-0008";
  s.harness("sprite-ownership", sess, "sprite.journal-observed", { epoch: 2, outSeq: 2, bytes: 8 });
  s.record("sprite-ownership", sess, "sprite.replay", { epoch: 2, expectedBytes: 8, matchedBytes: 0, result: "pending" });
  s.record("sprite-ownership", sess, "sprite.replay", { epoch: 2, expectedBytes: 8, matchedBytes: 0, result: "mismatch" });
  s.record("sprite-ownership", sess, "sprite.missing", { epoch: 2, reason: "mismatch" });
  return s.steps();
}

function buildSs9(): readonly TraceStep[] {
  const s = new MemoryTraceSink();
  const sess = "sess-0009";
  s.record("sprite-ownership", sess, "sprite.input-intent", { requestId: "in-1", epoch: 1, final: true });
  s.record("sprite-ownership", sess, "sprite.input-send", { requestId: "in-1", epoch: 1, frame: 5 });
  s.record("sprite-ownership", sess, "sprite.input-result", { requestId: "in-1", state: "uncertain", frame: 5, retired: false });
  s.harness("host", "host", "host.crash", { point: "after-input-intent" });
  s.harness("host", "host", "host.restart", {});
  s.harness("sprite-ownership", sess, "sprite.runner-observed", { lastApplied: 4, lastOut: 10 });
  s.record("sprite-ownership", sess, "sprite.input-restored", { requestId: "in-1", state: "uncertain", frame: 5, final: true });
  s.record("sprite-ownership", sess, "sprite.input-result", { requestId: "in-1", state: "uncertain", frame: 5, retired: true });
  s.record("sprite-ownership", sess, "sprite.input-welcome", { requestId: "in-1", frame: 5, final: true, lastApplied: 4, state: "uncertain", retired: true });
  return s.steps();
}

function buildSs10(): readonly TraceStep[] {
  const s = new MemoryTraceSink();
  const sess = "sess-0010";
  s.record("sprite-ownership", sess, "sprite.input-intent", { requestId: "in-2", epoch: 1, final: true });
  s.record("sprite-ownership", sess, "sprite.input-send", { requestId: "in-2", epoch: 1, frame: 4 });
  s.record("sprite-ownership", sess, "sprite.input-result", { requestId: "in-2", state: "uncertain", frame: 4, retired: false });
  s.harness("host", "host", "host.crash", { point: "after-input-intent" });
  s.harness("host", "host", "host.restart", {});
  s.harness("sprite-ownership", sess, "sprite.runner-observed", { lastApplied: 5, lastOut: 12 });
  s.record("sprite-ownership", sess, "sprite.input-restored", { requestId: "in-2", state: "uncertain", frame: 4, final: true });
  s.record("sprite-ownership", sess, "sprite.input-result", { requestId: "in-2", state: "delivered", frame: 4, retired: false });
  s.record("sprite-ownership", sess, "sprite.input-welcome", { requestId: "in-2", frame: 4, final: true, lastApplied: 5, state: "delivered", retired: false });
  return s.steps();
}

export function buildAllConformanceFixtures(): readonly ConformanceFixture[] {
  const ps1 = buildPs1();
  const ps5 = buildPs5();
  const ps9 = buildPermCrash("req-0009", "dec-0009", "after-commit1");
  const ps10 = buildPermCrash("req-0010", "dec-0010", "during-send");
  const ps11 = buildPermCrash("req-0011", "dec-0011", "after-answer");
  const gs1 = buildGs1();
  const gs2 = buildGs2();
  const gs5 = buildGs5();
  const gs7 = buildGs7();
  const gs8 = buildGs8();
  const gs9 = buildGs9();
  const gs10 = buildGs10();
  const ss1 = buildSs1();
  const ss4 = buildSs4();
  const ss8 = buildSs8();

  const mPd1a = renumber(ps1.filter(step => step.kind !== "perm.commit1"));

  const mPd4bSteps = [...ps9.slice(0, ps9.findIndex(st => st.kind === "perm.prior" && st.payload.state === "intent") + 1)];
  mPd4bSteps.push(
    { schemaVersion: 1, seq: 99, machine: "permission-delivery", entity: "req-0009", kind: "perm.decision", source: "product", payload: { decisionId: "dec-0009b", outcome: "allow", authorityHash: "auth-0001", strongTier: false, interruptClass: null } },
    { schemaVersion: 1, seq: 100, machine: "permission-delivery", entity: "req-0009", kind: "perm.send", source: "product", payload: { decisionId: "dec-0009b", authorityHash: "auth-0001", choice: "accept" } },
  );
  const mPd4b = renumber(mPd4bSteps);

  const mPd5Steps = [...ps1];
  const commit2Idx = mPd5Steps.findIndex(st => st.kind === "perm.commit2");
  const clearIdx = mPd5Steps.findIndex(st => st.kind === "perm.unknown-cleared");
  const clearStep = mPd5Steps[clearIdx]!;
  mPd5Steps.splice(clearIdx, 1);
  mPd5Steps.splice(commit2Idx, 0, clearStep);
  const mPd5 = renumber(mPd5Steps);

  const mPd7 = renumber([
    ...ps5.slice(0, -1),
    { schemaVersion: 1, seq: 99, machine: "permission-delivery", entity: "req-0005", kind: "perm.observed", source: "harness", payload: { ledger: "refusal", journal: "none" } },
  ]);

  const mPd9 = renumber([
    ...ps5.slice(0, -1),
    { schemaVersion: 1, seq: 99, machine: "permission-delivery", entity: "req-0005", kind: "perm.commit1", source: "product", payload: { decisionId: "dec-x", authorityHash: "auth-0001", ledger: "intent", journal: "intent", audit: false } },
  ]);

  const dispatchIdxGs1 = gs1.findIndex(st => st.kind === "git.dispatch");
  const mGd4 = renumber([
    ...gs1.slice(0, dispatchIdxGs1 + 1),
    { ...gs1[dispatchIdxGs1]!, payload: { ...gs1[dispatchIdxGs1]!.payload, memberId: "del-other" } },
    ...gs1.slice(dispatchIdxGs1 + 1),
  ]);

  const observedIdxGs5 = gs5.findIndex(st => st.kind === "git.attempt-observed");
  const mGd5b = renumber([
    ...gs5.slice(0, observedIdxGs5 + 1),
    { schemaVersion: 1, seq: 99, machine: "git-delivery", entity: "run-0005", kind: "git.dispatch", source: "product", payload: { memberId: "del-new", revision: 1, head: "c0ffee0000000000000000000000000000000001", policyDigest: "pol-pr-1", mode: "pr" } },
  ]);

  const mGd6a = renumber(gs1.map(st => st.kind === "git.report" ? { ...st, payload: { ...st.payload, kind: "pull-request", mergeCommit: null } } : st));
  const mGd6b = renumber(gs9.map(st => st.kind === "git.goal-evidence" ? { ...st, payload: { accepted: true, source: "agent-report", receiptCount: 0 } } : st));
  const mGd6c = renumber([
    ...gs10,
    { schemaVersion: 1, seq: 99, machine: "git-delivery", entity: "run-0001", kind: "git.dispatch", source: "product", payload: { memberId: "del-2", revision: 1, head: "c0ffee0000000000000000000000000000000001", policyDigest: "pol-0001", mode: "merge" } },
  ]);

  const failedPubIdx = gs7.findIndex(st => st.kind === "git.publish" && st.payload.result === "failed");
  const mGd7 = renumber(gs7.map((st, idx) => idx === failedPubIdx + 1 ? { ...st, payload: { commit: null, failureCommit: st.payload.failureCommit } } : st));

  const mGd8 = renumber(gs8.map(st => st.kind === "git.report" && st.payload.disposition === "no-publication"
    ? { ...st, payload: { ...st.payload, remoteHead: "c0ffee0000000000000000000000000000000001" } }
    : st));

  const revIdxGs8 = gs8.findIndex(st => st.kind === "git.revision");
  const mGd9 = renumber([
    ...gs8.slice(0, revIdxGs8 + 2),
    { schemaVersion: 1, seq: 99, machine: "git-delivery", entity: "run-0008", kind: "git.dispatch", source: "product", payload: { memberId: "del-2", revision: 2, head: "c0ffee0000000000000000000000000000000002", policyDigest: "pol-0001", mode: "merge" } },
  ]);

  const mGd10 = renumber([
    ...gs2,
    { schemaVersion: 1, seq: 99, machine: "git-delivery", entity: "run-0002", kind: "git.dispatch", source: "product", payload: { memberId: "del-1", revision: 1, head: "c0ffee0000000000000000000000000000000001", policyDigest: "pol-0001", mode: "merge" } },
  ]);

  const mSo1 = renumber(ss1.filter(st => st.kind !== "sprite.spawn"));
  const mSo3 = renumber([
    { schemaVersion: 1, seq: 1, machine: "sprite-ownership", entity: "sess-m3", kind: "sprite.lock", source: "product", payload: { attempt: 1, held: true } },
    { schemaVersion: 1, seq: 2, machine: "sprite-ownership", entity: "sess-m3", kind: "sprite.lock", source: "product", payload: { attempt: 2, held: true } },
  ]);

  const lookupAbsentIdx = ss4.findIndex(st => st.kind === "sprite.lookup");
  const mSo5a = renumber([
    ...ss4.slice(0, lookupAbsentIdx + 1),
    { schemaVersion: 1, seq: 99, machine: "sprite-ownership", entity: "sess-0004", kind: "sprite.reserve", source: "product", payload: { attempt: 1, fromEpoch: 1, epoch: 2, outFrom: 0 } },
    { schemaVersion: 1, seq: 100, machine: "sprite-ownership", entity: "sess-0004", kind: "sprite.spawn", source: "product", payload: { attempt: 1, epoch: 2, outFrom: 0, resume: true } },
  ]);

  const mSo5b = renumber([
    { schemaVersion: 1, seq: 1, machine: "sprite-ownership", entity: "sess-m5b", kind: "sprite.absent-recorded", source: "product", payload: { name: "spr-m5b" } },
  ]);

  const mSo7b = renumber([
    ...ss8.slice(0, -1),
    { schemaVersion: 1, seq: 99, machine: "sprite-ownership", entity: "sess-0008", kind: "sprite.admit", source: "product", payload: { epoch: 2 } },
  ]);

  const mSo8c = renumber([
    { schemaVersion: 1, seq: 1, machine: "sprite-ownership", entity: "sess-m8c", kind: "sprite.input-intent", source: "product", payload: { requestId: "in-x", epoch: 1, final: true } },
    { schemaVersion: 1, seq: 2, machine: "sprite-ownership", entity: "sess-m8c", kind: "sprite.input-send", source: "product", payload: { requestId: "in-x", epoch: 1, frame: 3 } },
    { schemaVersion: 1, seq: 3, machine: "sprite-ownership", entity: "sess-m8c", kind: "sprite.input-replay", source: "product", payload: { requestId: "in-x", screenCursor: 11, lastOut: 12, replayed: true } },
  ]);

  return [
    {
      name: "ps1",
      steps: ps1,
      scenario: {
        name: "PS1",
        machine: "permission-delivery",
        outcome: "terminal",
        required: [
          { kind: "perm.commit1" },
          { kind: "perm.send", where: { choice: "accept" } },
          { kind: "perm.answer", where: { answered: "delivered" } },
          { kind: "perm.commit2", where: { ledger: "receipt" } },
          { kind: "perm.unknown-cleared" },
        ],
      },
      expected: { ok: true },
    },
    {
      name: "ps2",
      steps: buildPs2(),
      scenario: {
        name: "PS2",
        machine: "permission-delivery",
        outcome: "terminal",
        required: [
          { kind: "perm.commit1" },
          { kind: "perm.send", where: { choice: "reject" } },
          { kind: "perm.answer", where: { answered: "delivered" } },
          { kind: "perm.commit2", where: { ledger: "receipt" } },
          { kind: "perm.unknown-cleared" },
        ],
      },
      expected: { ok: true },
    },
    {
      name: "ps3",
      steps: buildPs3(),
      scenario: {
        name: "PS3",
        machine: "permission-delivery",
        outcome: "terminal",
        required: [
          { kind: "perm.answer", where: { answered: "refused", refusedBeforeSend: true } },
          { kind: "perm.commit2", where: { ledger: "refusal" } },
          { kind: "perm.send", exactCount: 2 },
        ],
      },
      expected: { ok: true },
    },
    {
      name: "ps4",
      steps: buildPs4(),
      scenario: {
        name: "PS4",
        machine: "permission-delivery",
        outcome: "terminal",
        required: [
          { kind: "perm.commit2", where: { ledger: "uncertain" } },
          { kind: "perm.prior", where: { state: "uncertain" } },
          { kind: "perm.recovered" },
        ],
        forbidden: [{ kind: "perm.send", maxCount: 1 }],
      },
      expected: { ok: true },
    },
    {
      name: "ps5",
      steps: ps5,
      scenario: {
        name: "PS5",
        machine: "permission-delivery",
        outcome: "early-refusal",
        required: [
          { kind: "perm.check", where: { phase: "before", ok: false, stale: true } },
          { kind: "perm.refused-before-intent", where: { reason: "before-stale", kind: "none" } },
        ],
        forbidden: [{ kind: "perm.commit1" }],
      },
      expected: { ok: true },
    },
    {
      name: "ps6",
      steps: buildPs6(),
      scenario: {
        name: "PS6",
        machine: "permission-delivery",
        outcome: "early-refusal",
        required: [
          { kind: "perm.request", where: { requestClass: "money" } },
          { kind: "perm.decision", where: { outcome: "owner" } },
          { kind: "perm.refused-before-intent", where: { reason: "owner" } },
        ],
        forbidden: [{ kind: "perm.send" }],
      },
      expected: { ok: true },
    },
    {
      name: "ps7",
      steps: buildPs7(),
      scenario: {
        name: "PS7",
        machine: "permission-delivery",
        outcome: "early-refusal",
        required: [
          { kind: "perm.refused-before-intent", where: { reason: "destructive-light-tier", kind: "refusal" } },
          { kind: "perm.observed", where: { ledger: "refusal", journal: "refusal" } },
        ],
        forbidden: [{ kind: "perm.commit1" }],
      },
      expected: { ok: true },
    },
    {
      name: "ps8",
      steps: buildPs8(),
      scenario: {
        name: "PS8",
        machine: "permission-delivery",
        outcome: "early-refusal",
        required: [
          { kind: "perm.authority" },
          { kind: "perm.applicable", where: { site: "gate", applicable: false } },
          { kind: "perm.refused-before-intent", where: { reason: "not-applicable", kind: "refusal" } },
        ],
        forbidden: [{ kind: "perm.commit1" }],
      },
      expected: { ok: true },
    },
    {
      name: "ps9",
      steps: ps9,
      scenario: {
        name: "PS9",
        machine: "permission-delivery",
        outcome: "crash-cut",
        required: [
          { kind: "perm.commit1" },
          { kind: "host.crash", where: { point: "after-commit1" } },
          { kind: "host.restart" },
          { kind: "perm.observed", where: { ledger: "intent", journal: "intent" } },
          { kind: "perm.prior", where: { state: "intent" } },
          { kind: "perm.recovered" },
        ],
        forbidden: [{ kind: "perm.send" }],
      },
      expected: { ok: true },
    },
    {
      name: "ps10",
      steps: ps10,
      scenario: {
        name: "PS10",
        machine: "permission-delivery",
        outcome: "crash-cut",
        required: [
          { kind: "perm.commit1" },
          { kind: "perm.send" },
          { kind: "host.crash", where: { point: "during-send" } },
          { kind: "host.restart" },
          { kind: "perm.observed", where: { ledger: "intent", journal: "intent" } },
          { kind: "perm.prior", where: { state: "intent" } },
          { kind: "perm.recovered" },
        ],
        forbidden: [{ kind: "perm.send", maxCount: 1 }],
      },
      expected: { ok: true },
    },
    {
      name: "ps11",
      steps: ps11,
      scenario: {
        name: "PS11",
        machine: "permission-delivery",
        outcome: "crash-cut",
        required: [
          { kind: "perm.commit1" },
          { kind: "perm.send" },
          { kind: "perm.answer" },
          { kind: "host.crash", where: { point: "after-answer" } },
          { kind: "host.restart" },
          { kind: "perm.observed", where: { ledger: "intent", journal: "intent" } },
          { kind: "perm.prior", where: { state: "intent" } },
          { kind: "perm.recovered" },
        ],
        forbidden: [{ kind: "perm.send", maxCount: 1 }],
      },
      expected: { ok: true },
    },
    {
      name: "ps12",
      steps: buildPs12(),
      scenario: {
        name: "PS12",
        machine: "permission-delivery",
        outcome: "terminal",
        required: [
          { kind: "perm.commit2-failed" },
          { kind: "perm.prior", where: { unknown: true } },
          { kind: "perm.recovered" },
        ],
        forbidden: [{ kind: "perm.unknown-cleared" }],
      },
      expected: { ok: true },
    },
    {
      name: "ps13",
      steps: buildPs13(),
      scenario: {
        name: "PS13",
        machine: "permission-delivery",
        outcome: "early-refusal",
        required: [
          { kind: "perm.commit1-failed" },
          { kind: "perm.observed", where: { ledger: "none" } },
        ],
        forbidden: [{ kind: "perm.send" }],
      },
      expected: { ok: true },
    },
    {
      name: "ps14",
      steps: buildPs14(),
      scenario: {
        name: "PS14",
        machine: "permission-delivery",
        outcome: "terminal",
        required: [
          { kind: "perm.commit1" },
          { kind: "perm.authority" },
          { kind: "perm.send" },
          { kind: "perm.applicable", where: { site: "answer", applicable: false } },
          { kind: "perm.answer", where: { answered: "refused", refusedBeforeSend: true } },
          { kind: "perm.commit2", where: { ledger: "refusal" } },
        ],
        forbidden: [{ kind: "perm.answer", where: { answered: "delivered" } }],
      },
      expected: { ok: true },
    },
    {
      name: "gs1",
      steps: gs1,
      scenario: {
        name: "GS1",
        machine: "git-delivery",
        outcome: "terminal",
        required: [
          { kind: "git.policy-set", where: { mode: "merge" } },
          { kind: "git.authored" },
          { kind: "git.lineage" },
          { kind: "git.check", where: { passed: true } },
          { kind: "git.review", where: { verdict: "approved" } },
          { kind: "git.gate", where: { result: "pass" } },
          { kind: "git.dispatch" },
          { kind: "git.report", where: { kind: "delivery" } },
          { kind: "git.recorded", where: { method: "merge", claim: "agent-report" } },
          { kind: "git.attempt-cleared", where: { cause: "merge-recorded" } },
        ],
      },
      expected: { ok: true },
    },
    {
      name: "gs2",
      steps: gs2,
      scenario: {
        name: "GS2",
        machine: "git-delivery",
        outcome: "early-refusal",
        required: [
          { kind: "git.gate", where: { result: "reviewer-family-required" } },
          { kind: "git.hold" },
        ],
        forbidden: [{ kind: "git.dispatch" }],
      },
      expected: { ok: true },
    },
    {
      name: "gs3",
      steps: buildGs3(),
      scenario: {
        name: "GS3",
        machine: "git-delivery",
        outcome: "early-refusal",
        required: [
          { kind: "git.policy-set", exactCount: 2 },
          { kind: "git.gate", where: { result: "policy-changed" } },
        ],
        forbidden: [{ kind: "git.dispatch" }],
      },
      expected: { ok: true },
    },
    {
      name: "gs4",
      steps: buildGs4(),
      scenario: {
        name: "GS4",
        machine: "git-delivery",
        outcome: "terminal",
        required: [
          { kind: "git.policy-set", where: { mode: "pr" } },
          { kind: "git.dispatch" },
          { kind: "git.report", where: { kind: "pull-request" } },
          { kind: "git.recorded", where: { method: "pull-request" } },
        ],
        forbidden: [{ kind: "git.recorded", where: { method: "merge" } }],
      },
      expected: { ok: true },
    },
    {
      name: "gs5",
      steps: gs5,
      scenario: {
        name: "GS5",
        machine: "git-delivery",
        outcome: "crash-cut",
        required: [
          { kind: "git.dispatch" },
          { kind: "host.crash", where: { point: "after-dispatch-save" } },
          { kind: "host.restart" },
          { kind: "git.attempt-observed", where: { present: true } },
          { kind: "git.report", where: { kind: "delivery-reconciliation" } },
        ],
        forbidden: [{ kind: "git.dispatch", maxCount: 1 }],
      },
      expected: { ok: true },
    },
    {
      name: "gs6",
      steps: buildGs6(),
      scenario: {
        name: "GS6",
        machine: "git-delivery",
        outcome: "terminal",
        required: [
          { kind: "git.dispatch" },
          { kind: "git.blocked", where: { code: "delivery-reconciliation-required" } },
        ],
        forbidden: [{ kind: "git.dispatch", maxCount: 1 }],
      },
      expected: { ok: true },
    },
    {
      name: "gs7",
      steps: gs7,
      scenario: {
        name: "GS7",
        machine: "git-delivery",
        outcome: "terminal",
        required: [
          { kind: "git.publish", where: { result: "failed" } },
          { kind: "git.publication" },
          { kind: "git.publish", where: { result: "published" } },
        ],
      },
      expected: { ok: true },
    },
    {
      name: "gs8",
      steps: gs8,
      scenario: {
        name: "GS8",
        machine: "git-delivery",
        outcome: "terminal",
        required: [
          { kind: "git.report", where: { kind: "delivery-reconciliation", disposition: "no-publication" } },
          { kind: "git.revision", where: { cause: "moved-base" } },
          { kind: "git.attempt-cleared", where: { cause: "revision-advanced" } },
          { kind: "git.gate", where: { revision: 2, result: "pass" } },
        ],
      },
      expected: { ok: true },
    },
    {
      name: "gs9",
      steps: gs9,
      scenario: {
        name: "GS9",
        machine: "git-delivery",
        outcome: "terminal",
        required: [
          { kind: "git.recorded", where: { method: "merge" } },
          { kind: "git.goal-evidence", where: { accepted: true, source: "host-receipt" } },
        ],
        forbidden: [{ kind: "git.goal-evidence", where: { source: "agent-report", accepted: true } }],
      },
      expected: { ok: true },
    },
    {
      name: "gs10",
      steps: gs10,
      scenario: {
        name: "GS10",
        machine: "git-delivery",
        outcome: "crash-cut",
        required: [
          { kind: "git.recorded" },
          { kind: "host.crash", where: { point: "after-recorded-save" } },
          { kind: "host.restart" },
          { kind: "git.attempt-observed", where: { present: false } },
        ],
        forbidden: [{ kind: "git.dispatch", maxCount: 1 }],
      },
      expected: { ok: true },
    },
    {
      name: "ss1",
      steps: ss1,
      scenario: {
        name: "SS1",
        machine: "sprite-ownership",
        outcome: "terminal",
        required: [
          { kind: "sprite.lock", where: { held: true } },
          { kind: "sprite.answering", where: { answering: false } },
          { kind: "sprite.census", where: { gone: true } },
          { kind: "sprite.lookup", where: { result: "present-owned" } },
          { kind: "sprite.reserve" },
          { kind: "sprite.spawn", where: { resume: true } },
          { kind: "sprite.starting" },
          { kind: "sprite.journal-observed" },
          { kind: "sprite.replay", where: { result: "match" } },
          { kind: "sprite.admit" },
          { kind: "sprite.attached" },
          { kind: "sprite.stable" },
          { kind: "sprite.unlock" },
        ],
      },
      expected: { ok: true },
    },
    {
      name: "ss2",
      steps: buildSs2(),
      scenario: {
        name: "SS2",
        machine: "sprite-ownership",
        outcome: "early-refusal",
        required: [
          { kind: "sprite.answering", where: { answering: true } },
          { kind: "sprite.recover-exit", where: { reason: "answering" } },
        ],
        forbidden: [{ kind: "sprite.reserve" }],
      },
      expected: { ok: true },
    },
    {
      name: "ss3",
      steps: buildSs3(),
      scenario: {
        name: "SS3",
        machine: "sprite-ownership",
        outcome: "early-refusal",
        required: [
          { kind: "sprite.census", where: { gone: false } },
          { kind: "sprite.recover-exit", where: { reason: "census-alive" } },
        ],
        forbidden: [{ kind: "sprite.reserve" }],
      },
      expected: { ok: true },
    },
    {
      name: "ss4",
      steps: ss4,
      scenario: {
        name: "SS4",
        machine: "sprite-ownership",
        outcome: "early-refusal",
        required: [
          { kind: "sprite.lookup", where: { result: "absent" } },
          { kind: "sprite.absent-confirmed" },
          { kind: "sprite.absent-recorded" },
          { kind: "sprite.recover-exit", where: { reason: "absent" } },
        ],
        forbidden: [{ kind: "sprite.reserve" }, { kind: "sprite.spawn" }],
      },
      expected: { ok: true },
    },
    {
      name: "ss5",
      steps: buildSs5(),
      scenario: {
        name: "SS5",
        machine: "sprite-ownership",
        outcome: "early-refusal",
        required: [
          { kind: "sprite.lock", where: { held: false } },
        ],
        forbidden: [{ kind: "sprite.reserve" }],
      },
      expected: { ok: true },
    },
    {
      name: "ss6",
      steps: buildSs6(),
      scenario: {
        name: "SS6",
        machine: "sprite-ownership",
        outcome: "crash-cut",
        required: [
          { kind: "sprite.reserve", where: { epoch: 2 } },
          { kind: "host.crash", where: { point: "after-reserve" } },
          { kind: "host.restart" },
          { kind: "sprite.census", where: { basis: "no-identity" } },
          { kind: "sprite.reserve", where: { epoch: 3 } },
        ],
      },
      expected: { ok: true },
    },
    {
      name: "ss7",
      steps: buildSs7(),
      scenario: {
        name: "SS7",
        machine: "sprite-ownership",
        outcome: "crash-cut",
        required: [
          { kind: "sprite.spawn", where: { epoch: 2 } },
          { kind: "host.crash", where: { point: "after-spawn" } },
          { kind: "host.restart" },
          { kind: "sprite.reserve", where: { epoch: 3 } },
          { kind: "sprite.starting-refused", where: { epoch: 2 } },
        ],
        forbidden: [{ kind: "sprite.write", where: { epoch: 2 } }],
      },
      expected: { ok: true },
    },
    {
      name: "ss8",
      steps: ss8,
      scenario: {
        name: "SS8",
        machine: "sprite-ownership",
        outcome: "terminal",
        required: [
          { kind: "sprite.replay", where: { result: "mismatch" } },
          { kind: "sprite.missing", where: { reason: "mismatch" } },
        ],
        forbidden: [{ kind: "sprite.admit", where: { epoch: 2 } }],
      },
      expected: { ok: true },
    },
    {
      name: "ss9",
      steps: buildSs9(),
      scenario: {
        name: "SS9",
        machine: "sprite-ownership",
        outcome: "crash-cut",
        required: [
          { kind: "sprite.input-intent" },
          { kind: "sprite.input-send" },
          { kind: "host.crash", where: { point: "after-input-intent" } },
          { kind: "host.restart" },
          { kind: "sprite.input-restored", where: { state: "uncertain" } },
          { kind: "sprite.input-welcome", where: { state: "uncertain", retired: true } },
        ],
        forbidden: [{ kind: "sprite.input-send", where: { requestId: "in-1" }, maxCount: 1 }],
      },
      expected: { ok: true },
    },
    {
      name: "ss10",
      steps: buildSs10(),
      scenario: {
        name: "SS10",
        machine: "sprite-ownership",
        outcome: "terminal",
        required: [
          { kind: "sprite.runner-observed" },
          { kind: "sprite.input-welcome", where: { state: "delivered", final: true } },
        ],
      },
      expected: { ok: true },
    },
    { name: "m-pd1a", steps: mPd1a, scenario: { name: "M-PD1a", machine: "permission-delivery", outcome: "terminal", required: [{ kind: "perm.send" }] }, expected: { ok: false, class: "IllegalTransition", rule: "PD1" } },
    { name: "m-pd4b", steps: mPd4b, scenario: { name: "M-PD4b", machine: "permission-delivery", outcome: "crash-cut", required: [{ kind: "perm.prior" }] }, expected: { ok: false, class: "ForbiddenTransition", rule: "PD4" } },
    { name: "m-pd5", steps: mPd5, scenario: { name: "M-PD5", machine: "permission-delivery", outcome: "terminal", required: [{ kind: "perm.commit2" }] }, expected: { ok: false, class: "IllegalTransition", rule: "PD5" } },
    { name: "m-pd7", steps: mPd7, scenario: { name: "M-PD7", machine: "permission-delivery", outcome: "early-refusal", required: [{ kind: "perm.observed" }] }, expected: { ok: false, class: "StateMismatch", rule: "PD7" } },
    { name: "m-pd9", steps: mPd9, scenario: { name: "M-PD9", machine: "permission-delivery", outcome: "early-refusal", required: [{ kind: "perm.refused-before-intent" }] }, expected: { ok: false, class: "IllegalTransition", rule: "PD9" } },
    { name: "m-gd4", steps: mGd4, scenario: { name: "M-GD4", machine: "git-delivery", outcome: "terminal", required: [{ kind: "git.dispatch" }] }, expected: { ok: false, class: "DuplicateDispatch", rule: "GD4" } },
    { name: "m-gd5b", steps: mGd5b, scenario: { name: "M-GD5b", machine: "git-delivery", outcome: "crash-cut", required: [{ kind: "git.attempt-observed" }] }, expected: { ok: false, class: "ForbiddenTransition", rule: "GD5" } },
    { name: "m-gd6a", steps: mGd6a, scenario: { name: "M-GD6a", machine: "git-delivery", outcome: "terminal", required: [{ kind: "git.recorded" }] }, expected: { ok: false, class: "IllegalTransition", rule: "GD6" } },
    { name: "m-gd6b", steps: mGd6b, scenario: { name: "M-GD6b", machine: "git-delivery", outcome: "terminal", required: [{ kind: "git.goal-evidence" }] }, expected: { ok: false, class: "ForbiddenTransition", rule: "GD6" } },
    { name: "m-gd6c", steps: mGd6c, scenario: { name: "M-GD6c", machine: "git-delivery", outcome: "crash-cut", required: [{ kind: "git.recorded" }] }, expected: { ok: false, class: "ForbiddenTransition", rule: "GD6" } },
    { name: "m-gd7", steps: mGd7, scenario: { name: "M-GD7", machine: "git-delivery", outcome: "terminal", required: [{ kind: "git.publication" }] }, expected: { ok: false, class: "StateMismatch", rule: "GD7" } },
    { name: "m-gd8", steps: mGd8, scenario: { name: "M-GD8", machine: "git-delivery", outcome: "terminal", required: [{ kind: "git.report" }] }, expected: { ok: false, class: "StateMismatch", rule: "GD8" } },
    { name: "m-gd9", steps: mGd9, scenario: { name: "M-GD9", machine: "git-delivery", outcome: "terminal", required: [{ kind: "git.revision" }] }, expected: { ok: false, class: "AuthorityStale", rule: "GD9" } },
    { name: "m-gd10", steps: mGd10, scenario: { name: "M-GD10", machine: "git-delivery", outcome: "early-refusal", required: [{ kind: "git.hold" }] }, expected: { ok: false, class: "ForbiddenTransition", rule: "GD10" } },
    { name: "m-so1", steps: mSo1, scenario: { name: "M-SO1", machine: "sprite-ownership", outcome: "terminal", required: [{ kind: "sprite.starting" }] }, expected: { ok: false, class: "IllegalTransition", rule: "SO1" } },
    { name: "m-so3", steps: mSo3, scenario: { name: "M-SO3", machine: "sprite-ownership", outcome: "early-refusal", required: [{ kind: "sprite.lock" }] }, expected: { ok: false, class: "IllegalTransition", rule: "SO3" } },
    { name: "m-so5a", steps: mSo5a, scenario: { name: "M-SO5a", machine: "sprite-ownership", outcome: "early-refusal", required: [{ kind: "sprite.lookup" }] }, expected: { ok: false, class: "ForbiddenTransition", rule: "SO5" } },
    { name: "m-so5b", steps: mSo5b, scenario: { name: "M-SO5b", machine: "sprite-ownership", outcome: "terminal", required: [{ kind: "sprite.absent-recorded" }] }, expected: { ok: false, class: "IllegalTransition", rule: "SO5" } },
    { name: "m-so7b", steps: mSo7b, scenario: { name: "M-SO7b", machine: "sprite-ownership", outcome: "terminal", required: [{ kind: "sprite.replay" }] }, expected: { ok: false, class: "ForbiddenTransition", rule: "SO7" } },
    { name: "m-so8c", steps: mSo8c, scenario: { name: "M-SO8c", machine: "sprite-ownership", outcome: "terminal", required: [{ kind: "sprite.input-replay" }] }, expected: { ok: false, class: "ForbiddenTransition", rule: "SO8" } },
  ];
}
