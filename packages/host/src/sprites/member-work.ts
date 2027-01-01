import { NOOP_TRACER, type ConformanceTracer } from "../conformance/trace.js";
import { KeyedQueue } from "../keyed-queue.js";
import { appendRunEvent } from "../run-events.js";
import { activeTeamRun, type TeamKernel } from "../team-kernel.js";
import { DEFAULT_TEAM_RETENTION, type TeamCommand, type TeamMember, type TeamRun } from "../team-types.js";
import { applySpriteWork, assertSpriteManifest, assertSpriteSnapshot, commandScope, memberRead, prepareMemberScratch, snapshotMemberWork, TeamError, type CommandScope } from "../team-workspace.js";
import { passingReadFailure, repeatRead } from "./api.js";
import { collectBundle, collectManifest } from "./collect.js";
import { collectScratch } from "./collect-scratch.js";
import { memberCommands, SpriteLockdownError } from "./guest-boot.js";
import type { SpriteIdleBreaker } from "./idle-breaker.js";
import type { SpriteLedger } from "./ledger.js";
import type { LockdownStops } from "./lockdown-stops.js";
import type { SpritesService } from "./service.js";
import { assertSpriteOwner } from "./sweep.js";
import { isColdStoppedSpriteStatus, type SpritesApi, type SpriteWatchdogState } from "./types.js";

type Host = {
  api: Pick<SpritesApi, "exec" | "openExec" | "getSprite" | "listCheckpoints" | "checkpoint" | "stopSprite">;
  ledger: Pick<SpriteLedger, "get" | "retire" | "markDeleted"> & Partial<Pick<SpriteLedger, "setWatchdog">>;
  idleBreaker?: Pick<SpriteIdleBreaker, "trip">;
  lockdownStops?: LockdownStops;
  operations?: { held(name: string): boolean };
  launches?: { active: Set<string> };
  ownerLabel: string;
  tracer?: ConformanceTracer;
};
type Holder = { run: TeamRun };
type FinalRead = { failures: number; after: number; error?: TeamError };
const finalReadWaits = [30_000, 60_000, 120_000, 240_000];
export const spriteFinished = (member: TeamMember) => member.status === "stopped" ||
  member.status === "waiting" && member.report?.kind === "question";
const spriteCollected = (member: TeamMember) => Boolean(member.sprite?.collected && !member.sprite.scratchIssue);

export function migrateSpriteScratch(run: TeamRun, member: TeamMember) {
  if (!member.sprite || member.scratchDirectory !== member.sprite.scratch) return false;
  member.scratchDirectory = prepareMemberScratch(run.workspace, member.memberId);
  return true;
}

const unavailable = () => new TeamError(409, "sprite-unavailable", "The member's Sprite is missing or unreachable. The host cannot read its work.");
const readFailed = () => new TeamError(409, "sprite-read-failed", "The connection to the member's Sprite or the Sprites service failed. The host has not read the member's work.");
const lost = () => new TeamError(409, "sprite-work-lost", "The member's Sprite work is lost. Inspect the last host copy before continuing.");
const retirementFailed = (discard: boolean) => new TeamError(409, "sprite-retirement-failed", "The host could not checkpoint and retire the member's Sprite. " +
  (discard ? "Refresh the run before retrying the owner request." : "The host will retry."));
type Retirement = "retired" | "skipped" | "missing";
const checkpoint = "infinite-final";
type Transfer = { promise: Promise<void>; stopped: boolean; cancel: AbortController; signal: AbortSignal; readers: CollectReaders };

class CollectReaders implements CommandScope {
  readonly waiting = new Set<{ scope?: CommandScope }>();
  private recorder?: CommandScope;
  get active() {
    for (const reader of this.waiting) if (reader.scope) return reader.scope;
    return undefined;
  }
  starting(): Promise<void> | undefined {
    const current = this.recorder = this.active;
    return current?.starting()?.catch(error => {
      if (current === this.active) throw error;
      return this.starting();
    });
  }
  started(pid: number | undefined) { this.recorder?.started(pid); }
}

function joinCollect(transfer: Transfer, caller?: AbortSignal) {
  const signal = caller ? AbortSignal.any([caller, transfer.signal]) : transfer.signal;
  const reader = { scope: commandScope.getStore() };
  const { waiting } = transfer.readers;
  waiting.add(reader);
  return new Promise<void>((resolve, reject) => {
    const abort = () => {
      const reason = transfer.signal.aborted ? readFailed() : signal.reason;
      waiting.delete(reader);
      if (waiting.size === 0) transfer.cancel.abort();
      reject(reason);
    };
    signal.addEventListener("abort", abort, { once: true });
    transfer.promise.then(resolve, reject).finally(() => {
      signal.removeEventListener("abort", abort);
      waiting.delete(reader);
    });
  });
}

export class SpriteMemberWork {
  private readonly queue = new KeyedQueue();
  private readonly collecting = new Map<string, Transfer>();
  private readonly finalReads = new WeakMap<TeamMember, FinalRead>();
  private readonly tracer: ConformanceTracer;

  constructor(
    private readonly sprites?: Host,
    private readonly prefixFor: (run: TeamRun) => TeamCommand | undefined = () => undefined,
    private readonly retentionMinutes = DEFAULT_TEAM_RETENTION.memberMinutes,
    private readonly now: () => number = Date.now,
    private readonly host?: Pick<TeamKernel, "records" | "save" | "closed" | "block" | "enqueue" | "commands">,
    tracer?: ConformanceTracer,
  ) {
    this.tracer = tracer ?? sprites?.tracer ?? NOOP_TRACER;
  }

  drain() {
    for (const transfer of this.collecting.values()) transfer.cancel.abort();
    return this.queue.drain();
  }

  holdsReport(stored: Holder & { pending?: unknown }, member: TeamMember, early = false) {
    const read: FinalRead = this.finalReads.get(member) ?? { failures: 0, after: 0 };
    if (spriteCollected(member) || read.error?.code === "workspace-operation-failed") return false;
    if (read.error && !stored.pending && !early) throw read.error;
    if (this.host?.closed || this.now() < read.after) return true;
    this.finalReads.set(member, { ...read, after: Infinity });
    const tell = (text: string) => { if (member.status === "reported") appendRunEvent(stored.run, text); };
    void this.collect(stored, member, undefined, true).then(() => {
      this.finalReads.delete(member);
      if (read.failures) tell(`The host can read ${member.title}'s Sprite again. The run continues with this member's report.`);
    }, error => {
      const passed = early ? Math.min(read.failures, finalReadWaits.length - 1) : read.failures;
      const wait = error instanceof TeamError && error.code === "sprite-read-failed" ? finalReadWaits[passed] : undefined;
      if (wait && !read.failures) tell(`The connection to ${member.title}'s Sprite failed. The run holds back this member's report while the host tries again.`);
      this.finalReads.set(member, wait ? { failures: read.failures + 1, after: this.now() + wait } : { ...read, after: Infinity, error });
    });
    return true;
  }

  syncWatchdog(name: string, watchdog: SpriteWatchdogState): void {
    try { this.sprites?.ledger.setWatchdog?.(name, watchdog); } catch {}
  }

  tripIdleBreaker(info: { spriteName: string; observedStatus: string; idleTimeoutMs?: number; at?: string }): void {
    try { this.sprites?.idleBreaker?.trip(info); } catch {}
  }

  launchHeld(name: string): boolean {
    return Boolean(this.sprites?.operations?.held?.(name) || this.sprites?.launches?.active?.has(name));
  }

  unattachedSpriteActive(name: string): boolean {
    if (this.launchHeld(name)) return true;
    const record = this.sprites?.ledger.get(name);
    return Boolean(record && (record.state === "creating" || record.state === "live"));
  }

  bind(sprites: SpritesService) {
    sprites.reconcileMember = (name, missing) => this.reconcile(name, missing);
    sprites.memberSessionId = name => this.sessionIdFor(name);
    sprites.stopForLockdown = name => this.stopForLockdown(name);
    sprites.stopReview = (stored, member, current) => this.stopReview(stored, member, current);
  }

  sessionIdFor(name: string): string | undefined {
    const record = this.sprites?.ledger.get(name);
    if (!record || record.owner.kind !== "team-member") return undefined;
    const { runId, memberId } = record.owner;
    const stored = this.host?.records.get(runId);
    const member = stored?.run.members.find(item => item.memberId === memberId);
    return member?.sprite?.name === name ? member.sessionId : undefined;
  }

  private save(run: TeamRun, member?: TeamMember, failure?: TeamError) {
    if (!this.host) return;
    const stored = this.host.records.get(run.id);
    if (this.host.closed || stored?.run !== run) throw unavailable();
    const scope = commandScope.getStore();
    const operation = scope instanceof CollectReaders ? scope.active : scope;
    if (failure && member?.revision === run.revision && !operation && !stored.halt && activeTeamRun(run.status) && !["paused", "blocked"].includes(run.status))
      this.host.block(stored, failure, member);
    else this.host.save(stored);
  }

  private owned(stored: Holder, member: TeamMember, name: string) {
    const record = this.sprites?.ledger.get(name);
    if (!this.sprites || !record || record.owner.kind !== "team-member" || record.owner.runId !== stored.run.id ||
        member.runId !== stored.run.id || record.owner.memberId !== member.memberId || member.sprite?.name !== name) throw unavailable();
    const { api, ledger, ownerLabel, lockdownStops } = this.sprites;
    return { api, ledger, ownerLabel, lockdownStops, state: record.state, source: record.source };
  }

  withSource<T>(stored: Holder | undefined, member: TeamMember | undefined, read: () => T): T {
    if (!stored || !member?.sprite?.name) return read();
    return memberRead.run({ cwd: member.cwd, collect: signal => this.collect(stored, member, signal) }, read);
  }

  result<T>(stored: Holder, member: TeamMember | undefined, perform: (signal: AbortSignal) => Promise<T>) {
    const collect = member?.sprite?.name ? (signal: AbortSignal) => this.collect(stored, member, signal) :
      member ? undefined : memberRead.getStore()?.collect;
    if (!collect) return perform;
    return (signal: AbortSignal) => memberRead.exit(async () => {
      await collect(signal);
      signal.throwIfAborted();
      return perform(signal);
    });
  }

  collect(stored: Holder, member: TeamMember, caller?: AbortSignal, stopped = spriteFinished(member)): Promise<void> {
    const name = member.sprite?.name;
    if (!name) return Promise.resolve();
    if (caller?.aborted) return Promise.reject(caller.reason);
    const key = JSON.stringify([stored.run.id, member.memberId, name]);
    const current = this.collecting.get(key);
    if (current && !current.signal.aborted && (!stopped || current.stopped)) return joinCollect(current, caller);
    const cancel = new AbortController();
    const signal = AbortSignal.any([cancel.signal, AbortSignal.timeout(360_000)]);
    const readers = new CollectReaders();
    const promise: Promise<void> = this.queue.enqueue(name, () => commandScope.run(readers, async () => {
      try {
        signal.throwIfAborted();
        const prefix = this.prefixFor(stored.run);
        if (!member.sprite || member.sprite.name !== name) throw unavailable();
        if (member.savedWork?.state === "lost") throw lost();
        const placement = member.sprite;
        if (member.scratchDirectory === placement.scratch) {
          placement.scratchIssue = "unavailable";
          try { migrateSpriteScratch(stored.run, member); } catch {}
          this.save(stored.run);
        }
        if (stopped && placement.collected && !placement.scratchIssue) {
          await assertSpriteSnapshot(member.cwd, placement.collected, prefix, signal);
          return;
        }
        const { state, api, ownerLabel, ledger, source, lockdownStops } = this.owned(stored, member, name);
        if (state !== "live") throw unavailable();
        const repeat = <T>(read: () => Promise<T>) => repeatRead(read, [1_000, 4_000, 16_000], signal);
        const sprite = await repeat(() => api.getSprite(name, signal));
        signal.throwIfAborted();
        if (!sprite) {
          const tracer = this.sprites?.tracer ?? NOOP_TRACER;
          if (tracer.enabled) tracer.record("sprite-ownership", member.sessionId, "sprite.lookup", { attempt: 0, name, result: "absent" });
          if (this.tracer.enabled) {
            this.tracer.record("sprite-substrate", name, "sprite.absence-confirmed", {
              spriteName: name,
              runId: stored.run.id,
              memberId: member.memberId,
              source: "collect",
            });
          }
          this.absent(stored, member, name);
          throw lost();
        }
        if (sprite.name !== name) throw unavailable();
        assertSpriteOwner(sprite, ownerLabel);
        const commands = memberCommands(
          api,
          name,
          source ? ledger.get(source)?.golden?.user : undefined,
          () => lockdownStops?.pending(name) ?? false,
          this.tracer.enabled
            ? passed => {
                if (this.tracer.enabled) {
                  this.tracer.record("sprite-substrate", name, "substrate.wake-lockdown", {
                    spriteName: name,
                    operation: "collect",
                    passed,
                    bootChanged: false,
                  });
                }
              }
            : undefined,
        );
        const base = member.baseCommit;
        const manifest = await repeat(() => collectManifest(commands, name, base, signal));
        assertSpriteManifest(manifest);
        const last = placement.applied;
        const same = last?.head === manifest.head && last.tree === manifest.tree;
        const bundle = same ? undefined : await repeat(() => collectBundle(commands, name, base, manifest, signal));
        signal.throwIfAborted();
        if (this.owned(stored, member, name).state !== "live") throw unavailable();
        await applySpriteWork(member.cwd, base, manifest, bundle, prefix, signal, placement, () => {
          if (this.owned(stored, member, name).state !== "live") throw unavailable();
          this.save(stored.run);
          if (this.host?.closed) throw unavailable();
        });
        placement.applied = { head: manifest.head, tree: manifest.tree };
        delete placement.applying;
        this.save(stored.run);
        if (stopped) {
          await snapshotMemberWork(member.cwd, base, { skipIfResultTree: true, collectedTree: manifest.tree }, prefix, signal);
          await assertSpriteSnapshot(member.cwd, manifest, prefix, signal);
        }
        const scratch = member.scratchDirectory;
        if (scratch && scratch !== placement.scratch) {
          try {
            const truncated = await repeat(() => collectScratch(commands, name, scratch, member.cwd, prefix, signal));
            if (truncated) placement.scratchIssue = "truncated";
            else delete placement.scratchIssue;
          } catch (error) {
            signal.throwIfAborted();
            placement.scratchIssue = "unavailable";
            if (error instanceof SpriteLockdownError || stopped && passingReadFailure(error)) throw error;
          }
        }
        signal.throwIfAborted();
        if (stopped && (placement.scratchIssue || member.scratchDirectory === placement.scratch)) {
          this.save(stored.run);
          throw new TeamError(409, "sprite-scratch-incomplete", "The host could not complete final scratch collection for the member's Sprite.");
        }
        if (stopped) placement.collected = placement.applied;
        this.save(stored.run);
        if (this.tracer.enabled) {
          this.tracer.record("sprite-substrate", name, "work.collected", {
            spriteName: name,
            runId: stored.run.id,
            memberId: member.memberId,
            head: manifest.head,
            tree: manifest.tree,
            ...(placement.scratchIssue ? { scratchIssue: placement.scratchIssue } : {}),
          });
        }
      } catch (error) {
        if (error instanceof SpriteLockdownError) {
          const stops = this.sprites?.lockdownStops;
          try {
            if (stops && !stops.pending(name)) stops.request(name);
          } catch { console.warn("The host could not save a pending Sprite lockdown stop."); }
          await this.stopUnsafe(name, stored, member).catch(() => {
            console.warn("The host could not confirm a Sprite lockdown stop.");
          });
        }
        if (error instanceof TeamError && error.code === "sprite-workspace-changed" && !this.finalReads.has(member)) this.save(stored.run, member, error);
        if (error instanceof TeamError) throw error;
        throw passingReadFailure(error) ? readFailed() : unavailable();
      }
    })).finally(() => {
      if (this.collecting.get(key)?.promise === promise) this.collecting.delete(key);
    });
    const transfer = { promise, stopped, cancel, signal, readers };
    this.collecting.set(key, transfer);
    return joinCollect(transfer, caller);
  }

  private async stopUnsafe(name: string, stored: Holder, member: TeamMember) {
    const { state, api, ownerLabel } = this.owned(stored, member, name);
    if (state !== "live") return;
    const text = `Sprite lockdown failed for member ${member.memberId}. The host refused the command and requested a cold stop.`;
    if (!stored.run.events.some(event => event.text === text)) appendRunEvent(stored.run, text);
    try {
      const sprite = await api.getSprite(name);
      if (!sprite) {
        const tracer = this.sprites?.tracer ?? NOOP_TRACER;
        if (tracer.enabled) tracer.record("sprite-ownership", member.sessionId, "sprite.lookup", { attempt: 0, name, result: "absent" });
        return this.absent(stored, member, name);
      }
      if (sprite.name !== name) throw unavailable();
      assertSpriteOwner(sprite, ownerLabel);
      if (!isColdStoppedSpriteStatus(sprite.status) && this.owned(stored, member, name).state === "live")
        await api.stopSprite(name, { cold: true });
    } finally {
      this.save(stored.run);
    }
  }

  stopForLockdown(name: string) {
    return this.queue.enqueue(name, async () => {
      if (!this.sprites || !this.host || this.host.closed) throw unavailable();
      const record = this.sprites.ledger.get(name);
      if (record?.state !== "live" || record.owner.kind !== "team-member") return;
      const { runId, memberId } = record.owner;
      const stored = this.host.records.get(runId);
      if (!stored) {
        if (await this.finish(name) === "missing") this.sprites.ledger.markDeleted(name);
        return;
      }
      const member = stored.run.members.find(item => item.memberId === memberId);
      if (!member) throw unavailable();
      await this.stopUnsafe(name, stored, member);
    });
  }

  stopReview(stored: Holder, member: TeamMember, current: () => boolean) {
    const name = member.sprite?.name;
    if (!name) throw unavailable();
    return this.queue.enqueue(name, async () => {
      if (!current()) return false;
      const { api, ownerLabel } = this.owned(stored, member, name);
      member.status = "unavailable";
      this.save(stored.run, member, new TeamError(409, "isolated-review-interrupted",
        "The isolated Codex worker stopped. Inspect the session before starting another review."));
      const readStopStatus = async () => {
        const sprite = await api.getSprite(name, AbortSignal.timeout(3000));
        if (!current() || this.owned(stored, member, name).state !== "live") throw unavailable();
        if (!sprite) return "missing";
        if (sprite.name !== name) throw unavailable();
        assertSpriteOwner(sprite, ownerLabel);
        return isColdStoppedSpriteStatus(sprite.status) ? "stopped" : "unconfirmed";
      };
      let status = await readStopStatus();
      if (status === "unconfirmed") {
        if (!current()) return false;
        await api.stopSprite(name, { cold: true }, AbortSignal.timeout(10_000)).catch(() => {});
        status = await readStopStatus();
      }
      if (!current()) return false;
      if (status === "missing") {
        const tracer = this.sprites?.tracer ?? NOOP_TRACER;
        if (tracer.enabled) tracer.record("sprite-ownership", member.sessionId, "sprite.lookup", { attempt: 0, name, result: "absent" });
        this.absent(stored, member, name);
      }
      return status === "stopped";
    });
  }

  private lose({ run }: Holder, member: TeamMember, reason: "missing" | "discarded") {
    let recordedLoss = false;
    if (!spriteCollected(member) && member.savedWork?.state !== "lost") {
      const cause = reason === "missing" ? "The host confirmed its Sprite is missing." : "The owner retired its Sprite without a final collect.";
      const text = `Member ${member.memberId} lost its uncollected work. ${cause}`;
      member.savedWork = { revision: member.revision, state: "lost", at: new Date(this.now()).toISOString(), reason };
      member.status = "stopped";
      member.stoppedReason = text;
      appendRunEvent(run, text);
      recordedLoss = true;
    }
    this.save(run, member, member.savedWork?.state === "lost" ? lost() : undefined);
    if (recordedLoss && member.sprite?.name) {
      if (this.tracer.enabled) {
        this.tracer.record("sprite-substrate", member.sprite.name, "work.discarded", {
          spriteName: member.sprite.name,
          runId: run.id,
          memberId: member.memberId,
          reason,
        });
      }
    }
  }

  private absent(stored: Holder, member: TeamMember, name: string) {
    const { state, ledger } = this.owned(stored, member, name);
    if (state !== "live") return;
    this.lose(stored, member, "missing");
    ledger.markDeleted(name);
    const tracer = this.sprites?.tracer ?? NOOP_TRACER;
    if (tracer.enabled) tracer.record("sprite-ownership", member.sessionId, "sprite.absent-recorded", { name });
  }

  private async finish(name: string, stored?: Holder, member?: TeamMember, discard = false): Promise<Retirement> {
    if (!this.sprites) throw unavailable();
    const { api, ledger, ownerLabel } = this.sprites;
    try {
      const sprite = await api.getSprite(name);
      if (!sprite) return "missing";
      if (sprite.name !== name) throw unavailable();
      assertSpriteOwner(sprite, ownerLabel);
      if (!(await api.listCheckpoints(name)).some(item => item.id === checkpoint)) await api.checkpoint(name, checkpoint);
      const after = await api.getSprite(name);
      if (!after) return "missing";
      if (after.name !== name) throw unavailable();
      assertSpriteOwner(after, ownerLabel);
      if (!isColdStoppedSpriteStatus(after.status)) await api.stopSprite(name, { cold: true });
      if (stored && member) {
        if (this.owned(stored, member, name).state !== "live") return "skipped";
        if (discard) {
          if (this.tracer.enabled) {
            this.tracer.record("sprite-substrate", name, "sprite.owner-discard", {
              spriteName: name,
              runId: stored.run.id,
              memberId: member.memberId,
              sessionId: member.sessionId,
              revision: stored.run.revision,
            });
          }
        }
        if (discard) this.lose(stored, member, "discarded");
        else this.save(stored.run);
      }
      ledger.retire(name, new Date(this.now() + this.retentionMinutes * 60_000).toISOString());
      return "retired";
    } catch {
      throw retirementFailed(discard);
    }
  }

  pause(stored: Holder, member: TeamMember): Promise<void> {
    const name = member.sprite?.name;
    if (!name) return Promise.resolve();
    return this.queue.enqueue(name, async () => {
      const { state, api, ownerLabel } = this.owned(stored, member, name);
      if (state !== "live" || !spriteFinished(member) || spriteCollected(member) || member.savedWork?.state === "lost") return;
      const sprite = await api.getSprite(name);
      if (!sprite) return;
      if (sprite.name !== name) throw unavailable();
      assertSpriteOwner(sprite, ownerLabel);
      if (!isColdStoppedSpriteStatus(sprite.status)) await api.stopSprite(name, { cold: true });
    });
  }

  retire(stored: Holder, member: TeamMember, discard = false): Promise<void> {
    const name = member.sprite?.name;
    if (!name) return Promise.resolve();
    return this.queue.enqueue(name, async () => {
      const { state } = this.owned(stored, member, name);
      if (state === "retiring" || state === "deleted") return;
      if (state !== "live" || !(spriteFinished(member) || discard && member.status === "unavailable") ||
          !discard && !spriteCollected(member) && member.savedWork?.state !== "lost") throw unavailable();
      if (await this.finish(name, stored, member, discard) !== "missing") return;
      const tracer = this.sprites?.tracer ?? NOOP_TRACER;
      if (tracer.enabled) tracer.record("sprite-ownership", member.sessionId, "sprite.lookup", { attempt: 0, name, result: "absent" });
      try { this.absent(stored, member, name); } catch { throw retirementFailed(discard); }
    });
  }

  async reconcile(name: string, missing: boolean) {
    const owner = this.sprites?.ledger.get(name)?.owner;
    const host = this.host;
    if (!host || owner?.kind !== "team-member") return;
    const settle = (confirmed: boolean) => this.queue.enqueue(name, async (): Promise<Retirement | undefined> => {
      if (!this.host || this.host.closed || !this.sprites) return;
      const record = this.sprites.ledger.get(name);
      if (record?.state !== "live" || record.owner.kind !== "team-member") return;
      const { runId, memberId } = record.owner;
      const stored = this.host.records.get(runId);
      if (!stored) {
        if (confirmed || await this.finish(name) === "missing") this.sprites.ledger.markDeleted(name);
        return;
      }
      const member = stored.run.members.find(item => item.memberId === memberId);
      if (!member || member.sprite?.name !== name || member.runId !== runId) return;
      if (confirmed) this.absent(stored, member, name);
      else if (spriteFinished(member) && (spriteCollected(member) || member.savedWork?.state === "lost")) {
        const result = await this.finish(name, stored, member);
        if (result === "missing") {
          const tracer = this.sprites?.tracer ?? NOOP_TRACER;
          if (tracer.enabled) tracer.record("sprite-ownership", member.sessionId, "sprite.lookup", { attempt: 0, name, result: "absent" });
        }
        return result;
      }
    });
    if (!missing && await settle(false) !== "missing") return;
    await host.enqueue(owner.runId, async () => {
      if (!host.commands.has(owner.runId)) await settle(true);
    });
  }
}
