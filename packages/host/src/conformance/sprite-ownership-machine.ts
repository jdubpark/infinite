import {
  fail,
  runMachineCheck,
  type ConformanceFailure,
  type ConformanceResult,
  type EntityStateClass,
  type MachineContext,
  type MachineSpec,
  type Scenario,
} from "./machine.js";
import { SPRITE_OWNERSHIP_VOCABULARY, SPRITE_RECOVER_EXIT_REASONS } from "./sprite-ownership-vocab.js";
import type { TraceStep } from "./trace.js";

export { SPRITE_OWNERSHIP_VOCABULARY, SPRITE_RECOVER_EXIT_REASONS };

type WorkerIdentity = { pid: number; boot: string; born: string };

type SpriteAttemptContext = {
  id: number;
  answering?: boolean;
  census?: { gone: boolean; pid: number | null; boot: string | null; born: string | null };
  observedAlive: boolean;
  lookupAfterCensus: boolean;
  lookup?: "present-owned" | "present-foreign" | "absent" | "error";
  reserved: boolean;
  reservedEpoch?: number;
  reservedOutFrom?: number;
};

type SpriteReplayContext = {
  epoch: number;
  expectedBytes: number;
  matchedBytes: number;
  matched: boolean;
  startPending: boolean;
  startOk: boolean;
  failed: boolean;
  admitted: boolean;
  closed: boolean;
};

type SpriteInputRecord = {
  epoch: number;
  restored: boolean;
  sent: boolean;
  sentFrames: Set<number>;
  restoredFrame: number | null;
  restoredFinal: boolean;
  state: "pending" | "delivered" | "uncertain";
};

type SpriteGlobal = Record<string, never>;

type SpriteState = {
  record?: { epoch: number; phase: "none" | "reserved" | "starting" | "attached" | "stable"; worker?: WorkerIdentity; failure?: string | null };
  owner?: WorkerIdentity & { epoch: number };
  lockedBy?: number;
  attempt?: SpriteAttemptContext;
  spawnedEpochs: Set<number>;
  claimedEpochs: Set<number>;
  admittedEpochs: Set<number>;
  pendingSpawnEpoch?: number;
  resumedEpochOutFrom: Map<number, number>;
  resumedWriteSeen: Set<number>;
  processes: Map<number, { boot: string; born: string; alive: boolean }>;
  journalObserved: Map<number, { outSeq: number; bytes: number }>;
  absentRecorded: boolean;
  lastLookup: Map<string, "present-owned" | "present-foreign" | "absent" | "error">;
  replays: Map<number, SpriteReplayContext>;
  lastWrite: number;
  inputs: Map<string, SpriteInputRecord>;
  runner?: { lastApplied: number; lastOut: number };
  runnerObservedFresh: boolean;
  durableEffect: boolean;
  hadEarlyExit: boolean;
  dormant: boolean;
};

function isOpenState(state: SpriteState): boolean {
  if (state.lockedBy !== undefined) return true;
  if (state.pendingSpawnEpoch !== undefined) return true;
  for (const replay of state.replays.values()) {
    if (!replay.closed) return true;
  }
  return false;
}

function checkForbidden(
  _ctx: MachineContext<SpriteState, SpriteGlobal>,
  state: SpriteState,
  step: TraceStep,
): ConformanceFailure | undefined {
  const { kind, payload } = step;

  if (kind === "sprite.reserve" || kind === "sprite.spawn") {
    const attemptId = payload.attempt as number;
    if (state.absentRecorded) {
      return fail("ForbiddenTransition", "SO5", `cannot ${kind} after sprite.absent-recorded`, step);
    }
    if (state.attempt && state.attempt.id === attemptId) {
      if (state.attempt.lookup === "absent") {
        return fail("ForbiddenTransition", "SO5", `cannot ${kind} after absent lookup`, step);
      }
      if (kind === "sprite.reserve") {
        if (state.attempt.observedAlive) {
          return fail("ForbiddenTransition", "SO4", "cannot reserve while observed worker identity is still alive", step);
        }
        if (state.attempt.answering !== false || !state.attempt.census?.gone) {
          return fail("ForbiddenTransition", "SO4", "sprite.reserve requires answering=false and census gone=true in same attempt", step);
        }
      }
    }
  }

  if (kind === "sprite.admit") {
    const epoch = payload.epoch as number;
    if (state.replays.get(epoch)?.failed) {
      return fail("ForbiddenTransition", "SO7", "cannot admit after sprite.replay mismatch", step);
    }
  }

  if (kind === "sprite.hook-forwarded") {
    const epoch = payload.epoch as number;
    const replay = state.replays.get(epoch);
    if (replay?.failed) {
      return fail("ForbiddenTransition", "SO7", "cannot forward hook after replay mismatch", step);
    }
    if ((state.resumedEpochOutFrom.has(epoch) || replay !== undefined) && !state.admittedEpochs.has(epoch)) {
      return fail("ForbiddenTransition", "SO7", "cannot forward hook before sprite.admit on resumed epoch", step);
    }
  }

  if (kind === "sprite.input-replay") {
    const replayed = payload.replayed as boolean;
    const screenCursor = payload.screenCursor as number | null;
    const lastOut = payload.lastOut as number;
    if (replayed && (screenCursor === null || screenCursor !== lastOut)) {
      return fail("ForbiddenTransition", "SO8", `cannot replay input when screenCursor (${String(screenCursor)}) != lastOut (${lastOut})`, step);
    }
  }

  return undefined;
}

function applyStep(
  _ctx: MachineContext<SpriteState, SpriteGlobal>,
  state: SpriteState,
  step: TraceStep,
): ConformanceFailure | undefined {
  const { kind, payload } = step;

  if (step.source === "product") {
    state.dormant = false;
  }

  if (kind === "sprite.process-observed") {
    state.processes.set(payload.pid as number, {
      boot: payload.boot as string,
      born: payload.born as string,
      alive: payload.alive as boolean,
    });
    return undefined;
  }

  if (kind === "sprite.org-observed") {
    return undefined;
  }

  if (kind === "sprite.journal-observed") {
    state.journalObserved.set(payload.epoch as number, {
      outSeq: payload.outSeq as number,
      bytes: payload.bytes as number,
    });
    return undefined;
  }

  if (kind === "sprite.runner-observed") {
    state.runner = {
      lastApplied: payload.lastApplied as number,
      lastOut: payload.lastOut as number,
    };
    state.runnerObservedFresh = true;
    return undefined;
  }

  if (kind === "sprite.lock") {
    const attempt = payload.attempt as number;
    const held = payload.held as boolean;
    if (!held) {
      state.hadEarlyExit = true;
      return undefined;
    }
    if (state.lockedBy !== undefined) {
      return fail("IllegalTransition", "SO3", `lock already held by attempt ${state.lockedBy}, cannot grant to ${attempt}`, step);
    }
    state.lockedBy = attempt;
    state.attempt = {
      id: attempt,
      observedAlive: false,
      lookupAfterCensus: false,
      reserved: false,
    };
    return undefined;
  }

  if (kind === "sprite.unlock") {
    const attempt = payload.attempt as number;
    if (state.lockedBy !== attempt) {
      return fail("IllegalTransition", "SO3", `sprite.unlock for attempt ${attempt} while lock held by ${String(state.lockedBy)}`, step);
    }
    state.lockedBy = undefined;
    state.attempt = undefined;
    return undefined;
  }

  if (kind === "sprite.answering") {
    const attempt = payload.attempt as number;
    if (state.lockedBy !== attempt || !state.attempt) {
      return fail("IllegalTransition", "SO3", `sprite.answering requires lock held by attempt ${attempt}`, step);
    }
    state.attempt.answering = payload.answering as boolean;
    return undefined;
  }

  if (kind === "sprite.census") {
    const attempt = payload.attempt as number;
    if (state.lockedBy !== attempt || !state.attempt) {
      return fail("IllegalTransition", "SO3", `sprite.census requires lock held by attempt ${attempt}`, step);
    }
    const pid = payload.pid as number | null;
    const boot = payload.boot as string | null;
    const born = payload.born as string | null;
    const gone = payload.gone as boolean;
    state.attempt.census = { gone, pid, boot, born };
    const expected = state.record?.worker ?? (state.owner ? { pid: state.owner.pid, boot: state.owner.boot, born: state.owner.born } : undefined);
    if (expected) {
      if (gone && (pid !== expected.pid || (boot !== null && boot !== expected.boot) || (born !== null && born !== expected.born))) {
        return fail("StateMismatch", "SO4", `sprite.census checked pid=${String(pid)} instead of recorded worker pid=${expected.pid}`, step);
      }
      const observed = state.processes.get(expected.pid);
      if (observed?.alive && observed.boot === expected.boot && observed.born === expected.born) {
        state.attempt.observedAlive = true;
      }
    } else if (pid !== null) {
      const observed = state.processes.get(pid);
      if (observed?.alive && (boot === null || boot === observed.boot) && (born === null || born === observed.born)) {
        state.attempt.observedAlive = true;
      }
    }
    return undefined;
  }

  if (kind === "sprite.lookup") {
    const attempt = payload.attempt as number;
    const name = payload.name as string;
    const result = payload.result as "present-owned" | "present-foreign" | "absent" | "error";
    state.lastLookup.set(name, result);
    if (attempt !== 0) {
      if (state.lockedBy !== attempt || !state.attempt) {
        return fail("IllegalTransition", "SO3", `sprite.lookup for attempt ${attempt} requires lock`, step);
      }
      state.attempt.lookup = result;
      if (state.attempt.census?.gone) {
        state.attempt.lookupAfterCensus = true;
      }
    }
    return undefined;
  }

  if (kind === "sprite.absent-confirmed") {
    const attempt = payload.attempt as number;
    const name = payload.name as string;
    if (state.lockedBy !== attempt || !state.attempt) {
      return fail("IllegalTransition", "SO3", "sprite.absent-confirmed requires active lock", step);
    }
    if (state.lastLookup.get(name) !== "absent") {
      return fail("IllegalTransition", "SO5", `sprite.absent-confirmed for ${name} requires prior absent lookup`, step);
    }
    return undefined;
  }

  if (kind === "sprite.absent-recorded") {
    const name = payload.name as string;
    if (state.lastLookup.get(name) !== "absent") {
      return fail("IllegalTransition", "SO5", `sprite.absent-recorded for ${name} requires prior absent lookup`, step);
    }
    state.absentRecorded = true;
    return undefined;
  }

  if (kind === "sprite.reserve") {
    const attempt = payload.attempt as number;
    const fromEpoch = payload.fromEpoch as number;
    const epoch = payload.epoch as number;
    const outFrom = payload.outFrom as number;
    if (state.lockedBy !== attempt || !state.attempt) {
      return fail("IllegalTransition", "SO3", `sprite.reserve requires lock held by attempt ${attempt}`, step);
    }
    if (state.attempt.reserved) {
      return fail("IllegalTransition", "SO2", `attempt ${attempt} already reserved epoch ${String(state.attempt.reservedEpoch)}`, step);
    }
    if (state.attempt.lookup !== "present-owned" || !state.attempt.lookupAfterCensus) {
      return fail("IllegalTransition", "SO5", "sprite.reserve requires present-owned lookup after census in same attempt", step);
    }
    if (state.record !== undefined) {
      if (fromEpoch !== state.record.epoch || epoch !== state.record.epoch + 1) {
        return fail("StateMismatch", "SO2", `sprite.reserve fromEpoch=${fromEpoch} epoch=${epoch} disagrees with record epoch ${state.record.epoch}`, step);
      }
    } else if (epoch !== fromEpoch + 1) {
      return fail("StateMismatch", "SO2", `sprite.reserve epoch=${epoch} must equal fromEpoch+1 (${fromEpoch + 1})`, step);
    }
    state.record = { epoch, phase: "reserved", failure: null };
    state.owner = undefined;
    state.attempt.reserved = true;
    state.attempt.reservedEpoch = epoch;
    state.attempt.reservedOutFrom = outFrom;
    state.resumedEpochOutFrom.set(epoch, outFrom);
    state.durableEffect = true;
    return undefined;
  }

  if (kind === "sprite.spawn") {
    const attempt = payload.attempt as number;
    const epoch = payload.epoch as number;
    const outFrom = payload.outFrom as number;
    if (state.lockedBy !== attempt || !state.attempt) {
      return fail("IllegalTransition", "SO3", `sprite.spawn requires lock held by attempt ${attempt}`, step);
    }
    if (!state.attempt.reserved || state.attempt.reservedEpoch !== epoch) {
      return fail("IllegalTransition", "SO2", `sprite.spawn epoch ${epoch} requires a fresh reservation in attempt ${attempt}`, step);
    }
    if (state.spawnedEpochs.has(epoch)) {
      return fail("DuplicateDispatch", "SO1", `sprite.spawn already ran for epoch ${epoch}`, step);
    }
    if (!state.record || epoch !== state.record.epoch) {
      return fail("StateMismatch", "SO2", `sprite.spawn epoch ${epoch} disagrees with reserved epoch ${String(state.record?.epoch)}`, step);
    }
    if (state.attempt.reservedOutFrom !== undefined && outFrom !== state.attempt.reservedOutFrom) {
      return fail("StateMismatch", "SO2", `sprite.spawn outFrom ${outFrom} disagrees with reserved outFrom ${state.attempt.reservedOutFrom}`, step);
    }
    state.spawnedEpochs.add(epoch);
    state.pendingSpawnEpoch = epoch;
    state.durableEffect = true;
    return undefined;
  }

  if (kind === "sprite.recover-exit") {
    const attempt = payload.attempt as number;
    const reason = payload.reason as string;
    if (state.lockedBy !== attempt || !state.attempt) {
      return fail("IllegalTransition", "SO3", `sprite.recover-exit requires lock held by attempt ${attempt}`, step);
    }
    if (reason === "started") {
      if (state.attempt.observedAlive || state.attempt.answering !== false || !state.attempt.census?.gone) {
        return fail("ForbiddenTransition", "SO4", "recover-exit started requires answering=false and census gone=true", step);
      }
    } else if (!state.attempt.reserved) {
      state.hadEarlyExit = true;
    }
    return undefined;
  }

  if (kind === "sprite.start-recorded") {
    const epoch = payload.epoch as number;
    const phase = payload.phase as "none" | "reserved" | "starting" | "attached" | "stable";
    const pid = payload.pid as number | null;
    const boot = payload.boot as string | null;
    const born = payload.born as string | null;
    const failure = payload.failure as string | null;

    if (!state.record) {
      state.record = {
        epoch,
        phase,
        ...(pid !== null && boot !== null && born !== null ? { worker: { pid, boot, born } } : {}),
        failure,
      };
      return undefined;
    }
    if (epoch !== state.record.epoch || phase !== state.record.phase) {
      return fail("StateMismatch", "SO2", `sprite.start-recorded (${epoch}, ${phase}) disagrees with modeled (${state.record.epoch}, ${state.record.phase})`, step);
    }
    const expectedPid = state.record.worker?.pid ?? null;
    if (pid !== expectedPid) {
      return fail("StateMismatch", "SO1", `sprite.start-recorded pid ${String(pid)} disagrees with modeled ${String(expectedPid)}`, step);
    }
    state.record.failure = failure;
    return undefined;
  }

  if (kind === "sprite.starting") {
    const epoch = payload.epoch as number;
    const pid = payload.pid as number;
    const boot = payload.boot as string;
    const born = payload.born as string;

    if (state.record && state.record.epoch !== epoch) {
      return fail("StateMismatch", "SO2", `sprite.starting epoch ${epoch} disagrees with record epoch ${state.record.epoch}`, step);
    }
    if (!state.spawnedEpochs.has(epoch)) {
      return fail("IllegalTransition", "SO1", `sprite.starting for epoch ${epoch} requires a prior sprite.spawn`, step);
    }
    if (state.claimedEpochs.has(epoch)) {
      return fail("IllegalTransition", "SO1", `epoch ${epoch} was already claimed`, step);
    }
    if (state.record) {
      if (state.record.worker !== undefined || (state.record.phase !== "reserved" && state.record.phase !== "none")) {
        return fail("IllegalTransition", "SO1", `sprite.starting requires unowned reserved/none record, saw phase=${state.record.phase}`, step);
      }
    }
    const worker: WorkerIdentity = { pid, boot, born };
    state.owner = { ...worker, epoch };
    state.record = { epoch, phase: "starting", worker, failure: null };
    state.claimedEpochs.add(epoch);
    if (state.pendingSpawnEpoch === epoch) state.pendingSpawnEpoch = undefined;
    state.durableEffect = true;
    return undefined;
  }

  if (kind === "sprite.starting-refused") {
    const epoch = payload.epoch as number;
    if (state.record && state.record.epoch === epoch && !state.record.worker && state.record.phase === "reserved") {
      return fail("StateMismatch", "SO2", `sprite.starting-refused for unowned current reserved epoch ${epoch}`, step);
    }
    if (state.pendingSpawnEpoch === epoch) state.pendingSpawnEpoch = undefined;
    return undefined;
  }

  if (kind === "sprite.attached" || kind === "sprite.stable") {
    const epoch = payload.epoch as number;
    const pid = payload.pid as number;
    if (!state.owner) {
      if (state.claimedEpochs.has(epoch) || (state.record && epoch < state.record.epoch)) {
        return fail("AuthorityStale", "SO6", `${kind} from retired owner (epoch=${epoch}, pid=${pid}) after newer epoch ${String(state.record?.epoch)} was reserved`, step);
      }
      return fail("IllegalTransition", "SO1", `${kind} requires an active worker owner`, step);
    }
    if (state.owner.epoch !== epoch || state.owner.pid !== pid) {
      return fail("AuthorityStale", "SO6", `${kind} for (epoch=${epoch}, pid=${pid}) disagrees with current owner (epoch=${state.owner.epoch}, pid=${state.owner.pid})`, step);
    }
    if (state.record) {
      state.record.phase = kind === "sprite.attached" ? "attached" : "stable";
    }
    return undefined;
  }

  if (kind === "sprite.owner-refused") {
    return undefined;
  }

  if (kind === "sprite.write") {
    const epoch = payload.epoch as number;
    const pid = payload.pid as number;
    const n = payload.n as number;
    if (!state.owner) {
      if (state.claimedEpochs.has(epoch) || (state.record && epoch < state.record.epoch)) {
        return fail("AuthorityStale", "SO6", `sprite.write from retired owner (epoch=${epoch}, pid=${pid}) after newer epoch ${String(state.record?.epoch)} was reserved`, step);
      }
      return fail("IllegalTransition", "SO1", "sprite.write requires an active worker owner", step);
    }
    if (state.owner.epoch !== epoch || state.owner.pid !== pid) {
      return fail("AuthorityStale", "SO6", `sprite.write from (epoch=${epoch}, pid=${pid}) while current owner is (epoch=${state.owner.epoch}, pid=${state.owner.pid})`, step);
    }
    if (n <= state.lastWrite) {
      return fail("StateMismatch", "SO6", `sprite.write n=${n} did not strictly increase past ${state.lastWrite}`, step);
    }
    const outFrom = state.resumedEpochOutFrom.get(epoch);
    if (outFrom !== undefined && !state.resumedWriteSeen.has(epoch)) {
      if (n <= outFrom) {
        return fail("StateMismatch", "SO6", `first sprite.write n=${n} on resumed epoch ${epoch} must exceed outFrom ${outFrom}`, step);
      }
      state.resumedWriteSeen.add(epoch);
    }
    state.lastWrite = n;
    state.durableEffect = true;
    return undefined;
  }

  if (kind === "sprite.replay") {
    const epoch = payload.epoch as number;
    const expectedBytes = payload.expectedBytes as number;
    const matchedBytes = payload.matchedBytes as number;
    const result = payload.result as "pending" | "match" | "mismatch";
    const observed = state.journalObserved.get(epoch);
    if (observed !== undefined && expectedBytes !== observed.bytes) {
      return fail("StateMismatch", "SO7", `sprite.replay expectedBytes=${expectedBytes} disagrees with observed journal bytes=${observed.bytes}`, step);
    }
    if (result === "mismatch" && state.admittedEpochs.has(epoch)) {
      return fail("ForbiddenTransition", "SO7", "sprite.replay mismatch occurred after sprite.admit", step);
    }
    const existing = state.replays.get(epoch);
    if (!existing) {
      state.replays.set(epoch, {
        epoch,
        expectedBytes,
        matchedBytes,
        matched: result === "match" && matchedBytes === expectedBytes,
        startPending: false,
        startOk: true,
        failed: result === "mismatch",
        admitted: false,
        closed: false,
      });
    } else {
      existing.expectedBytes = expectedBytes;
      existing.matchedBytes = matchedBytes;
      if (result === "mismatch") {
        existing.failed = true;
        existing.matched = false;
        existing.closed = false;
      } else if (result === "match" && !existing.failed && matchedBytes === expectedBytes) {
        existing.matched = true;
      }
    }
    return undefined;
  }

  if (kind === "sprite.replay-start") {
    const epoch = payload.epoch as number;
    const expectedPid = payload.expectedPid as number;
    const observedPid = payload.observedPid as number;
    const result = payload.result as "match" | "mismatch";
    if (result === "match" && observedPid !== expectedPid) {
      return fail("StateMismatch", "SO7", `sprite.replay-start match disagrees with expectedPid=${expectedPid} observedPid=${observedPid}`, step);
    }
    if (result === "mismatch" && observedPid === expectedPid) {
      return fail("StateMismatch", "SO7", `sprite.replay-start mismatch disagrees with equal pids ${expectedPid}`, step);
    }
    if (result === "mismatch" && state.admittedEpochs.has(epoch)) {
      return fail("ForbiddenTransition", "SO7", "sprite.replay-start mismatch occurred after sprite.admit", step);
    }
    const existing = state.replays.get(epoch);
    if (!existing) {
      state.replays.set(epoch, {
        epoch,
        expectedBytes: 0,
        matchedBytes: 0,
        matched: false,
        startPending: true,
        startOk: result === "match",
        failed: result === "mismatch",
        admitted: false,
        closed: false,
      });
    } else {
      existing.startPending = true;
      existing.startOk = result === "match";
      if (result === "mismatch") {
        existing.failed = true;
        existing.closed = false;
      }
    }
    return undefined;
  }

  if (kind === "sprite.admit") {
    const epoch = payload.epoch as number;
    const observed = state.journalObserved.get(epoch);
    const replay = state.replays.get(epoch);
    if (observed !== undefined && replay?.expectedBytes !== observed.bytes) {
      return fail("StateMismatch", "SO7", `sprite.admit expectedBytes ${String(replay?.expectedBytes)} disagrees with observed ${observed.bytes}`, step);
    }
    if (replay) {
      if (!replay.matched || replay.matchedBytes !== replay.expectedBytes) {
        return fail("StateMismatch", "SO7", "sprite.admit requires complete matched replay", step);
      }
      if (replay.startPending && !replay.startOk) {
        return fail("StateMismatch", "SO7", "sprite.admit requires matching pending start", step);
      }
      replay.admitted = true;
      replay.closed = true;
    } else if (state.resumedEpochOutFrom.has(epoch)) {
      return fail("StateMismatch", "SO7", "sprite.admit on resumed epoch requires sprite.replay match", step);
    }
    state.admittedEpochs.add(epoch);
    state.durableEffect = true;
    return undefined;
  }

  if (kind === "sprite.missing") {
    const epoch = payload.epoch as number;
    const reason = payload.reason as "mismatch" | "retired" | "down";
    const replay = state.replays.get(epoch);
    if (replay) {
      if (replay.failed && reason !== "mismatch") {
        return fail("StateMismatch", "SO7", `replay mismatch must emit sprite.missing with reason mismatch, saw ${reason}`, step);
      }
      replay.closed = true;
    }
    return undefined;
  }

  if (kind === "sprite.hook-forwarded") {
    return undefined;
  }

  if (kind === "sprite.input-intent") {
    const requestId = payload.requestId as string;
    const epoch = payload.epoch as number;
    const existing = state.inputs.get(requestId);
    if (!existing) {
      state.inputs.set(requestId, {
        epoch,
        restored: false,
        sent: false,
        sentFrames: new Set(),
        restoredFrame: null,
        restoredFinal: false,
        state: "pending",
      });
    }
    return undefined;
  }

  if (kind === "sprite.input-send") {
    const requestId = payload.requestId as string;
    const epoch = payload.epoch as number;
    const frame = payload.frame as number;
    const existing = state.inputs.get(requestId);
    if (existing && (existing.epoch < epoch || existing.restored)) {
      return fail("DuplicateDispatch", "SO8", `cannot re-send input ${requestId} from earlier epoch ${existing.epoch} in epoch ${epoch}`, step);
    }
    if (!existing) {
      state.inputs.set(requestId, {
        epoch,
        restored: false,
        sent: true,
        sentFrames: new Set([frame]),
        restoredFrame: null,
        restoredFinal: false,
        state: "pending",
      });
    } else {
      existing.sent = true;
      existing.sentFrames.add(frame);
    }
    state.runnerObservedFresh = false;
    state.durableEffect = true;
    return undefined;
  }

  if (kind === "sprite.input-replay") {
    return undefined;
  }

  if (kind === "sprite.input-result") {
    const requestId = payload.requestId as string;
    const resultState = payload.state as "delivered" | "uncertain";
    const existing = state.inputs.get(requestId);
    if (existing) {
      existing.state = resultState;
    }
    return undefined;
  }

  if (kind === "sprite.input-restored") {
    const requestId = payload.requestId as string;
    const restoredState = payload.state as "delivered" | "uncertain";
    const frame = payload.frame as number | null;
    const final = payload.final as boolean;
    if (restoredState === "delivered" && frame !== null && !final) {
      return fail("StateMismatch", "SO8", `restored non-final numbered input ${requestId} cannot be delivered`, step);
    }
    const existing = state.inputs.get(requestId);
    if (existing) {
      if (existing.sentFrames.size > 0 && frame !== null && !existing.sentFrames.has(frame)) {
        return fail("StateMismatch", "SO8", `restored frame ${frame} was never sent for ${requestId}`, step);
      }
      if (existing.restoredFrame !== null && frame !== null && frame < existing.restoredFrame) {
        return fail("StateMismatch", "SO8", `restored frame ${frame} went backwards from ${existing.restoredFrame} for ${requestId}`, step);
      }
      existing.restored = true;
      existing.restoredFrame = frame;
      existing.restoredFinal = final;
      existing.state = restoredState;
    } else {
      state.inputs.set(requestId, {
        epoch: state.record?.epoch ?? 1,
        restored: true,
        sent: frame !== null,
        sentFrames: frame !== null ? new Set([frame]) : new Set(),
        restoredFrame: frame,
        restoredFinal: final,
        state: restoredState,
      });
    }
    return undefined;
  }

  if (kind === "sprite.input-welcome") {
    const requestId = payload.requestId as string;
    const frame = payload.frame as number | null;
    const final = payload.final as boolean;
    const lastApplied = payload.lastApplied as number;
    const welcomeState = payload.state as "delivered" | "uncertain";
    const retired = payload.retired as boolean;
    const existing = state.inputs.get(requestId);

    if (existing?.restored && (existing.restoredFrame !== frame || existing.restoredFinal !== final)) {
      return fail("StateMismatch", "SO8", `welcome (${String(frame)}, ${String(final)}) disagrees with restored (${String(existing.restoredFrame)}, ${String(existing.restoredFinal)}) for ${requestId}`, step);
    }
    if (existing && existing.sentFrames.size > 0 && frame !== null && !existing.sentFrames.has(frame)) {
      return fail("StateMismatch", "SO8", `welcome frame ${frame} was never sent for ${requestId}`, step);
    }
    if (state.runner !== undefined) {
      if (!state.runnerObservedFresh) {
        return fail("StateMismatch", "SO8", `welcome for ${requestId} used a stale runner observation`, step);
      }
      if (lastApplied !== state.runner.lastApplied) {
        return fail("StateMismatch", "SO8", `welcome lastApplied ${lastApplied} disagrees with observed runner lastApplied ${state.runner.lastApplied}`, step);
      }
      if (frame !== null && final && frame <= state.runner.lastApplied && welcomeState !== "delivered") {
        return fail("StateMismatch", "SO8", `final frame ${frame} <= runner lastApplied ${state.runner.lastApplied} must settle delivered`, step);
      }
    }
    if (welcomeState === "delivered") {
      if (frame === null || !final || frame > lastApplied) {
        return fail("StateMismatch", "SO8", `delivered welcome for ${requestId} requires non-null final frame <= lastApplied`, step);
      }
    } else if (frame !== null && !retired) {
      return fail("StateMismatch", "SO8", `uncertain numbered input ${requestId} on welcome must set retired=true`, step);
    }
    if (existing) {
      existing.state = welcomeState;
      existing.restored = true;
    }
    return undefined;
  }

  return fail("IllegalTransition", "schema", `unhandled kind ${kind}`, step);
}

export const spriteOwnershipMachine: MachineSpec<SpriteState, SpriteGlobal> = {
  machine: "sprite-ownership",
  vocabulary: SPRITE_OWNERSHIP_VOCABULARY,
  createGlobal: () => ({}),
  createEntity: () => ({
    spawnedEpochs: new Set(),
    claimedEpochs: new Set(),
    admittedEpochs: new Set(),
    resumedEpochOutFrom: new Map(),
    resumedWriteSeen: new Set(),
    processes: new Map(),
    journalObserved: new Map(),
    absentRecorded: false,
    lastLookup: new Map(),
    replays: new Map(),
    lastWrite: 0,
    inputs: new Map(),
    runnerObservedFresh: false,
    durableEffect: false,
    hadEarlyExit: false,
    dormant: false,
  }),
  checkForbidden,
  step: applyStep,
  onCrash(ctx) {
    for (const state of ctx.entities.values()) {
      const wasOpen = isOpenState(state);
      state.lockedBy = undefined;
      state.attempt = undefined;
      state.pendingSpawnEpoch = undefined;
      state.replays.clear();
      state.runnerObservedFresh = false;
      if (wasOpen) state.dormant = true;
    }
  },
  onRestart() {},
  classify(state): EntityStateClass {
    if (state.dormant) return "dormant";
    if (isOpenState(state)) return "open";
    if (!state.durableEffect && state.hadEarlyExit) return "early-exit";
    return "final";
  },
  hasDurableEffect(state): boolean {
    return state.durableEffect;
  },
};

export function checkSpriteOwnershipTrace(
  trace: readonly TraceStep[],
  scenario: Omit<Scenario, "machine">,
): ConformanceResult {
  return runMachineCheck(spriteOwnershipMachine, trace, { ...scenario, machine: "sprite-ownership" });
}
