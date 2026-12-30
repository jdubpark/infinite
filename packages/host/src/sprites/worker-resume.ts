import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { applyLifecycle } from "@infinite/attention";
import { DEFAULT_HOOKS } from "../config.js";
import { removeWorkerSockets, trustedWorkerSocket, workerCall, workerCallAt } from "../ipc.js";
import { ContentError } from "../session-content.js";
import { hasActiveControl, StopRefusalBackoff } from "../stall-recovery.js";
import { activeMember, activeTeamRun, type TeamKernel } from "../team-kernel.js";
import type { TeamRun } from "../team-types.js";
import { isBuiltInProvider, isEvalSession, type Bootstrap, type Session, type WorkerState } from "../types.js";
import { unseal, writeSealed } from "../vault.js";
import { codexMember } from "./codex-profile.js";
import { viewerScript } from "./codex-viewer-protocol.js";
import { runnerDirectory } from "./launch-guest.js";
import { isGeneratedSpriteName, SpriteLedger } from "./ledger.js";
import { spriteProfile } from "./member-spec.js";
import type { SpritesService } from "./service.js";
import { assertSpriteOwner } from "./sweep.js";
import { SpriteWorkerStarts, workerGone } from "./worker-resume-state.js";
import { SpriteWorkerRetry, retryMessage, type PreparationFailure } from "./worker-retry.js";

export type RecoveryHost = Pick<TeamKernel, "manager" | "records" | "closed" | "enqueue" | "save" | "event"> & {
  sealedRun(id: string): TeamRun | undefined;
};

type Resume = Pick<Bootstrap, "session" | "profile" | "permissionChannel"> & {
  sprite: NonNullable<Bootstrap["sprite"]>;
  hooks: Bootstrap["attention"]["hooks"];
};

function assigned(run: TeamRun | undefined, session: Session) {
  const { team, runtime } = session;
  if (!isBuiltInProvider(session.provider) || !team || runtime?.transport !== "sprite" || !run || run.id !== team.runId || run.revision !== team.revision ||
      run.projectId !== session.projectId || run.replay || !activeTeamRun(run.status) ||
      session.provider === "codex" && !codexMember(run, team.role)) return;
  const member = run.members.find(item => item.memberId === team.memberId);
  if (!member || member.runId !== run.id || member.revision !== team.revision || member.role !== team.role ||
      member.sessionId !== session.id || member.taskId !== team.taskId || !member.sprite || member.sprite.name !== runtime.sprite.name ||
      (member.provider ?? run.provider) !== session.provider || !activeMember(member) || member.sprite.collected ||
      member.savedWork?.state === "lost" || member.exitConfirmedAt || member.retirement || member.workspaceRemovedAt) return;
  return member;
}

export class SpriteWorkerRecovery {
  private readonly pending = new Map<string, Promise<void>>();
  private readonly failedStops = new StopRefusalBackoff();

  constructor(private readonly host: RecoveryHost, private readonly sprites: SpritesService,
    private readonly start: (input: Resume) => Promise<void>, private readonly gone = workerGone) {}

  detect(id: string, state?: WorkerState) {
    if (this.host.closed || state && (state.runtime && state.runtime.transport !== "sprite" ||
        (state.status !== "unavailable" && state.status !== "recording-error"))) return;
    const pending = this.pending.get(id);
    if (pending) return pending;
    const attempt = this.recover(id).catch(() => {
      console.warn("The host could not recover the Sprite worker. The member remains unavailable.");
    }).finally(() => this.pending.delete(id));
    this.pending.set(id, attempt);
    return attempt;
  }

  private eligible(session: Session, viewerPid?: number) {
    const { team, runtime } = session;
    if (this.host.closed || !team || runtime?.transport !== "sprite" || isEvalSession(session) ||
        !assigned(this.host.records.get(team.runId)?.run, session) || !assigned(this.host.sealedRun(team.runId), session)) return false;
    const { name } = runtime.sprite;
    const { config, key } = this.host.manager;
    const record = SpriteLedger.lookup(config.stateDir, key, name);
    if (record?.state !== "live" || record.owner.kind !== "team-member" ||
        record.owner.runId !== team.runId || record.owner.memberId !== team.memberId || this.sprites.launches.active.has(name)) return false;
    const operation = this.sprites.operations.store.get(record.owner);
    return operation?.phase === "started" && operation.name === name && (viewerPid === undefined || operation.record.pid === viewerPid);
  }

  private async answering(id: string, recorded?: string) {
    const { socketTarget } = this.host.manager;
    try { await workerCall(socketTarget, id, { op: "state" }, 1500); return true; } catch {}
    if (recorded && trustedWorkerSocket(recorded)) {
      try { await workerCallAt(recorded, { op: "state" }, 1500); return true; } catch {}
    }
    return false;
  }

  async reset(id: string, requestId: string) {
    const request = requestId.toLowerCase();
    const { manager } = this.host;
    const { session } = manager.meta(id);
    const dir = join(manager.config.stateDir, "sessions", id);
    const retry = new SpriteWorkerRetry(dir, manager.key, id);
    if (session.provider === "codex" || !this.eligible(session)) throw new ContentError("This session cannot resume a Sprite worker");
    if (retry.read().resets.includes(request)) return;
    let restart = false;
    const locked = await new SpriteWorkerStarts(dir, manager.key, id).exclusive(async () => {
      const budget = retry.read();
      if (budget.resets.includes(request)) return;
      if (!this.eligible(session) || !budget.exhaustion?.reported)
        throw new ContentError("This Sprite worker has not exhausted its retries");
      retry.reset(budget, request);
      restart = true;
    });
    if (!locked) throw new ContentError("Sprite worker recovery is already in progress");
    if (restart) {
      await this.pending.get(id);
      void this.detect(id);
    }
  }

  private async recover(id: string) {
    const { manager } = this.host;
    const dir = join(manager.config.stateDir, "sessions", id);
    const retry = new SpriteWorkerRetry(dir, manager.key, id);
    if (retry.waiting() || this.failedStops.isActive(id, Date.now())) return;
    const { session } = manager.meta(id);
    const { team, runtime, provider } = session;
    if (!isBuiltInProvider(provider) || !team || runtime?.transport !== "sprite" || !assigned(this.host.records.get(team.runId)?.run, session)) return;
    const file = join(dir, "status.sealed");
    const starts = new SpriteWorkerStarts(dir, manager.key, id);
    const { name } = runtime.sprite;
    await starts.exclusive(async () => {
      let budget = retry.underLock();
      if (budget.exhaustion?.reported || budget.retryAt > Date.now()) return;
      let stage: PreparationFailure = "owner";
      const attempt = async () => {
        if (!this.eligible(session)) return;
        stage = "status";
        const raw = readFileSync(file, "utf8");
        const state = unseal<WorkerState>(manager.key, id + ":status", raw);
        if (state.status === "exited" || state.exitCode !== undefined) return;
        if (state.runtime?.transport !== "sprite" || state.runtime.id !== runtime.id || state.runtime.sprite.name !== name)
          throw new Error("Mismatched Sprite worker status");
        const epoch = (state.spriteEpoch ?? 0) + 1, outFrom = state.spriteOutSeq ?? 0;
        if (!Number.isSafeInteger(epoch) || epoch < 1 || !Number.isSafeInteger(outFrom) || outFrom < 0 ||
            (state.spriteEpoch === undefined) !== (state.spriteOutSeq === undefined))
          throw new Error("Invalid Sprite worker position");
        if (await this.answering(id, state.socketPath)) return;
        stage = "claim";
        const identity = starts.read();
        if (!identity && (!Number.isSafeInteger(state.workerPid) || (state.workerPid ?? 0) <= 1))
          throw new Error("Missing Sprite worker identity");
        stage = "census";
        if (!await this.gone(identity, state.workerPid)) return;
        const current = () => this.eligible(session, session.provider === "codex" ? state.spritePid : undefined) && readFileSync(file, "utf8") === raw;
        if (!current()) return;
        if (session.provider === "codex") {
          if (hasActiveControl(state, Date.now()) || !isGeneratedSpriteName(this.sprites.config.namePrefix, name) ||
              identity?.epoch !== 1 || identity.phase || identity.profile.command !== "/usr/local/bin/node" || identity.profile.args[0] !== viewerScript ||
              state.workerPid !== undefined && state.workerPid !== identity.worker?.pid) return;
          const unchanged = () => current() && isDeepStrictEqual(starts.read(), identity) && isDeepStrictEqual(manager.meta(id).session, session);
          return this.host.enqueue(team.runId, async () => {
            const stored = this.host.records.get(team.runId);
            const member = assigned(stored?.run, session);
            if (!stored || !member || !this.sprites.stopReview) return;
            this.failedStops.record(id, Date.now());
            if (!await this.sprites.stopReview(stored, member, unchanged) || !unchanged()) return;
            const at = new Date().toISOString();
            writeSealed(file, manager.key, id + ":status", {
              ...state, status: "exited", exitCode: 1, outputTailIncomplete: true, control: null,
              attention: applyLifecycle(state.attention, "exited", at),
            } satisfies WorkerState);
            member.status = "stopped";
            member.exitConfirmedAt = at;
            this.host.save(stored);
            this.failedStops.clear(id);
          });
        }
        stage = "claim";
        const prior = starts.read();
        budget = retry.workerGone(budget, prior);
        if (budget.exhaustion || budget.retryAt > Date.now()) return;
        stage = "profile";
        const plan = prior ?? {
          profile: spriteProfile(manager.config, provider, session.teamModelProfile).profile,
          hooks: manager.config.attention?.hooks ?? DEFAULT_HOOKS,
        };
        stage = "lookup";
        const sprite = await this.sprites.api.getSprite(name, AbortSignal.timeout(3000));
        if (!sprite) {
          await this.sprites.confirmMemberMissing(name);
          return;
        }
        if (!current()) return;
        stage = "owner";
        if (sprite.name !== name) throw new Error("Mismatched Sprite name");
        assertSpriteOwner(sprite, this.sprites.ownerLabel);
        stage = "token";
        const scoped = await this.sprites.workerBootstrap({ ...runtime.sprite, dir: runnerDirectory(team.memberId) }, team);
        await this.host.enqueue(team.runId, async () => {
          if (!current()) return;
          stage = "channel";
          const socket = manager.headlessChannel?.primarySocketPath?.() ?? state.permissionSocketPath;
          if (session.headless?.channel && !socket) throw new Error("Missing Sprite permission channel");
          stage = "spawn";
          removeWorkerSockets(manager.socketTarget, id, state.socketPath);
          starts.reserve(prior, epoch, plan);
          await this.start({
            session, profile: plan.profile, hooks: plan.hooks, sprite: { ...scoped, resume: true, epoch, outFrom },
            ...(session.headless?.channel && socket ? { permissionChannel: { socket } } : {}),
          });
          retry.started(budget);
        });
      };
      if (!budget.exhaustion) {
        try { await attempt(); }
        catch (error) {
          if (session.provider === "codex") throw error;
          budget = retry.preparationFailed(budget, stage);
        }
      }
      const { exhaustion } = budget;
      if (!exhaustion) return;
      await this.host.enqueue(team.runId, () => {
        const stored = this.host.records.get(team.runId);
        const member = assigned(stored?.run, session);
        const sealed = assigned(this.host.sealedRun(team.runId), session);
        if (!stored || !member || !sealed || this.host.closed) return;
        if (sealed.spriteRecoveryId !== exhaustion.id) {
          if (member.spriteRecoveryId !== exhaustion.id) {
            member.status = "unavailable";
            this.host.event(stored, retryMessage(budget, team.memberId, id));
            member.spriteRecoveryId = exhaustion.id;
          }
          this.host.save(stored);
        }
        retry.reported(budget);
      });
    });
  }
}
