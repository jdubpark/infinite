import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import test, { type TestContext } from "node:test";
import {
  SpriteCheckUnavailable, type SpriteCheckCommandReceipt, type SpriteCheckOpen, type SpriteCheckReceipt, type SpriteCheckResult,
} from "../packages/host/src/sprites/check-run.js";
import type { SpritesService } from "../packages/host/src/sprites/service.js";
import { checkSpriteFailedReason, checkTimeoutReason } from "../packages/host/src/team-consumer.js";
import type { TeamCommand, TeamRun } from "../packages/host/src/team-types.js";
import type { TeamService } from "../packages/host/src/teams.js";
import { schedulerFixture } from "./fixtures/team-scheduler.js";

type Invariant = "receipt-linked" | "receipt-commands" | "receipt-faithful" | "receipt-settled" | "block-reason";
type Mode = "passed" | "failed" | "timed-out" | "lost" | "changed" | "unavailable" | "restart";
type Plan = { mode: Mode; at: number };
type Persisted = { run: TeamRun; pending?: { kind: string }; [key: string]: unknown };
type Stored = { run: TeamRun; pending?: { kind: string; failure?: unknown } };
type Internal = { record(id: string): Stored; check(stored: Stored): void; save(stored: Stored): void };
type Expected = { reason?: string } | undefined;
type CheckEntry = { command: TeamCommand; phase?: "setup"; context: "setup" | "verification" };

const SEEDS = process.env.TEAM_CHECK_RECEIPT_SIM_SEED ? [Number(process.env.TEAM_CHECK_RECEIPT_SIM_SEED)] : [1, 7, 41, 576];
const restartReason = "The host restarted while the checks were running.";
const setupCommand: TeamCommand = { command: "make", args: ["setup"] };
const verification: TeamCommand[] = [{ command: "make", args: ["test"] }, { command: "make", args: ["lint"] }];
const toolchain = { nodeVersion: "22.0.0", claudeVersion: "2.0.0", runtimeDigest: "d".repeat(64), recipeVersion: 3 };
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const clone = <T>(value: T): T => structuredClone(value);
const changedReason = (context: CheckEntry["context"]) => `${context === "setup" ? "Setup" : "Verification"} changed files in the check Sprite's working copy.`;

async function waitFor(check: () => boolean, message: string, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.fail(message);
}

function commitEmpty(cwd: string, message: string) {
  const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Example Developer", "-c", "user.email=dev@example.invalid",
    "-c", "core.hooksPath=/dev/null", ...args], { cwd, encoding: "utf8", env }).trim();
  git("commit", "--allow-empty", "-m", message);
  return git("rev-parse", "HEAD");
}

class ScriptedChecks {
  plan: Plan = { mode: "passed", at: 0 };
  preparing?: { reached(): void; release: Promise<void> };
  readonly receipts = new Map<string, SpriteCheckReceipt>();
  lastId = "";
  private opened = 0;

  async open(input: SpriteCheckOpen) {
    const { checkId, commit, signal } = input;
    this.lastId = checkId;
    this.opened++;
    const data: SpriteCheckReceipt = {
      id: checkId, runner: "sprite", sourceCommit: commit, toolchain: clone(toolchain), startedAt: new Date().toISOString(), commands: [],
    };
    this.receipts.set(checkId, data);
    const { preparing } = this;
    this.preparing = undefined;
    if (preparing) {
      preparing.reached();
      await preparing.release;
    }
    if (this.plan.mode === "unavailable") {
      const reason = "The check Sprite could not be prepared during fork.";
      Object.assign(data, { outcome: "unavailable", reason, finishedAt: new Date().toISOString() });
      throw new SpriteCheckUnavailable(reason, clone(data));
    }
    const name = `check-sprite-${this.opened}`;
    data.sprite = name;
    data.golden = { sprite: "golden-sim", commit: "a".repeat(40), checkpoint: `cp-${this.opened}` };
    const { plan } = this;
    let interruption: SpriteCheckResult | undefined;
    const record = (entry: CheckEntry, status: SpriteCheckCommandReceipt["status"], exitCode: number | null, output: string) => {
      data.commands.push({
        command: entry.command, ...entry.phase && { phase: entry.phase }, status, exitCode,
        outputDigest: sha256(output), outputBytes: Buffer.byteLength(output),
      });
    };
    const interrupt = (entry: CheckEntry, outcome: "timed-out" | "lost" | "stopped", reason: string, output: string) => {
      record(entry, "interrupted", null, output);
      data.outcome = outcome;
      data.reason = reason;
      interruption = { status: "interrupted", exitCode: null, output: `${output}\n${reason}`, outcome, reason };
      return { ...interruption };
    };
    return {
      name,
      get receipt() { return clone(data); },
      async run(entry: CheckEntry, _timeoutMs: number, onOutput?: (chunk: Buffer, stream: "stdout" | "stderr") => void): Promise<SpriteCheckResult> {
        if (interruption) return { ...interruption };
        if (signal.aborted) return interrupt(entry, "stopped", `The checks were stopped before the command started in Sprite ${name}.`, "");
        const index = data.commands.length;
        const output = `${entry.command.args.join(" ")} output ${checkId} ${index}\n`;
        onOutput?.(Buffer.from(output), "stdout");
        if (index !== plan.at) {
          record(entry, "passed", 0, output);
          return { status: "passed", exitCode: 0, output } satisfies SpriteCheckResult;
        }
        switch (plan.mode) {
          case "failed":
            record(entry, "failed", 1, output);
            return { status: "failed", exitCode: 1, output } satisfies SpriteCheckResult;
          case "timed-out":
            return interrupt(entry, "timed-out", `The command timed out after 1 second in Sprite ${name}.`, output);
          case "lost":
            return interrupt(entry, "lost", `The check Sprite ${name} was lost before the command finished.`, output);
          case "changed": {
            const reason = changedReason(entry.context);
            record(entry, "passed", 0, output);
            Object.assign(data, { outcome: "failed", reason });
            return { status: "passed", exitCode: 0, output, changed: { code: `${entry.context}-changed-files`, reason } };
          }
          case "restart":
            if (!signal.aborted) await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
            return interrupt(entry, "stopped", `The checks were stopped while the command ran in Sprite ${name}.`, output);
          default:
            record(entry, "passed", 0, output);
            return { status: "passed", exitCode: 0, output } satisfies SpriteCheckResult;
        }
      },
      async close() {
        data.deleted = true;
        data.finishedAt = new Date().toISOString();
        data.outcome ??= data.commands.some(item => item.status !== "passed") ? "failed"
          : data.commands.length < input.commands.length ? "stopped" : "passed";
        return clone(data);
      },
    };
  }
}

const mutations: Record<Invariant, { name: string; apply(record: Persisted, expected: Expected): boolean }> = {
  "receipt-linked": {
    name: "drop a receipt",
    apply(record) {
      const linked = record.run.checks.find(check => check.receiptId !== undefined);
      if (!linked) return false;
      record.run.checkReceipts = record.run.checkReceipts?.filter(receipt => receipt.id !== linked.receiptId);
      return true;
    },
  },
  "receipt-commands": {
    name: "remove a completed command",
    apply(record) {
      const receipt = record.run.checkReceipts?.find(item => item.commands.length > 0);
      if (!receipt) return false;
      receipt.commands.splice(0, 1);
      return true;
    },
  },
  "receipt-faithful": {
    name: "delete a receipt's toolchain",
    apply(record) {
      const receipt = record.run.checkReceipts?.[0];
      if (!receipt) return false;
      delete (receipt as { toolchain?: unknown }).toolchain;
      return true;
    },
  },
  "receipt-settled": {
    name: "remove a receipt's finishedAt",
    apply(record) {
      const receipt = record.run.checkReceipts?.find(item => item.finishedAt !== undefined);
      if (!receipt) return false;
      delete receipt.finishedAt;
      return true;
    },
  },
  "block-reason": {
    name: "replace run.reason",
    apply(record, expected) {
      if (!expected?.reason) return false;
      record.run.reason = "The checks stopped for an unrelated reason.";
      return true;
    },
  },
};

async function simulate(t: TestContext, seed: number, mutant?: Invariant, seen?: Set<string>) {
  t.diagnostic(`Team check receipt seed ${seed}${mutant ? `, mutation ${mutations[mutant].name}` : ""}`);
  let rng = seed;
  const pick = (bound: number) => {
    rng = (rng + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(rng ^ (rng >>> 15), rng | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return Math.floor(((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32 * bound);
  };
  const f = schedulerFixture();
  const script = new ScriptedChecks();
  const sprites = {
    config: { golden: toolchain, members: { projects: ["fixture"], roles: ["implementer"] } },
    bindMembers: () => undefined,
    checks: script as unknown as SpritesService["checks"],
  } as unknown as SpritesService;
  f.config.projects[0]!.team = { checks: verification, setup: setupCommand };
  const commandCount = verification.length + 1;
  let step = 0;
  let mutated = false;
  let expected: Expected;
  const restartFinished = new Map<string, number>();
  const label = (invariant: Invariant) => `${invariant}, seed ${seed}, step ${step}`;
  const noteRestart = (record: Persisted) => {
    for (const receipt of record.run.checkReceipts ?? []) {
      if (receipt.finishedAt !== undefined) continue;
      restartFinished.set(receipt.id, record.run.checks.filter(check => check.receiptId === receipt.id && check.status !== "running").length);
    }
  };

  f.run.headCommit = commitEmpty(f.run.workspace, "Integrated work 0");
  f.run.status = "implementing";
  f.writeTeam();
  let teams: TeamService = f.openTeam({ sprites });
  const stored = () => (teams as unknown as Internal).record(f.run.id);
  const read = () => f.readRecord<Persisted>("team", f.run.id);

  const commandsHeld = (run: TeamRun, where = "") => {
    for (const receipt of run.checkReceipts ?? []) {
      const linked = run.checks.filter(check => check.receiptId === receipt.id);
      const finished = restartFinished.has(receipt.id) ? linked.slice(0, restartFinished.get(receipt.id))
        : receipt.outcome === "unavailable" ? [] : linked.filter(check => check.status !== "running");
      assert.deepEqual(receipt.commands.map(item => [item.command, item.phase, item.status, item.exitCode]),
        finished.map(check => [check.command, check.phase, check.status, check.exitCode ?? null]),
        `${label("receipt-commands")}${where}: receipt ${receipt.id} does not hold every finished command`);
    }
  };
  const watchSaves = () => {
    const service = teams as unknown as Internal;
    const save = service.save.bind(teams);
    const snapshots: Persisted[] = [];
    const states = new Set<string>();
    let recording = true;
    service.save = value => {
      save(value);
      if (!recording) return;
      const record = read();
      const state = JSON.stringify([record.run.checks, record.run.checkReceipts ?? []]);
      if (states.has(state)) return;
      states.add(state);
      snapshots.push(record);
    };
    return () => {
      recording = false;
      snapshots.forEach((record, index) => commandsHeld(record.run, ` at save ${index + 1}`));
      return snapshots;
    };
  };

  const verify = () => {
    let record = read();
    if (mutant && !mutated && mutations[mutant].apply(record, expected)) {
      f.writeRecord("team", f.run.id, record);
      record = read();
      mutated = true;
    }
    const { run } = record;
    const receipts = run.checkReceipts ?? [];
    const ids = receipts.map(receipt => receipt.id);
    assert.equal(new Set(ids).size, ids.length, label("receipt-linked"));
    for (const check of run.checks) {
      assert.ok(check.receiptId, `${label("receipt-linked")}: a Sprite check has no receipt id`);
      const matches = receipts.filter(receipt => receipt.id === check.receiptId);
      assert.equal(matches.length, 1, `${label("receipt-linked")}: receipt ${check.receiptId} is missing or repeated`);
      const [receipt] = matches;
      assert.equal(receipt!.revision, check.revision, label("receipt-linked"));
      assert.equal(receipt!.round, check.round, label("receipt-linked"));
      assert.equal(receipt!.sourceCommit, check.headCommit, label("receipt-linked"));
    }

    commandsHeld(run);

    for (const receipt of receipts) {
      const model = script.receipts.get(receipt.id);
      assert.ok(model, `${label("receipt-faithful")}: receipt ${receipt.id} was never produced`);
      const closedByRestart = restartFinished.has(receipt.id);
      const view = (value: SpriteCheckReceipt) => JSON.parse(JSON.stringify({
        id: value.id, runner: value.runner, sprite: value.sprite, sourceCommit: value.sourceCommit, golden: value.golden, toolchain: value.toolchain,
        ...!closedByRestart && { outcome: value.outcome, reason: value.reason, deleted: value.deleted },
      }));
      assert.deepEqual(view(receipt), view(model), label("receipt-faithful"));
      assert.deepEqual(receipt.commands, model.commands.slice(0, closedByRestart ? receipt.commands.length : undefined), label("receipt-faithful"));
    }

    assert.ok(run.checks.every(check => check.status !== "running"), `${label("receipt-settled")}: a check is still running`);
    for (const receipt of receipts) {
      assert.ok(receipt.finishedAt, `${label("receipt-settled")}: receipt ${receipt.id} has no finishedAt`);
      assert.ok(receipt.outcome, `${label("receipt-settled")}: receipt ${receipt.id} has no outcome`);
      if (restartFinished.has(receipt.id)) {
        assert.equal(receipt.outcome, "stopped", label("receipt-settled"));
        assert.equal(receipt.reason, restartReason, label("receipt-settled"));
      }
    }

    assert.ok(run.events.every(event => !event.text.includes("disposable verification workspace")), `${label("block-reason")}: an event names the verification workspace`);
    if (expected) assert.equal(run.status, "blocked", label("block-reason"));
    if (expected?.reason) assert.equal(run.reason, expected.reason, label("block-reason"));
    step++;
  };

  const settle = async () => {
    await waitFor(() => {
      const { pending, run } = stored();
      return run.status !== "verifying" && (pending?.kind !== "check" || pending.failure !== undefined);
    }, `seed ${seed}, step ${step}: the check operation finishes`);
    await teams.idle();
  };
  const expect = (plan: Plan): Expected => plan.mode === "lost" || plan.mode === "unavailable" ? { reason: checkSpriteFailedReason }
    : plan.mode === "timed-out" ? { reason: checkTimeoutReason }
      : plan.mode === "changed" ? { reason: changedReason(plan.at === 0 ? "setup" : "verification") } : undefined;

  const prepare = async () => {
    await teams.close();
    const record = read();
    const { run } = record;
    run.headCommit = commitEmpty(run.workspace, `Integrated work ${step + 1}`);
    run.status = "implementing";
    delete run.reason;
    delete run.blockCode;
    if (pick(3) === 0) run.round += 1;
    for (const key of ["checkHead", "halt", "pending", "verificationRecovery", "census"]) delete record[key];
    f.writeRecord("team", f.run.id, record);
    teams = f.openTeam({ sprites });
  };

  const choose = (modes: Mode[]): Plan => ({ mode: modes[pick(modes.length)]!, at: pick(commandCount) });
  const batchModes: Mode[] = ["passed", "failed", "timed-out", "lost", "changed", "unavailable"];
  try {
  const steps = 6 + pick(5);
  for (let index = 0; index < steps; index++) {
    const kind = (["batch", "batch", "restart", "crash", "reload", "steer"] as const)[pick(6)]!;
    seen?.add(kind);
    if (kind === "reload") {
      if (script.plan.mode === "changed" && expected) expected = {};
      await teams.close();
      teams = f.openTeam({ sprites });
      await teams.idle();
      verify();
      continue;
    }
    await prepare();
    script.plan = kind === "restart" ? { mode: "restart", at: pick(commandCount) } : choose(batchModes);
    seen?.add(script.plan.mode);
    const saved = watchSaves();
    if (kind === "batch") {
      expected = expect(script.plan);
      (teams as unknown as Internal).check(stored());
      await settle();
      saved();
      verify();
      continue;
    }
    expected = undefined;
    if (kind === "steer") {
      let reached = false, release = () => {};
      script.preparing = { reached: () => { reached = true; }, release: new Promise<void>(resolve => { release = resolve; }) };
      (teams as unknown as Internal).check(stored());
      await waitFor(() => reached, `seed ${seed}, step ${step}: the check Sprite is being prepared`);
      await teams.steer(f.run.id, { requestId: randomUUID(), revision: stored().run.revision, text: `Steering during check preparation at step ${step}.` });
      release();
      await settle();
      saved();
      verify();
      continue;
    }
    if (kind === "crash") {
      (teams as unknown as Internal).check(stored());
      await settle();
      const snapshots = saved();
      const snapshot = snapshots[pick(snapshots.length)]!;
      await teams.close();
      f.writeRecord("team", f.run.id, snapshot);
      noteRestart(snapshot);
      teams = f.openTeam({ sprites });
      await teams.idle();
      verify();
      continue;
    }
    (teams as unknown as Internal).check(stored());
    await waitFor(() => read().run.checks.some(check => check.status === "running" && check.receiptId === script.lastId),
      `seed ${seed}, step ${step}: the waiting check is persisted as running`);
    saved();
    const persisted = read();
    noteRestart(persisted);
    assert.ok(restartFinished.has(script.lastId), `seed ${seed}, step ${step}: the open receipt is persisted`);
    await teams.close();
    await waitFor(() => script.receipts.get(script.lastId)?.finishedAt !== undefined, `seed ${seed}, step ${step}: the stopped session closes`);
    teams = f.openTeam({ sprites });
    await teams.idle();
    verify();
  }
  } finally {
    await teams.close();
    f.close();
  }
}

const coverage = new Set<string>();

for (const seed of SEEDS) {
  test(`persisted check receipts keep their invariants across batches, restarts and reloads (seed ${seed})`, { timeout: 300000 }, t => simulate(t, seed, undefined, coverage));
}

test("the default seeds cover every kind of step", () => {
  if (process.env.TEAM_CHECK_RECEIPT_SIM_SEED) return;
  for (const kind of ["passed", "failed", "timed-out", "lost", "changed", "unavailable", "restart", "crash", "reload", "steer"]) assert.ok(coverage.has(kind), `no step of kind ${kind}`);
});

test("each receipt invariant catches its mutation of the persisted record", { timeout: 300000 }, async t => {
  for (const invariant of Object.keys(mutations) as Invariant[]) {
    await assert.rejects(simulate(t, 1, invariant), error => {
      assert.ok(error instanceof assert.AssertionError, String(error));
      assert.match(error.message, new RegExp(`^${invariant}, seed 1, step \\d+`), `mutation "${mutations[invariant].name}"`);
      return true;
    });
  }
});
