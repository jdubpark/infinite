import {
  boolField,
  enumField,
  fail,
  familiesField,
  nonEmptyString,
  nonNegativeInt,
  nullableEnumField,
  nullablePositiveInt,
  nullableString,
  positiveInt,
  runMachineCheck,
  type ConformanceFailure,
  type ConformanceResult,
  type EntityStateClass,
  type KindSpec,
  type MachineContext,
  type MachineSpec,
  type Scenario,
} from "./machine.js";
import type { TraceStep } from "./trace.js";

type GitPhase =
  | "idle"
  | "gated"
  | "held"
  | "dispatched"
  | "reported"
  | "recorded"
  | "blocked"
  | "dormant";

type GitGlobal = Record<string, never>;

type GitState = {
  policy?: { digest: string; mode: "merge" | "pr" | "review-only"; version: number };
  head?: string;
  revision: number;
  authored: Map<string, string>;
  chain: { base?: string; heads: string[]; carriedFamilies: Set<string>; carriedUnknown: boolean };
  lineage?: { head: string; families: Set<string>; unknown: boolean };
  check?: { head: string; revision: number; round: number; passed: boolean };
  review?: { head: string; revision: number; round: number; verdict: string; family: string };
  gate?: { head: string; revision: number; round: number; policyDigest: string; policyVersion: number; result: string };
  attempt?: { memberId: string; revision: number; head: string; policyDigest: string; mode: "merge" | "pr" };
  report?: { kind: string; head: string; mergeCommit: string | null };
  merged: Set<string>;
  publication: { commit: string | null; failureCommit: string | null };
  lastPublish?: { head: string; result: "published" | "failed" };
  phase: GitPhase;
  dispatchedEver: boolean;
  restartedWithAttempt: boolean;
  heldAt?: { head: string; round: number };
  revisionAdvancedSinceGate: boolean;
  reportRefusedEarly: boolean;
};

export const GIT_DELIVERY_VOCABULARY: Readonly<Record<string, KindSpec>> = {
  "git.authored": {
    source: "harness",
    fields: {
      head: nonEmptyString,
      family: nonEmptyString,
    },
  },
  "git.policy-set": {
    source: "harness",
    fields: {
      policyDigest: nonEmptyString,
      mode: enumField(["merge", "pr", "review-only"] as const),
    },
  },
  "git.remote-observed": {
    source: "harness",
    fields: {
      branchHead: nullableString,
      pr: nullablePositiveInt,
      merged: boolField,
      mergeCommit: nullableString,
    },
  },
  "git.integrate": {
    source: "product",
    fields: {
      revision: positiveInt,
      headBefore: nonEmptyString,
      headAfter: nonEmptyString,
    },
  },
  "git.rebase": {
    source: "product",
    fields: {
      revision: positiveInt,
      previousHead: nonEmptyString,
      newBase: nonEmptyString,
    },
  },
  "git.lineage": {
    source: "product",
    fields: {
      head: nonEmptyString,
      families: familiesField,
      unknown: boolField,
    },
  },
  "git.check": {
    source: "product",
    fields: {
      head: nonEmptyString,
      revision: positiveInt,
      round: nonNegativeInt,
      passed: boolField,
    },
  },
  "git.review": {
    source: "product",
    fields: {
      head: nonEmptyString,
      revision: positiveInt,
      round: nonNegativeInt,
      verdict: enumField(["approved", "changes-requested", "rejected"] as const),
      reviewerMemberId: nonEmptyString,
      reviewerFamily: nonEmptyString,
    },
  },
  "git.gate": {
    source: "product",
    fields: {
      head: nonEmptyString,
      revision: positiveInt,
      round: nonNegativeInt,
      policyDigest: nonEmptyString,
      result: enumField([
        "pass",
        "reviewer-family-required",
        "policy-changed",
        "not-reviewed",
        "branch-unknown",
        "reconciliation-required",
      ] as const),
    },
  },
  "git.hold": {
    source: "product",
    fields: {
      head: nonEmptyString,
      reason: enumField(["reviewer-family-required"] as const),
    },
  },
  "git.dispatch": {
    source: "product",
    fields: {
      memberId: nonEmptyString,
      revision: positiveInt,
      head: nonEmptyString,
      policyDigest: nonEmptyString,
      mode: enumField(["merge", "pr"] as const),
    },
  },
  "git.attempt-observed": {
    source: "product",
    fields: {
      present: boolField,
      memberId: nullableString,
      head: nullableString,
    },
  },
  "git.blocked": {
    source: "product",
    fields: {
      code: enumField([
        "delivery-reconciliation-required",
        "delivery-recovery-exhausted",
        "relay-publication-refused",
      ] as const),
    },
  },
  "git.report": {
    source: "product",
    fields: {
      kind: enumField(["delivery", "pull-request", "delivery-repair", "delivery-reconciliation"] as const),
      memberId: nonEmptyString,
      revision: positiveInt,
      head: nonEmptyString,
      mergeCommit: nullableString,
      pr: nullablePositiveInt,
      disposition: nullableEnumField(["no-publication", "owned-branch", "pull-request"] as const),
      remoteHead: nullableString,
    },
  },
  "git.report-refused": {
    source: "product",
    fields: {
      kind: enumField(["delivery", "pull-request", "delivery-repair", "delivery-reconciliation"] as const),
      code: nonEmptyString,
    },
  },
  "git.recorded": {
    source: "product",
    fields: {
      method: enumField(["merge", "pull-request"] as const),
      head: nonEmptyString,
      mergeCommit: nullableString,
      pr: nullablePositiveInt,
      claim: enumField(["agent-report"] as const),
    },
  },
  "git.attempt-cleared": {
    source: "product",
    fields: {
      cause: enumField(["merge-recorded", "pr-recorded", "repair", "revision-advanced", "reconciled"] as const),
    },
  },
  "git.revision": {
    source: "product",
    fields: {
      from: positiveInt,
      to: positiveInt,
      head: nonEmptyString,
      cause: enumField(["moved-base", "repair"] as const),
    },
  },
  "git.publish": {
    source: "product",
    fields: {
      head: nonEmptyString,
      branchKind: enumField(["run", "checkpoint", "sibling"] as const),
      result: enumField(["published", "failed"] as const),
      category: nonEmptyString,
    },
  },
  "git.publication": {
    source: "product",
    fields: {
      commit: nullableString,
      failureCommit: nullableString,
    },
  },
  "git.goal-evidence": {
    source: "product",
    fields: {
      accepted: boolField,
      source: enumField(["host-receipt", "agent-report", "none"] as const),
      receiptCount: nonNegativeInt,
    },
  },
};

function derivedLineage(state: GitState): { families: Set<string>; unknown: boolean } {
  const families = new Set<string>(state.chain.carriedFamilies);
  let unknown = state.chain.carriedUnknown;
  for (const head of state.chain.heads) {
    const family = state.authored.get(head);
    if (!family || family === "unknown") unknown = true;
    else families.add(family);
  }
  return { families, unknown };
}

function checkForbidden(
  _ctx: MachineContext<GitState, GitGlobal>,
  state: GitState,
  step: TraceStep,
): ConformanceFailure | undefined {
  const { kind, payload } = step;

  if (kind === "git.goal-evidence") {
    const accepted = payload.accepted as boolean;
    const source = payload.source as "host-receipt" | "agent-report" | "none";
    const receiptCount = payload.receiptCount as number;
    if (accepted && (source !== "host-receipt" || receiptCount < 1)) {
      return fail("ForbiddenTransition", "GD6", `accepted goal evidence requires host-receipt with receiptCount>=1, saw ${source} (${receiptCount})`, step);
    }
    return undefined;
  }

  if (kind === "git.dispatch") {
    const head = payload.head as string;
    const memberId = payload.memberId as string;
    const revision = payload.revision as number;

    if (state.merged.has(head)) {
      return fail("ForbiddenTransition", "GD6", `cannot dispatch delivery for already merged head ${head}`, step);
    }
    if (state.heldAt && state.heldAt.head === head) {
      return fail("ForbiddenTransition", "GD10", `cannot dispatch delivery while held at head ${head} round ${state.heldAt.round}`, step);
    }
    if (
      state.restartedWithAttempt
      && state.attempt
      && (state.attempt.memberId !== memberId || state.attempt.revision !== revision || state.attempt.head !== head)
    ) {
      return fail("ForbiddenTransition", "GD5", "cannot dispatch another member after restart while prior attempt is unresolved", step);
    }
    return undefined;
  }

  if (kind === "git.recorded") {
    const method = payload.method as "merge" | "pull-request";
    const head = payload.head as string;
    if (method === "merge" && state.merged.has(head)) {
      return fail("ForbiddenTransition", "GD6", `cannot record a second merge for head ${head}`, step);
    }
  }

  return undefined;
}

function applyStep(
  _ctx: MachineContext<GitState, GitGlobal>,
  state: GitState,
  step: TraceStep,
): ConformanceFailure | undefined {
  const { kind, payload } = step;

  if (kind === "git.authored") {
    state.authored.set(payload.head as string, payload.family as string);
    return undefined;
  }

  if (kind === "git.policy-set") {
    const version = (state.policy?.version ?? 0) + 1;
    state.policy = {
      digest: payload.policyDigest as string,
      mode: payload.mode as "merge" | "pr" | "review-only",
      version,
    };
    return undefined;
  }

  if (kind === "git.remote-observed") {
    return undefined;
  }

  if (kind === "git.integrate") {
    const headBefore = payload.headBefore as string;
    const headAfter = payload.headAfter as string;
    if (state.head !== undefined && headBefore !== state.head) {
      return fail("StateMismatch", "GD1a", `git.integrate headBefore ${headBefore} disagrees with current head ${state.head}`, step);
    }
    if (state.chain.base === undefined) state.chain.base = headBefore;
    state.head = headAfter;
    if (headAfter !== headBefore) {
      state.chain.heads.push(headAfter);
    }
    state.revision = payload.revision as number;
    return undefined;
  }

  if (kind === "git.rebase") {
    const previousHead = payload.previousHead as string;
    const newBase = payload.newBase as string;
    if (state.head !== undefined && previousHead !== state.head) {
      return fail("StateMismatch", "GD1a", `git.rebase previousHead ${previousHead} disagrees with current head ${state.head}`, step);
    }
    const derived = derivedLineage(state);
    state.chain = {
      base: newBase,
      heads: [],
      carriedFamilies: derived.families,
      carriedUnknown: derived.unknown,
    };
    state.head = newBase;
    return undefined;
  }

  if (kind === "git.lineage") {
    const head = payload.head as string;
    const rawFamilies = payload.families as string;
    const unknown = payload.unknown as boolean;
    const families = new Set(rawFamilies === "" ? [] : rawFamilies.split("+"));
    if (state.head === undefined) {
      state.head = head;
      state.chain.base = head;
    }
    const derived = derivedLineage(state);
    if (head === state.head) {
      if (derived.unknown && !unknown) {
        return fail("StateMismatch", "GD1a", "git.lineage reports unknown=false while derived lineage is unknown", step);
      }
      for (const family of derived.families) {
        if (!families.has(family)) {
          return fail("StateMismatch", "GD1a", `git.lineage is missing derived writer family ${family}`, step);
        }
      }
    }
    state.lineage = { head, families, unknown };
    return undefined;
  }

  if (kind === "git.check") {
    const head = payload.head as string;
    if (state.head === undefined) state.head = head;
    if (head !== state.head) {
      return fail("StateMismatch", "GD2", `git.check head ${head} disagrees with current head ${state.head}`, step);
    }
    state.check = {
      head,
      revision: payload.revision as number,
      round: payload.round as number,
      passed: payload.passed as boolean,
    };
    return undefined;
  }

  if (kind === "git.review") {
    const head = payload.head as string;
    if (state.head === undefined) state.head = head;
    if (head !== state.head) {
      return fail("StateMismatch", "GD2", `git.review head ${head} disagrees with current head ${state.head}`, step);
    }
    const review = {
      head,
      revision: payload.revision as number,
      round: payload.round as number,
      verdict: payload.verdict as string,
      family: payload.reviewerFamily as string,
    };
    state.review = review;
    if (review.verdict === "approved" && state.heldAt && (review.head !== state.heldAt.head || review.round !== state.heldAt.round || review.family !== "unknown")) {
      const derived = derivedLineage(state);
      if (!derived.unknown && !derived.families.has(review.family)) {
        state.heldAt = undefined;
      }
    }
    return undefined;
  }

  if (kind === "git.gate") {
    const head = payload.head as string;
    const revision = payload.revision as number;
    const round = payload.round as number;
    const policyDigest = payload.policyDigest as string;
    const result = payload.result as string;

    if (state.phase !== "idle" && state.phase !== "held" && state.phase !== "recorded") {
      if (!(result !== "pass" && (state.phase === "dispatched" || state.phase === "dormant"))) {
        return fail("IllegalTransition", "GD1", `git.gate not allowed from phase ${state.phase}`, step);
      }
    }

    if (state.policy && policyDigest !== state.policy.digest) {
      if (result === "pass") {
        return fail("AuthorityStale", "GD3", `git.gate passed with policy ${policyDigest} while current policy is ${state.policy.digest}`, step);
      }
    }

    if (result === "pass") {
      if (state.policy && policyDigest !== state.policy.digest) {
        return fail("AuthorityStale", "GD3", `git.gate policy ${policyDigest} mismatches current policy ${state.policy.digest}`, step);
      }
      if (state.head !== undefined && head !== state.head) {
        return fail("AuthorityStale", "GD2", `git.gate head ${head} disagrees with current head ${state.head}`, step);
      }
      if (state.check && state.check.head !== head) {
        return fail("AuthorityStale", "GD2", `git.gate head ${head} disagrees with checked head ${state.check.head}`, step);
      }
      if (state.review && state.review.head !== head) {
        return fail("AuthorityStale", "GD2", `git.gate head ${head} disagrees with reviewed head ${state.review.head}`, step);
      }
      const checkOk = Boolean(
        state.check
        && state.check.passed
        && state.check.head === head
        && state.check.revision === revision
        && state.check.round === round,
      );
      const reviewOk = Boolean(
        state.review
        && state.review.verdict === "approved"
        && state.review.head === head
        && state.review.revision === revision
        && state.review.round === round,
      );
      if (!checkOk || !reviewOk) {
        return fail("StateMismatch", "GD1", "git.gate passed without passing check and approved review at head", step);
      }
      const mode = state.policy?.mode ?? "merge";
      if (mode === "review-only") {
        return fail("StateMismatch", "GD1", "git.gate cannot pass in review-only mode", step);
      }
      if (mode === "merge") {
        const derived = derivedLineage(state);
        if (derived.unknown || derived.families.size === 0) {
          return fail("StateMismatch", "GD1", "merge mode git.gate passed with unknown or empty derived lineage", step);
        }
        const reviewerFamily = state.review!.family;
        if (!reviewerFamily || reviewerFamily === "unknown" || derived.families.has(reviewerFamily)) {
          return fail("StateMismatch", "GD1", `merge mode git.gate passed with reviewer family ${reviewerFamily} inside derived lineage`, step);
        }
      }
      state.gate = {
        head,
        revision,
        round,
        policyDigest,
        policyVersion: state.policy?.version ?? 0,
        result,
      };
      state.heldAt = undefined;
      state.revisionAdvancedSinceGate = false;
      state.phase = "gated";
      return undefined;
    }

    state.gate = {
      head,
      revision,
      round,
      policyDigest,
      policyVersion: state.policy?.version ?? 0,
      result,
    };
    if (result === "reviewer-family-required") {
      state.heldAt = { head, round };
      state.phase = "held";
    } else {
      state.phase = "blocked";
    }
    return undefined;
  }

  if (kind === "git.hold") {
    if (state.phase !== "held" || state.gate?.result !== (payload.reason as string)) {
      return fail("IllegalTransition", "GD10", `git.hold requires prior matching gate result, phase is ${state.phase}`, step);
    }
    state.heldAt = { head: payload.head as string, round: state.gate.round };
    return undefined;
  }

  if (kind === "git.dispatch") {
    const memberId = payload.memberId as string;
    const revision = payload.revision as number;
    const head = payload.head as string;
    const policyDigest = payload.policyDigest as string;
    const mode = payload.mode as "merge" | "pr";

    if (state.revisionAdvancedSinceGate) {
      return fail("AuthorityStale", "GD9", "git.dispatch after git.revision requires a new check, review, and passing gate", step);
    }
    if (state.policy && (state.policy.mode !== mode || policyDigest !== state.policy.digest)) {
      return fail("AuthorityStale", "GD3", `git.dispatch mode ${mode} or policy ${policyDigest} disagrees with current policy`, step);
    }
    if (state.gate && state.policy && state.gate.policyVersion !== state.policy.version) {
      return fail("AuthorityStale", "GD3", "git.dispatch gate policy version is stale relative to git.policy-set", step);
    }
    if (
      (state.head !== undefined && head !== state.head)
      || (state.gate && head !== state.gate.head)
      || (state.check && head !== state.check.head)
      || (state.review && head !== state.review.head)
      || revision !== state.revision
      || (state.gate && state.gate.revision !== state.revision)
      || (state.gate && state.check && state.gate.round !== state.check.round)
      || (state.gate && state.review && state.gate.round !== state.review.round)
    ) {
      return fail("AuthorityStale", "GD2", `git.dispatch head ${head} rev ${revision} is stale relative to current head/gate/check/review`, step);
    }

    if (state.attempt) {
      if (state.attempt.memberId !== memberId || state.attempt.revision !== revision || state.attempt.head !== head) {
        if (state.attempt.revision !== revision && state.revision === revision) {
          return fail("AuthorityStale", "GD9", "prior delivery attempt must be cleared before dispatching at a new revision", step);
        }
        return fail("DuplicateDispatch", "GD4", `cannot dispatch ${memberId} while attempt for ${state.attempt.memberId} is unresolved`, step);
      }
      if (state.attempt.mode !== mode || state.attempt.policyDigest !== policyDigest) {
        return fail("AuthorityStale", "GD3", `git.dispatch mode ${mode} or policy ${policyDigest} disagrees with active attempt`, step);
      }
      if (!state.gate || state.gate.result !== "pass" || state.gate.policyDigest !== policyDigest) {
        return fail("IllegalTransition", "GD1", "re-dispatching an attempt still requires a current passing gate", step);
      }
      state.phase = "dispatched";
      return undefined;
    }

    if (state.phase !== "gated" || !state.gate || state.gate.result !== "pass") {
      return fail("IllegalTransition", "GD1", `git.dispatch requires a passing gate, phase is ${state.phase}`, step);
    }
    if (state.gate.policyDigest !== policyDigest) {
      return fail("AuthorityStale", "GD3", "git.dispatch policy digest disagrees with passing gate", step);
    }

    state.attempt = { memberId, revision, head, policyDigest, mode };
    state.dispatchedEver = true;
    state.phase = "dispatched";
    return undefined;
  }

  if (kind === "git.attempt-observed") {
    const present = payload.present as boolean;
    const memberId = payload.memberId as string | null;
    const head = payload.head as string | null;
    if (state.attempt) {
      if (!present || memberId !== state.attempt.memberId || head !== state.attempt.head) {
        return fail("StateMismatch", "GD5", "git.attempt-observed disagrees with modeled unresolved delivery attempt", step);
      }
      if (state.phase === "dormant") state.phase = "dispatched";
      return undefined;
    }
    if (present) {
      return fail("StateMismatch", "GD5", "git.attempt-observed reports present=true while no delivery attempt is modeled", step);
    }
    if (state.phase === "dormant") state.phase = "idle";
    return undefined;
  }

  if (kind === "git.report") {
    const reportKind = payload.kind as "delivery" | "pull-request" | "delivery-repair" | "delivery-reconciliation";
    const memberId = payload.memberId as string;
    const revision = payload.revision as number;
    const head = payload.head as string;
    const mergeCommit = payload.mergeCommit as string | null;
    const pr = payload.pr as number | null;
    const disposition = payload.disposition as "no-publication" | "owned-branch" | "pull-request" | null;
    const remoteHead = payload.remoteHead as string | null;

    if (!state.attempt) {
      return fail("AuthorityStale", "GD8", `git.report ${reportKind} requires an unresolved delivery attempt`, step);
    }
    if (state.attempt.memberId !== memberId || state.attempt.revision !== revision || state.attempt.head !== head) {
      return fail("AuthorityStale", "GD8", `git.report ${reportKind} does not match unresolved attempt`, step);
    }
    if (state.phase !== "dispatched" && state.phase !== "dormant") {
      return fail("IllegalTransition", "GD8", `git.report not allowed from phase ${state.phase}`, step);
    }
    if (reportKind === "delivery-reconciliation") {
      if (disposition === "no-publication" && (remoteHead !== null || pr !== null)) {
        return fail("StateMismatch", "GD8", "no-publication reconciliation requires remoteHead=null and pr=null", step);
      }
      if (disposition === "owned-branch" && (remoteHead !== head || pr !== null)) {
        return fail("StateMismatch", "GD8", "owned-branch reconciliation requires remoteHead==head and pr=null", step);
      }
      if (disposition === "pull-request" && (remoteHead !== head || pr === null)) {
        return fail("StateMismatch", "GD8", "pull-request reconciliation requires remoteHead==head and non-null pr", step);
      }
      if (disposition === null) {
        return fail("StateMismatch", "GD8", "delivery-reconciliation report requires a disposition", step);
      }
    }
    state.report = { kind: reportKind, head, mergeCommit };
    state.phase = "reported";
    return undefined;
  }

  if (kind === "git.report-refused") {
    if (state.phase !== "dispatched" && state.phase !== "dormant" && state.phase !== "idle") {
      return fail("IllegalTransition", "GD8", `git.report-refused not allowed from phase ${state.phase}`, step);
    }
    state.reportRefusedEarly = true;
    return undefined;
  }

  if (kind === "git.recorded") {
    const method = payload.method as "merge" | "pull-request";
    const head = payload.head as string;
    const mergeCommit = payload.mergeCommit as string | null;
    const claim = payload.claim as string;

    if (state.phase !== "reported" || !state.report || !state.attempt) {
      return fail("IllegalTransition", "GD6", `git.recorded requires an accepted report, phase is ${state.phase}`, step);
    }
    if (claim !== "agent-report") {
      return fail("StateMismatch", "GD6", `git.recorded claim must be agent-report, saw ${claim}`, step);
    }
    if (method === "merge") {
      if (state.report.kind !== "delivery" || state.report.mergeCommit === null || mergeCommit === null || head !== state.attempt.head) {
        return fail("IllegalTransition", "GD6", "git.recorded merge requires prior delivery report with non-null mergeCommit and matching head", step);
      }
      state.merged.add(head);
    } else {
      if ((state.report.kind !== "pull-request" && state.report.kind !== "delivery-reconciliation") || head !== state.attempt.head) {
        return fail("IllegalTransition", "GD6", "git.recorded pull-request requires prior pull-request or reconciliation report at attempt head", step);
      }
    }
    state.phase = "recorded";
    return undefined;
  }

  if (kind === "git.attempt-cleared") {
    if (state.phase !== "recorded" && state.phase !== "reported" && state.phase !== "idle") {
      return fail("IllegalTransition", "GD5", `git.attempt-cleared not allowed from phase ${state.phase}`, step);
    }
    state.attempt = undefined;
    state.restartedWithAttempt = false;
    state.report = undefined;
    if (state.phase === "reported") state.phase = "idle";
    return undefined;
  }

  if (kind === "git.blocked") {
    const code = payload.code as string;
    if (code === "delivery-reconciliation-required" && !state.attempt && state.phase !== "blocked" && state.phase !== "idle") {
      return fail("IllegalTransition", "GD5", "delivery-reconciliation-required block requires an unresolved attempt", step);
    }
    state.phase = "blocked";
    return undefined;
  }

  if (kind === "git.revision") {
    const from = payload.from as number;
    const to = payload.to as number;
    const head = payload.head as string;
    if (from !== state.revision || to !== state.revision + 1) {
      return fail("StateMismatch", "GD9", `git.revision from=${from} to=${to} disagrees with current revision ${state.revision}`, step);
    }
    state.revision = to;
    state.head = head;
    state.check = undefined;
    state.review = undefined;
    state.gate = undefined;
    state.heldAt = undefined;
    state.revisionAdvancedSinceGate = true;
    state.phase = "idle";
    return undefined;
  }

  if (kind === "git.publish") {
    if (state.lastPublish !== undefined) {
      return fail("MissingObservation", "GD7", "previous git.publish had no git.publication readback before another git.publish", step);
    }
    state.lastPublish = {
      head: payload.head as string,
      result: payload.result as "published" | "failed",
    };
    return undefined;
  }

  if (kind === "git.publication") {
    if (!state.lastPublish) {
      return fail("StateMismatch", "GD7", "git.publication must follow git.publish", step);
    }
    const commit = payload.commit as string | null;
    const failureCommit = payload.failureCommit as string | null;
    if (state.lastPublish.result === "failed") {
      if (commit !== state.publication.commit || failureCommit !== state.lastPublish.head) {
        return fail("StateMismatch", "GD7", `failed publish must keep prior commit ${String(state.publication.commit)} and record failureCommit ${state.lastPublish.head}`, step);
      }
      state.publication = { commit: state.publication.commit, failureCommit };
    } else {
      if (commit !== state.lastPublish.head || failureCommit !== null) {
        return fail("StateMismatch", "GD7", `successful publish must set commit ${state.lastPublish.head} and failureCommit=null`, step);
      }
      state.publication = { commit, failureCommit: null };
    }
    state.lastPublish = undefined;
    return undefined;
  }

  if (kind === "git.goal-evidence") {
    return undefined;
  }

  return fail("IllegalTransition", "schema", `unhandled kind ${kind}`, step);
}

export const gitDeliveryMachine: MachineSpec<GitState, GitGlobal> = {
  machine: "git-delivery",
  vocabulary: GIT_DELIVERY_VOCABULARY,
  createGlobal: () => ({}),
  createEntity: () => ({
    revision: 1,
    authored: new Map(),
    chain: { heads: [], carriedFamilies: new Set(), carriedUnknown: false },
    merged: new Set(),
    publication: { commit: null, failureCommit: null },
    phase: "idle",
    dispatchedEver: false,
    restartedWithAttempt: false,
    revisionAdvancedSinceGate: false,
    reportRefusedEarly: false,
  }),
  checkForbidden,
  step: applyStep,
  onCrash(ctx) {
    for (const state of ctx.entities.values()) {
      if (state.phase === "dispatched" || state.phase === "reported" || state.phase === "gated" || state.lastPublish !== undefined) {
        state.phase = "dormant";
      }
      state.lastPublish = undefined;
    }
  },
  onRestart(ctx) {
    for (const state of ctx.entities.values()) {
      if (state.attempt) {
        state.restartedWithAttempt = true;
      }
    }
  },
  classify(state): EntityStateClass {
    if (state.lastPublish !== undefined) return "open";
    if (state.phase === "dormant") return "dormant";
    if (state.phase === "held") return "early-exit";
    if (state.phase === "blocked") {
      return state.dispatchedEver ? "final" : "early-exit";
    }
    if (state.phase === "dispatched" && state.reportRefusedEarly && state.attempt) {
      return "final";
    }
    if (state.phase === "recorded") {
      return state.attempt ? "open" : "final";
    }
    if (state.phase === "idle") {
      return state.attempt ? "open" : "final";
    }
    return "open";
  },
  hasDurableEffect(state): boolean {
    return state.dispatchedEver;
  },
};

export function checkGitDeliveryTrace(
  trace: readonly TraceStep[],
  scenario: Omit<Scenario, "machine">,
): ConformanceResult {
  return runMachineCheck(gitDeliveryMachine, trace, { ...scenario, machine: "git-delivery" });
}
