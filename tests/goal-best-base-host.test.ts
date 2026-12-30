import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { GoalMetricsView } from "../packages/host/src/goal-metrics.js";
import type { ProductGoal } from "../packages/host/src/goal-types.js";
import type { TeamView } from "../packages/host/src/team-types.js";
import { lineup } from "./fixtures/verdict-goals.js";
import { startHost, waitFor, type Host } from "./helpers.js";
import { git } from "./team-fixture.js";

const check = { command: process.execPath, args: ["check.mjs"] };
const BOUND = 50123;
const VALUES = [125777, 60831, 90467, 55349, 70913, 80737];

test("a goal that starts from the best cycle leaves a worse reviewed cycle out of every later commit and says so", { timeout: 300000 }, async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "inf-best-base-")));
  const source = join(root, "source"), remote = join(root, "remote.git"), checkout = join(root, "checkout"), receipts = join(root, "receipts");
  mkdirSync(join(source, "features"), { recursive: true });
  mkdirSync(receipts, { mode: 0o700 });
  writeFileSync(join(source, "features/progress.json"), '{"completed":0}\n');
  writeFileSync(join(source, "check.mjs"), [
    'import { readFileSync } from "node:fs";',
    'const { cycle = 0 } = JSON.parse(readFileSync("features/progress.json", "utf8"));',
    `console.log("infinite-metric latency", ${JSON.stringify(VALUES)}[cycle]);`,
  ].join("\n"));
  git(source, "init", "-q", "--initial-branch=main");
  git(source, "add", "-A");
  git(source, "-c", "user.name=Example Developer", "-c", "user.email=dev@example.invalid", "commit", "-q", "-m", "Best base fixture");
  git(root, "clone", "-q", "--bare", source, remote);
  git(root, "clone", "-q", remote, checkout);
  const agent = (provider: string) => ({ command: process.execPath, args: [resolve("tests/fixtures/goal-agent.mjs"), "cycle-values", receipts, provider] });
  let host: Host | undefined;
  try {
    host = await startHost({ agents: { claude: agent("claude"), codex: agent("codex") }, config: {
      teams: { workspaceDir: join(root, "teams"), lineup, publishHeads: false, storageFloor: { inodes: 0, bytes: 0 } },
      autonomy: { continuity: { wakeMinGapMinutes: 0 } },
      source: { remoteOverrides: { rehearsal: remote } },
      projects: [{ id: "rehearsal", name: "Rehearsal", path: checkout }],
    } });
    const api = host;
    const enrolled = await api.fetchApi("/projects/rehearsal/team", "owner", { requestId: randomUUID(), revision: 0, autonomy: "autonomous",
      source: { mode: "github", repository: "example/rehearsal", baseBranch: "main" },
      team: { checks: [check], objective: { prompts: "on", register: "on", intentCheck: "off", evaluator: "off" } } }, {}, "PUT");
    assert.equal(enrolled.status, 200, JSON.stringify(enrolled.body));
    const refreshed = await api.fetchApi("/projects/rehearsal/source/refresh", "owner", {});
    assert.equal(refreshed.status, 200, JSON.stringify(refreshed.body));
    const created = await api.fetchApi("/goals", "owner", { requestId: randomUUID(), projectId: "rehearsal", title: "Reduce the latency",
      objective: "Reduce the measured latency", successCriteria: "The latency is low", allowedPaths: ["features"], maxMinutes: 5, maxMembers: 12, parallelism: 2,
      standing: { shape: "objective", cadenceMinutes: 60, base: "best" }, promote: true,
      criteria: [{ statement: "The latency is low", check: { kind: "metric", run: check, name: "latency" }, threshold: { kind: "bound", atMost: BOUND, unit: "ms" }, pins: ["check.mjs"] }] });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    const path = `/goals/${created.body.id}`;
    const read = async () => (await api.fetchApi(path)).body as ProductGoal;
    const settled = async (...values: number[]) => {
      const cycles = values.length;
      const goal = await waitFor(read, value => value.status !== "running" || (value.cycles.length === cycles && !value.activeTeamId), 120000);
      assert.deepEqual([goal.status, goal.cycles.length, goal.cycles.at(-1)!.status], ["running", cycles, "ready-for-review"], JSON.stringify(goal.events.slice(-5)));
      const metrics = await waitFor(async () => (await api.fetchApi(`${path}/metrics`)).body as GoalMetricsView,
        value => value.series[0]?.points.length === cycles && value.series[0].points.every(point => point.bounds?.length === 1), 60000);
      assert.deepEqual(metrics.series[0]!.points.map(point => point.value), values);
      return read();
    };
    const next = async (goal: ProductGoal) => {
      const steered = await api.fetchApi(`${path}/steer`, "owner", { requestId: randomUUID(), revision: goal.revision, text: "Try another change" });
      assert.equal(steered.status, 200, JSON.stringify(steered.body));
    };

    await next(await settled(VALUES[1]!));
    const two = await settled(VALUES[1]!, VALUES[2]!);
    const [first, second] = two.cycles as [ProductGoal["cycles"][number], ProductGoal["cycles"][number]];
    assert.equal(second.baseCommit, first.headCommit);
    const startsFrom = async (goal: ProductGoal, parent: ProductGoal["cycles"][number]) => {
      const at = goal.cycles.length;
      await next(goal);
      const cycle = (await waitFor(read, value => value.status !== "running" || Boolean(value.cycles[at]?.baseCommit), 120000)).cycles[at]!;
      assert.equal(cycle.baseCommit, parent.headCommit, `cycle ${at + 1} starts from the commit of cycle ${parent.cycle}`);
      const team = (await api.fetchApi(`/teams/${cycle.teamId}`)).body as TeamView;
      assert.equal(team.goal?.parentRunId, parent.teamId);
      const coordinator = await waitFor(async () => readdirSync(receipts).filter(name => name.endsWith(".json")).map(name => JSON.parse(readFileSync(join(receipts, name), "utf8")))
        .find(item => item.runId === cycle.teamId && item.role === "project-manager"), value => value !== undefined, 60000);
      const context = readFileSync(join(coordinator.cwd, ".git", "infinite-team-context.json"), "utf8");
      const note = `This checkout starts from the commit of cycle ${parent.cycle}. It does not contain the changes of cycle 2.`;
      assert.equal(team.goal?.previousWork[0], note);
      for (const text of [coordinator.prompt as string, context]) {
        assert.ok(text.includes(note));
        for (const number of [BOUND, ...VALUES]) assert.equal(text.includes(String(number)), false, `a member reads ${number}`);
      }
    };
    await startsFrom(two, first);
    const three = await settled(VALUES[1]!, VALUES[2]!, VALUES[3]!);
    assert.deepEqual(three.nextBase, { cycle: 3, reason: "It is the latest reviewed cycle." });
    assert.deepEqual((await api.fetchApi("/goals")).body.goals.map((goal: ProductGoal) => [goal.id, goal.cycles.length, goal.nextBase]), [[three.id, 3, undefined]]);
    await startsFrom(three, three.cycles[2]!);
    const four = await settled(VALUES[1]!, VALUES[2]!, VALUES[3]!, VALUES[4]!);
    assert.deepEqual(four.nextBase, { cycle: 3, reason: "It has the trusted value closest to the bound." });

    const lost = "Cycle 3 had the best trusted value and is no longer a base. Its workspace is gone.";
    renameSync(four.cycles[2]!.workspace!, join(root, "removed-workspace"));
    const gone = await read();
    assert.deepEqual(gone.nextBase, { cycle: 4, reason: `It is the latest reviewed cycle. ${lost}` });
    await startsFrom(gone, four.cycles[3]!);
    assert.deepEqual((await read()).events.map(event => event.text).filter(text => text.includes("best trusted value")), [`${lost} The goal goes on from the latest reviewed cycle.`]);
  } finally {
    await host?.stop();
    rmSync(root, { recursive: true, force: true });
  }
});
