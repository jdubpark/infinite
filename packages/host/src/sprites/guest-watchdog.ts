import { readFileSync } from "node:fs";
import { watchdogBounds, type LaunchWatchdog, type WatchdogCause, type WatchdogGrantFrame } from "./link-protocol.js";
import type { RunnerStore } from "./runner-store.js";

export interface WatchdogClock {
  monoMs(): number;
  bootMs(): number;
  readonly degraded?: boolean;
}

export function linuxWatchdogClock(): WatchdogClock {
  let degraded = false;
  let warned = false;
  return {
    get degraded() { return degraded; },
    monoMs: () => performance.now(),
    bootMs() {
      try {
        const text = readFileSync("/proc/uptime", "utf8").trim();
        const seconds = Number(text.split(/\s+/)[0]);
        if (Number.isFinite(seconds) && seconds >= 0) {
          degraded = false;
          return Math.floor(seconds * 1000);
        }
      } catch {}
      degraded = true;
      if (process.platform === "linux" && !warned) {
        warned = true;
        console.warn("Could not read /proc/uptime for CLOCK_BOOTTIME; suspend jump detection is degraded.");
      }
      return performance.now();
    },
  };
}

export interface WatchdogExpiryEvent {
  cause: WatchdogCause;
  attempt: number;
  grantSeq: number;
  elapsedMs: number;
  activityVersion: number;
}

export interface GuestWatchdogCallbacks {
  isAttached(): boolean;
  isProviderRunning(): boolean;
  onSuspendWake(): void;
  onExpire(info: WatchdogExpiryEvent): Promise<void>;
}

export interface GuestWatchdogOptions {
  clock?: WatchdogClock;
  intervalMs?: number;
  wakeReconnectGraceMs?: number;
}

const FREEZE_JUMP_MS = 15_000;
const MONO_JUMP_MS = 30_000;

export class GuestWatchdog {
  private readonly store: RunnerStore;
  private readonly config: LaunchWatchdog;
  private readonly callbacks: GuestWatchdogCallbacks;
  private readonly clock: WatchdogClock;
  private readonly intervalMs: number;
  private readonly wakeReconnectGraceMs: number;
  private prevMono: number;
  private prevBoot: number;
  private disconnectElapsedMs = 0;
  private inactivityElapsedMs = 0;
  private activityVersion = 0;
  private expiring = false;
  private paused = false;
  private timer?: NodeJS.Timeout;

  constructor(
    store: RunnerStore,
    config: LaunchWatchdog,
    callbacks: GuestWatchdogCallbacks,
    options: GuestWatchdogOptions = {},
  ) {
    this.store = store;
    this.config = config;
    this.callbacks = callbacks;
    this.clock = options.clock ?? linuxWatchdogClock();
    this.intervalMs = options.intervalMs ?? 5_000;
    this.wakeReconnectGraceMs = options.wakeReconnectGraceMs ?? watchdogBounds.wakeReconnectGraceMs;
    this.prevMono = this.clock.monoMs();
    this.prevBoot = this.clock.bootMs();
  }

  get disconnectElapsed(): number { return this.disconnectElapsedMs; }
  get inactivityElapsed(): number { return this.inactivityElapsedMs; }
  get isPaused(): boolean { return this.paused; }
  get clockDegraded(): boolean { return this.clock.degraded === true; }
  get currentActivityVersion(): number { return this.activityVersion; }

  start(): void {
    if (this.timer || !this.config.enabled) return;
    this.paused = false;
    this.prevMono = this.clock.monoMs();
    this.prevBoot = this.clock.bootMs();
    this.timer = setInterval(() => {
      void this.tick().catch(() => {});
    }, this.intervalMs);
    this.timer.unref?.();
  }

  pause(): void {
    this.paused = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  resume(): void {
    if (!this.config.enabled) return;
    this.paused = false;
    this.prevMono = this.clock.monoMs();
    this.prevBoot = this.clock.bootMs();
    if (!this.timer) this.start();
  }

  close(): void {
    this.pause();
  }

  onAttach(): void {
    this.disconnectElapsedMs = 0;
    this.activityVersion += 1;
    this.prevMono = this.clock.monoMs();
    this.prevBoot = this.clock.bootMs();
  }

  onDetach(): void {
    this.prevMono = this.clock.monoMs();
    this.prevBoot = this.clock.bootMs();
  }

  noteActivity(): void {
    this.inactivityElapsedMs = 0;
    this.activityVersion += 1;
  }

  applyGrant(frame: WatchdogGrantFrame): void {
    if (this.callbacks.isAttached()) this.disconnectElapsedMs = 0;
    if (frame.resetInactivity) {
      this.inactivityElapsedMs = 0;
      this.activityVersion += 1;
    }
  }

  isExpiryStillCurrent(info: WatchdogExpiryEvent): boolean {
    if (this.store.expiredAttempt >= this.store.attempt) return false;
    if (info.attempt !== this.store.attempt) return false;
    if (info.grantSeq !== this.store.grantSeq) return false;
    const budgets = this.store.watchdogBudgets;
    const disconnectBudgetMs = budgets.disconnectBudgetMs ?? this.config.disconnectBudgetMs;
    const inactivityBudgetMs = budgets.inactivityBudgetMs ?? this.config.inactivityBudgetMs;
    if (info.cause === "disconnect") {
      return !this.callbacks.isAttached() && this.disconnectElapsedMs >= disconnectBudgetMs;
    }
    return this.callbacks.isProviderRunning()
      && info.activityVersion === this.activityVersion
      && this.inactivityElapsedMs >= inactivityBudgetMs;
  }

  async tick(): Promise<WatchdogCause | undefined> {
    if (this.paused || this.expiring || !this.config.enabled) return undefined;
    if (this.store.expiredAttempt >= this.store.attempt) return undefined;

    const monoNow = this.clock.monoMs();
    const bootNow = this.clock.bootMs();
    const deltaMono = Math.max(0, monoNow - this.prevMono);
    const deltaBoot = Math.max(0, bootNow - this.prevBoot);
    this.prevMono = monoNow;
    this.prevBoot = bootNow;

    const suspendedMs = Math.max(0, deltaBoot - deltaMono);
    const wakeDetected = suspendedMs > FREEZE_JUMP_MS || deltaMono > MONO_JUMP_MS;
    if (wakeDetected) {
      this.callbacks.onSuspendWake();
    }

    const budgets = this.store.watchdogBudgets;
    const disconnectBudgetMs = budgets.disconnectBudgetMs ?? this.config.disconnectBudgetMs;
    const inactivityBudgetMs = budgets.inactivityBudgetMs ?? this.config.inactivityBudgetMs;

    if (this.callbacks.isProviderRunning()) {
      this.inactivityElapsedMs += deltaMono;
    } else {
      this.inactivityElapsedMs = 0;
    }

    if (this.callbacks.isAttached()) {
      this.disconnectElapsedMs = 0;
    } else if (wakeDetected) {
      const effectiveWakeGraceMs = Math.min(this.wakeReconnectGraceMs, disconnectBudgetMs);
      const cap = Math.max(0, disconnectBudgetMs - effectiveWakeGraceMs);
      this.disconnectElapsedMs = Math.min(this.disconnectElapsedMs + deltaMono + suspendedMs, cap);
    } else {
      this.disconnectElapsedMs += deltaMono;
    }

    let cause: WatchdogCause | undefined;
    let elapsedMs = 0;
    if (!this.callbacks.isAttached() && this.disconnectElapsedMs >= disconnectBudgetMs) {
      cause = "disconnect";
      elapsedMs = Math.round(this.disconnectElapsedMs);
    } else if (this.callbacks.isProviderRunning() && this.inactivityElapsedMs >= inactivityBudgetMs) {
      cause = "inactivity";
      elapsedMs = Math.round(this.inactivityElapsedMs);
    }
    if (!cause) return undefined;

    this.expiring = true;
    try {
      await this.callbacks.onExpire({
        cause,
        attempt: this.store.attempt,
        grantSeq: this.store.grantSeq,
        elapsedMs,
        activityVersion: this.activityVersion,
      });
    } finally {
      this.expiring = false;
    }
    return cause;
  }
}
