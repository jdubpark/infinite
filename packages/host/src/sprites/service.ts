import { fileURLToPath } from "node:url";
import { NOOP_TRACER, type ConformanceTracer } from "../conformance/trace.js";
import { SpriteAlertFeed } from "./alerts.js";
import { HttpSpritesApi } from "./api.js";
import { SpriteBudget, sealedSpendFloor } from "./budget.js";
import { CodexReviewer } from "./codex-runtime.js";
import { resolveLaunchWatchdog, resolveSpriteIdlePolicy, type SpritesConfig } from "./config.js";
import { SpriteChecks } from "./check-run.js";
import { GoldenSprites } from "./golden.js";
import { sealedIdleBreaker, SpriteIdleBreaker } from "./idle-breaker.js";
import { SpriteLaunches, type LaunchOptions } from "./launch-operation.js";
import { SpriteLaunchStore } from "./launch-store.js";
import { SpriteLedger, spriteOwnerLabel } from "./ledger.js";
import { LEGACY_LINK_VERSION, LINK_VERSION } from "./link-protocol.js";
import { LockdownStops } from "./lockdown-stops.js";
import { AgyTokenRefresher } from "./provider-tokens.js";
import { SpriteSweep } from "./sweep.js";
import { readSpritesToken } from "./token.js";
import type { TeamAssignment } from "../team-types.js";
import { MemberImages, MemberPlans } from "./member-source.js";
import { runnerDirectory } from "./launch-guest.js";
import { SPRITE_WORK } from "./launch-spec.js";
import { SPRITE_SCRATCH } from "./member-types.js";
import type { SpriteIdlePolicy, SpritesApi } from "./types.js";
import type { SpriteBootstrap } from "./member-pty.js";
import type { SpriteMemberWork } from "./member-work.js";
import type { SpriteSessionPlacement } from "../types.js";

export type SpriteHost = Pick<SpritesService, "api" | "ledger" | "gate" | "ownerLabel" | "launches" | "smoke">;

export class SpritesService {
  readonly api: SpritesApi;
  readonly ledger: SpriteLedger;
  readonly idleBreaker: SpriteIdleBreaker;
  readonly gate: SpriteBudget;
  readonly agy?: AgyTokenRefresher;
  readonly codex?: CodexReviewer;
  relayPublisher?: { ready(): boolean };
  readonly feed: SpriteAlertFeed;
  readonly ownerLabel: string;
  readonly smoke?: true;
  readonly tracer: ConformanceTracer;
  readonly launches = { recovered: false, active: new Set<string>() };
  readonly golden: GoldenSprites;
  readonly operations: SpriteLaunches;
  readonly images = new MemberImages();
  readonly plans: MemberPlans;
  readonly checks = new SpriteChecks(this);
  readonly lockdownStops: LockdownStops;
  private readonly launchOptions: LaunchOptions;
  private readonly sweep: SpriteSweep;
  reconcileMember?: (name: string, missing: boolean) => Promise<void>;
  memberSessionId?: (name: string) => string | undefined;
  stopForLockdown?: (name: string) => Promise<void>;
  stopReview?: SpriteMemberWork["stopReview"];
  private closed = false;

  constructor(readonly config: SpritesConfig, stateDir: string, key: Buffer, options?: LaunchOptions) {
    this.smoke = options?.smoke;
    this.tracer = options?.tracer ?? NOOP_TRACER;
    this.api = new HttpSpritesApi(config, readSpritesToken(config.tokenPath));
    this.ledger = new SpriteLedger(stateDir, key, config.namePrefix, Date.now, this.tracer);
    this.idleBreaker = new SpriteIdleBreaker(sealedIdleBreaker(stateDir, key));
    this.lockdownStops = new LockdownStops(stateDir, key);
    this.ownerLabel = spriteOwnerLabel(key);
    this.gate = new SpriteBudget(config, this.ledger, this.api, Date.now, sealedSpendFloor(stateDir, key), this.idleBreaker);
    this.golden = new GoldenSprites(this, fileURLToPath(new URL("../../../../", import.meta.url)), config.golden);
    this.plans = new MemberPlans(stateDir, key);
    this.launchOptions = { ...options, tracer: this.tracer, assertRuntime: source => this.golden.assertCurrent(source) };
    this.operations = new SpriteLaunches(this, new SpriteLaunchStore(stateDir, key), this.launchOptions);
    this.sweep = new SpriteSweep(config, this.ledger, this.api, this.ownerLabel, Date.now, name => this.operations.held(name) || this.images.held(name),
      async (name, missing) => this.reconcileMember?.(name, missing), this.tracer, name => this.memberSessionId?.(name), this.idleBreaker);
    if (config.codexReviewer && config.members?.projects.length && config.members.roles.some(role => role === "reviewer" || role === "intent-checker"))
      this.codex = new CodexReviewer(config.codexReviewer);
    const { agyCloudCode, agyUserInfo } = config.connectors;
    if (config.agyTokenCommand && agyCloudCode && agyUserInfo) {
      this.agy = new AgyTokenRefresher({ command: config.agyTokenCommand, api: this.api, connectorIds: [agyCloudCode, agyUserInfo] });
    }
    this.feed = new SpriteAlertFeed(this.gate, this.agy, this.operations.store, this.idleBreaker);
  }

  idlePolicyFor(projectId: string): SpriteIdlePolicy {
    return resolveSpriteIdlePolicy(this.config.costContainment, projectId, this.idleBreaker.isTripped());
  }

  bindMembers(sources: Required<Pick<LaunchOptions, "onReserved" | "openSeed" | "onLockdownFailure" | "beforeStart">>) {
    this.launchOptions.beforeStart = sources.beforeStart;
    this.launchOptions.onReserved ??= sources.onReserved;
    this.launchOptions.openSeed ??= sources.openSeed;
    this.launchOptions.onLockdownFailure ??= sources.onLockdownFailure;
  }

  async confirmMemberMissing(name: string) {
    if (!this.closed && !this.operations.held(name)) await this.reconcileMember?.(name, true);
  }

  async workerBootstrap(sprite: SpriteSessionPlacement & { dir: string }, team?: TeamAssignment): Promise<SpriteBootstrap> {
    const { name, dir } = sprite;
    const record = this.ledger.get(name);
    if (!team || sprite.cwd !== SPRITE_WORK || sprite.scratch !== SPRITE_SCRATCH || record?.state !== "live" || record.owner.kind !== "team-member" ||
        record.owner.runId !== team.runId || record.owner.memberId !== team.memberId || dir !== runnerDirectory(team.memberId))
      throw new Error("Sprite assignment mismatch");
    const operation = this.operations.store.get(record.owner);
    if (operation?.phase !== "started" || operation.name !== name) throw new Error("The Sprite runner has not started");
    const { apiUrl, apiVersion } = this.config;
    const codexReviewer = (team.role === "reviewer" || team.role === "intent-checker") && this.codex?.ready() ? this.config.codexReviewer : undefined;
    const linkVersion = operation.linkVersion ?? LEGACY_LINK_VERSION;
    const provider = operation.provider ?? (codexReviewer ? "codex" : "claude");
    const wdConfig = linkVersion === LINK_VERSION
      ? (operation.watchdog ?? resolveLaunchWatchdog(this.config.costContainment, provider))
      : undefined;
    const idleTimeoutMs = record.idlePolicy?.mode === "suspend" ? record.idlePolicy.idleTimeoutMs : undefined;
    return {
      name,
      dir,
      apiUrl,
      apiVersion,
      linkVersion,
      ...(wdConfig?.enabled ? {
        watchdog: {
          disconnectBudgetMs: wdConfig.disconnectBudgetMs,
          inactivityBudgetMs: wdConfig.inactivityBudgetMs,
          stopGraceMs: wdConfig.stopGraceMs,
        },
      } : {}),
      ...(idleTimeoutMs !== undefined ? { idleTimeoutMs } : {}),
      ...(codexReviewer ? { codexReviewer } : {}),
      token: await this.api.workerToken(name),
      epoch: 1,
    };
  }

  start() {
    this.lockdownStops.start(async name => {
      if (this.closed || !this.stopForLockdown) throw new Error("The Sprite host is unavailable");
      await this.stopForLockdown(name);
    });
    this.gate.start();
    queueMicrotask(() => { if (!this.closed) this.operations.start(); });
    this.checks.recover();
    this.sweep.start();
    this.agy?.start();
    void this.codex?.start();
  }

  async close(): Promise<void> {
    this.closed = true;
    this.lockdownStops.close();
    this.operations.close();
    this.gate.close();
    this.sweep.close();
    this.codex?.close();
    await this.agy?.close();
  }

  status() {
    return { ...this.gate.status(), agyReady: this.agy ? this.agy.ready() : null };
  }
}
