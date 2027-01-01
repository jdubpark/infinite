import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { GoalService } from "../../packages/host/src/goals.js";
import type { Manager } from "../../packages/host/src/manager.js";
import { RepoEnrollmentService, type RepoEnrollmentRequest } from "../../packages/host/src/repo-enrollment.js";
import type { TeamCommand, TeamProject, TeamRun } from "../../packages/host/src/team-types.js";
import { TeamError, TeamService, type Stored } from "../../packages/host/src/teams.js";
import type { Config } from "../../packages/host/src/types.js";
import { writeSealed } from "../../packages/host/src/vault.js";
import { bump, rand, type Counts, type Rand } from "../outcome-sim-script.js";

export class Violation extends Error {}
export type Hooks = {
  running(projectId: string, correction: boolean): boolean;
  blocker(projectId: string): string | undefined;
  finalBlocker(projectId: string): string | undefined;
  corrected(projectId: string, changed: string): void;
};
export type Variant = { hooks?: (real: Hooks, world: World) => Partial<Hooks>; afterRefusal?: (world: World) => void };
type Internals = { records: Map<string, Stored>; save(stored: Stored): void; verificationCommands(run: TeamRun): unknown };
type World = { config: Config; teams: TeamService; records: Map<string, Stored>; save(stored: Stored): void };
type Kind = { name: string; active: boolean; accepts: boolean; run?: object; stored?: (run: TeamRun) => object };

const AT = "2026-11-02T00:00:00.000Z";
const HEAD = "a".repeat(40);
const uuid = (r: Rand) => `${[8, 4].map(size => hex(r, size)).join("-")}-4${hex(r, 3)}-8${hex(r, 3)}-${hex(r, 12)}`;
const hex = (r: Rand, size: number) => Array.from({ length: size }, () => r.int(0, 15).toString(16)).join("");
const pending = (kind: string, code?: string) => (run: TeamRun) => ({ pending: { id: run.id, kind, revision: 1, ...(code ? { failure: { code, reason: "The command failed.", at: AT } } : {}) } });
const KINDS: readonly Kind[] = [
  { name: "planning", active: true, accepts: false, run: { status: "planning" } },
  { name: "implementing", active: true, accepts: false, run: { status: "implementing" } },
  { name: "verifying", active: true, accepts: false, run: { status: "verifying" } },
  { name: "needs-input", active: true, accepts: false, run: { status: "needs-input" } },
  { name: "paused", active: true, accepts: true, run: { status: "paused" } },
  { name: "paused-stopping", active: true, accepts: false, run: { status: "paused" }, stored: () => ({ halt: "pause" }) },
  { name: "paused-waiting", active: true, accepts: false, run: { status: "paused" }, stored: () => ({ ownerHalt: { reason: "The owner halted the project.", waiting: true } }) },
  { name: "paused-relay", active: true, accepts: false, run: { status: "paused", relayApplied: { requestId: "relay" } } },
  { name: "blocked", active: true, accepts: true, run: { status: "blocked", blockCode: "repair-limit" } },
  { name: "blocked-stopping", active: true, accepts: false, run: { status: "blocked" }, stored: () => ({ halt: "block" }) },
  { name: "failed-setup", active: true, accepts: true, run: { status: "blocked", blockCode: "team-setup-failed" }, stored: pending("member", "team-setup-failed") },
  { name: "stop-fenced", active: true, accepts: false, run: { status: "blocked", blockCode: "command-stop-unconfirmed" }, stored: pending("check", "command-stop-unconfirmed") },
  { name: "interrupted-check", active: true, accepts: false, run: { status: "blocked" }, stored: pending("check") },
  { name: "failed-gate", active: true, accepts: false, run: { status: "blocked" }, stored: pending("gate", "gate-failed") },
  { name: "delivering", active: true, accepts: false, run: { status: "blocked" }, stored: () => ({ deliveryAttempt: { phase: "sent" } }) },
  { name: "delivered", active: true, accepts: false, run: { status: "blocked", deliveryReceipt: { revision: 1 } } },
  { name: "ready-for-review", active: false, accepts: true, run: { status: "ready-for-review" } },
  { name: "cancelled", active: false, accepts: true, run: { status: "cancelled" } },
];
const WAITING = KINDS.filter(kind => kind.active && kind.accepts), MOVING = KINDS.filter(kind => kind.active && !kind.accepts);
const ENDED = KINDS.filter(kind => !kind.active), PLANNING = KINDS[0]!;
const STATE_KEYS = ["halt", "ownerHalt", "pending", "deliveryAttempt", "census"] as const;
const RUN_KEYS = ["relayApplied", "deliveryReceipt", "blockCode"] as const;
const LIVE = "This run uses the new commands when it continues.", PINNED = "This run keeps the commands that it recorded when it started.";

type Slot = { id: string; projectId: string; pinned: boolean; kind: Kind; events: string[]; checkHead: boolean };
type Goal = { goal: { id: string; title: string; projectId: string; status: string }; control?: "pause"; launch?: object };

export async function simulate(seed: number, counts: Counts, variant: Variant = {}): Promise<void> {
  const r = rand(seed), root = mkdtempSync(join(tmpdir(), "infinite-correction-sim-")), key = randomBytes(32);
  const trail: string[] = [];
  const check = (invariant: string, holds: boolean, detail: string) => {
    if (!holds) throw new Violation(`seed ${seed}: ${invariant}: ${detail}\n  ${trail.slice(-8).join("\n  ")}`);
  };
  const command = (): TeamCommand => ({ command: "node", args: [`check-${r.int(0, 5)}.mjs`] });
  const list = (): TeamCommand[] => Array.from({ length: r.int(1, 3) }, command);
  const settings = { checks: list(), ...(r.chance(0.5) ? { setup: command() } : {}), handoff: "auto" as const, permissions: undefined };
  for (const name of ["project", "other", "teams", "state", "home/teamwork"]) mkdirSync(join(root, name), { recursive: true });
  let folder = false;
  writeFileSync(join(root, "linear-key"), "fixture-key", { mode: 0o600 });
  const makeConfig = (): Config => ({ stateDir: join(root, "state"), runDir: join(root, "run"), keyFile: join(root, "key"), port: 0, origin: "http://127.0.0.1", tokens: [],
    environment: "local", enableDemo: true, maxSessions: 4, agents: {}, teams: { workspaceDir: join(root, "teams") }, linear: { apiKeyFile: join(root, "linear-key") }, sync: { homeDir: join(root, "home") } as Config["sync"],
    projects: [{ id: "subject", name: "Subject", path: join(root, "project"), team: { checks: settings.checks }, ...(folder ? { teamworkDir: join(root, "home", "teamwork") } : {}) }, { id: "other", name: "Other", path: join(root, "other"), team: { checks: settings.checks } }] });

  const slots: Slot[] = [], goals = new Map<string, Goal>();
  const pinnedProject: TeamProject = { checks: [{ command: "node", args: ["pinned.mjs"] }], setup: { command: "node", args: ["pinned-setup.mjs"] } };
  const pick = (): Kind => r.chance(0.6) ? r.pick(WAITING) : r.chance(0.6) ? r.pick(MOVING) : r.pick(ENDED);
  const apply = (stored: Stored, slot: Slot) => {
    for (const field of STATE_KEYS) delete stored[field];
    for (const field of RUN_KEYS) delete stored.run[field];
    Object.assign(stored.run, slot.kind.run);
    Object.assign(stored, slot.kind.stored?.(stored.run));
    stored.checkHead = slot.checkHead ? HEAD : undefined;
  };
  for (let index = 0; index < r.int(1, 4); index++) {
    const id = uuid(r), projectId = index === 3 ? "other" : "subject", pin = r.chance(0.3) ? r.pick(["handoff", "establish"]) : undefined;
    const workspace = join(root, "teams", id, "integration");
    mkdirSync(workspace, { recursive: true });
    const slot: Slot = { id, projectId, pinned: Boolean(pin), kind: pick(), events: [], checkHead: r.chance(0.5) };
    const run = { id, projectId, provider: "demo", title: `Run ${index}`, objective: "Correct the checks", parallelism: 1, revision: 1, status: "blocked", createdAt: AT, updatedAt: AT,
      workspace, branch: "main", baseCommit: HEAD, headCommit: HEAD, tasks: [], decisions: [], checks: [], steering: [], events: [], round: 0, members: [],
      ...(pin === "handoff" ? { handoff: { sourceSessionId: uuid(r), checkpointHead: HEAD, deadlineAt: "2099-01-01T00:00:00.000Z", maxMembers: 8, project: pinnedProject } } : {}),
      ...(pin === "establish" ? { establishChecks: true, verification: pinnedProject } : {}) } as unknown as TeamRun;
    const stored = { run, prepared: true, fingerprint: "fixture", receipts: {} } as unknown as Stored;
    apply(stored, slot);
    mkdirSync(join(root, "state", "teams"), { recursive: true });
    writeSealed(join(root, "state", "teams", `${id}.sealed`), key, `team:${id}`, stored);
    slots.push(slot);
  }

  let world!: World & Internals, enrollment!: RepoEnrollmentService, busy = false, external: string | undefined, inject: (() => Promise<void>) | undefined, gitChecks = 0;
  const open = () => {
    const config = makeConfig();
    const teams = new TeamService(config, key, { hostLoad: { held: () => undefined }, list: async () => [] } as unknown as Manager, (_project, start) => start());
    const internals = teams as unknown as Internals;
    world = { config, teams, records: internals.records, save: stored => internals.save(stored), verificationCommands: run => internals.verificationCommands(run) };
    const blocker = (projectId: string) => external ?? teams.correctionBlocker(projectId) ?? GoalService.prototype.correctionBlocker.call({ records: goals } as unknown as GoalService, projectId);
    const real: Hooks = { blocker, finalBlocker: blocker, corrected: (projectId, changed) => teams.checksCorrected(projectId, changed),
      running: (projectId, correction) => correction ? Boolean(blocker(projectId)) : Boolean(external) || teams.activeForProject(projectId) || [...goals.values()].some(({ goal }) => goal.projectId === projectId) };
    const hooks: Hooks = { ...real, ...variant.hooks?.(real, world) };
    enrollment = new RepoEnrollmentService(config, key, { isBusy: async (projectId, correction) => busy = hooks.running(projectId, correction),
      correctionBlocker: projectId => {
        const found = busy ? hooks.blocker(projectId) : hooks.finalBlocker(projectId);
        busy ||= Boolean(found);
        return found;
      }, corrected: (projectId, changed) => hooks.corrected(projectId, changed) });
    (enrollment as unknown as { assertCleanGitRoot(): Promise<string> }).assertCleanGitRoot = async () => { gitChecks++; await inject?.(); return HEAD; };
    for (const slot of slots) apply(world.records.get(slot.id)!, slot);
  };
  const corrections = (slot: Slot) => world.records.get(slot.id)!.run.events.map(event => event.text).filter(text => text.startsWith("The owner changed the project's "));
  const agree = (when: string) => {
    for (const slot of slots) {
      const stored = world.records.get(slot.id)!;
      check("one-event", isDeepStrictEqual(corrections(slot), slot.events), `${slot.kind.name} run holds ${JSON.stringify(corrections(slot))}, expected ${JSON.stringify(slot.events)} ${when}`);
      check("check-head", (stored.checkHead === HEAD) === slot.checkHead, `${slot.pinned ? "pinned" : "live"} ${slot.kind.name} run ${slot.checkHead ? "lost" : "kept"} its passed checks ${when}`);
      if (slot.pinned) check("pinned-list", isDeepStrictEqual(world.verificationCommands(stored.run), [{ command: pinnedProject.setup, phase: "setup" }, { command: pinnedProject.checks[0] }]), `the recorded list changed ${when}`);
    }
  };

  try {
    open();
    await enrollment.put("other", { requestId: uuid(r), revision: 0, team: { checks: settings.checks } }).catch(() => undefined);
    const held = slots.map(slot => slot.kind);
    for (const slot of slots) { slot.kind = ENDED[0]!; apply(world.records.get(slot.id)!, slot); }
    await enrollment.put("subject", { requestId: uuid(r), revision: 0, team: { checks: settings.checks, ...(settings.setup ? { setup: settings.setup } : {}), handoff: settings.handoff },
      source: { mode: "github", repository: "example/project", baseBranch: "main" }, linear: null, autonomy: "supervised" });
    slots.forEach((slot, index) => { slot.kind = held[index]!; apply(world.records.get(slot.id)!, slot); });

    for (let step = 0; step < 14; step++) {
      const active = () => slots.filter(slot => slot.projectId === "subject" && slot.kind.active);
      const roll = r.next();
      if (roll < 0.25) {
        const slot = r.pick(slots);
        slot.kind = pick();
        if (r.chance(0.3)) slot.checkHead = true;
        apply(world.records.get(slot.id)!, slot);
        world.save(world.records.get(slot.id)!);
        trail.push(`${slot.id.slice(0, 8)} becomes ${slot.kind.name}`);
        continue;
      }
      if (roll < 0.33) {
        if (goals.size) goals.clear();
        else { const id = uuid(r); goals.set(id, { goal: { id, title: "Keep the checks green", projectId: r.chance(0.8) ? "subject" : "other", status: r.pick(["running", "needs-input", "paused", "paused"]) }, ...(r.chance(0.2) ? { control: "pause" as const } : r.chance(0.2) ? { launch: {} } : {}) }); }
        trail.push(`goals: ${[...goals.values()].map(({ goal, control, launch }) => `${goal.status}${control || launch ? " and changing" : ""} in ${goal.projectId}`).join() || "none"}`);
        continue;
      }
      if (roll < 0.43) {
        const before = enrollment.get("subject");
        const added = !folder && before.teamwork === undefined && r.chance(0.4);
        folder ||= added;
        await world.teams.close();
        open();
        trail.push(`the host restarts${added ? " with a configured team folder" : ""}`);
        bump(counts, added ? "restart:folder" : "restart");
        check("restart", isDeepStrictEqual(enrollment.get("subject"), added ? { ...before, teamwork: "teamwork" } : before), "the enrollment differs after a restart");
        agree("after a restart");
        continue;
      }

      const before = enrollment.get("subject"), team = structuredClone(before.team!) as TeamProject, request: RepoEnrollmentRequest = { requestId: uuid(r), revision: before.revision, team };
      const edits = r.chance(0.65) ? r.pick([["checks"], ["setup"], ["checks", "setup"]]) : r.pick([[], ["handoff"], ["checks", "handoff"], ["delivery"], ["frozen"], ["source"], ["checks", "source"], ["linear"], ["setup", "autonomy"], ["checks", "optOut"]]);
      for (const edit of edits) {
        if (edit === "checks") team.checks = list();
        if (edit === "setup") if (team.setup && r.chance(0.4)) delete team.setup; else team.setup = command();
        if (edit === "handoff") team.handoff = team.handoff === "off" ? "auto" : "off";
        if (edit === "delivery") team.delivery = { mode: "pr", repository: "example/project", baseBranch: `main-${step}` };
        if (edit === "frozen") team.frozen = [`src/frozen-${step}`];
        if (edit === "source") request.source = { mode: "github", repository: "example/project", baseBranch: `main-${step}` };
        if (edit === "linear") request.linear = { teamId: uuid(r) };
        if (edit === "autonomy") request.autonomy = before.autonomy === "supervised" ? "autonomous" : "supervised";
        if (edit === "optOut") request.permissionOptOut = true;
      }
      if (r.chance(0.5)) request.source ??= structuredClone(before.source);
      if (r.chance(0.5)) request.linear ??= structuredClone(before.linear ?? null);
      if (r.chance(0.5)) request.autonomy ??= before.autonomy;
      if (r.chance(0.3)) request.teamwork = null;
      for (const field of ["source", "linear", "autonomy"] as const) if (request[field] === undefined) delete request[field];
      const other = edits.some(edit => edit !== "checks" && edit !== "setup") || request.teamwork === null && before.teamwork !== null;
      const listChanged = !isDeepStrictEqual([team.checks, team.setup], [before.team!.checks, before.team!.setup]);
      external = r.chance(0.08) ? "A session, a run or a handoff is starting in the project." : undefined;
      gitChecks = 0;
      const at = r.chance(0.35) ? r.int(1, 2) : 0, target = active().filter(slot => slot.kind.accepts);
      inject = at && target.length && !other && listChanged ? async () => {
        if (gitChecks !== at) return;
        const slot = r.pick(target), stored = world.records.get(slot.id)!;
        if (slot.kind.name === "paused") await world.teams.resume(slot.id, { requestId: uuid(r), revision: stored.run.revision });
        slot.kind = PLANNING;
        if (stored.run.status !== "planning") apply(stored, slot);
        slot.checkHead = stored.checkHead === HEAD;
        trail.push(`${slot.id.slice(0, 8)} starts after Git check ${at}`);
        bump(counts, `start-after-check-${at}`);
      } : undefined;
      let refusal: TeamError | undefined;
      try { await enrollment.put("subject", request); }
      catch (error) { if (!(error instanceof TeamError)) throw error; refusal = error; }
      inject = undefined;
      if (refusal) variant.afterRefusal?.(world);
      const now = enrollment.get("subject"), project = world.config.projects[0]!;
      const runs = active(), moving = runs.filter(slot => !slot.kind.accepts), held = [...goals.values()].find(item => item.goal.projectId === "subject"), goal = held?.goal;
      const goalMoves = held && (held.goal.status !== "paused" || held.control || held.launch) ? held.goal : undefined, occupied = Boolean(external || runs.length || goal);
      trail.push(`${edits.join("+") || "nothing"} ${refusal ? `refused (${refusal.code})` : "saved"} with ${runs.map(slot => slot.kind.name).join() || "no active run"}`);
      if (refusal) {
        check("refused-unchanged", isDeepStrictEqual(now, before) && isDeepStrictEqual(project.team, before.team), "a refused request changed the settings");
        check("accepts", occupied && refusal.code === "project-busy" && (other || !listChanged || Boolean(external || moving.length || goalMoves)), `the host refused it: ${refusal.message}`);
        if (!other && listChanged) {
          const names = external ? [external] : moving.length ? moving.map(slot => slot.id) : [goalMoves!.id];
          check("names-the-run", names.some(name => refusal.message.includes(name)), `the refusal names nothing in the way: ${refusal.message}`);
          bump(counts, external ? "refused:starting" : moving.length ? "refused:run" : "refused:goal");
        } else bump(counts, other ? request.teamwork === null && before.teamwork ? "refused:folder" : "refused:other-field" : "refused:no-change");
      } else {
        const changed = !isDeepStrictEqual([now.team!.checks, now.team!.setup], [before.team!.checks, before.team!.setup]);
        check("running-list", !changed || !(external || moving.length || goalMoves), `the list changed while ${moving.map(slot => slot.kind.name).join() || external || "a goal"} was active`);
        const rest = (view: typeof now) => ({ ...view, revision: 0, team: { ...view.team, checks: [], setup: undefined } });
        check("only-the-list", !occupied || !other && listChanged && isDeepStrictEqual(rest(now), rest(before)), `the host saved more or less than a corrected list while a run was active: ${edits.join() || "nothing"}`);
        if (occupied) for (const slot of runs) {
          const names = [...(isDeepStrictEqual(team.checks, before.team!.checks) ? [] : ["checks"]), ...(isDeepStrictEqual(team.setup, before.team!.setup) ? [] : ["setup"])].join(" and ");
          slot.events.push(`The owner changed the project's ${names}. ${slot.pinned ? PINNED : LIVE}`);
          if (!slot.pinned) slot.checkHead = false;
          bump(counts, slot.pinned ? "corrected:pinned" : "corrected:live");
          bump(counts, `corrected:${slot.kind.name}`);
        }
        bump(counts, runs.length ? "saved:with-runs" : "saved:idle");
      }
      external = undefined;
      agree("after an edit");
    }
  } finally {
    await world.teams.close();
    rmSync(root, { recursive: true, force: true });
  }
}
