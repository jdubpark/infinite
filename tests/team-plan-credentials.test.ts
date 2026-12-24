import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { EventOutbox } from "../packages/host/src/evidence/outbox.js";
import { EvidenceStore, evidenceDatabasePath } from "../packages/host/src/evidence/store.js";
import { HookPayloadError } from "../packages/host/src/hooks.js";
import { spritesConfigSchema } from "../packages/host/src/sprites/config.js";
import { checkCredentials } from "../packages/host/src/sprites/guest-input.js";
import type { SpritesService } from "../packages/host/src/sprites/service.js";
import { assignment } from "../packages/host/src/team-kernel.js";
import { TEAM_CONTEXT_PATH } from "../packages/host/src/team-prompts.js";
import { PLAN_VERIFICATION_REFUSAL, teamReportEnvelopeSchema, type LiveTeamReport, type TeamMember, type TeamRun } from "../packages/host/src/team-types.js";
import type { Stored, TeamService } from "../packages/host/src/teams.js";
import { createTeamReportRoute } from "../packages/host/src/worker-team-report.js";
import { schedulerFixture } from "./fixtures/team-scheduler.js";
import { rand } from "./outcome-sim-script.js";

const header = () => ["-".repeat(5), "BEGIN ", "RSA ", "PRIVATE", " KEY", "-".repeat(5)].join("");
const accessToken = () => ["sk", "q".repeat(24)].join("-");
const spriteToken = () => ["fm2", "w".repeat(19)].join("_");
const marker = "discarded-draft";
const correctionEvent = "The host returned the plan to the project manager to remove credential-shaped text.";
const blockCode = "plan-credentials";
const corrections = (run: TeamRun) => (run as TeamRun & { credentialCorrections?: number[] }).credentialCorrections;

function plan(label = marker) {
  return {
    kind: "plan" as const, summary: `Prepare ${label}.`, parallelism: 1,
    brief: { title: `Write ${label}`, problem: `Missing ${label}`, evidence: [{ source: label, observation: `No ${label} yet.` }],
      dataShape: `One ${label} file`, acceptance: [`Check ${label}`], expectedOutcome: `Read ${label}`, uiChanges: false },
    tasks: ["first", "second"].map(part => ({ id: `${label}-${part}`, title: `Write ${label} ${part}`,
      instructions: `Add ${label} ${part}.`, paths: [`${label}-${part}.txt`], dependsOn: [] as string[] })),
    verification: { checks: [{ command: "node", args: ["--check", `${label}.js`] }] },
  };
}

type Plan = ReturnType<typeof plan>;
function withoutVerification({ verification: _verification, ...draft }: Plan) {
  return draft;
}

function matchingPlan(text = header()) {
  const draft = plan();
  draft.tasks[1]!.instructions += " " + text;
  return draft;
}

function containsRejectedText(value: unknown) {
  const text = JSON.stringify(value);
  return [marker, "BEGIN ", "RSA ", "PRIVATE", accessToken().slice(5), spriteToken().slice(5)].some(part => text.includes(part));
}

type Scheduler = { record(id: string): Stored; step(stored: Stored): Promise<void> };
function fixture({ ownerText, configuredChecks }: { ownerText?: string; configuredChecks?: boolean } = {}) {
  const f = schedulerFixture();
  f.run.headCommit = f.run.baseCommit;
  f.run.parallelismCeiling = 2;
  f.run.titleSource = "request";
  f.config.teams!.stallMinutes = 60;
  if (configuredChecks) {
    f.config.projects[0]!.team = { checks: [{ command: "node", args: ["--check", "configured.js"] }] };
    f.run.members[0]!.verificationRefused = true;
  } else {
    f.config.projects[0]!.team = { checks: [], establishChecks: true };
    f.run.establishChecks = true;
  }
  let sprites: SpritesService | undefined;
  if (ownerText) {
    f.run.objective = ownerText;
    f.run.members = [];
    f.run.provider = "claude";
    f.config.agents.claude = { command: "claude", args: [] };
    const config = spritesConfigSchema.parse({
      tokenPath: join(f.config.stateDir, "token"), connectors: { claude: "claude-test" },
      members: { projects: [f.run.projectId], roles: ["project-manager"] },
      pricing: { cpuPerHour: 1, ramPerGibHour: 1, hotStoragePerGibHour: 1, coldStoragePerGibHour: 1 },
    });
    f.config.sprites = config;
    sprites = { config, bindMembers() {} } as Partial<SpritesService> as SpritesService;
    Object.assign(f.manager, { projectContexts: { snapshot: () => ({
      text: "", version: 0, sources: [], linksVersion: 0, root: f.run.workspace,
    }) } });
  }
  f.writeTeam();
  const open = () => f.openTeam({ sprites });
  let teams: TeamService = open();
  const scheduler = () => teams as unknown as Scheduler;
  const stored = () => scheduler().record(f.run.id);
  const saved = () => f.readRecord<Stored>("team", f.run.id);
  const step = async () => {
    await scheduler().step(stored());
    const deadline = Date.now() + 30000;
    while (stored().pending && stored().run.status !== "blocked") {
      if (Date.now() > deadline) assert.fail("Workspace preparation did not settle");
      await delay(10);
    }
    await teams.idle();
  };
  const launch = async () => {
    await step();
    const member = saved().run.members.at(-1)!;
    assert.equal(member.status, "running", saved().run.reason);
    assert.equal(f.launches.at(-1)?.requestId, member.sessionId);
    return member;
  };
  const input = (member: TeamMember) => {
    const request = f.launches.find(item => item.requestId === member.sessionId);
    assert.ok(request);
    const context: unknown = JSON.parse(readFileSync(join(member.cwd, TEAM_CONTEXT_PATH), "utf8"));
    return { prompt: request.prompt, context };
  };
  async function submit(report: Extract<LiveTeamReport, { kind: "plan" }>, source: "project-manager" | "implementer" | "legacy" = "project-manager") {
    const { run } = stored();
    const member = run.members.at(-1)!;
    assert.equal(member.role, source === "legacy" ? "project-manager" : source);
    assert.equal(member.status, "running");
    assert.equal((await f.manager.state(member.sessionId)).status, "running");
    const { runId, memberId, revision } = member;
    const envelope = teamReportEnvelopeSchema.parse({ runId, memberId, revision, requestId: randomUUID(), report });
    if (source === "legacy") f.report(member.sessionId, envelope);
    else {
      let receipt: { requestId: string; digest: string } | undefined;
      const route = createTeamReportRoute({ runDir: f.config.runDir, session: {
        id: member.sessionId, team: assignment(member), provider: run.provider, projectId: run.projectId, cwd: member.cwd,
        title: member.title, status: "running", createdAt: run.createdAt, initialPrompt: member.prompt, context: "", contextVersion: 0,
      } }, f.key, {
        running: () => true, receipt: () => receipt, readRefusal: () => undefined,
        record(value, next) { f.report(member.sessionId, value); receipt = next; },
      });
      await route(envelope);
      await route(envelope);
      await assert.rejects(route({ ...envelope, report: { ...report, summary: "Changed draft." } }));
    }
    const journal = f.manager.events(member.sessionId, 0, 10, new Set(["team-report"])).events;
    assert.equal(journal.length, 1);
    if (journal[0]!.data.refusedPlanDigest !== undefined) {
      assert.equal(journal[0]!.data.refusedPlanDigest, createHash("sha256").update(JSON.stringify(envelope)).digest("hex"));
      assert.equal(teamReportEnvelopeSchema.safeParse({ ...envelope, report: journal[0]!.data.report }).success, false);
    }
    await step();
    return journal;
  }
  return {
    f, saved, stored, step, launch, input, submit,
    async reload() { await teams.close(); teams = open(); await teams.idle(); },
    async steer() {
      await teams.steer(f.run.id, { requestId: randomUUID(), revision: stored().run.revision, text: "Plan the next change." });
      await step();
      await step();
      return launch();
    },
    async cancel() {
      await teams.cancel(f.run.id, { requestId: randomUUID(), revision: stored().run.revision });
      await step();
    },
    async close() { await teams.close(); f.close(); },
  };
}

test("a matching task returns the plan once and keeps the rewrite and worker inputs clean", async t => {
  const h = fixture();
  t.after(h.close);
  const journal = await h.submit(matchingPlan());
  const { run } = h.saved();
  assert.equal(run.status, "planning");
  assert.deepEqual(corrections(run), [1]);
  assert.deepEqual(run.tasks, []);
  assert.equal(run.title, h.f.run.title);
  assert.equal(run.brief, undefined);
  assert.equal(run.verification, undefined);
  assert.equal(run.members[0]!.report, undefined);
  assert.equal(run.members[0]!.status, "stopped");
  assert.equal(run.events.filter(event => event.text === correctionEvent).length, 1);
  assert.ok(journal[0]!.data.refusedPlanDigest);
  assert.equal(containsRejectedText([journal, h.saved()]), false);
  const planner = await h.launch();
  assert.equal(planner.role, "project-manager");
  assert.match(planner.contextFeedback ?? "", /task 2.*instructions.*private key header/i);
  assert.match(planner.contextFeedback ?? "", /describe .*in words/i);
  checkCredentials(h.input(planner));
  await h.submit(plan("replacement"));
  await h.step();
  const worker = await h.launch();
  assert.equal(worker.role, "implementer");
  checkCredentials(h.input(worker));
  assert.equal(containsRejectedText([h.saved(), h.input(planner), h.input(worker)]), false);
});

test("a second matching plan blocks with a typed reason and no quoted text", async t => {
  const h = fixture();
  t.after(h.close);
  await h.submit(matchingPlan());
  assert.equal(h.saved().run.members.at(-1)?.role, "project-manager");
  assert.equal(h.saved().run.members.length, 2);
  await h.launch();
  const journal = await h.submit(matchingPlan(spriteToken()));
  const { run } = h.saved();
  assert.equal(run.status, "blocked");
  assert.equal(run.blockCode, blockCode);
  assert.match(run.reason ?? "", /returned once for a rewrite and still contained credential-shaped text/);
  assert.deepEqual(corrections(run), [1]);
  assert.equal(run.members.length, 2);
  assert.equal(containsRejectedText([journal, h.saved(), run.reason, run.events, run.members.map(item => item.title)]), false);
});

const cases: [string, (draft: Plan) => void, RegExp][] = [
  ["task ID", draft => { draft.tasks[1]!.id = accessToken(); }, /task 2 id.*access token/i],
  ["verification command", draft => { draft.verification.checks[0]!.command = spriteToken(); }, /verification\.checks\[1\]\.command.*Sprite token/i],
  ["verification argument", draft => { draft.verification.checks[0]!.args.push(spriteToken()); }, /verification\.checks\[1\]\.args\[3\].*Sprite token/i],
  ["brief title", draft => { draft.brief.title = header(); }, /brief\.title.*private key header/i],
  ["summary", draft => { draft.summary = accessToken(); }, /summary.*access token/i],
  ["brief evidence", draft => { draft.brief.evidence[0]!.observation = header(); }, /brief\.evidence\[1\]\.observation.*private key header/i],
];
for (const [field, inject, feedback] of cases) {
  test(`a match only in the ${field} returns the plan`, async t => {
    const h = fixture();
    t.after(h.close);
    const draft = plan();
    inject(draft);
    const journal = await h.submit(draft);
    assert.deepEqual(corrections(h.saved().run), [1]);
    assert.match(h.saved().run.members.at(-1)?.contextFeedback ?? "", feedback);
    assert.equal(containsRejectedText([journal, h.saved()]), false);
  });
}

test("a clean plan proceeds without a credential correction", async t => {
  const h = fixture();
  t.after(h.close);
  const clean = plan("accepted");
  await h.submit(clean);
  const { run } = h.saved();
  assert.equal(run.status, "implementing");
  assert.equal(corrections(run), undefined);
  assert.equal(run.title, clean.brief.title);
  assert.deepEqual(run.verification, clean.verification);
  assert.deepEqual(run.tasks.map(task => task.id), clean.tasks.map(task => task.id));
});

test("a live verification refusal takes precedence over a credential match", async t => {
  const h = fixture({ configuredChecks: true });
  t.after(h.close);
  const planner = h.saved().run.members[0]!;
  assert.equal(planner.verificationRefused, true);
  await assert.rejects(h.submit(matchingPlan()), error =>
    error instanceof HookPayloadError && error.status === 409 && error.message === PLAN_VERIFICATION_REFUSAL);
  assert.equal(h.f.journal.seq, 0);
  const { run } = h.saved();
  assert.equal(run.members.length, 1);
  assert.equal(run.members[0]!.status, "running");
  assert.equal(run.credentialCorrections, undefined);
  assert.equal(run.verificationCorrections, undefined);
  assert.equal(containsRejectedText(h.saved()), false);
  await h.submit(withoutVerification(plan("accepted")));
  const accepted = h.saved().run;
  assert.equal(accepted.status, "implementing");
  assert.deepEqual(accepted.members.map(member => member.sessionId), [planner.sessionId]);
  assert.equal(accepted.credentialCorrections, undefined);
});

test("credential and verification corrections are independent in the same revision", async t => {
  const h = fixture({ configuredChecks: true });
  t.after(h.close);
  const journal = await h.submit(withoutVerification(matchingPlan()));
  assert.deepEqual(h.saved().run.credentialCorrections, [1]);
  assert.equal(h.saved().run.verificationCorrections, undefined);
  const first = await h.launch();
  assert.equal(first.verificationRefused, true);
  assert.equal(containsRejectedText([journal, h.saved(), h.input(first)]), false);

  await h.submit(plan("proposal"), "legacy");
  assert.deepEqual(h.saved().run.verificationCorrections, [1]);
  const second = await h.launch();
  assert.match(second.contextFeedback ?? "", /Remove verification and submit a corrected plan/);
  assert.equal(containsRejectedText([h.saved(), h.input(second)]), false);

  const clean = withoutVerification(plan("accepted"));
  await h.submit(clean);
  const { run } = h.saved();
  assert.equal(run.status, "implementing");
  assert.equal(run.revision, 1);
  assert.deepEqual(run.credentialCorrections, [1]);
  assert.deepEqual(run.verificationCorrections, [1]);
  assert.equal(run.verification, undefined);
  assert.deepEqual(run.tasks.map(task => task.id), clean.tasks.map(task => task.id));
  assert.equal(containsRejectedText(h.saved()), false);
});

test("an owner objective with a match still blocks as a Sprite launch failure", async t => {
  const h = fixture({ ownerText: header() });
  t.after(h.close);
  await h.step();
  await h.step();
  const { run } = h.saved();
  assert.equal(run.status, "blocked");
  assert.equal(run.blockCode, "sprite-launch-failed");
  assert.match(run.reason ?? "", /Sprite launch contains private credentials/);
  assert.equal(corrections(run), undefined);
  assert.equal(h.f.launches.length, 0);
});

test("a legacy journal plan is screened before the reported member is saved", async t => {
  const h = fixture();
  t.after(h.close);
  let reported: Stored | undefined;
  const stop = h.f.manager.stopTeamSession;
  h.f.manager.stopTeamSession = async id => {
    reported = h.saved();
    return stop(id);
  };
  await h.submit(matchingPlan(), "legacy");
  assert.equal(reported?.run.members[0]?.status, "reported");
  assert.equal(containsRejectedText(reported), false);
  assert.deepEqual(corrections(h.saved().run), [1]);
});

test("a steer after reload cannot carry an unconsumed legacy plan", async t => {
  const h = fixture();
  t.after(h.close);
  const record = h.saved();
  const planner = record.run.members[0]!;
  planner.status = "reported";
  planner.report = matchingPlan();
  planner.reportedAt = record.run.createdAt;
  h.f.writeRecord("team", record.run.id, record);
  await h.reload();
  assert.equal(containsRejectedText(h.saved()), false);
  const next = await h.steer();
  assert.equal(next.revision, 2);
  checkCredentials(h.input(next));
  assert.equal(corrections(h.saved().run), undefined);
});

for (const status of ["blocked", "cancelled"] as const) {
  test(`screening a pending plan on restore does not republish a ${status} run`, async t => {
    const f = schedulerFixture();
    const store = new EvidenceStore({ databasePath: evidenceDatabasePath(f.config.stateDir), vaultKey: f.key });
    t.after(() => { store.close(); f.close(); });
    f.run.status = status;
    f.run.parallelismCeiling = 1;
    if (status === "blocked") f.run.blockCode = "sprite-launch-failed";
    const planner = f.run.members[0]!;
    planner.status = "reported";
    planner.report = matchingPlan();
    planner.reportedAt = f.run.createdAt;
    f.writeTeam();
    const teams = f.openTeam({ events: new EventOutbox(store) });
    await teams.close();
    const saved = f.readRecord<Stored>("team", f.run.id);
    assert.equal(containsRejectedText(saved), false);
    assert.equal(saved.ledgerStatus, status);
    const events = store.events({ runId: f.run.id, limit: 50 }).events;
    assert.deepEqual(events.filter(event => event.kind === "run.blocked" || event.kind === "run.settled"), []);
  });
}

test("a matching plan from an implementer stays a wrong-role report", async t => {
  const h = fixture();
  t.after(h.close);
  await h.submit(plan("accepted"));
  await h.step();
  await h.launch();
  const journal = await h.submit(matchingPlan(), "implementer");
  const { run } = h.saved();
  assert.equal(run.blockCode, "wrong-agent-report");
  assert.equal(corrections(run), undefined);
  assert.equal(containsRejectedText([journal, run]), false);
});

type Operation = "match" | "launch" | "clean" | "steer" | "cancel" | "reload";
const mutants = {
  "retain-draft": "no rejected text",
  "allow-second-rewrite": "one rewrite per revision",
  "taint-feedback": "clean correction input",
  "forget-rewrite": "stable reload",
} as const;
type Mutation = keyof typeof mutants;
class Violation extends Error {}

function script(seed: number) {
  const r = rand(seed);
  const actions: Operation[] = [];
  const outcomes: Operation[] = ["match", "clean", "steer"];
  while (outcomes.length) {
    const [outcome] = outcomes.splice(r.int(0, outcomes.length - 1), 1);
    actions.push("match", "launch");
    if (outcome !== "steer") actions.push(outcome!);
    if (outcomes.length || outcome === "steer") actions.push("steer");
  }
  if (actions.at(-1) === "steer" && r.chance(0.5)) actions.push("match", "launch");
  actions.push("cancel");
  return actions.flatMap((action, index): Operation[] => [
    ...(index === 0 || r.chance(0.5) ? ["reload" as const] : []), action,
    ...(index === 0 || r.chance(0.3) ? ["reload" as const] : []),
  ]);
}

async function simulate(seed: number, mutation?: Mutation) {
  const h = fixture();
  const used: number[] = [];
  let revision = 1;
  let status: TeamRun["status"] = "planning";
  const history: Operation[] = [];
  const requireInvariant = (name: typeof mutants[Mutation], holds: boolean) => {
    if (!holds) throw new Violation(`${name} (seed ${seed}, ${history.join(", ")})`);
  };
  const identity = (run: TeamRun) => ({
    used: corrections(run), members: run.members.map(member => [member.memberId, member.sessionId, member.status]),
    returned: run.events.filter(event => event.text === correctionEvent).length,
  });
  try {
    const random = rand(seed + 1);
    for (const action of script(seed)) {
      history.push(action);
      if (action === "match") {
        const repeated = used.includes(revision);
        if (mutation === "allow-second-rewrite" && repeated) corrections(h.stored().run)!.pop();
        const journal = await h.submit(matchingPlan(random.pick([header, accessToken, spriteToken])()));
        requireInvariant("no rejected text", !containsRejectedText(journal));
        if (repeated) status = "blocked";
        else used.push(revision);
        if (mutation === "retain-draft") h.stored().run.members.at(-2)!.report = matchingPlan();
      } else if (action === "launch") {
        if (mutation === "taint-feedback") h.stored().run.members.at(-1)!.contextFeedback = spriteToken();
        const planner = await h.launch();
        requireInvariant("clean correction input", planner.role === "project-manager" && !!planner.contextFeedback);
        const input = h.input(planner);
        try { checkCredentials(input); }
        catch { requireInvariant("clean correction input", false); }
      } else if (action === "clean") {
        await h.submit(plan("accepted"));
        status = "implementing";
      } else if (action === "steer") {
        await h.steer();
        revision++;
        status = "planning";
      } else if (action === "cancel") {
        await h.cancel();
        status = "cancelled";
      } else {
        const before = identity(h.stored().run);
        if (mutation === "forget-rewrite" && used.length) {
          const record = h.saved();
          delete (record.run as TeamRun & { credentialCorrections?: number[] }).credentialCorrections;
          h.f.writeRecord("team", record.run.id, record);
        }
        await h.reload();
        requireInvariant("stable reload", isDeepStrictEqual(before, identity(h.stored().run)));
      }
      for (const record of [h.saved(), h.stored()]) {
        const { run } = record;
        requireInvariant("no rejected text", !containsRejectedText(record));
        requireInvariant("one rewrite per revision", run.revision === revision && run.status === status &&
          isDeepStrictEqual(corrections(run) ?? [], used) && identity(run).returned === used.length &&
          run.members.filter(member => member.role === "project-manager").length === revision + used.length &&
          (status !== "blocked" || run.blockCode === blockCode));
        for (const member of run.members) {
          if (member.role !== "project-manager" || !member.contextFeedback) continue;
          try { checkCredentials({ prompt: member.prompt, feedback: member.contextFeedback }); }
          catch { requireInvariant("clean correction input", false); }
        }
      }
    }
  } finally { await h.close(); }
}

const seed = Number(process.env.TEAM_SIM_SEED ?? 606);
test("plan credential corrections survive steering, cancellation and host stops", async t => {
  assert.ok(Number.isSafeInteger(seed));
  t.diagnostic(`TEAM_SIM_SEED=${seed} operations=${script(seed).join(",")}`);
  await simulate(seed);
});
for (const mutation of Object.keys(mutants) as Mutation[]) {
  test(`plan credential simulator catches ${mutation}`, async () => {
    await assert.rejects(simulate(seed, mutation), error =>
      error instanceof Violation && error.message.startsWith(mutants[mutation]));
  });
}
