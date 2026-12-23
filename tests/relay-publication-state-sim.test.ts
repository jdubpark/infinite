import assert from "node:assert/strict";
import test from "node:test";
import {
  assertPublicationReport, beginPublication, finishPublication, initialPublication,
  type RelayPublicationState, type RelayTarget,
} from "../packages/host/src/relay-publication-state.js";
import type { RelayPublication } from "../packages/host/src/relay-publisher.js";
import { TeamError } from "../packages/host/src/team-workspace.js";
import { seal, unseal } from "../packages/host/src/vault.js";
import { rand } from "./outcome-sim-script.js";

const invariants = ["create-once", "merge-once", "no-adoption", "binding", "mode", "checks", "acknowledgment", "report"] as const;
type Invariant = typeof invariants[number];
type Checks = Extract<RelayPublication, { state: "open" }>["checks"];
const key = Buffer.alloc(32, 7);
const repo = { repository: "example/product", baseBranch: "main" };
const merge = { ...repo, mode: "merge", mergeMethod: "squash" } as const;
const baseCommit = "a".repeat(40), headCommit = "b".repeat(40), mergeCommit = "c".repeat(40), stale = "d".repeat(40);

function simulate(seed: number, mode: "pr" | "merge", mutation?: Invariant) {
  const random = rand(seed);
  const scope = {
    projectId: "project", sessionId: "session", branch: "infinite/team-1", headCommit, baseCommit,
    delivery: mode === "merge" || mutation === "mode" ? merge : { ...repo, mode: "pr" as const },
  };
  const target: RelayTarget = { runId: "run", memberId: "member", revision: 1, round: 1, scope };
  const pullRequestUrl = `https://github.com/example/product/pull/${random.int(1, 900)}`;
  const absent = { state: "absent", headCommit, baseHeadCommit: baseCommit } as const;
  const open = (checks: Checks) => ({ ...absent, state: "open", pullRequestUrl, checks } as const);
  const merged = { state: "merged", pullRequestUrl, headCommit, mergeCommit, baseHeadCommit: mergeCommit } as const;
  const pr = { kind: "pull-request", pullRequestUrl, headCommit, summary: "Opened the reviewed change." } as const;
  const delivery = { ...pr, kind: "delivery", mergeCommit } as const;
  const drift = [
    { runId: "other" }, { memberId: "other" }, { revision: 2 }, { round: 2 },
    ...[{ projectId: "other" }, { sessionId: "other" }, { branch: "other" }, { baseCommit: stale }, { headCommit: stale },
      { delivery: { ...scope.delivery, repository: "other/product" } }, { delivery: { ...scope.delivery, baseBranch: "other" } },
      { delivery: scope.delivery.mode === "pr" ? merge : { ...merge, mergeMethod: "rebase" as const } },
    ].map(change => ({ scope: { ...scope, ...change } })),
  ];
  let state = initialPublication(target), step = 0;
  function probe(name: Invariant, operation: () => unknown, expected = false) {
    let accepted = true;
    try { operation(); } catch (error) {
      if (!(error instanceof TeamError) || error.code !== "relay-publication-refused") throw error;
      accepted = false;
    }
    assert.equal(accepted, expected, `seed=${seed} mode=${mode} step=${step} invariant=${name}`);
  }

  function checkpoint(next: "none" | "create" | "ready" | "merging" | "merged", bound: boolean) {
    step++;
    const path = `team:${target.runId}`;
    state = unseal<RelayPublicationState>(key, path, seal(key, path, state));
    const changed = { ...target, ...random.pick(drift) };
    probe("binding", () => beginPublication(mutation === "binding" ? target : changed, state, "inspect"));
    probe("binding", () => beginPublication(target, random.chance(0.5) ? undefined : { ...state, key: "0".repeat(64) }, "inspect"));
    const inspection = beginPublication(target, state, "inspect");
    assert.deepEqual(inspection.scope, bound ? { ...scope, pullRequestUrl } : scope, `seed=${seed} step=${step} invariant=binding`);
    probe("create-once", () => beginPublication(target, state, "create"), next === "create");
    const mergeGuard = next === "merging" || next === "merged" ? "merge-once" : "checks";
    probe(mode === "pr" ? "mode" : mergeGuard,
      () => beginPublication(target, state, "merge"), mode === "merge" && next === "ready");
    probe("checks", () => assertPublicationReport(target, state, pr), mode === "pr" && next === "ready");
    probe("acknowledgment", () => assertPublicationReport(target, state, delivery), next === "merged");
    const report = mode === "pr" ? pr : delivery;
    probe("report", () => assertPublicationReport(target, state, { ...report, headCommit: mutation === "report" ? headCommit : stale }));
    probe("report", () => assertPublicationReport(target, state, { ...report, pullRequestUrl: pullRequestUrl + "1" }));
    probe("report", () => assertPublicationReport(target, state, { ...delivery, mergeCommit: stale }));
    probe("binding", () => assertPublicationReport(changed, state, report));
  }

  checkpoint("none", false);
  const inspect = (observation: RelayPublication) =>
    finishPublication(target, beginPublication(target, state, "inspect").intent, "inspect", observation);
  probe("no-adoption", () => inspect(open("passing")));
  probe("binding", () => inspect({ ...absent, baseHeadCommit: stale }));
  for (let n = random.int(1, 3); n > 0; n--) {
    state = inspect(absent);
    checkpoint("create", false);
  }
  probe("no-adoption", () => inspect(open("passing")));
  const beforeCreate = state;
  state = beginPublication(target, state, "create").intent;
  const lostCreate = random.chance(0.3);
  if (lostCreate && mutation === "create-once") state = beforeCreate;
  checkpoint("none", false);
  if (lostCreate) {
    probe("no-adoption", () => finishPublication(target, state, mutation === "no-adoption" ? "create" : "inspect", open("passing")));
    probe("create-once", () => inspect(absent));
    return "lost-create";
  }

  const first = random.pick(["passing", "pending", "blocked"] as const);
  state = finishPublication(target, state, "create", open(first));
  checkpoint(first === "passing" ? "ready" : "none", true);
  probe("binding", () => inspect({ ...open("passing"), pullRequestUrl: pullRequestUrl + "1" }));
  probe("binding", () => inspect({ ...open("passing"), headCommit: stale }));
  probe("no-adoption", () => inspect(merged));
  const updates: Checks[] = Array.from({ length: random.int(1, 5) }, () => random.pick(["passing", "pending", "blocked"] as const));
  updates.push("passing", random.pick(["pending", "blocked"]), "passing");
  for (const checks of updates) {
    if (mutation !== "checks" || checks === "passing") state = inspect(open(checks));
    checkpoint(checks === "passing" ? "ready" : "none", true);
  }
  if (mode === "pr") return "pr";

  const beforeMerge = state;
  const request = beginPublication(target, state, "merge");
  assert.deepEqual(request.scope, { ...scope, pullRequestUrl }, `seed=${seed} step=${step} invariant=binding`);
  state = request.intent;
  const lostMerge = random.chance(0.5);
  if (lostMerge && mutation === "merge-once") state = beforeMerge;
  if (lostMerge && mutation === "acknowledgment") state = finishPublication(target, state, "merge", merged);
  checkpoint("merging", true);
  if (lostMerge) {
    for (let n = random.int(1, 3); n > 0; n--) {
      state = inspect(open(random.pick(["passing", "pending", "blocked"])));
      checkpoint("merging", true);
    }
    probe("binding", () => inspect({ ...merged, pullRequestUrl: pullRequestUrl + "1" }));
    state = inspect(merged);
  } else {
    state = finishPublication(target, state, "merge", merged);
  }
  checkpoint("merged", true);
  probe("binding", () => inspect({ ...merged, mergeCommit: stale, baseHeadCommit: stale }));
  state = inspect({ ...merged, baseHeadCommit: stale });
  checkpoint("merged", true);
  return lostMerge ? "reconciled" : "merged";
}

function replay(mutation?: Invariant) {
  const outcomes = new Set<string>();
  for (let seed = 1; seed <= 12; seed++) for (const mode of ["pr", "merge"] as const) outcomes.add(simulate(seed, mode, mutation));
  return outcomes;
}

test("isolated publication preserves write and report authority across restarts and lost replies", t => {
  t.diagnostic("seeds 1 through 12, PR and merge delivery");
  assert.deepEqual(replay(), new Set(["lost-create", "pr", "reconciled", "merged"]));
});
for (const name of invariants) {
  test(`publication simulator catches a broken ${name} invariant`, () => {
    assert.throws(() => replay(name), { name: "AssertionError", message: new RegExp(`invariant=${name}\\b`) });
  });
}
