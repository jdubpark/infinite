import { forkMember, MEMBER_SERVICE, runnerFailure, startMember, writeLaunch } from "./launch-guest.js";
import { SPRITE_PATH, SPRITE_SCRIPT_SHELL, type SpriteStarted } from "./launch-spec.js";
import {
  launchId, launchRequestSchema, type LaunchOperation, type LaunchOwner, type LaunchRequest, type PendingLaunch,
  type SpriteLaunchStore,
} from "./launch-store.js";
import { seedRepository, type OpenSeed } from "./seed.js";
import type { SpriteHost } from "./service.js";
import type { SpriteHoldCause } from "./types.js";

export interface LaunchOptions {
  openSeed?: OpenSeed;
  onReserved?: (owner: LaunchOwner, name: string) => Promise<void>;
  startedTimeoutMs?: number;
}

export type LaunchResult =
  | { status: "held"; cause: SpriteHoldCause; reason: string }
  | { status: "started"; name: string; record: SpriteStarted }
  | { status: "failed"; name: string; reason: string };

type Failure = Extract<LaunchOperation, { phase: "failed" }>;
function failed({ owner, name }: PendingLaunch, reason: string, cleanup: Failure["cleanup"]): Failure {
  return { owner, name, phase: "failed", reason, cleanup };
}

export class SpriteLaunches {
  private readonly running = new Map<string, Promise<LaunchResult>>();
  private recovery?: Promise<void>;

  constructor(
    private readonly host: SpriteHost,
    readonly store: SpriteLaunchStore,
    private readonly options: LaunchOptions = {},
  ) {}

  async launch(input: LaunchRequest): Promise<LaunchResult> {
    const request = launchRequestSchema.safeParse(input);
    if (!request.success) throw new Error("Invalid Sprite launch request");
    const { owner, source, spec } = request.data;
    const existing = this.store.get(owner);
    if (existing) return this.run(existing);
    const { ledger, gate } = this.host;
    const image = ledger.get(source);
    if (image?.state !== "live" || !image.golden) throw new Error("Missing golden Sprite");
    const { user, commit, checkpoint } = image.golden;
    if (spec.user.uid !== user.uid || spec.user.gid !== user.gid) throw new Error("Invalid Sprite agent identity");
    const reservation = gate.reserve(owner);
    if (!reservation.admitted) return { status: "held", cause: reservation.cause, reason: reservation.detail };
    const { name } = reservation.record;
    ledger.bindSource(name, source);
    const env = { ...spec.env, PATH: SPRITE_PATH, npm_config_script_shell: SPRITE_SCRIPT_SHELL };
    return this.run({
      ...request.data, name, spec: { ...spec, env, user }, checkpoint, goldenCommit: commit, phase: "reserved",
    }, true);
  }

  recover(): Promise<void> {
    if (this.recovery) return this.recovery;
    this.host.launches.recovered = false;
    this.recovery = this.restore().finally(() => { this.recovery = undefined; });
    return this.recovery;
  }

  private async restore() {
    const { ledger, launches } = this.host;
    const operations = this.store.all();
    const names = new Set(operations.map(op => op.name));
    for (const record of ledger.records()) {
      if (record.state === "creating" && record.owner.kind !== "check" && !names.has(record.name) && !launches.active.has(record.name))
        ledger.retire(record.name, new Date().toISOString());
    }
    const results = await Promise.allSettled(operations.map(op => this.run(op)));
    if (results.some(result => result.status === "rejected")) throw new Error("Sprite launch recovery incomplete");
    launches.recovered = true;
  }

  private run(operation: LaunchOperation, fresh = false): Promise<LaunchResult> {
    const id = launchId(operation.owner);
    const existing = this.running.get(id);
    if (existing) return existing;
    const work = this.resume(operation, fresh).finally(() => this.running.delete(id));
    this.running.set(id, work);
    return work;
  }

  private async resume(operation: LaunchOperation, fresh: boolean): Promise<LaunchResult> {
    const { active } = this.host.launches;
    const { name } = operation;
    active.add(name);
    try {
      if (fresh) this.store.save(operation);
      while (operation.phase !== "failed" && operation.phase !== "started") {
        const current: PendingLaunch = operation;
        try {
          operation = await this.advance(current);
        } catch {
          operation = current.phase === "written"
            ? failed(current, await runnerFailure(this.host.api, name), "service")
            : failed(current, "Sprite launch failed during " + current.phase, "retire");
        }
        this.store.save(operation);
      }
      if (operation.phase === "started") return { status: "started", name, record: operation.record };
      await this.cleanup(operation);
      return { status: "failed", name, reason: operation.reason };
    } finally {
      active.delete(name);
    }
  }

  private async advance(op: PendingLaunch): Promise<LaunchOperation> {
    const { name, owner, phase } = op;
    const { ledger, api } = this.host;
    const record = ledger.get(name);
    if (record?.source !== op.source || record.owner.kind !== "team-member" || launchId(record.owner) !== launchId(owner)
      || (record.state !== "live" && !(phase === "reserved" && record.state === "creating")))
      return failed(op, "Sprite reservation no longer active", "none");
    switch (phase) {
      case "reserved":
        await this.options.onReserved?.(owner, name);
        await forkMember(this.host, op);
        try { ledger.markLive(name); } catch {
          return failed(op, "Sprite reservation could not be marked live", "delete");
        }
        return { ...op, phase: "forked" };
      case "forked":
        await seedRepository(api, name, owner, op.goldenCommit, op.seed, this.options.openSeed);
        return { ...op, phase: "seeded" };
      case "seeded":
        await writeLaunch(api, op);
        return { ...op, phase: "written" };
      case "written": {
        const started = await startMember(api, op, this.options.startedTimeoutMs ?? 60_000);
        if (!started) return failed(op, await runnerFailure(api, name), "service");
        return { phase: "started", owner, name, record: started };
      }
    }
  }

  private async cleanup(operation: Failure): Promise<void> {
    const { name, cleanup } = operation;
    if (cleanup === "none") return;
    const { ledger, api } = this.host;
    ledger.retire(name, new Date().toISOString());
    if (cleanup === "delete") {
      await api.deleteSprite(name);
      ledger.markDeleted(name);
    }
    if (cleanup === "service" && ledger.get(name)?.state === "retiring") {
      try { await api.deleteService(name, MEMBER_SERVICE); } catch { return; }
    }
    this.store.save({ ...operation, cleanup: "none" });
  }
}
