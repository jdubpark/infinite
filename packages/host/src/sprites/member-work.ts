import { KeyedQueue } from "../keyed-queue.js";
import { DEFAULT_TEAM_RETENTION, type TeamCommand, type TeamMember, type TeamRun } from "../team-types.js";
import { applySpriteWork, assertSpriteManifest, assertSpriteSnapshot, memberRead, snapshotMemberWork, TeamError } from "../team-workspace.js";
import { collectBundle, collectManifest } from "./collect.js";
import { collectScratch } from "./collect-scratch.js";
import type { SpriteCollectManifest } from "./member-types.js";
import type { SpriteLedger } from "./ledger.js";
import { assertSpriteOwner } from "./sweep.js";
import type { SpritesApi } from "./types.js";

type Host = {
  api: Pick<SpritesApi, "exec" | "openExec" | "getSprite" | "listCheckpoints" | "checkpoint" | "stopSprite">;
  ledger: Pick<SpriteLedger, "get" | "retire">;
  ownerLabel: string;
};
type Holder = { run: TeamRun };
export const spriteFinished = (member: TeamMember) => member.status === "stopped" ||
  member.status === "waiting" && member.report?.kind === "question";

const unavailable = () => new TeamError(409, "sprite-unavailable", "The member's Sprite is missing or unreachable. The host cannot read its work.");
const checkpoint = "infinite-final";

export class SpriteMemberWork {
  private readonly queue = new KeyedQueue();
  private readonly collecting = new Map<string, { promise: Promise<void>; stopped: boolean }>();
  private readonly applied = new WeakMap<TeamMember, SpriteCollectManifest>();

  constructor(
    private readonly sprites?: Host,
    private readonly prefixFor: (run: TeamRun) => TeamCommand | undefined = () => undefined,
    private readonly retentionMinutes = DEFAULT_TEAM_RETENTION.memberMinutes,
    private readonly now: () => number = Date.now,
  ) {}

  private owned(stored: Holder, member: TeamMember, name: string) {
    const record = this.sprites?.ledger.get(name);
    if (!this.sprites || !record || record.owner.kind !== "team-member" || record.owner.runId !== stored.run.id ||
        member.runId !== stored.run.id || record.owner.memberId !== member.memberId) throw unavailable();
    return { api: this.sprites.api, ledger: this.sprites.ledger, ownerLabel: this.sprites.ownerLabel, state: record.state };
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

  collect(stored: Holder, member: TeamMember, signal?: AbortSignal): Promise<void> {
    const name = member.sprite?.name;
    if (!name) return Promise.resolve();
    const key = JSON.stringify([stored.run.id, member.memberId, name]);
    const stopped = spriteFinished(member);
    const current = this.collecting.get(key);
    if (current && (!stopped || current.stopped)) return current.promise;
    const promise: Promise<void> = this.queue.enqueue(name, async () => {
      try {
        signal?.throwIfAborted();
        const prefix = this.prefixFor(stored.run);
        if (stopped && member.sprite?.collected) {
          await assertSpriteSnapshot(member.cwd, member.sprite.collected, prefix, signal);
          return;
        }
        const { state, api, ownerLabel } = this.owned(stored, member, name);
        if (state !== "live") throw unavailable();
        const sprite = await api.getSprite(name);
        if (!sprite || sprite.name !== name) throw unavailable();
        assertSpriteOwner(sprite, ownerLabel);
        const base = member.baseCommit;
        const manifest = await collectManifest(api, name, base, signal);
        assertSpriteManifest(manifest);
        const last = this.applied.get(member);
        const same = last?.head === manifest.head && last.tree === manifest.tree && last.treeChanged === manifest.treeChanged;
        const bundle = same ? undefined : await collectBundle(api, name, base, manifest, signal);
        if (member.scratchDirectory) await collectScratch(api, name, member.scratchDirectory, member.cwd, prefix, signal);
        signal?.throwIfAborted();
        if (member.sprite?.name !== name || this.owned(stored, member, name).state !== "live") throw unavailable();
        await applySpriteWork(member.cwd, base, manifest, bundle, prefix, signal);
        if (stopped) {
          await snapshotMemberWork(member.cwd, base, { skipIfResultTree: true }, prefix, signal);
          await assertSpriteSnapshot(member.cwd, manifest, prefix, signal);
          member.sprite.collected = { head: manifest.head, tree: manifest.tree };
        }
        this.applied.set(member, manifest);
      } catch (error) {
        this.applied.delete(member);
        if (error instanceof TeamError) throw error;
        throw unavailable();
      }
    }).finally(() => {
      if (this.collecting.get(key)?.promise === promise) this.collecting.delete(key);
    });
    this.collecting.set(key, { promise, stopped });
    return promise;
  }

  retire(stored: Holder, member: TeamMember): Promise<void> {
    const name = member.sprite?.name;
    if (!name || !spriteFinished(member)) return Promise.resolve();
    return this.queue.enqueue(name, async () => {
      const { api, state, ledger, ownerLabel } = this.owned(stored, member, name);
      if (state === "retiring" || state === "deleted") return;
      if (state !== "live" || !spriteFinished(member) || member.sprite?.name !== name || !member.sprite.collected) throw unavailable();
      try {
        const sprite = await api.getSprite(name);
        if (!sprite || sprite.name !== name) throw unavailable();
        assertSpriteOwner(sprite, ownerLabel);
        if (!(await api.listCheckpoints(name)).some(item => item.id === checkpoint)) await api.checkpoint(name, checkpoint);
        if (!["stopped", "cold"].includes(sprite.status)) await api.stopSprite(name, { cold: true });
        ledger.retire(name, new Date(this.now() + this.retentionMinutes * 60_000).toISOString());
        this.applied.delete(member);
      } catch {
        throw new TeamError(409, "sprite-retirement-failed", "The host could not checkpoint and retire the member's Sprite. It will retry.");
      }
    });
  }
}
