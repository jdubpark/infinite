import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { advanceEpoch, configurationModule } from "../packages/host/src/configuration-store.js";
import { ComparisonPass } from "../packages/host/src/eval-comparison.js";
import { readHoldoutPriorsForProfile, readPriors } from "../packages/host/src/eval-priors.js";
import { evalCorpusModule } from "../packages/host/src/eval-store.js";
import { EVAL_TRIALS_MODULE, EVAL_TRIALS_VERSION, evalTrialsModule, SCHEMA_TRIALS_V1, SCHEMA_TRIALS_V2 } from "../packages/host/src/eval-trial-store.js";
import { trialProfileKey } from "../packages/host/src/eval-trial-rules.js";
import { EvidenceStore, evidenceDatabasePath } from "../packages/host/src/evidence/store.js";
import { outcomeModule } from "../packages/host/src/outcome-store.js";
import { evaluateImplementer, identityOf, startFrame, type RouterStart } from "../packages/host/src/routing-auto.js";
import { pinRouting } from "../packages/host/src/routing-policy.js";
import { EVAL_PRIOR_MAX_MASS, posterior, type RoutingTarget } from "../packages/host/src/routing-posterior.js";
import { routingStatus } from "../packages/host/src/routing-reads.js";
import { RoutingRecorder } from "../packages/host/src/routing-recorder.js";
import { routingModule } from "../packages/host/src/routing-store.js";
import type { EvalPriorInput, RoutingEvidenceRow } from "../packages/host/src/routing-types.js";
import type { TeamTask } from "../packages/host/src/team-types.js";
import { teamContext, teamPrompt } from "../packages/host/src/team-prompts.js";
import { groupId, NOW, PROFILE_A, PROFILE_B, PROJECT, seedJob, seedTasks, seedTrials } from "./fixtures/eval-comparison.js";
import { smallRun } from "./fixtures/team-prompt-run.js";
import { mixedLineup } from "./team-fixture.js";

const ago = (days: number) => new Date(Date.parse(NOW) - days * 86_400_000).toISOString();

test("comparison keeps UI and coding trials in separate start cells for replay and holdout routing", t => {
  const root = mkdtempSync(join(tmpdir(), "infinite-prior-tracks-"));
  const store = new EvidenceStore({ databasePath: evidenceDatabasePath(root), vaultKey: Buffer.alloc(32, 2) });
  t.after(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
  store.register(evalCorpusModule(store, () => NOW));
  store.register(evalTrialsModule(store, () => NOW));
  const tasks = seedTasks({ store }, 4, false);
  const tracks = ["track4-product-ui", "track3-spec-coding"] as const;
  store.write(tx => tasks.forEach((id, i) => {
    const features = { role: "implementer", area: "core", kind: "bugfix", track: tracks[i % 2], risk: "normal", featureVersion: 1 };
    tx.run("UPDATE eval_tasks SET payload = ? WHERE task_id = ?", tx.seal("eval_tasks", id, { features }), id);
    if (i >= 2) tx.run("UPDATE eval_groups SET holdout = 1, set_at = ? WHERE group_id = ?", NOW, groupId(i));
  }));
  const pass = new ComparisonPass({ store, now: () => NOW, config: { projects: [] } });
  for (const [kind, ids] of [["compare", tasks.slice(0, 2)], ["confirm", tasks.slice(2)]] as const) {
    seedJob({ store }, { jobId: kind, kind, tasks: ids });
    seedTrials({ store }, kind, ids, [[0, 3], [3, 0]]);
    assert.equal(pass.step(), "reported");
  }
  store.read(db => {
    const project = { id: PROJECT, team: { features: { areas: [{ id: "core" }] } } };
    const target: RoutingTarget = { projectRef: db.index("project", PROJECT), projectId: PROJECT, areaRef: db.index("area", "core"),
      area: "core", kind: "bugfix", track: tracks[1], featureMapRef: "fm", featureVersion: 1, point: "start" };
    const replay = readPriors(db, project, "dev").filter(prior => prior.profileId === PROFILE_A.id);
    const rows = readHoldoutPriorsForProfile(db, target.projectRef, identityOf(PROFILE_A), NOW);
    const current = { epoch: 1, promptVersion: "live" };
    assert.equal(replay.length, 2);
    assert.equal(rows.length, 2);
    for (const priors of [replay, { rows, expectedPromptVersion: rows[0]!.promptVersion }]) {
      const reward = posterior([], target, current, NOW, 1, undefined, priors).reward;
      assert.deepEqual(reward.map(record => record.posterior), [{ a: 1, b: 1 }, { a: 1, b: 4 }, { a: 4, b: 4 }]);
      const escalation: RoutingTarget = { ...target, point: "escalation" };
      assert.deepEqual(posterior([], escalation, current, NOW, 1, undefined, priors), posterior([], escalation, current, NOW, 1));
    }
  });
});

test("reward blends one decayed holdout budget across project and cell, then live failures dominate", () => {
  const target: RoutingTarget = { projectRef: "p", areaRef: "core", kind: "fix", featureMapRef: "fm", featureVersion: 1, point: "start" };
  const current = { epoch: 2, promptVersion: "live" };
  const prior: EvalPriorInput = { areaRef: "core", kind: "fix", profileEpoch: 2, promptVersion: "trial", trials: 30, resolved: 30, generatedAt: NOW };
  const priors = { expectedPromptVersion: "trial", rows: [
    prior, { ...prior, kind: null, resolved: 0, generatedAt: ago(30) }, { ...prior, resolved: 0, generatedAt: ago(181) },
  ] };
  const plain = posterior([], target, current, NOW);
  const blended = posterior([], target, current, NOW, 1, undefined, priors);
  assert.deepEqual(blended.reward.map(level => level.posterior), [{ a: 1, b: 1 }, { a: 1, b: 3 }, { a: 5, b: 3 }]);
  assert.equal(blended.theta.a + blended.theta.b - 2, EVAL_PRIOR_MAX_MASS);
  assert.deepEqual(blended.rescue, plain.rescue);
  assert.deepEqual(blended.rows, { production: 0, duel: 0 });
  assert.deepEqual(posterior([], target, { ...current, epoch: 3 }, NOW, 1, undefined, priors), plain);
  assert.deepEqual(posterior([], target, current, NOW, 1, undefined, { ...priors, expectedPromptVersion: "changed" }), plain);

  const losses: RoutingEvidenceRow[] = Array.from({ length: 100 }, (_, i) => ({
    ...target, outcomeId: String(i), source: "production", profileEpoch: 2, promptVersion: "live",
    provider: "provider", model: "model", effort: null, disposition: "stalled", exclusion: null, flags: [],
    integrated: 0, accepted: 0, firstPass: 0, held: null, endedAt: NOW, frozenAt: NOW, ownerScore: null, listUsd: null,
  }));
  const observed = posterior(losses, target, current, NOW, 1, undefined, priors);
  assert.deepEqual(observed.theta, { a: 5, b: 103 });
  assert.deepEqual(observed.phi, posterior(losses, target, current, NOW, 1).phi);
  assert.deepEqual(observed.rows, { production: 100, duel: 0 });
});

test("opening a v2 trial store preserves old priors as dev and keeps them out of routing", t => {
  const root = mkdtempSync(join(tmpdir(), "infinite-prior-migration-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const options = { databasePath: evidenceDatabasePath(root), vaultKey: Buffer.alloc(32, 1) };
  const legacy = new EvidenceStore(options);
  try {
    legacy.register({
      name: EVAL_TRIALS_MODULE, version: 2, readVersion: 2,
      migrate(tx) { for (const sql of [...SCHEMA_TRIALS_V1, ...SCHEMA_TRIALS_V2]) tx.exec(sql); },
    });
    legacy.write(tx => tx.run("INSERT INTO eval_priors (prior_id, job_id, project_ref, configuration, profile_id, provider, model, effort, "
      + "profile_epoch, prompt_version, prompt_origin, tasks, trials, resolved, generated_at, expires_at) "
      + "VALUES ('old', 'job', 'project', 0, ?, ?, ?, 'high', 1, 'v1', 'assignment', 2, 4, 3, ?, ?)",
      PROFILE_A.id, PROFILE_A.provider, PROFILE_A.model, NOW, ago(-1)));
    assert.deepEqual(legacy.read(db => readHoldoutPriorsForProfile(db, "project", identityOf(PROFILE_A), NOW)), []);
  } finally {
    legacy.close();
  }
  const migrated = new EvidenceStore(options);
  try {
    migrated.register(evalTrialsModule(migrated, () => NOW));
    assert.equal(migrated.status().modules[EVAL_TRIALS_MODULE], "ready");
    const row = migrated.read(db => db.get("SELECT prior_id, set_kind, track, trials, resolved FROM eval_priors"));
    assert.deepEqual({ ...row }, { prior_id: "old", set_kind: "dev", track: null, trials: 4, resolved: 3 });
    const holdout = () => migrated.read(db => readHoldoutPriorsForProfile(db, "project", identityOf(PROFILE_A), NOW));
    assert.deepEqual(holdout(), []);
    migrated.write(tx => tx.run("UPDATE eval_priors SET set_kind = 'holdout' WHERE prior_id = 'old'"));
    assert.equal(holdout().length, 1);
    migrated.write(tx => tx.run("UPDATE schema_modules SET version = ?, read_version = ? WHERE name = ?", EVAL_TRIALS_VERSION + 1, EVAL_TRIALS_VERSION + 1, EVAL_TRIALS_MODULE));
    assert.deepEqual(holdout(), []);
  } finally {
    migrated.close();
  }
});

test("decision and status agree before eval is installed, after compare and confirm, and after invalidation", () => {
  const root = mkdtempSync(join(tmpdir(), "infinite-prior-routing-"));
  const store = new EvidenceStore({ databasePath: evidenceDatabasePath(root), vaultKey: Buffer.alloc(32, 2) });
  try {
    store.register(configurationModule());
    store.register(outcomeModule({ now: () => NOW }));
    store.register(routingModule());
    const lineup = { ...mixedLineup, implementers: [PROFILE_A, PROFILE_B] };
    const saved = { mode: "shadow" as const };
    const task: TeamTask = { id: "task", title: "Repair", instructions: "Repair parsing.", paths: ["parser.ts"],
      dependsOn: [], revision: 1, status: "pending", risk: "elevated" };
    const recorder = new RoutingRecorder({ store, now: () => NOW });
    const oldPin = recorder.pin(saved, "supervised", lineup, PROJECT);
    const run = smallRun({ projectId: PROJECT, lineup, tasks: [task], routing: oldPin });
    const input: RouterStart = { run, task, limited: new Set(), featureMap: undefined, publishHeads: true, entryTools: false,
      objectiveDigest: false, codeMode: false };
    const score = () => {
      const decision = store.read(db => evaluateImplementer(db, input, startFrame(input), { taskKey: "task", key: "decision" }, NOW,
        false, { point: "start", named: null }))!;
      const status = routingStatus(store, { ...input, saved, projectId: PROJECT, autonomy: "supervised", lineup, now: NOW });
      return {
        decision: decision.payload.candidates.map(candidate => candidate.thetaMean),
        status: status.cells.find(entry => entry.cell.scope === "new-task")!.profiles.map(profile => profile.mean),
        chosen: decision.row.chosenProfileId,
      };
    };
    const neutral = { decision: [0.5, 0.5], status: [0.5, 0.5], chosen: PROFILE_A.id };
    assert.deepEqual(score(), neutral);

    store.register(evalCorpusModule(store, () => NOW));
    store.register(evalTrialsModule(store, () => NOW));
    const currentPin = recorder.pin(saved, "supervised", lineup, PROJECT);
    assert.equal(oldPin?.algorithmVersion, 3);
    assert.equal(currentPin?.algorithmVersion, 4);
    assert.notEqual(oldPin?.digest, currentPin?.digest);
    run.routing = currentPin;
    const [dev, holdout] = seedTasks({ store }, 2, false);
    store.write(tx => tx.run("UPDATE eval_groups SET holdout = 1, set_at = ? WHERE group_id = ?", NOW, groupId(1)));
    const pass = new ComparisonPass({ store, now: () => NOW, config: { projects: [] } });
    const confirmed = { decision: [0.2, 0.8], status: [0.2, 0.8], chosen: PROFILE_B.id };
    for (const [kind, taskId, results] of [["confirm", holdout!, [[0], [3]]], ["compare", dev!, [[3], [0]]]] as const) {
      seedJob({ store }, { jobId: kind, kind, tasks: [taskId] });
      seedTrials({ store }, kind, [taskId], results.map(counts => [...counts]));
      assert.equal(pass.step(), "reported");
      assert.deepEqual(score(), confirmed);
      run.routing = oldPin;
      const legacyDecision = kind === "confirm" ? neutral.decision : [0.8, 0.2];
      assert.deepEqual(score(), { ...neutral, decision: legacyDecision, status: confirmed.status });
      run.routing = currentPin;
    }
    const escalation = store.read(db => evaluateImplementer(db, input, startFrame(input), { taskKey: "task", key: "escalation" }, NOW,
      false, { point: "escalation", named: null }))!;
    assert.deepEqual(escalation.payload.candidates.map(candidate => candidate.thetaMean), [0.5, 0.5]);
    assert.deepEqual(store.read(db => db.all("SELECT job_id, set_kind, count(*) AS n FROM eval_priors GROUP BY job_id, set_kind ORDER BY job_id"))
      .map(row => ({ ...row })), [{ job_id: "compare", set_kind: "dev", n: 2 }, { job_id: "confirm", set_kind: "holdout", n: 2 }]);

    const autoRun = smallRun({ projectId: PROJECT, lineup, tasks: [task], routing: pinRouting({ mode: "auto" }, "supervised", lineup, NOW, true) });
    const prompt = () => teamPrompt(autoRun, "implementer", task, undefined, PROFILE_B.provider, PROFILE_B);
    const context = () => JSON.stringify(teamContext(autoRun, undefined, undefined, "implementer"));
    const before = [prompt(), context()];
    const chosen = recorder.applyStart({ ...input, run: autoRun });
    assert.equal(chosen?.id, PROFILE_B.id);
    assert.deepEqual(task.routing, { profileId: PROFILE_B.id, by: "router" });
    assert.deepEqual([prompt(), context()], before);

    advanceEpoch(store, { profile: trialProfileKey(PROFILE_A), requestId: "new-epoch", now: NOW });
    assert.deepEqual(score(), { decision: [0.5, 0.8], status: [0.5, 0.8], chosen: PROFILE_B.id });
    store.write(tx => tx.run("UPDATE eval_priors SET expires_at = ? WHERE job_id = 'confirm'", ago(1)));
    assert.deepEqual(score(), neutral);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});
