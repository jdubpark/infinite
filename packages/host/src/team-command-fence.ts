import { bootId, hostProcesses, sameOrUnverifiedBoot, WITNESS_LIMIT, type CensusResult, type EarlierProcesses, type ProcessWitness } from "./process-census.js";
import { captureWitnessDescendants, stopHostWitness, witnessStopCommand } from "./host-processes.js";
import type { TeamCommand } from "./team-types.js";
import { filesystemEntryExists, teamRunDirectory, type TeamKernel } from "./team-kernel.js";
import { COMMAND_STOP_UNCONFIRMED_REASON, STOP_GRACE_MS, TeamError, teamCommand } from "./team-workspace.js";
import { CENSUS_TTL_MS, censusCounts, countsKey, directoryLeftover, leftoverCensusEvent, leftoverStatementEvent, type StoredLeftover } from "./team-leftover.js";
import type { PendingOperation, Stored, TeamServiceOptions } from "./teams.js";

export const COMMAND_STOP_STATEMENT_REASON = "The host stopped a configured team command but cannot confirm that it ended, and its process census cannot tell whether that command's processes still run. While the census cannot tell, the owner's statement is the only way out: after checking the host, run `infinite team processes-ended RUN_ID` (POST /api/teams/RUN_ID/processes-ended); Resume is accepted after that.";
export const commandStopReasons = new Set([COMMAND_STOP_UNCONFIRMED_REASON, COMMAND_STOP_STATEMENT_REASON]);
export const HALT_CENSUS_MS = 30_000;
export const ANCHOR_SETTLE_MS = STOP_GRACE_MS + 2_000;
export const ANCHOR_RETRY_MS = 1_000;
export const ANCHOR_RETRIES = 8;

export type OwnerStatement = { requestId: string; at: string; detail: string };
export type TakenCensus = { at: string; operation?: { pendingId: string; epoch: number; result: CensusResult }; leftover?: { record: StoredLeftover; result: CensusResult } };
export type FenceHost = Pick<TeamKernel, "records" | "commands" | "config" | "save" | "event" | "enqueue"> & { readonly options: TeamServiceOptions | undefined };
type OperationCensus = NonNullable<Stored["census"]>;
type CensusState = OperationCensus["state"];
const SEVERITY: CensusState[] = ["ended", "unknown", "in-use", "running"];
type Fenced = {
  run: { status: string };
  pending?: { id: string; kind?: string; source?: { role: string }; failure?: { code?: string }; processesEnded?: OwnerStatement };
  census?: { pendingId: string; state: CensusState };
};

export const preparesAgent = (pending: Fenced["pending"]) => pending?.kind === "member" && pending.source?.role !== "permission-coordinator";

function failedPreparation({ pending }: Fenced) {
  return preparesAgent(pending) && ["preparation-interrupted", "workspace-operation-failed", "team-setup-failed", "command-stop-unconfirmed"].includes(pending?.failure?.code ?? "");
}

export function stopFenced(stored: Fenced) {
  return stored.pending?.failure?.code === "command-stop-unconfirmed" || stored.run.status === "paused" && failedPreparation(stored);
}

export function processesCleared(stored: Fenced) {
  const pending = stored.pending, census = stored.census;
  if (!pending || census?.pendingId !== pending.id) return false;
  return census.state === "ended" || (census.state === "unknown" && Boolean(pending.processesEnded));
}

export function stopFenceLifted(stored: Fenced) {
  return stopFenced(stored) && processesCleared(stored);
}

export function failedSetupSettled(stored: Fenced) {
  return failedPreparation(stored) && stored.pending?.failure?.code === "team-setup-failed" && processesCleared(stored);
}

function stopFenceRefusal(id: string, state: CensusState | undefined, code = "team-command-running") {
  return state === "unknown"
    ? new TeamError(409, code, `The host cannot tell whether the stopped command of team run ${id} still runs. The run accepts this request after the owner checks the host and states that its processes ended with \`infinite team processes-ended ${id}\`.`)
    : new TeamError(409, code, `The stopped command of team run ${id} may still be running. The run accepts this request once a process census finds none of that command's processes.`);
}

function ownerStatementEvent(kind: string, detail: string) {
  return `The owner stated that the processes of the run's ${kind} operation have ended. The host's process census could not tell (${detail}); the host accepts the statement in place of a census that finds none.`;
}

function operationCensusEvent(kind: PendingOperation["kind"], census: Omit<OperationCensus, "at" | "pendingId">) {
  if (census.state === "running") return `The host still sees ${census.recorded} process(es) that match its record of the interrupted ${kind} operation${census.using ? `, and ${census.using} more using this run's directory` : ""}.`;
  if (census.state === "in-use") return `The host sees ${census.using} process(es) using this run's directory. None matches its record of the interrupted ${kind} operation.`;
  if (census.state === "ended") return `The host sees no process that matches its record of the interrupted ${kind} operation, and none using this run's directory. The intent stays recorded and is not replayed.`;
  return `The host cannot tell whether the interrupted ${kind} operation left processes: ${census.detail}.`;
}

type RestoreFenceHost = Pick<FenceHost, "records" | "options" | "event" | "save">;
const restoredAttempts = new WeakMap<PendingOperation, { next: number; settleAt: number; remaining: number; kill: boolean }>();
const censusEpochs = new WeakMap<PendingOperation, number>();

function censusFailure(error: unknown): CensusResult {
  return { ok: false, problem: error instanceof Error ? error.message : "The census failed." };
}

function liftOperation(host: Pick<FenceHost, "event">, stored: Stored) {
  if (!stopFenceLifted(stored)) return false;
  const stated = stored.census?.state === "unknown";
  stored.pending = undefined;
  if (stored.run.status === "paused") Object.assign(stored.run, { reason: stored.ownerHalt?.reason, blockCode: undefined });
  host.event(stored, stated
    ? "The host cleared the stopped command's operation on the owner's statement that its processes ended."
    : "The host sees no process of the stopped command's operation and cleared it.");
  return true;
}

function applyOperationCensus(host: RestoreFenceHost, stored: Stored, at: string, counts: ReturnType<typeof censusCounts>, recorder?: { inFlight: number }): CensusState {
  const { run } = stored, pending = stored.pending!;
  const previous = stored.census?.pendingId === pending.id ? stored.census : undefined;
  const incomplete = pending.recording && !recorder && sameOrUnverifiedBoot(pending.witness?.boot);
  const census: Omit<OperationCensus, "at" | "pendingId"> = counts.state !== "ended" ? counts
    : incomplete ? { state: "unknown", detail: "the host stopped while the operation was starting a command, so its record of the operation's processes may be incomplete" }
      : recorder && recorder.inFlight > 0 ? { state: "unknown", detail: "a command of the operation is still starting" }
        : counts;
  stored.census = { pendingId: pending.id, at, ...census };
  const changed = previous?.state !== census.state || previous.recorded !== census.recorded || previous.using !== census.using || previous.detail !== census.detail;
  const lifted = run.status === "paused" && preparesAgent(pending) && liftOperation(host, stored);
  const reason = stopFenced(stored) && (commandStopReasons.has(run.reason ?? "") || run.status === "paused" && census.state === "unknown") ? (census.state === "unknown" ? COMMAND_STOP_STATEMENT_REASON : COMMAND_STOP_UNCONFIRMED_REASON) : run.reason;
  if (changed && !lifted) host.event(stored, operationCensusEvent(pending.kind, census));
  if (changed || lifted || reason !== run.reason) {
    run.reason = reason;
    host.save(stored);
  }
  return census.state;
}

export class RestoredCommandStops {
  constructor(private readonly now: () => number) {}
  remember(pending: PendingOperation, waitForAnchor: boolean, kill = true) {
    const now = this.now(), failedAt = !kill && pending.failure?.at ? Date.parse(pending.failure.at) : Number.NaN;
    const settleAt = !waitForAnchor ? 0 : Number.isFinite(failedAt) ? Math.min(now + ANCHOR_SETTLE_MS, Math.max(0, failedAt + ANCHOR_SETTLE_MS)) : now + ANCHOR_SETTLE_MS;
    restoredAttempts.set(pending, { next: 0, settleAt, remaining: kill ? ANCHOR_RETRIES : waitForAnchor ? 1 + ANCHOR_RETRIES : 1, kill });
  }
  async settle(stored: Stored, prefix: TeamCommand | undefined, host: RestoreFenceHost): Promise<boolean> {
    const pending = stored.pending, witness = pending?.witness;
    if (!pending || !witness) return false;
    const attempt = restoredAttempts.get(pending);
    const now = this.now();
    if (!attempt || now < attempt.next) return false;
    if (attempt.kill && (process.platform !== "linux" || witness.boot !== bootId() || witness.boot === "unsupported")) {
      restoredAttempts.delete(pending);
      return false;
    }
    const stopping = now >= attempt.settleAt;
    if (!attempt.kill && !stopping) {
      attempt.next = attempt.settleAt;
      return false;
    }
    attempt.next = stopping ? now + ANCHOR_RETRY_MS : Math.min(attempt.settleAt, now + ANCHOR_RETRY_MS);
    if (stopping) attempt.remaining--;
    let state: CensusState | undefined;
    try {
      state = await this.sample(stored, pending, witness, prefix, host, stopping, attempt.kill);
      return state !== undefined;
    } finally {
      if (attempt.kill ? (state === "ended" || state === "in-use" || attempt.remaining <= 0) : ((state !== undefined && state !== "running") || attempt.remaining <= 0)) {
        restoredAttempts.delete(pending);
      }
    }
  }
  private async sample(stored: Stored, pending: PendingOperation, witness: ProcessWitness, prefix: TeamCommand | undefined, host: RestoreFenceHost, stopping: boolean, kill: boolean) {
    const directory = teamRunDirectory(stored.run.workspace);
    const processes = host.options?.processes ?? hostProcesses;
    const current = () => host.records.get(stored.run.id) === stored && stored.pending === pending;
    if (kill) {
      let table, captured;
      try {
        table = await processes.table();
        if (!current() || table.boot !== witness.boot) return;
        captured = await captureWitnessDescendants(witness, table, pid => processes.start(pid), WITNESS_LIMIT);
      } catch { return; }
      if (!current()) return;
      if (captured) host.save(stored);
      if (!stopping) return;
      const starts = new Map(table.rows.map(row => [row.pid, row.start]));
      const targets = witness.processes.filter(({ pid, start }) => pid > 1 && pid !== process.pid && starts.get(pid) === start);
      if (targets.length) {
        const input = JSON.stringify({ boot: witness.boot, processes: targets });
        let sent = await stopHostWitness(input);
        if (current() && prefix && sent < targets.length) {
          const result = await teamCommand(witnessStopCommand, directory, undefined, 5000, prefix, input, undefined, 6000).catch(() => undefined);
          if (result?.exitCode === 0 && !result.interrupted && !result.truncated && /^\d+$/.test(result.stdout.trim())) sent += Number(result.stdout.trim());
        }
        if (!current()) return;
        if (sent) {
          host.event(stored, `The restarted host sent SIGKILL to ${sent} verified process(es) of the interrupted ${pending.kind} operation.`);
          host.save(stored);
        }
      }
    }
    const at = new Date(this.now()).toISOString();
    let result: CensusResult;
    if (pending.prefixed && !prefix) result = { ok: false, problem: "prefix-removed" };
    else {
      try { result = await processes.census(witness, directory, prefix); }
      catch (error) { result = censusFailure(error); }
    }
    if (!current()) return;
    censusEpochs.set(pending, (censusEpochs.get(pending) ?? 0) + 1);
    return applyOperationCensus(host, stored, at, censusCounts(result));
  }
}

export class CommandFence {
  private readonly flights = new Map<string, Promise<CensusResult>>();
  constructor(private readonly host: FenceHost, private readonly recorderOf: (stored: Stored, pending: PendingOperation) => { inFlight: number } | undefined) {}
  private now() { return this.host.options?.now?.() ?? Date.now(); }
  private flight(key: string, census: () => Promise<CensusResult>): Promise<CensusResult> {
    const flight = this.flights.get(key);
    if (flight) return flight;
    const taken = Promise.resolve().then(census)
      .catch(censusFailure)
      .finally(() => { this.flights.delete(key); });
    this.flights.set(key, taken);
    return taken;
  }
  async take(id: string, anyOperation = false, withLeftover = false, withDirectory = false): Promise<TakenCensus | undefined> {
    const stored = this.host.records.get(id);
    if (!stored || this.host.commands.has(id)) return undefined;
    const pending = stored.pending?.witness && (anyOperation || stopFenced(stored)) ? stored.pending : undefined, held = withLeftover ? stored.leftover : undefined;
    const witness = pending?.witness;
    if (!witness && !held && !withDirectory) return undefined;
    const epoch = pending ? (censusEpochs.get(pending) ?? 0) : 0;
    const at = new Date(this.now()).toISOString();
    const looking = !witness && !held && filesystemEntryExists(teamRunDirectory(stored.run.workspace));
    const probe = looking ? directoryLeftover(at) : undefined, record = held ?? probe;
    const [operation, leftover] = await Promise.all([
      pending && witness ? (pending.prefixed && !this.host.config.teams?.commandPrefix
        ? Promise.resolve<CensusResult>({ ok: false, problem: "prefix-removed" })
        : this.census(stored, `operation:${pending.id}:${epoch}`, witness)) : undefined,
      record ? this.census(stored, probe ? "directory" : "leftover", record.witness, "all") : undefined,
    ]);
    const found = record && leftover && !(probe && !leftover.ok) ? { record, result: leftover } : undefined;
    return { at, ...(pending && operation ? { operation: { pendingId: pending.id, epoch, result: operation } } : {}), ...(found ? { leftover: found } : {}) };
  }
  private census(stored: Stored, kind: string, witness: ProcessWitness, earlier?: EarlierProcesses): Promise<CensusResult> {
    const recorded = structuredClone(witness), processes = this.host.options?.processes ?? hostProcesses;
    return this.flight(`${stored.run.id}:${kind}:${JSON.stringify(recorded)}`, () => processes.census(recorded, teamRunDirectory(stored.run.workspace), this.host.config.teams?.commandPrefix, earlier));
  }
  async refresh(stored: Stored, force = false, withLeftover = false): Promise<CensusState | undefined> {
    const { run } = stored, pending = stored.pending?.witness ? stored.pending : undefined, leftover = withLeftover ? stored.leftover : undefined;
    if ((!pending && !leftover) || this.host.commands.has(run.id)) return undefined;
    const previous = pending && stored.census?.pendingId === pending.id ? stored.census : undefined;
    const attempt = pending && restoredAttempts.get(pending);
    if (attempt && this.now() < attempt.settleAt) {
      if (!force) return previous?.state;
      if (withLeftover || pending?.kind === "gate") return undefined;
    }
    if (!force && !leftover && stopFenced(stored) && (pending?.prefixed ?? Boolean(this.host.config.teams?.commandPrefix)) && pending?.failure?.at && this.now() - Date.parse(pending.failure.at) < ANCHOR_SETTLE_MS) return previous?.state;
    if (!force && !leftover && previous && this.now() - Date.parse(previous.at) < CENSUS_TTL_MS) return previous.state;
    const taken = await this.take(run.id, true, withLeftover);
    return taken && this.apply(stored, taken);
  }
  apply(stored: Stored, taken: TakenCensus): CensusState | undefined {
    const { run } = stored, pending = stored.pending, operation = taken.operation;
    let leftover = taken.leftover;
    if (this.host.records.get(run.id) !== stored || this.host.commands.has(run.id)) return undefined;
    if (operation && (!pending?.witness || pending.id !== operation.pendingId)) return undefined;
    if (leftover?.record.directory && !stored.leftover) {
      if (censusCounts(leftover.result).state === "ended") leftover = undefined;
      else stored.leftover = leftover.record;
    }
    if (leftover && stored.leftover?.witness !== leftover.record.witness) return undefined;
    let state: CensusState = "ended";
    if (operation && pending) {
      const previous = stored.census?.pendingId === pending.id ? stored.census : undefined;
      const superseded = operation.epoch !== (censusEpochs.get(pending) ?? 0) || (previous && Date.parse(previous.at) > Date.parse(taken.at));
      if (superseded) {
        if (!previous) return undefined;
        state = previous.state;
      } else {
        state = applyOperationCensus(this.host, stored, taken.at, censusCounts(operation.result), this.recorderOf(stored, pending));
      }
    }
    const left = leftover ? this.applyLeftover(stored, taken.at, censusCounts(leftover.result)) : "ended";
    return SEVERITY.indexOf(left) > SEVERITY.indexOf(state) ? left : state;
  }
  busy(stored: Stored) {
    const left = stored.leftover?.census?.state;
    return left === "running" || left === "in-use"
      ? new TeamError(409, "team-command-running", "The host still sees a process an earlier command of this run left behind, or a process using this run's directory, so it does not accept the statement. Retry after it has exited.")
      : new TeamError(409, "team-command-running", "The host still sees processes of this run's operation, or processes using its directory, so it does not accept the statement. Retry after they have exited.");
  }
  private applyLeftover(stored: Stored, at: string, counts: ReturnType<typeof censusCounts>): CensusState {
    const current = stored.leftover!;
    stored.leftover = counts.state === "ended" ? undefined : { ...current, census: { ...counts, at } };
    if (!current.census || countsKey(current.census) !== countsKey(counts)) {
      this.host.event(stored, leftoverCensusEvent(counts, current.directory));
      this.host.save(stored);
    }
    return counts.state;
  }
  state(stored: Stored, requestId: string) {
    const pending = stored.pending, census = stored.census, leftover = stored.leftover;
    if (pending?.witness && census?.pendingId === pending.id && census.state === "unknown") {
      pending.processesEnded = { requestId, at: new Date(this.now()).toISOString(), detail: census.detail ?? "" };
      this.host.event(stored, ownerStatementEvent(pending.kind, pending.processesEnded.detail));
      if (stored.run.status === "paused" && preparesAgent(pending)) liftOperation(this.host, stored);
    }
    if (leftover?.census?.state === "unknown") {
      this.host.event(stored, leftoverStatementEvent(leftover.census.detail, leftover.directory));
      stored.leftover = undefined;
    }
  }
  watch(stored: Stored) {
    if (!stopFenced(stored)) return;
    const prefixed = stored.pending?.prefixed ?? Boolean(this.host.config.teams?.commandPrefix);
    const pause = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms).unref());
    const takeSettled = async () => {
      let taken = await this.take(stored.run.id);
      for (let retry = 0; prefixed && retry < ANCHOR_RETRIES && taken?.operation && censusCounts(taken.operation.result).state === "running"; retry++) {
        await pause(ANCHOR_RETRY_MS);
        taken = await this.take(stored.run.id);
      }
      return taken;
    };
    void (prefixed ? pause(ANCHOR_SETTLE_MS) : Promise.resolve()).then(takeSettled).then(taken => taken && this.host.enqueue(stored.run.id, () => this.apply(stored, taken))).catch(() => {});
  }
  recent(id: string, reuseMs: number): Promise<TakenCensus | undefined> {
    const stored = this.host.records.get(id), census = stored?.census;
    const fresh = census && census.pendingId === stored?.pending?.id && this.now() - Date.parse(census.at) < reuseMs;
    return fresh ? Promise.resolve(undefined) : this.take(id);
  }
  forHalt(id: string, haltId: string, reuseMs = 0): Promise<TakenCensus | undefined> {
    const stored = this.host.records.get(id);
    if (!stored || stored.ownerHalt?.haltId !== haltId || stored.run.status !== "paused") return Promise.resolve(undefined);
    return this.recent(id, reuseMs);
  }
  refusal(stored: Stored, taken: TakenCensus | undefined, code?: string): TeamError | undefined {
    if (!stopFenced(stored) || this.host.commands.has(stored.run.id)) return undefined;
    if (taken) this.apply(stored, taken);
    if (!stopFenced(stored)) return undefined;
    const census = stored.census?.pendingId === stored.pending?.id ? stored.census : undefined;
    return stopFenceLifted(stored) ? undefined : stopFenceRefusal(stored.run.id, census?.state, code);
  }
  check(stored: Stored, taken: TakenCensus | undefined) {
    const refusal = this.refusal(stored, taken);
    if (refusal) throw refusal;
  }
  lift(stored: Stored) {
    liftOperation(this.host, stored);
  }
}
