import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_HOOKS } from "../config.js";
import { removeWorkerSockets, trustedWorkerSocket, workerCall, workerCallAt } from "../ipc.js";
import { activeMember, activeTeamRun, type TeamKernel } from "../team-kernel.js";
import type { TeamRun } from "../team-types.js";
import { isEvalSession, type Bootstrap, type Session, type WorkerState } from "../types.js";
import { unseal } from "../vault.js";
import { runnerDirectory } from "./launch-guest.js";
import { SpriteLedger } from "./ledger.js";
import { spriteProfile } from "./member-spec.js";
import type { SpritesService } from "./service.js";
import { assertSpriteOwner } from "./sweep.js";
import { RESUME_LIMIT, SpriteWorkerStarts, workerGone } from "./worker-resume-state.js";

export type RecoveryHost = Pick<TeamKernel, "manager" | "records" | "closed" | "enqueue" | "save" | "event"> & {
  sealedRun(id: string): TeamRun | undefined;
};

type Resume = Pick<Bootstrap, "session" | "profile" | "permissionChannel"> & {
  sprite: NonNullable<Bootstrap["sprite"]>;
  hooks: Bootstrap["attention"]["hooks"];
};

function assigned(run: TeamRun | undefined, session: Session) {
  const { team, runtime } = session;
  if (!team || runtime?.transport !== "sprite" || !run || run.id !== team.runId || run.revision !== team.revision ||
      run.projectId !== session.projectId || run.replay || !activeTeamRun(run.status)) return;
  const member = run.members.find(item => item.memberId === team.memberId);
  if (!member || member.runId !== run.id || member.revision !== team.revision || member.role !== team.role ||
      member.sessionId !== session.id || member.taskId !== team.taskId || !member.sprite || member.sprite.name !== runtime.sprite.name ||
      (member.provider ?? run.provider) !== session.provider || !activeMember(member) || member.sprite.collected ||
      member.savedWork?.state === "lost" || member.exitConfirmedAt || member.retirement || member.workspaceRemovedAt) return;
  return member;
}

export class SpriteWorkerRecovery {
  private readonly pending = new Map<string, Promise<void>>();

  constructor(private readonly host: RecoveryHost, private readonly sprites: SpritesService,
    private readonly start: (input: Resume) => Promise<void>) {}

  detect(id: string, state: WorkerState) {
    if (this.host.closed || state.runtime?.transport !== "sprite" ||
        (state.status !== "unavailable" && state.status !== "recording-error")) return;
    const pending = this.pending.get(id);
    if (pending) return pending;
    const attempt = this.recover(id).catch(() => {
      console.warn("The host could not recover the Sprite worker. The member remains unavailable.");
    }).finally(() => this.pending.delete(id));
    this.pending.set(id, attempt);
    return attempt;
  }

  private eligible(session: Session) {
    const { team, runtime } = session;
    if (this.host.closed || !team || runtime?.transport !== "sprite" || isEvalSession(session) ||
        !assigned(this.host.records.get(team.runId)?.run, session) || !assigned(this.host.sealedRun(team.runId), session)) return false;
    const { name } = runtime.sprite;
    const { config, key } = this.host.manager;
    const record = SpriteLedger.lookup(config.stateDir, key, name);
    if (record?.state !== "live" || record.owner.kind !== "team-member" ||
        record.owner.runId !== team.runId || record.owner.memberId !== team.memberId || this.sprites.launches.active.has(name)) return false;
    const operation = this.sprites.operations.store.get(record.owner);
    return operation?.phase === "started" && operation.name === name;
  }

  private async answering(id: string, recorded?: string) {
    const { socketTarget } = this.host.manager;
    try { await workerCall(socketTarget, id, { op: "state" }, 1500); return true; } catch {}
    if (recorded && trustedWorkerSocket(recorded)) {
      try { await workerCallAt(recorded, { op: "state" }, 1500); return true; } catch {}
    }
    return false;
  }

  private async recover(id: string) {
    const { manager } = this.host;
    const { session } = manager.meta(id);
    const { team, runtime } = session;
    if (!team || runtime?.transport !== "sprite" || !this.eligible(session)) return;
    const dir = join(manager.config.stateDir, "sessions", id);
    const file = join(dir, "status.sealed");
    const starts = new SpriteWorkerStarts(dir, manager.key, id);
    const { name } = runtime.sprite;
    await starts.exclusive(async () => {
      const raw = readFileSync(file, "utf8");
      const state = unseal<WorkerState>(manager.key, id + ":status", raw);
      if (state.status === "exited" || state.runtime?.transport !== "sprite" || state.runtime.id !== runtime.id ||
          state.runtime.sprite.name !== name || state.exitCode !== undefined) return;
      const prior = starts.read();
      if (prior && prior.retryAt > Date.now()) return;
      if (await this.answering(id, state.socketPath) || !await workerGone(prior, state.workerPid)) return;
      const current = () => this.eligible(session) && readFileSync(file, "utf8") === raw;
      if (!current()) return;
      if (prior && prior.attempts >= RESUME_LIMIT) {
        await this.host.enqueue(team.runId, () => {
          const stored = this.host.records.get(team.runId);
          const member = assigned(stored?.run, session);
          if (!stored || !member || !current()) return;
          const text = `The host could not reconnect member ${team.memberId} to its Sprite after ${RESUME_LIMIT} attempts. The member remains unavailable. Its provider may still be running.`;
          if (stored.run.events.some(event => event.text === text) ||
              this.host.sealedRun(team.runId)?.events.some(event => event.text === text)) return;
          member.status = "unavailable";
          this.host.event(stored, text);
          this.host.save(stored);
        });
        return;
      }
      const plan = prior ?? {
        profile: spriteProfile(manager.config, session.provider, session.teamModelProfile).profile,
        hooks: manager.config.attention?.hooks ?? DEFAULT_HOOKS,
      };
      const epoch = (state.spriteEpoch ?? 0) + 1, outFrom = state.spriteOutSeq ?? 0;
      if (!Number.isSafeInteger(epoch) || epoch < 1 || !Number.isSafeInteger(outFrom) || outFrom < 0 ||
          (state.spriteEpoch === undefined) !== (state.spriteOutSeq === undefined)) return;
      starts.reserve(prior, epoch, plan);
      const sprite = await this.sprites.api.getSprite(name, AbortSignal.timeout(3000));
      if (!sprite) {
        await this.sprites.confirmMemberMissing(name);
        return;
      }
      if (sprite.name !== name || !current()) return;
      assertSpriteOwner(sprite, this.sprites.ownerLabel);
      const scoped = await this.sprites.workerBootstrap({ ...runtime.sprite, dir: runnerDirectory(team.memberId) }, team);
      await this.host.enqueue(team.runId, async () => {
        if (!current()) return;
        const socket = manager.headlessChannel?.primarySocketPath?.() ?? state.permissionSocketPath;
        if (session.headless?.channel && !socket) throw new Error("Missing Sprite permission channel");
        removeWorkerSockets(manager.socketTarget, id, state.socketPath);
        await this.start({
          session, profile: plan.profile, hooks: plan.hooks, sprite: { ...scoped, resume: true, epoch, outFrom },
          ...(session.headless?.channel && socket ? { permissionChannel: { socket } } : {}),
        });
      });
    });
  }
}
