import { AuthorityFenceError } from "../authority/types.js";
import type { ConformanceTracer } from "../conformance/trace.js";
import { retrySprite, SpritesHttpError } from "./api.js";
import { GoldenBuildError } from "./golden-recipe.js";
import { memberCommands, SpriteLockdownError, unlockFork } from "./guest-boot.js";
import { forkMember, MEMBER_SERVICE, runnerFailure, SpriteConnectorHeld, SpriteSetupError, startMember, writeLaunch, type BeforeStart } from "./launch-guest.js";
import { SPRITE_PATH, type SpriteStarted } from "./launch-spec.js";
import {
  launchId, launchRequestSchema, type LaunchOperation, type LaunchOwner, type LaunchRequest, type PendingLaunch,
  type SpriteLaunchStore,
} from "./launch-store.js";
import { seedRepository, type OpenSeed } from "./seed.js";
import type { SpriteHost } from "./service.js";
import { assertSpriteOwner, SpriteOwnershipError } from "./sweep.js";
import { SpriteExecError, type SpriteHoldCause } from "./types.js";

export interface SpriteDispatchPermit {
  readonly signal?: AbortSignal;
  assertLive?(): void;
  release(): void;
}

function normalizeDispatchPermit(value: SpriteDispatchPermit | (() => void) | void): SpriteDispatchPermit | undefined {
  if (!value) return undefined;
  if (typeof value === "function") return { release: value };
  return value;
}

export interface LaunchOptions {
  assertRuntime?: (source: string) => Promise<void>;
  openSeed?: OpenSeed;
  beforeStart?: BeforeStart;
  beforeDispatch?: (op: PendingLaunch, phase: "forked" | "seeded" | "written") => Promise<SpriteDispatchPermit | (() => void) | void>;
  onReserved?: (owner: LaunchOwner, name: string) => Promise<void>;
  onLockdownFailure?: (owner: LaunchOwner, name: string) => void;
  startedTimeoutMs?: number;
  smoke?: true;
  tracer?: ConformanceTracer;
}

export type LaunchResult =
  | { status: "held"; cause: SpriteHoldCause | "connector"; reason: string }
  | { status: "started"; name: string; record: SpriteStarted }
  | { status: "failed"; name: string; reason: string };

type Failure = Extract<LaunchOperation, { phase: "failed" }>;
function failed({ owner, name }: PendingLaunch, reason: string, cleanup: Failure["cleanup"]): Failure {
  return { owner, name, phase: "failed", reason, cleanup };
}

export class SpriteLaunches {
  private readonly running = new Map<string, Promise<LaunchResult>>();
  private recovery?: Promise<void>;
  private retry?: NodeJS.Timeout;
  private monitoring = false;
  private beforeDispatch?: LaunchOptions["beforeDispatch"];

  constructor(
    private readonly host: SpriteHost,
    readonly store: SpriteLaunchStore,
    private readonly options: LaunchOptions = {},
  ) {
    this.beforeDispatch = options.beforeDispatch;
  }

  useBeforeDispatch(hook: LaunchOptions["beforeDispatch"]): void {
    this.beforeDispatch = hook;
  }

  start() {
    if (this.monitoring) return;
    this.monitoring = true;
    void this.recover().catch(() => {});
  }

  close() {
    this.monitoring = false;
    clearTimeout(this.retry);
  }

  held(name: string): boolean {
    const { ledger, launches } = this.host;
    if (launches.active.has(name)) return true;
    const record = ledger.get(name);
    return record?.state === "creating" && (!launches.recovered ||
      (record.owner.kind === "team-member" && this.store.quarantined(record.owner)));
  }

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
    const env = { ...spec.env, PATH: SPRITE_PATH };
    return this.run({
      ...request.data, name, spec: { ...spec, env, user }, checkpoint, goldenCommit: commit, phase: "reserved",
    }, true);
  }

  recover(): Promise<void> {
    if (this.recovery) return this.recovery;
    clearTimeout(this.retry);
    this.host.launches.recovered = false;
    this.recovery = this.restore().catch(error => {
      if (this.monitoring) {
        console.warn("Sprite launch recovery incomplete. The host will retry in ten seconds.");
        this.retry = setTimeout(() => void this.recover().catch(() => {}), 10_000);
        this.retry.unref?.();
      }
      throw error;
    }).finally(() => { this.recovery = undefined; });
    return this.recovery;
  }

  private async restore() {
    const { ledger, launches } = this.host;
    const operations = this.store.recoverable(ledger);
    const names = new Set(operations.map(op => op.name));
    for (const record of ledger.activeRecords()) {
      if (record.state === "creating" && record.owner.kind !== "check" && !names.has(record.name) && !launches.active.has(record.name)
        && !(record.owner.kind === "team-member" && this.store.quarantined(record.owner)))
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
          if (!fresh && current.phase !== "reserved") await this.options.assertRuntime?.(current.source);
          operation = await this.advance(current);
          fresh = true;
        } catch (error) {
          if (current.phase === "written" && error instanceof SpriteConnectorHeld) return { status: "held", cause: "connector", reason: error.reason };
          const service = current.phase === "written";
          const safe = error instanceof SpritesHttpError || error instanceof SpriteOwnershipError || error instanceof SpriteLockdownError
            || error instanceof SpriteSetupError || error instanceof SpriteExecError || error instanceof GoldenBuildError
            || error instanceof AuthorityFenceError;
          const reason = safe ? error.message : service ? await runnerFailure(this.host.api, name)
            : "Sprite launch failed during " + current.phase;
          operation = failed(current, reason, service ? "service" : "retire");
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
    if (phase !== "reserved") {
      const member = await retrySprite(() => api.getSprite(name));
      if (!member) return failed(op, "Missing member Sprite", "retire");
      assertSpriteOwner(member, this.host.ownerLabel);
      if (member.autoIdle === true) throw new SpriteSetupError("The member Sprite has auto idle enabled");
    }
    switch (phase) {
      case "reserved":
        if (this.options.onReserved) {
          let timer: NodeJS.Timeout | undefined;
          try {
            await Promise.race([this.options.onReserved(owner, name), new Promise<never>((_, reject) => {
              timer = setTimeout(() => reject(new SpriteSetupError("Sprite reservation callback timed out")), 30_000);
            })]);
          } finally {
            clearTimeout(timer);
          }
        }
        await this.options.assertRuntime?.(op.source);
        await forkMember(this.host, op);
        try { ledger.markLive(name); } catch {
          return failed(op, "Sprite reservation could not be marked live", "delete");
        }
        return { ...op, phase: "forked" };
      case "forked": {
        const permit = normalizeDispatchPermit(await this.beforeDispatch?.(op, "forked"));
        try {
          permit?.assertLive?.();
          await unlockFork(api, name, op.spec.user, permit?.signal);
          permit?.assertLive?.();
          await seedRepository(memberCommands(api, name, op.spec.user), name, owner, op.goldenCommit, op.seed, this.options.openSeed, permit?.signal);
          permit?.assertLive?.();
          return { ...op, phase: "seeded" };
        } finally {
          permit?.release();
        }
      }
      case "seeded": {
        const permit = normalizeDispatchPermit(await this.beforeDispatch?.(op, "seeded"));
        try {
          permit?.assertLive?.();
          await unlockFork(api, name, op.spec.user, permit?.signal);
          permit?.assertLive?.();
          await writeLaunch(memberCommands(api, name, op.spec.user), op, permit);
          permit?.assertLive?.();
          return { ...op, phase: "written" };
        } finally {
          permit?.release();
        }
      }
      case "written": {
        const permit = normalizeDispatchPermit(await this.beforeDispatch?.(op, "written"));
        try {
          permit?.assertLive?.();
          const started = await startMember(api, op, this.options.startedTimeoutMs ?? 60_000, this.options.beforeStart, permit);
          if (!started) return failed(op, await runnerFailure(api, name), "service");
          if (started.k === "failed") return failed(op, started.reason, "service");
          return { phase: "started", owner, name, record: started };
        } finally {
          permit?.release();
        }
      }
    }
  }

  private async cleanup(operation: Failure): Promise<void> {
    const { name, cleanup } = operation;
    if (cleanup === "none") return;
    const { ledger, api } = this.host;
    const record = ledger.get(name);
    if (record && (record.owner.kind !== "team-member" || launchId(record.owner) !== launchId(operation.owner)))
      throw new Error("Sprite cleanup owner mismatch");
    ledger.retire(name, new Date().toISOString());
    if (operation.reason.startsWith("Sprite fork lockdown failed") || operation.reason === "Sandbox lockdown failed")
      this.options.onLockdownFailure?.(operation.owner, name);
    if (cleanup === "delete" || cleanup === "service") {
      try {
        const sprite = await api.getSprite(name);
        if (sprite) {
          assertSpriteOwner(sprite, this.host.ownerLabel);
          if (cleanup === "delete") await api.deleteSprite(name);
          else await api.deleteService(name, MEMBER_SERVICE);
        }
      } catch (error) {
        if (!(error instanceof SpriteOwnershipError)) console.warn("Sprite launch cleanup is pending. The sweep will retry.");
        return;
      }
      if (cleanup === "delete") ledger.markDeleted(name);
    }
    this.store.save({ ...operation, cleanup: "none" });
  }
}
