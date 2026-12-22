import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { cpSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { configurationModule, configurationProjector } from "../packages/host/src/configuration-store.js";
import { EventOutbox } from "../packages/host/src/evidence/outbox.js";
import { outcomeProjector } from "../packages/host/src/outcome-projector.js";
import { outcomeModule, readOutcome } from "../packages/host/src/outcome-store.js";
import { RoutingRecorder } from "../packages/host/src/routing-recorder.js";
import { markPeriodEnded, registerRouting, taskDecisions } from "../packages/host/src/routing-store.js";
import { SearchProjects } from "../packages/host/src/search-projects.js";
import { SpriteChecks } from "../packages/host/src/sprites/check-run.js";
import type { SpritesService } from "../packages/host/src/sprites/service.js";
import type { TeamMember, TeamReport } from "../packages/host/src/team-types.js";
import { bindSearchGoal } from "./fixtures/search-goal.js";
import { allEvents, openStore } from "./fixtures/team-event-store.js";
import { schedulerFixture } from "./fixtures/team-scheduler.js";
import { waitFor } from "./helpers.js";
import { fixture as spriteFixture } from "./sprite-launch-fake.js";
import { git, independentDeliveryLineup as lineup } from "./team-fixture.js";

async function spriteGates(t: TestContext, projectId: string) {
  const fake = await spriteFixture(t);
  await fake.host.gate.refresh();
  const host = { ...fake.host, golden: fake.golden, config: { ...fake.config, members: { projects: [projectId], roles: [] } } };
  const sprites = { ...host, checks: new SpriteChecks(host), bindMembers() {} } as unknown as SpritesService;
  const image = join(fake.dir, "image"), bundle = join(fake.dir, "source.bundle");
  const output = randomUUID();
  const forks: string[] = [];
  let cwd = image;
  git(fake.dir, "init", "-q", image);
  fake.state.onFork = name => {
    forks.push(name);
    cwd = join(fake.dir, name);
    cpSync(image, cwd, { recursive: true });
  };
  fake.state.streamExit = ({ argv }, bytes) => {
    if (argv.at(-2) === "seed") {
      writeFileSync(bundle, bytes);
      git(cwd, "fetch", "--no-tags", "--", bundle, argv.at(-1)!);
      git(cwd, "checkout", "--force", "--detach", "FETCH_HEAD");
    } else if (argv[1] === "gate.cjs") {
      assert.deepEqual(argv, ["node", "gate.cjs"]);
      const env = { ...process.env, GATE_LOG: join(cwd, ".git", "executions") };
      const result = spawnSync(process.execPath, ["gate.cjs"], { cwd, env });
      assert.ok(result.status === 0 || result.status === 1, result.stderr.toString());
      return result.status;
    }
    return 0;
  };
  fake.state.execStdout = ({ argv }) => argv.includes("rev-parse") ? git(cwd, "rev-parse", "HEAD")
    : argv.includes("status") ? git(cwd, "status", "--porcelain") : "";
  fake.state.streamOutput = ({ argv }) => argv[1] === "gate.cjs" ? { stderr: output } : {};
  return { sprites, output, verify(commits: unknown[]) {
    assert.equal(new Set(forks).size, 3);
    assert.deepEqual(forks.map(name => readFileSync(join(fake.dir, name, ".git", "executions"), "utf8").trim()), commits);
    for (const name of forks) {
      const record = host.ledger.get(name)!;
      assert.deepEqual([record.owner.kind, record.state, fake.sprites.has(name)], ["check", "deleted", false]);
    }
  } };
}

test("Live search reserves the fourth routed start and integrates a challenger after the champion fails", t => replay(t, "host"));
test("Live search checks the base and each candidate in a fresh Sprite and integrates the passing challenger", t => replay(t, "sprite"));

async function replay(t: TestContext, backend: "host" | "sprite") {
  const f = schedulerFixture();
  const { config } = f, project = config.projects[0]!, source = project.path;
  const remote = backend === "sprite" ? await spriteGates(t, project.id) : undefined;
  if (remote) config.sprites = remote.sprites.config;
  const executions = join(dirname(source), "executions");
  const check = { command: remote ? "node" : process.execPath, args: ["gate.cjs"] };
  writeFileSync(join(source, "value"), "base");
  writeFileSync(join(source, "gate.cjs"), `
    const fs = require("node:fs");
    const head = require("node:child_process").execFileSync("git", ["rev-parse", "HEAD"]);
    fs.appendFileSync(process.env.GATE_LOG ?? ${JSON.stringify(executions)}, head);
    if (fs.readFileSync("value", "utf8") !== "ready") process.exit(1);
  `);
  git(source, "add", "gate.cjs", "value");
  git(source, "-c", "user.name=Example Developer", "-c", "user.email=dev@example.invalid", "commit", "-qm", "Pin the value check");
  f.run.baseCommit = git(source, "rev-parse", "HEAD");
  f.run.objective = "Prepare the inputs and set the value to ready.";
  config.agents = { codex: { command: "codex", args: [] }, claude: { command: "claude", args: [] }, opencode: { command: "opencode", args: [] } };
  config.teams!.stallMinutes = 60;
  config.teams!.workspaceDir = join(dirname(config.stateDir), "runs");
  project.team = { checks: [check], routing: { mode: "auto", maxExploreShare: 0 }, objective: { intentCheck: "off" },
    search: { mode: "live", start: "after-fail", attempts: 2, share: 0.25 } };

  const store = openStore(f, f.key), events = new EventOutbox(store);
  store.register(configurationModule());
  events.registerProjector(configurationProjector());
  store.register(outcomeModule());
  registerRouting(store, events);
  events.registerProjector(outcomeProjector(store));
  store.write(tx => markPeriodEnded(tx, project.id, f.run.createdAt, f.run.createdAt));
  const teams = f.openTeam({ events, sprites: remote?.sprites });
  t.after(async () => { await teams.close(); store.close(); f.close(); });
  teams.useRouter(new RoutingRecorder({ store, clock: () => 0 }));
  teams.useEvidence(store);
  bindSearchGoal(f.run, teams.searchRuntime, check, { path: "gate.cjs", mode: "100644", blob: git(source, "rev-parse", "HEAD:gate.cjs") });
  teams.useGoalRecords(teams.searchRuntime.goals!);
  const { id } = await teams.createForGoal({ requestId: randomUUID(), projectId: project.id, provider: lineup.coordinator.provider,
    title: "Prepare the inputs", objective: f.run.objective, parallelism: 2 }, f.run.goal!, lineup, false, "autonomous");
  const stored = teams["record"](id), { run } = stored;
  const searches = new SearchProjects(store);
  const search = () => run.searches?.[0];
  const usage = () => {
    const { of, live, pending } = searches.status(project.id);
    return { of, live, pending };
  };
  async function advance(ready: () => boolean) {
    await waitFor(async () => {
      if (!stored.pending && !ready()) await teams["enqueue"](id, () => teams["step"](stored));
      assert.equal(stored.halt, undefined, run.reason);
      assert.notEqual(run.status, "blocked", run.reason);
      return { status: run.status, reason: run.reason, pending: stored.pending?.kind, search: search()?.state,
        tasks: run.tasks.map(task => task.status), members: run.members.map(member => member.status) };
    }, () => !stored.pending && ready(), 45_000);
  }
  function report(member: TeamMember, report: TeamReport) {
    f.report(member.sessionId, { requestId: randomUUID(), runId: id, memberId: member.memberId, revision: run.revision, report });
  }
  function submit(member: TeamMember, value: string) {
    assert.ok(f.launches.some(launch => launch.requestId === member.sessionId && launch.provider === member.provider));
    writeFileSync(join(member.cwd, member.taskId!), value);
    report(member, { kind: "result", summary: `Set ${member.taskId} to ${value}.` });
  }

  await advance(() => run.members[0]?.status === "running");
  assert.equal(run.routing?.mode, "auto");
  const planner = run.members[0]!;
  assert.equal(planner.role, "project-manager");
  assert.equal(planner.modelProfile?.id, lineup.coordinator.id);
  assert.deepEqual(run.goal?.record?.criteria.map(item => [item.id, item.producer]), [["c0", "evaluator"], ["c1", "host"]]);
  const objectiveVersion = planner.goalCriteriaPlan!.objectiveVersion;
  report(planner, {
    kind: "plan", summary: "Prepare inputs before changing the value.", parallelism: 2,
    brief: { title: run.title, problem: "The value is still at its default.", dataShape: "One value per file.",
      evidence: [{ source: "value", observation: "The file contains base." }], acceptance: ["The value is ready."],
      expectedOutcome: "The value check passes.", uiChanges: false },
    tasks: ["first", "second", "third", "value"].map((id, index, ids) => ({
      id, title: `Set ${id}`, instructions: `Write ready to ${id}.`, paths: [id], dependsOn: index ? [ids[index - 1]!] : [],
      criterionRefs: { objectiveVersion, criteria: [id === "value" ? "c1" : "c0"] },
    })),
  });
  await advance(() => run.tasks.length === 4);
  for (const task of run.tasks.slice(0, 3)) {
    await advance(() => run.members.some(member => member.taskId === task.id && member.status === "running"));
    submit(run.members.find(member => member.memberId === task.memberId)!, "ready");
    await advance(() => task.status === "integrated");
  }
  assert.deepEqual(usage(), { of: 3, live: 0, pending: 0 });
  const base = git(run.workspace, "rev-parse", "HEAD"), task = run.tasks[3]!;
  await advance(() => task.status === "running");
  const champion = run.members.find(member => member.memberId === task.memberId)!;
  assert.equal(champion.status, "queued");
  assert.deepEqual(usage(), { of: 3, live: 0, pending: 1 });
  assert.equal(search()?.state, "armed");
  await advance(() => champion.status === "running");
  assert.deepEqual(usage(), { of: 4, live: 1, pending: 0 });
  submit(champion, "wrong");
  await advance(() => search()?.state === "wide" || task.status === "integrated");
  assert.equal(search()?.state, "wide");
  const challenger = run.members.find(member => member.taskId === task.id && member !== champion)!;
  await advance(() => challenger.status === "running");
  assert.notEqual(challenger.provider, champion.provider);
  assert.notEqual(challenger.cwd, champion.cwd);
  assert.equal(git(challenger.cwd, "rev-parse", "HEAD"), base);
  assert.equal(git(run.workspace, "rev-parse", "HEAD"), base);
  submit(challenger, "ready");
  await advance(() => task.status === "integrated");
  assert.equal(task.memberId, challenger.memberId);
  assert.equal(readFileSync(join(run.workspace, "value"), "utf8"), "ready");
  assert.equal(git(source, "rev-parse", "HEAD"), f.run.baseCommit);

  const history = allEvents(store, id);
  const markers = history.filter(event => event.kind.startsWith("search."));
  const primary = champion.memberId, winner = challenger.memberId;
  assert.deepEqual(markers.map(event => [event.kind, event.memberId]), [
    ["search.admitted", primary], ["search.started", primary], ["search.captured", primary], ["search.gated", primary],
    ["search.widened", winner], ["search.captured", winner], ["search.gated", winner], ["search.resolved", primary],
  ]);
  const searchId = search()!.id;
  assert.ok(markers.every(event => event.taskId === task.id && event.data.searchId === searchId && event.data.mode === "live"));
  const captured = markers.filter(event => event.kind === "search.captured").map(event => event.data.commit);
  if (remote) {
    assert.equal(existsSync(executions), false, "The host must never execute a Sprite gate.");
    remote.verify([base, ...captured]);
    assert.ok(!JSON.stringify([history, f.readRecord("team", id), f.launches]).includes(remote.output));
  } else {
    assert.deepEqual(readFileSync(executions, "utf8").trim().split("\n"), [base, ...captured]);
  }
  assert.equal(task.commit, captured[1]);
  assert.equal(markers.at(-1)!.data.class, "rescued");
  const gates = markers.filter(event => event.kind === "search.gated").map(event => event.data.gate as { result: string; ms: number });
  assert.deepEqual(gates.map(gate => gate.result), ["fail-check", "pass"]);
  assert.deepEqual(usage(), { of: 4, live: 1, pending: 0 });
  const status = searches.status(project.id);
  assert.deepEqual(status.widened, ["rescued"]);
  assert.deepEqual(status.results.map(row => ({ ...row })), [
    { mode: "live", state: "resolved", base: "fail-check", firstResult: "fail-check", count: 1, gateMs: gates[0]!.ms },
  ]);
  store.read(db => {
    const starts = taskDecisions(db, id, task.id).rows.filter(row => row.point === "start");
    assert.deepEqual(starts.map(row => [row.state, row.memberId]), [["applied", primary]]);
    const outcomes = [primary, winner].map(memberId => readOutcome(db, `${id}:${memberId}`));
    assert.deepEqual(outcomes.map(row => [row?.source, row?.experimentRef, row?.disposition]), [
      ["search", searchId, "gate-failed"], ["search", searchId, "integrated"],
    ]);
  });
}
