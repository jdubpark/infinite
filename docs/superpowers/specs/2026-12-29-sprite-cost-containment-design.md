# Sprite cost containment with substrate idle stop and guest watchdog

Date: 2026-12-29. Status: design for review. Baseline: origin/main (0ac5a92b). Companion research: docs/research/buzz-communication-stack.md.

Infinite member Sprites currently accrue unbounded compute, memory, and upstream model charges whenever the host goes offline or loses network connectivity. This specification defines two orthogonal containment layers that bound Sprite cost during host outages while keeping confirmed-absence ownership and zero-discard work preservation intact: a negotiated `link-protocol` v3 guest watchdog (Mechanism A) and a spike-gated substrate idle stop configuration using Fly `auto_idle: "suspend"` and `idle_timeout_ms` (Mechanism B).

## Current state in baseline 0ac5a92b

Every billable path for member and check Sprites in `origin/main` (`0ac5a92b`) disables platform idle stops and relies on a live host process to stop VMs:

- `packages/host/src/sprites/golden.ts#L114`, `#L136`, and `#L148` set `auto_idle: false` when creating a golden Sprite, before checkpointing it, and when reusing a cached golden. Forks inherit the source Sprite's configuration (`docs/sprite-members.md#L81`, `docs/sprite-launch.md#L21`).
- `packages/host/src/sprites/launch-guest.ts#L43` and `#L56` reject any golden or forked member Sprite whose summary reports `autoIdle === true`. `packages/host/src/sprites/launch-operation.ts#L167` repeats that check before seeding, writing `launch.json`, and registering `member-runner`.
- `packages/host/src/sprites/types.ts#L91` already models `SpriteUpdate.config` with `{ auto_idle?: boolean | "warm" | "suspend"; idle_timeout_ms?: number }`, and `packages/host/src/sprites/api.ts#L253` already implements `setKeepAwake(name, durationMs | null)`. However, `packages/host/src/sprites/api.ts#L23` and `#L62` omit `idle_timeout_ms` from `getSprite` and `listSprites` parsing and flatten `config.auto_idle` to a boolean (`value.config.auto_idle !== false`) on `SpriteSummary` (`packages/host/src/sprites/types.ts#L35`).
- `packages/host/src/sprites/launch-guest.ts#L101-L105` registers `member-runner` with `restart: "always"`. No organization token enters any Sprite (`docs/sprite-members.md#L294`), and `stopSprite` runs only from the host (`packages/host/src/sprites/api.ts#L316`, `packages/host/src/sprites/member-work.ts#L285,L312`).
- `SpriteBudget` (`packages/host/src/sprites/budget.ts#L10`) polls `/v1/usage` every 10 minutes and holds new launches after 30 minutes without a refresh, and `SpriteSweep` (`packages/host/src/sprites/sweep.ts#L35`) runs every 10 minutes. Neither stops already-running Sprites, and both halt while the host is down (`docs/sprite-members.md#L298`).
- `packages/host/src/sprites/runner.ts` runs `watchSandbox` every 5 seconds (`packages/host/src/sprites/runner-account.ts#L121-L139`) and relays model API traffic through `packages/host/src/sprites/gateway.ts` directly to `sprite.internal` without host involvement. A disconnected provider can continue burning model tokens and VM compute indefinitely while the host is unreachable.

### Reference patterns from Block Buzz

Block Buzz ([`VISION_REMOTE_AGENTS.md`](https://github.com/block/buzz/blob/ec6cdf1e2d32d63215cdcd57dd18696476e08d03/VISION_REMOTE_AGENTS.md), [`docs/remote-agents.md#L235-L310`](https://github.com/block/buzz/blob/ec6cdf1e2d32d63215cdcd57dd18696476e08d03/docs/remote-agents.md#L235-L310)) separates two concerns that Infinite also must keep separate:

1. **Single-instance convergence uses substrate identity rather than lease expiry.** Buzz invariant I4 enforces one live instance per scope via deterministic substrate naming and explicitly treats presence TTLs as bounded display staleness. Infinite enforces single-writer ownership via sealed ledger records, `spriteEpoch` fencing, and confirmed org-API absence (`docs/sprite-members.md#L267-L289`).
2. **In-guest self-stopping and substrate backstops solve different failures.** Buzz invariant I5 runs an opt-in inactivity reaper inside the agent harness (Kubernetes default 7,200 seconds; `inactivity_seconds: 0` disables it) so intentional exits stay down, and delegates wedged-process termination to a substrate TTL policy (`docs/remote-agents.md#L303-L310`).
3. **Cross-machine clocks are not directly comparable.** Even inside one backend cluster, Buzz calibrates local monotonic instants against Postgres `clock_timestamp()` with explicit drift bounds ([`crates/buzz-db/src/store/scheduled_send.rs#L182-L226`](https://github.com/block/buzz/blob/ec6cdf1e2d32d63215cdcd57dd18696476e08d03/crates/buzz-db/src/store/scheduled_send.rs#L182-L226)). Across a partitioned, suspendable guest VM, host wall clocks and guest clocks cannot safely serve as an ownership fence.

Infinite differs from Buzz in one fundamental requirement: Buzz treats remote workspaces as mortal and drops the substrate control channel, whereas Infinite preserves member Git commits, uncommitted edits, and `SPRITE_SCRATCH` across host outages and collects them onto the host before any replacement or retirement (`packages/host/src/sprites/member-work.ts#L145-L200`).

## Non-negotiable safety invariants

Every change in this design obeys seven hard invariants:

1. **S1: No time-based ownership fencing or replacement admission.** The host never infers a dead worker or admits a replacement writer from elapsed time, a watchdog budget horizon, or an unacknowledged disconnect. Network partitions, VM suspend/resume pauses, and incomparable host and guest clocks can all outlast a timeout while the original provider remains live or resumes later. Admitting a replacement requires one of three confirmed proofs:
   - the runner replays a durable terminal `x` record from `out.jsonl` over a verified link and the host completes final work collection;
   - the host confirms Sprite absence through the organization API (`api.getSprite(name) === undefined`) per `packages/host/src/process-census.ts#L18-L35` and `packages/host/src/sprites/member-work.ts#L269-L274`; or
   - the owner explicitly discards uncollected work through `POST /api/teams/:id/members/:memberId/retire-sprite` (`packages/host/src/team-retention.ts#L321`) with `discardUncollectedWork: true`.
2. **S2: Zero automatic work discard.** Watchdog expiry, substrate idle suspend, failed wake attempts, and collection refusals never discard uncollected Git commits, working-tree files, or `SPRITE_SCRATCH` evidence (`docs/sprite-members.md#L272-L276`). A stopped or suspended Sprite remains `live` in `sprites.sealed` until final collection and `infinite-final` checkpointing succeed, org-API absence is confirmed, or the owner invokes `retire-sprite`.
3. **S3: Guest exit alone does not stop Fly Sprite billing.** Stopping the provider process halts CPU burn and upstream LLM requests through `gateway.ts`, and leaves VM reservation charges open while `auto_idle` is `false`. No host organization token ever enters a Sprite (`docs/sprite-members.md#L294`). Substrate idle stop (`auto_idle: "suspend"` with `idle_timeout_ms`) is the sole mechanism that halts VM billing during a host outage.
4. **S4: Conservative slot and budget accounting.** A Sprite member in `unavailable` or `lease-expired-unconfirmed` retains its `live` ledger state, its `maxSessions` slot (`packages/host/src/sprites/member-liveness.ts#L35-L68`), and its `maxSprites` count (`packages/host/src/sprites/budget.ts#L109`) until confirmed exit and retirement, confirmed absence, or owner discard.
5. **S5: Lockdown precedes every post-suspend guest operation.** Warm stops and wakes on Fly reset `/.sprite/api.sock` to `root:root 0666` on a new inode (`docs/sprite-members.md#L118`). Root `lockMember` (`packages/host/src/sprites/guest-boot.ts#L84`) must succeed before every `runner attach`, Git manifest, Git bundle, and scratch read on a waking Sprite, and `runner` must verify and repair lockdown on boot or detected suspend/wake.
6. **S6: Truthful exit tail and drain accounting.** On watchdog termination, `runner` flushes and `fdatasync`s `out.jsonl`, runs the exit drain step inside a bounded grace window, and records truthful `tailComplete` and `drain` fields. A forced `SIGKILL` or failed drain must record `tailComplete: false` and `drain: "failed"`.
7. **S7: No relaunch under an expired attempt.** Once the guest watchdog persists a terminal expiry marker for an attempt in `D/in.json`, `RunnerStore` rejects every subsequent `relaunch` command under that attempt, across runner restarts and delayed host deliveries.

## System overview

The two mechanisms operate at separate layers with a strict timing order (`disconnectBudgetMs + stopGraceMs + drainGraceMs + 60_000 <= idleTimeoutMs`) so the guest cleanly stops the provider and flushes durable output before Fly suspends the VM.

```mermaid
flowchart TD
  H["Host worker (SpriteLinkClient + WorkerRecovery)"] -->|"v3 hello + serialized wd grant (n, grantSeq)"| R["Guest runner (RunnerStore + GuestWatchdog)"]
  R -->|"wda ack + out.jsonl replay (x watchdog-expired)"| H
  R -->|"SIGTERM / SIGKILL + close /gateway"| P["Provider PTY (agent UID)"]
  R -->|"Quiescent after exit (timers paused)"| F["Fly Sprites substrate (auto_idle: suspend, idle_timeout_ms)"]
  F -->|"Suspends VM during host outage (stops VM billing)"| S["Suspended Sprite (disk, Git, SCRATCH, out.jsonl intact)"]
  H -.->|"Host returns: lockMember + runner attach / collect"| S
  H -.->|"Org API absence check only"| O["Sprites org API (GET /v1/sprites/:name)"]
```

## Negotiated guest watchdog over link-protocol v3 (Mechanism A)

Mechanism A bounds upstream model token spend and guest compute burn inside the Sprite when the host disconnects or when a provider hangs without producing activity. It provides cost and provider containment only. It never acts as an ownership fence.

### Protocol version and capability negotiation

In `0ac5a92b`, `packages/host/src/sprites/link-protocol.ts#L4,L50-L55` defines `LINK_VERSION = 2` with `z.strictObject` on both `helloSchema` and `welcomeSchema`. Adding unversioned properties to a v2 `hello` frame causes pre-upgrade v2 runners to reject the frame as malformed (`packages/host/src/sprites/runner-link.ts#L136-L143`), and sending `v: 3` to a pre-upgrade runner triggers three `version` rejections and fails the client (`packages/host/src/sprites/link-client.ts#L204-L213`).

To upgrade cleanly without breaking live pre-upgrade member Sprites or permitting silent downgrade on new Sprites:

1. Bump `LINK_VERSION` to `3` (`LEGACY_LINK_VERSION = 2`) in `packages/host/src/sprites/link-protocol.ts` and bump `recipeVersion` from `5` to `6` in `packages/host/src/sprites/golden.ts#L16`.
2. Record `linkVersion: 3` on every `started` launch operation in `packages/host/src/sprites/launch-store.ts` (absence of `linkVersion` in a pre-upgrade sealed record resolves to `2`). Pass `linkVersion: 2 | 3` inside `SpriteBootstrap` (`packages/host/src/sprites/member-pty.ts#L13-L23`).
3. When `bootstrap.linkVersion === 3`, `SpriteLinkClient` sends `helloV3` with `caps: ["watchdog"]`, requires `welcomeV3` with `"watchdog"` in `caps`, and never downgrades to v2. A v2 welcome or version error on a v3-launched Sprite fails closed through the existing three-rejection limit.
4. When `bootstrap.linkVersion === 2` (a live member Sprite launched before the host upgraded), `SpriteLinkClient` sends strict `helloV2` with no extra fields, never sends `wd` frames, and records `spriteWatchdog.phase = "unsupported"` so status and sweep accurately show that the legacy Sprite lacks guest watchdog containment.
5. A v3 `runner` accepts both `helloV3` (replying with `welcomeV3`) and strict `helloV2` (replying with strict `welcomeV2` for host rollback safety). Even when attached by a rolled-back v2 host, the v3 runner still enforces any static initial watchdog policy written to `launch.json`.

### Exact wire and storage schemas

#### Link protocol v3 frames (`packages/host/src/sprites/link-protocol.ts`)

```ts
export const LINK_VERSION = 3;
export const LEGACY_LINK_VERSION = 2;

export const linkCapabilitySchema = z.enum(["watchdog"]);
export type LinkCapability = z.infer<typeof linkCapabilitySchema>;

const bootUuid = z.string().regex(/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i);
export const watchdogCauseSchema = z.enum(["disconnect", "inactivity"]);
export type WatchdogCause = z.infer<typeof watchdogCauseSchema>;

export const watchdogBounds = {
  minDisconnectMs: 30_000,
  maxDisconnectMs: 86_400_000,
  minInactivityMs: 60_000,
  maxInactivityMs: 86_400_000,
  minStopGraceMs: 5_000,
  maxStopGraceMs: 60_000,
  minDrainGraceMs: 5_000,
  maxDrainGraceMs: 30_000,
  wakeReconnectGraceMs: 60_000,
} as const;

export const watchdogStatusSchema = z.strictObject({
  attempt: sequence,
  guestBoot: bootUuid,
  grantSeq: cursor,
  disconnectBudgetMs: z.int().min(watchdogBounds.minDisconnectMs).max(watchdogBounds.maxDisconnectMs).nullable(),
  inactivityBudgetMs: z.int().min(watchdogBounds.minInactivityMs).max(watchdogBounds.maxInactivityMs).nullable(),
  expiredAttempt: cursor,
});

export const helloV3Schema = z.strictObject({
  hello: z.strictObject({
    v: z.literal(3),
    epoch: sequence,
    instance: z.uuid(),
    outFrom: cursor,
    inNext: sequence,
    caps: z.array(linkCapabilitySchema).max(16),
  }),
});

export const welcomeV3Schema = z.strictObject({
  hello: z.strictObject({
    v: z.literal(3),
    lastApplied: cursor,
    lastOut: cursor,
    pending: z.array(hookRequestSchema),
    caps: z.array(linkCapabilitySchema).max(16),
    guestBoot: bootUuid,
    attempt: sequence,
    watchdog: watchdogStatusSchema.optional(),
  }),
});

export const watchdogGrantSchema = z.strictObject({
  k: z.literal("wd"),
  n: sequence,
  grantSeq: sequence,
  attempt: sequence,
  guestBoot: bootUuid,
  epoch: sequence,
  instance: z.uuid(),
  disconnectBudgetMs: z.int().min(watchdogBounds.minDisconnectMs).max(watchdogBounds.maxDisconnectMs),
  inactivityBudgetMs: z.int().min(watchdogBounds.minInactivityMs).max(watchdogBounds.maxInactivityMs),
  resetInactivity: z.boolean().optional(),
});

export const watchdogAckSchema = z.strictObject({
  wda: z.strictObject({
    grantSeq: sequence,
    attempt: sequence,
    guestBoot: bootUuid,
    accepted: z.boolean(),
    reason: z.enum([
      "ok",
      "stale-grant",
      "attempt-mismatch",
      "boot-mismatch",
      "epoch-mismatch",
      "expired",
    ]).optional(),
  }),
});

export const exitWatchdogSchema = z.strictObject({
  cause: watchdogCauseSchema,
  attempt: sequence,
  grantSeq: cursor,
  elapsedMs: cursor,
});
```

Extend `startedSchema` (`packages/host/src/sprites/link-protocol.ts#L20`) with optional `attempt: sequence.optional()`. A v3 runner populates `attempt` on every `started` record (starting at `1` on boot and incrementing to `attempt + 1` on each permitted headless-permission `relaunch`) so an already-connected `SpriteLinkClient` learns the new attempt number without reconnecting and binds subsequent `wd` grants to it. `hostFrameSchema` adds `watchdogGrantSchema` (`k: "wd"`). `runnerFrameSchema` adds `watchdogAckSchema` (`wda`).

#### Durable `out.jsonl` exit record extension

Extend `exitSchema` in `packages/host/src/sprites/link-protocol.ts#L22-L28`:

```ts
export const exitSchema = z.strictObject({
  k: z.literal("x"),
  ...stamp,
  code: z.int().nullable(),
  signal: cursor.nullable(),
  lost: z.boolean(),
  tailComplete: z.boolean(),
  drain: z.enum(["skipped", "complete", "failed"]),
  failed: z.enum(["start", "watchdog"]).optional(),
  error: z.string().min(1).max(200).optional(),
  watchdog: exitWatchdogSchema.optional(),
}).refine(record => {
  if (record.failed === "start") {
    return record.error !== undefined && record.code === null && record.signal === null && !record.lost && record.watchdog === undefined;
  }
  if (record.failed === "watchdog") {
    return record.error !== undefined && record.code === null && record.signal === null && !record.lost && record.watchdog !== undefined;
  }
  return record.error === undefined;
});
```

Two exit shapes cover both active and idle expiries while preserving `RunnerStore`'s strict log-order check (`packages/host/src/sprites/runner-store.ts#L82-L85`):

- **Provider running at expiry (`this.running === true`)**: `runner` stops the child, runs the bounded drain step, and appends `{ k: "x", code, signal, lost: false, tailComplete, drain, watchdog: { cause, attempt, grantSeq, elapsedMs } }` (`failed` omitted). `RunnerStore` transitions `this.running` from `true` to `false`.
- **Provider idle at expiry (`this.running === false`, for example between headless permission relaunches, or when refusing a late `relaunch` after expiry)**: `runner` appends `{ k: "x", code: null, signal: null, lost: false, tailComplete: true, drain: "skipped", failed: "watchdog", error: "Guest watchdog expired", watchdog: { cause, attempt, grantSeq, elapsedMs } }`. Because `failed` is set, `requiresProvider` is `false` and matches `this.running === false`.

#### Launch specification and `D/in.json` checkpoint schemas

Extend `spriteLaunchSpecSchema` (`packages/host/src/sprites/launch-spec.ts#L42-L50`) and `launchSchema` (`packages/host/src/sprites/runner.ts#L19-L33`) with an optional initial watchdog block:

```ts
export const launchWatchdogSchema = z.strictObject({
  enabled: z.boolean(),
  disconnectBudgetMs: z.int().min(watchdogBounds.minDisconnectMs).max(watchdogBounds.maxDisconnectMs),
  inactivityBudgetMs: z.int().min(watchdogBounds.minInactivityMs).max(watchdogBounds.maxInactivityMs),
  stopGraceMs: z.int().min(watchdogBounds.minStopGraceMs).max(watchdogBounds.maxStopGraceMs).default(15_000),
  drainGraceMs: z.int().min(watchdogBounds.minDrainGraceMs).max(watchdogBounds.maxDrainGraceMs).default(15_000),
});
```

Extend the `D/in.json` checkpoint schema (`packages/host/src/sprites/runner-store.ts#L9-L15`):

```ts
const checkpoint = z.strictObject({
  lastApplied: z.int().nonnegative(),
  epoch: z.int().nonnegative().default(0),
  instance: z.uuid().optional(),
  size: z.strictObject(terminalSize).optional(),
  relaunchAfter: z.int().nonnegative().optional(),
  attempt: z.int().positive().default(1),
  watchdog: z.strictObject({
    grantSeq: z.int().nonnegative(),
    guestBoot: bootUuid.optional(),
    disconnectBudgetMs: z.int().min(watchdogBounds.minDisconnectMs).max(watchdogBounds.maxDisconnectMs).optional(),
    inactivityBudgetMs: z.int().min(watchdogBounds.minInactivityMs).max(watchdogBounds.maxInactivityMs).optional(),
    expiredAttempt: z.int().nonnegative().default(0),
    pendingExpiry: z.strictObject({
      attempt: z.int().positive(),
      cause: watchdogCauseSchema,
      grantSeq: z.int().nonnegative(),
      elapsedMs: z.int().nonnegative(),
    }).optional(),
  }).optional(),
});
```

### Grant semantics and separation from heartbeats

Watchdog grants are separate from `{"p": T}` / `{"q": T}` heartbeats (`packages/host/src/sprites/link-protocol.ts#L56-L57`). Heartbeats test transport liveness every 5 seconds using `Date.now()` and bypass `RunnerStore`. Watchdog grants travel as `n`-numbered `HostFrame` commands (`k: "wd"`) serialized through `RunnerStore.accept()` and committed to `D/in.json` before acknowledgment.

- **Boot-time initial floor (`grantSeq = 0`)**: When `launch.watchdog.enabled === true`, `runner` arms `grantSeq = 0` at `attempt = 1` before any host link connects. If the host crashes immediately after `startMember` receives `started`, the Sprite still self-terminates after `launch.watchdog.disconnectBudgetMs`.
- **Four-tuple grant binding**: `RunnerStore.accept()` accepts a `wd` frame only when all five conditions hold:
  1. `frame.epoch === this.epoch` and `frame.instance === this.instance`;
  2. `frame.guestBoot === currentGuestBootId` (read from `/proc/sys/kernel/random/boot_id`);
  3. `frame.attempt === this.attempt`;
  4. `this.expiredAttempt < this.attempt`; and
  5. `frame.grantSeq > this.watchdog.grantSeq`.
  On acceptance, `RunnerStore` updates `grantSeq`, `guestBoot`, `disconnectBudgetMs`, and `inactivityBudgetMs` inside `D/in.json`, calls `fsyncSync` on the file and parent directory, emits `{"ack": N}`, and sends `{"wda": { grantSeq, attempt, guestBoot, accepted: true, reason: "ok" }}`.
  On mismatch or expiry, `RunnerStore` still advances `lastApplied = n` so the input stream never wedges, leaves active watchdog state unchanged, and sends `{"wda": { grantSeq, attempt, guestBoot, accepted: false, reason }}`.
- **Host renewal cadence**: While online on a v3 link, the detached worker sends a `wd` grant on initial `welcome` (immediately after replay completes) and then every `Math.min(Math.floor(disconnectBudgetMs / 3), 300_000)` ms. Ordinary periodic renewals set `resetInactivity: false`. When the host intentionally holds a member open for an owner decision, an open permission prompt (`needs-you`), a provider rate-limit pause, or an active human control lease, the worker sets `resetInactivity: true` so the inactivity timer does not kill a legitimately waiting session. During an active host halt, the worker stops sending `wd` renewals so the guest self-contains if a host stop frame fails to cross a partition.
- **Isolated Codex viewer Sprites**: `codex-viewer.js` cannot resume across disconnects (`packages/host/src/sprites/member-pty.ts#L204`, `packages/host/src/sprites/worker-resume.ts#L139`). Member launch sets `launch.watchdog = { enabled: true, disconnectBudgetMs: config.codexDisconnectSeconds * 1000, inactivityBudgetMs: 600_000, stopGraceMs: 10_000, drainGraceMs: 5_000 }` (default 60 seconds disconnect). If the host dies before `stopReview` can call `stopSprite`, the viewer exits cleanly within 60 seconds.

### Guest-local monotonic timers and suspend/wake re-evaluation

The guest runs `GuestWatchdog` on a 5-second interval inside `packages/host/src/sprites/runner.ts`. It never compares host timestamps against guest `Date.now()`. It tracks two local elapsed counters using `performance.now()` (`CLOCK_MONOTONIC`) paired with `/proc/uptime` field 1 (`CLOCK_BOOTTIME`, converted to milliseconds):

1. **`disconnectElapsedMs`**: Counts elapsed time while no host attachment is active (or before the first attachment).
   - While a host link is attached and receiving inbound frames within `silenceMs`, `disconnectElapsedMs` stays `0`.
   - When the link detaches (`hooks.detach()` in `packages/host/src/sprites/runner-link.ts#L78`), `disconnectAnchorMono = performance.now()` starts the disconnect counter.
2. **`inactivityElapsedMs`**: Counts awake monotonic time (`CLOCK_MONOTONIC`) while the provider is running since the latest observed activity event:
   - provider `started` record;
   - any PTY output chunk emitted by the provider (`k: "o"`);
   - any applied host terminal input (`k: "i"`), resize (`k: "z"`), signal (`k: "s"`), or hook reply (`k: "hr"`);
   - any provider hook POST accepted by `runner-hooks.ts`;
   - any request or response body chunk forwarded through `packages/host/src/sprites/gateway.ts` (a new `onActivity()` callback in `forwardGateway` ensures long streaming model responses count as active work even before PTY bytes appear); or
   - an accepted `wd` grant carrying `resetInactivity: true`.

#### Handling VM suspend and wake without false kills or infinite extensions

On Linux, `CLOCK_MONOTONIC` freezes while a VM is suspended, whereas `CLOCK_BOOTTIME` (`/proc/uptime`) advances across freeze durations and `/proc/sys/kernel/random/boot_id` changes if the VM rebooted.

- **Case 1: Suspend caused a kernel reboot (new `boot_id`)**. `member-runner` restarts cleanly. `RunnerStore` reloads `out.jsonl` and `D/in.json`. If a provider was running before the stop, `RunnerStore` already appends a `lost: true` exit (`packages/host/src/sprites/runner-store.ts#L88`) and does not respawn it. Any prior `expiredAttempt` in `D/in.json` remains enforced.
- **Case 2: Suspend froze the VM in memory (same `boot_id` and `runner` PID)**. On each 5-second tick, `GuestWatchdog` computes `deltaMono = monoNow - prevMono` and `deltaBoot = bootNow - prevBoot`. A suspend/wake event is detected whenever `deltaBoot - deltaMono > 15_000` or `deltaMono > 30_000`:
  1. `GuestWatchdog` queues an immediate `sandbox.intact()` check (and full `sandbox.lockdown()` on drift) on the runner command queue to uphold S5.
  2. `inactivityElapsedMs` uses awake `CLOCK_MONOTONIC` time only, because a frozen provider consumed zero CPU and zero model tokens during suspend.
  3. For `disconnectElapsedMs`, `GuestWatchdog` adds `suspendedMs = Math.max(0, deltaBoot - deltaMono)` to elapsed disconnect time while clamping remaining disconnect time to `effectiveWakeGraceMs = Math.min(wakeReconnectGraceMs, disconnectBudgetMs)`. When disconnected, `disconnectElapsedMs = Math.min(disconnectElapsedMs + suspendedMs, Math.max(0, disconnectBudgetMs - effectiveWakeGraceMs))`. This guarantees two properties simultaneously: a returning host that just woke the Sprite always has at least `effectiveWakeGraceMs` (60 seconds for standard members) to finish `lockMember`, open `runner attach`, complete `hello`, and send a fresh `wd` grant; and an unattached Sprite woken by a spurious probe still expires after `effectiveWakeGraceMs` instead of resetting to a full multi-hour budget.

### Deterministic guest shutdown sequence on watchdog expiry

When `disconnectElapsedMs >= disconnectBudgetMs` or `inactivityElapsedMs >= inactivityBudgetMs`, `GuestWatchdog` enqueues the expiry handler on `serveLink`'s command queue (`packages/host/src/sprites/runner-link.ts#L60`):

1. **Re-check under queue lock.** If `expiredAttempt >= currentAttempt`, or (for `cause === "disconnect"`) a host attachment is now active, return without expiring.
2. **Persist expiry intent before signaling.** Write `expiredAttempt = currentAttempt` and `pendingExpiry = { attempt, cause, grantSeq, elapsedMs }` into `D/in.json` via `replacePrivateFile` plus directory `fsyncSync`. If `runner` crashes during step 3 or 4, restart recovery appends `lost: true` to `out.jsonl` and still enforces `expiredAttempt` so relaunch stays blocked.
3. **Cut upstream model traffic immediately.** Set `hooks.disableGateways("watchdog-expired")` so `forwardGateway` (`packages/host/src/sprites/gateway.ts`) destroys all active upstream requests to `sprite.internal` and answers any new `/gateway/...` call with HTTP 503 and header `X-Infinite-Watchdog-Expired: 1`. Answer new `/hook/...` calls with HTTP 503.
4. **Stop the provider cleanly with bounded force-kill.**
   - If a provider PTY is running, send `SIGTERM` to the PTY and to the agent UID's process group, then wait up to `stopGraceMs` (default 15 seconds) for `pty.onExit`.
   - If the provider has not exited after `stopGraceMs`, kill all processes owned by the verified agent UID using `Sandbox`'s existing `process.kill(-1, "SIGKILL")` helper (`packages/host/src/sprites/sandbox.ts#L70-L73`), mark `forcedKill = true`, and wait up to 5 seconds for `pty.onExit`.
   - If `pty.onExit` still does not fire after 5 seconds, detach PTY listeners and synthesize the exit with `code: null, signal: 9, tailComplete: false, drain: "failed"`.
5. **Run bounded drain and flush `out.jsonl`.** On normal `SIGTERM` exit, run `finish(pty, env, childRunner(performance.now() + drainGraceMs))` (`packages/host/src/sprites/runner.ts#L86`). On `forcedKill` or drain failure, record `tailComplete: false` and `drain: "failed"`. Call `RunnerStore.append()` to write the terminal `x` record with `watchdog: { cause, attempt, grantSeq, elapsedMs }` and `fdatasyncSync(this.fd)`. Clear `pendingExpiry` in `D/in.json` while retaining `expiredAttempt = currentAttempt`.
6. **Enter quiescent post-expiry state.** Pause the 5-second `watchSandbox` timer (`packages/host/src/sprites/runner-account.ts#L121`) and the 5-second `GuestWatchdog` timer once no provider is running and zero agent processes remain. Keep `attach.sock` listening with zero background timers (or exit with code `0` under `restart: "on-failure"` if the Phase 0 spike requires Branch B below).
7. **Forbid relaunch under the expired attempt.** If a delayed `relaunch` frame arrives while `expiredAttempt >= currentAttempt`, `RunnerStore.accept()` refuses to spawn a child, advances `lastApplied`, and publishes a redacted `x` record with `failed: "watchdog"` and `error: "Guest watchdog expired"`.

## Substrate-enforced idle stop and platform spike (Mechanism B)

Mechanism A stops model and CPU burn inside the guest, and leaves VM billing open until Fly stops or suspends the VM. Mechanism B configures `auto_idle: "suspend"` and `idle_timeout_ms` on member and check Sprites so Fly halts compute and memory billing automatically during extended host outages.

### API and config model changes

1. **Preserve full idle config on `SpriteSummary` (`packages/host/src/sprites/types.ts`, `api.ts`)**:
   - Extend `api.ts#L23` to parse `idle_timeout_ms: z.int().nonnegative().optional()` alongside `auto_idle`.
   - Add `idleConfig?: { autoIdle?: boolean | "warm" | "suspend"; idleTimeoutMs?: number }` to `SpriteSummary` while keeping `autoIdle?: boolean` derived for existing callers until migrated.
   - Expand `SpriteHoldCause` (`packages/host/src/sprites/types.ts#L148`) from `"count" | "budget" | "unmeasured"` to `"count" | "budget" | "unmeasured" | "idle-policy"` so the substrate-idle circuit breaker holds launches through the existing `SpriteBudget` and `SpriteAlertFeed` path.
   - Update `api.ts#L319` (`stopSprite`) and `member-work.ts#L214,L285,L312` to recognize the exact suspended status string confirmed by the Phase 0 spike (for example `"suspended"` alongside `"stopped"` and `"cold"`).
2. **Keep golden Sprites at `auto_idle: false`**: `GoldenSprites` (`packages/host/src/sprites/golden.ts#L114,L136,L148`) continues creating and checkpointing golden Sprites with `auto_idle: false` and cold-stopping them after activation.
3. **Configure member and check Sprites after fork (`launch-guest.ts`, `launch-operation.ts`, `check-run.ts`)**:
   - Record `idlePolicy: { mode: "off" } | { mode: "suspend"; idleTimeoutMs: number }` on `PendingLaunch` (`packages/host/src/sprites/launch-store.ts`) at reservation time so mid-launch recovery enforces the exact policy selected at launch.
   - When `idlePolicy.mode === "off"`, `forkMember` (`launch-guest.ts#L56`) and `SpriteLaunches.advance` (`launch-operation.ts#L167`) keep the exact existing check rejecting `autoIdle === true`.
   - When `idlePolicy.mode === "suspend"`, `forkMember` verifies the golden still has `auto_idle: false`, forks the Sprite, immediately calls `api.updateSprite(name, { config: { auto_idle: "suspend", idle_timeout_ms: idlePolicy.idleTimeoutMs } })`, reads back `api.getSprite(name)`, and throws `SpriteSetupError` unless `idleConfig.autoIdle === "suspend"` and `idleConfig.idleTimeoutMs === idlePolicy.idleTimeoutMs`. `launch-operation.ts#L167` then verifies `idleConfig.autoIdle === "suspend"` before seeding, writing `launch.json`, and starting `member-runner`.
   - `SpriteChecks.open` (`packages/host/src/sprites/check-run.ts#L379`) applies the same `auto_idle: "suspend"` configuration to `infinite-check` Sprites when enabled and sets `idleTimeoutMs = Math.max(configuredCheckTimeoutMs + 300_000, idlePolicy.idleTimeoutMs)`.

### Configuration schema (`packages/host/src/sprites/config.ts`)

Add an optional `costContainment` block to `spritesConfigSchema`:

```ts
export const spriteCostContainmentSchema = z.strictObject({
  watchdog: z.strictObject({
    enabled: z.boolean().default(true),
    disconnectMinutes: z.int().min(1).max(24 * 60).default(15),
    inactivityMinutes: z.int().min(5).max(24 * 60).default(60),
    codexDisconnectSeconds: z.int().min(30).max(3600).default(60),
    stopGraceSeconds: z.int().min(5).max(60).default(15),
    drainGraceSeconds: z.int().min(5).max(30).default(15),
  }).default({}),
  substrateIdle: z.strictObject({
    mode: z.enum(["off", "opt-in", "default"]).default("off"),
    projects: z.array(z.string().min(1)).default([]),
    idleTimeoutMinutes: z.int().min(5).max(24 * 60).default(30),
    keepAwakeRefreshMinutes: z.int().min(1).max(60).optional(),
    onUnexpectedSuspend: z.enum(["hold", "fallback-watchdog-only"]).default("hold"),
  }).default({}),
}).superRefine((value, ctx) => {
  const { watchdog, substrateIdle } = value;
  if (substrateIdle.mode !== "off") {
    const minIdleMs = (watchdog.enabled ? watchdog.disconnectMinutes * 60_000 : 0)
      + (watchdog.stopGraceSeconds + watchdog.drainGraceSeconds) * 1000
      + 60_000;
    if (substrateIdle.idleTimeoutMinutes * 60_000 < minIdleMs) {
      ctx.addIssue({
        code: "custom",
        path: ["substrateIdle", "idleTimeoutMinutes"],
        message: "idleTimeoutMinutes must exceed disconnectMinutes plus stop grace, drain grace, and a 60 second margin",
      });
    }
  }
  if (substrateIdle.mode === "opt-in" && substrateIdle.projects.length === 0) {
    ctx.addIssue({
      code: "custom",
      path: ["substrateIdle", "projects"],
      message: "substrateIdle.projects must list at least one project when mode is opt-in",
    });
  }
});
```

`spritesConfigSchema` additionally validates that every project ID in `costContainment.substrateIdle.projects` appears in `members.projects`.

### Mandatory platform spike gate

Mechanism B cannot enter Phase 2 (`opt-in`) until a live Fly Sprites spike script (`scripts/sprites-idle-spike.mjs`, modeled on `scripts/sprites-smoke.mjs` and run manually on an enrolled host with `INFINITE_SPRITES_TOKEN_FILE` and a dedicated `INFINITE_SPRITES_PREFIX`) passes all six checks and records a dated receipt outside tracked files.

| Spike ID | Platform question | Exact test procedure | Pass criteria | Fail action / branch |
| --- | --- | --- | --- | --- |
| **Q1** | Does Fly accept and echo `auto_idle: "suspend"` and `idle_timeout_ms` on forked member Sprites? | Fork from golden (`auto_idle: false`), call `PUT /v1/sprites/:name` with `{ config: { auto_idle: "suspend", idle_timeout_ms: 300_000 } }`, then call `GET /v1/sprites/:name` and `GET /v1/sprites?prefix=...`. | HTTP 200 terminal event; `GET` echoes `auto_idle: "suspend"` and `idle_timeout_ms: 300_000` (or documented minimum); `listSprites` includes the Sprite before and after suspend. | Block Phase 2; report API incompatibility and adjust schema/bounds. |
| **Q2** | Does Fly suspend while `member-runner` holds no active link and no child? Does an active link prevent spurious suspend? | Run three sub-tests at `idle_timeout_ms = 300_000`: (2a) `member-runner` (`restart: "always"`) post-exit with timers paused and no `openExec`; (2b) wedged silent child with no `openExec`; (2c) live `openExec` with 5 s pings for 660 s. | (2a) transitions `status` out of `"running"` within `idle_timeout_ms + 120 s`; (2c) stays `"running"` continuously past `2 * idle_timeout_ms`. Record (2b) outcome honestly (backstop for wedged process vs live-process boundary). | If (2a) stays running solely because `restart: "always"` holds the VM awake, activate **Branch B** (`restart: "on-failure"`, clean exit `0` after `watchdog-expired`, plus offline `out.jsonl` replay mode in `runner attach`). If (2c) spuriously suspends, require `setKeepAwake(name, keepAwakeRefreshMs)` (`api.ts#L253`) while linked and re-test (2c). |
| **Q3** | Can the host wake a suspended Sprite after an outage and collect Git commits, uncommitted files, and `SPRITE_SCRATCH` intact? | Create a commit, a modified tracked file, an untracked file, and files in `SPRITE_SCRATCH`; record SHA-256 digests of `out.jsonl` and `in.json`. Let Fly suspend; wait 180 s; wake via `lockMember` then run `collectManifest`, `collectBundle`, and `collectScratch`. Measure total wake + lockdown latency. | All files and SHA-256 digests match byte-for-byte; wake + `lockMember` completes cleanly. Record p95 wake latency to size `WAKE_LINK_DEADLINE_MS` (default 60 s). | Block Phase 2 permanently until storage persistence across suspend is guaranteed. |
| **Q4** | What happens to `attach.sock`, `lock.sock`, `boot_id`, `/.sprite/api.sock`, `nftables`, and clocks across suspend/resume? | Run 5 consecutive suspend/wake cycles. Compare `/proc/sys/kernel/random/boot_id`, `runner` PID, `stat -c '%U:%G %a %i' /.sprite/api.sock`, `nft -j list ruleset`, `os.uptime()`, `performance.now()`, and `runner attach` replay on each cycle. | Every cycle follows either deterministic **Path S-Freeze** (same `boot_id` and PID, `attach.sock` live, `CLOCK_BOOTTIME` advances) or deterministic **Path S-Reboot** (new `boot_id`, `claimRunner` clears stale sockets, `runner` replays `out.jsonl` cleanly). `lockMember` restores `root:sprite 660` and `inet infinite` on every wake. | Block Phase 2 if sockets wedge `claimRunner` or lockdown fails to restore on any cycle. |
| **Q5** | Do `checkpoint("infinite-final")`, `stopSprite({ cold: true })`, and `deleteSprite` work on a suspended Sprite? | While a Sprite is in the suspended state observed in Q2, invoke `checkpoint`, `stopSprite({ cold: true })`, and `deleteSprite` via `HttpSpritesApi`. | All three operations succeed without manual wake hacks, and `api.ts#L319` accepts the observed terminal stop status. | Add explicit documented wake-before-checkpoint step in `member-work.ts#L276` if Fly rejects checkpoint on suspended VMs, then re-verify Q5. |
| **Q6** | Does suspension actually stop compute and memory billing in `/v1/usage`? | Compare `/v1/usage?group_by=sprite` deltas over 10 minutes in suspended state against 10 minutes idle with `auto_idle: false`. | Suspended `cpu_time_sec` and `reserved_memory_byte_sec` deltas are zero (storage charges only). | Block Phase 2 if billing continues during suspend. |

#### Branch B contingency if Fly blocks `auto_idle` while a service process runs

If Spike Q2a shows that Fly keeps a VM awake whenever a `restart: "always"` service process exists:

1. Register `member-runner` with `restart: "on-failure"` (`packages/host/src/sprites/launch-guest.ts#L103`; `SpriteServiceDefinition` in `packages/host/src/sprites/types.ts#L86` already supports it).
2. After step 5 of the watchdog shutdown sequence writes and `fdatasync`s the terminal `watchdog-expired` `x` record and clears `pendingExpiry` in `D/in.json`, `runner serve` closes `attach.sock` and `lock.sock` cleanly and exits with status `0` (matching Buzz I5's clean-exit contract).
3. Extend `runner attach --dir D` (`packages/host/src/sprites/runner-link.ts#L166`) with a verified post-expiry replay fallback: if connecting to `attach.sock` returns `ECONNREFUSED` or `ENOENT`, `runner attach` checks `lock.sock` (confirming no live runner) and opens `RunnerStore(D)` read-only. If `D/in.json` records `expiredAttempt >= attempt` and `out.jsonl` ends with a terminal `x` record, `runner attach` speaks the v3 `hello`/`welcome` handshake (reporting `expiredAttempt`), replays all records after `hello.outFrom` through that terminal `x` record, refuses any `relaunch`, and closes cleanly. If `D/in.json` does NOT show clean terminal expiry, `runner attach` exits nonzero so the host treats the missing service as a real failure.

### Rollout phases and fail-closed fallback

| Phase | Scope | Gate to enter | Default behavior |
| --- | --- | --- | --- |
| **Phase 0: Spike** | `scripts/sprites-idle-spike.mjs` manual run | Owner approval for billable spike Sprites | Production unchanged (`auto_idle: false`, `LINK_VERSION = 2`). |
| **Phase 1: Guest watchdog** | `LINK_VERSION = 3`, `recipeVersion = 6`, `GuestWatchdog`, `lease-expired-unconfirmed` host state | Passing `sprite-runner-sim`, `sprite-cost-containment-sim`, `ConformanceTracer`, and `sprites-smoke.mjs` | `watchdog.enabled = true`, `substrateIdle.mode = "off"`. Bounds model/CPU spend immediately with zero Fly idle risk. |
| **Phase 2: Opt-in substrate idle** | `substrateIdle.mode = "opt-in"` for listed projects | Passing Phase 0 spike receipt covering Q1 through Q6 | Enrolled projects configure `auto_idle: "suspend"` and `idle_timeout_ms` on member and check Sprites. Unlisted projects stay on Phase 1. |
| **Phase 3: Default substrate idle** | `substrateIdle.mode = "default"` | Phase 2 soak with zero lost collects, zero unexpected suspends, and verified `/v1/usage` drop across a simulated host outage | All projects in `sprites.members.projects` enable both Mechanism A and Mechanism B; `mode: "off"` remains available for opt-out. |

**Fail-closed runtime fallback**:

- **Launch-time mismatch**: If `updateSprite` fails or `getSprite` does not confirm `auto_idle: "suspend"` and the requested `idle_timeout_ms`, the launch fails with `SpriteSetupError` and retires the fork.
- **Unexpected suspend during an active link**: If a host worker loses an active link and `getSprite` immediately reports a suspended status within `idleTimeoutMs / 2` of the last confirmed host ping/activity, the host emits a `sprite-unexpected-suspend` run event and a `sprites-hold` alert via `SpriteAlertFeed` (`packages/host/src/sprites/alerts.ts`), latches a sealed circuit breaker (`sprites-idle-breaker.sealed`), wakes and recovers the existing Sprite cleanly without discarding work, and applies `onUnexpectedSuspend`:
  - `"hold"` (default, fail-closed): `SpriteBudget.admit` holds new `substrateIdle` launches with cause `"idle-policy"` until the owner inspects and clears the breaker or switches `substrateIdle.mode` to `"off"`.
  - `"fallback-watchdog-only"`: new launches revert to `auto_idle: false` while keeping Mechanism A active and retaining the owner alert.

## Host-side state, ledger, sweep, and recovery integration

### Host watchdog state and `lease-expired-unconfirmed`

Keep existing top-level `WorkerState.status` (`packages/host/src/types.ts#L7`) and `TeamMember.status` (`packages/host/src/team-types.ts#L604`) enums intact so mobile, macOS, and CLI clients need no breaking enum migration. Add structured watchdog tracking on `WorkerState`, `TeamMember.sprite`, and `SpriteRecord`:

```ts
export type SpriteWatchdogPhase =
  | "unsupported"
  | "active"
  | "disconnected"
  | "lease-expired-unconfirmed"
  | "expired-confirmed";

export interface SpriteWatchdogState {
  phase: SpriteWatchdogPhase;
  attempt: number;
  guestBoot?: string;
  grantSeq: number;
  disconnectBudgetMs?: number;
  inactivityBudgetMs?: number;
  disconnectedAt?: string;
  advisoryExpiryAt?: string;
  expiredCause?: "disconnect" | "inactivity";
  expiredElapsedMs?: number;
  confirmedAt?: string;
}
```

- `WorkerState` (`packages/host/src/types.ts#L502-L522`) adds `spriteWatchdog?: SpriteWatchdogState`.
- `SpriteMemberPlacement` (`packages/host/src/sprites/member-types.ts#L9-L19`) adds `watchdog?: SpriteWatchdogState` and `idlePolicy?: { mode: "off" | "suspend"; idleTimeoutMs?: number }`.
- `SpriteRecord` (`packages/host/src/sprites/types.ts#L19-L29`, `ledger.ts#L34-L48`) adds optional `idlePolicy` and `watchdog` summary fields while keeping `sprites.sealed` at `version: 1` for backward compatibility.

When a worker disconnects (or a host restarts and reads a sealed worker status with `disconnectedAt` or `lastActivityAt` older than `disconnectBudgetMs`):

1. `WorkerState.status` and `TeamMember.status` become `"unavailable"`.
2. Once host local time passes `advisoryExpiryAt` (`disconnectedAt + disconnectBudgetMs`, computed strictly from the last `wda`-confirmed grant), `spriteWatchdog.phase` advances from `"disconnected"` to `"lease-expired-unconfirmed"`.
3. `lease-expired-unconfirmed` is strictly an informational containment state. `TeamStepper` (`packages/host/src/team-stepper.ts#L362-L426`) treats it identically to `"unavailable"`: it holds the assignment, retains the `maxSessions` slot (`packages/host/src/sprites/member-liveness.ts#L35-L68`), and refuses to spawn a replacement.
4. When a link reconnects (or a replacement worker wakes a suspended Sprite) and replays `out.jsonl`:
   - If replay contains a durable `x` record with `watchdog`: `spriteWatchdog.phase` becomes `"expired-confirmed"`, `WorkerState.status` transitions to `"exited"` with `watchdogExpired: true` in the exit lifecycle event, and `TeamStepper` transitions `member.status` to `"stopped"`. If the member had already recorded `member.report`, normal report consumption and collection proceed. If the member had no report, `TeamRetention.settleSprites` (`packages/host/src/team-retention.ts#L334`) collects Git commits and `SPRITE_SCRATCH`, checkpoints `infinite-final`, cold-stops and retires the Sprite, and `TeamStepper` blocks the run with distinct code `sprite-watchdog-expired` (preserving collected work for owner continuation or steering).
   - If replay shows the provider is still running (for example, clock skew or Path S-Freeze wake before the guest timer fired): `spriteWatchdog.phase` returns to `"active"`, `TeamMember.status` returns to `"running"`, the worker issues `grantSeq + 1`, and execution continues cleanly with a single writer.

### Host restart reconciliation across sweep, worker recovery, and retention

After a host outage, four existing components cooperate without changing ownership semantics:

1. **`SpriteSweep` (`packages/host/src/sprites/sweep.ts#L67-L76`)**: Checks every `live` `team-member` record. If `api.getSprite(name)` returns a Sprite with suspended or stopped status, `missing` is `false`. `SpriteMemberWork.reconcile(name, false)` (`packages/host/src/sprites/member-work.ts#L328-L354`) retires only Sprites whose run is gone or whose member already finished and settled (`collected` or `lost`). Uncollected live members stay `live` in `sprites.sealed`.
2. **`SpriteWorkerRecovery` (`packages/host/src/sprites/worker-resume.ts#L109-L210`)**: Detects the dead worker process, verifies ledger ownership and `api.getSprite(name)`, and spawns a replacement worker (`epoch + 1`). When `sprite.status` reports a suspended, cold, or warm-stopped state, `worker-resume.ts` passes `waking: true` in `SpriteBootstrap` so `watchSpriteResume` (`packages/host/src/sprites/worker-link-watch.ts#L6`) uses `WAKE_LINK_DEADLINE_MS = 60_000` instead of `20_000`. That longer deadline keeps slow VM wake and `lockMember` from exhausting the worker retry budget.
3. **`SpriteMemberWork.collect` (`packages/host/src/sprites/member-work.ts#L145-L200`)**: Wakes a suspended Sprite through root `lockMember` before every Git manifest, Git bundle, and `SPRITE_SCRATCH` read. After three consecutive Git or workspace refusals, `TeamRetention` pauses automatic collection and calls `SpriteMemberWork.pause` to cold-stop the Sprite while keeping it `live` and preserving its work (`docs/sprite-members.md#L272-L276`).
4. **Exhausted recovery retries**: If replacement workers exhaust the 3-attempt or 10-per-hour budget (`packages/host/src/sprites/worker-retry.ts#L9,L95`), the member stays `unavailable` (`lease-expired-unconfirmed` once past `advisoryExpiryAt`) and the Sprite remains suspended under Mechanism B at zero compute/RAM cost until the owner calls `POST /api/sessions/:id/resume` or `POST /api/teams/:id/members/:memberId/retire-sprite`.

### ConformanceTracer seam for Sprite cost containment

This design uses the zero-overhead `ConformanceTracer` interface specified in `docs/superpowers/specs/2026-12-29-trace-conformance-checking-design.md`: `ConformanceTracer { readonly enabled: boolean; record(machine, entity, kind, payload): void }` with `NOOP_TRACER` as the production default, every emission guarded by `if (tracer.enabled)`, and `record` guaranteed never to throw. Because `sprite-ownership` in Item 4 uses a closed step vocabulary keyed by `entity = session.id`, all watchdog and substrate cost-containment events emit under the dedicated reserved `MachineTag` `"sprite-substrate"` with `entity = spriteName`. Every payload carries structured identifiers, numbers, and closed enums only (zero secrets, zero prompts, zero free-text bodies):

| Step kind | Emitter | Key fields |
| --- | --- | --- |
| `watchdog.negotiated` | `SpriteLinkClient` / `runner-link` | `spriteName`, `sessionId`, `runId`, `memberId`, `protocolVersion`, `caps`, `attempt`, `guestBoot` |
| `watchdog.grant-sent` | `SpriteLinkClient` | `spriteName`, `sessionId`, `attempt`, `guestBoot`, `epoch`, `instance`, `grantSeq`, `disconnectBudgetMs`, `inactivityBudgetMs`, `resetInactivity` |
| `watchdog.grant-ack` | `RunnerStore` | `spriteName`, `sessionId`, `attempt`, `guestBoot`, `grantSeq`, `accepted`, `reason?` |
| `watchdog.guest-expired` | `GuestWatchdog` | `spriteName`, `attempt`, `guestBoot`, `grantSeq`, `cause`, `elapsedMs`, `tailComplete`, `drain`, `outSeq` |
| `watchdog.relaunch-refused` | `RunnerStore` | `spriteName`, `attempt`, `expiredAttempt`, `frameSeq` |
| `watchdog.host-unconfirmed` | `worker` / `SpriteWorkerRecovery` | `spriteName`, `sessionId`, `runId`, `memberId`, `grantSeq`, `advisoryExpiryAt` |
| `watchdog.exit-confirmed` | `worker` / `TeamStepper` | `spriteName`, `sessionId`, `runId`, `memberId`, `attempt`, `cause`, `outSeq`, `tailComplete` |
| `substrate.idle-configured` | `forkMember` / `SpriteChecks` | `spriteName`, `mode`, `idleTimeoutMs?` |
| `substrate.suspended` | `SpriteSweep` / `SpriteWorkerRecovery` | `spriteName`, `observedStatus`, `duringActiveLink` |
| `substrate.wake-lockdown` | `attach` / `SpriteMemberWork.collect` | `spriteName`, `operation`, `passed`, `bootChanged` |
| `work.collected` | `SpriteMemberWork.collect` | `spriteName`, `runId`, `memberId`, `head`, `tree`, `scratchIssue?` |
| `sprite.absence-confirmed` | `SpriteSweep` / `spriteCensus` / `SpriteWorkerRecovery` | `spriteName`, `runId`, `memberId`, `source` |
| `sprite.owner-discard` | `TeamRetention.retireSprite` | `spriteName`, `runId`, `memberId`, `sessionId`, `revision` |
| `member.replacement-admitted` | `TeamStepper` | `runId`, `taskId`, `previousMemberId`, `nextMemberId`, `cause` |

The independent trace replay checker enforces five invariants across these events:

1. **NoTimeBasedReplacement**: `member.replacement-admitted` for `previousMemberId` fails with `ForbiddenTransition` unless preceded by `watchdog.exit-confirmed` (or normal `exit-confirmed`) plus `work.collected`, or by `sprite.absence-confirmed`, or by `sprite.owner-discard`. `watchdog.host-unconfirmed` and `substrate.suspended` never satisfy this precondition.
2. **NoRelaunchAfterExpiry**: Any `provider.started` under `attempt = A` after `watchdog.guest-expired(attempt = A)` fails with `ForbiddenTransition`.
3. **NoAutoDiscard**: `ledger.deleted` or `work.discarded` on an uncollected live member without preceding `sprite.absence-confirmed` or `sprite.owner-discard` fails with `IllegalTransition`.
4. **LockdownBeforeWakeAction**: After `substrate.suspended`, any guest attach or collect action without a preceding `substrate.wake-lockdown(passed: true)` fails with `MissingObservation`.
5. **GrantBindingStrict**: `watchdog.grant-ack(accepted: true)` must match the active `(attempt, guestBoot, epoch, instance)` and strictly increase `grantSeq`; any mismatch fails with `StateMismatch`.

## Crash, partition, and suspend state table

| Scenario | Guest runner state | Substrate state | Host state (`WorkerState` / `TeamMember` / `Ledger`) | Ownership and billing outcome |
| --- | --- | --- | --- | --- |
| Healthy work, host online | `running`, `disconnectElapsed = 0`, `wd` renewed periodically | Running | `running` / `running` / `live`; `watchdog.phase = "active"` | Single writer; normal compute billing. |
| Host online, waiting on owner prompt or rate limit | `running`, host sends `wd` with `resetInactivity: true` | Running | `running` (`needs-you` or `pendingLimit`) / `running` / `live` | Watchdog does not kill a legitimately waiting session. |
| Host online, provider silently wedged past `inactivityBudgetMs` | Stops child (`SIGTERM` -> `SIGKILL`), drains, flushes `x` (`cause: "inactivity"`), sets `expiredAttempt` | Running until host collects and cold-stops | Replays `x` -> `exited` / `stopped` -> `collect()` -> `checkpoint` -> cold stop -> `retiring`; run blocks `sprite-watchdog-expired` | Single writer; work collected; billing stops after retirement. |
| Host outage or partition shorter than `disconnectBudgetMs` | `disconnectElapsed < disconnectBudgetMs`; provider keeps working | Running | `unavailable` / `unavailable` / `live`; `watchdog.phase = "disconnected"`; worker reconnects with same `(epoch, instance)` | Zero interruption; work continues cleanly. |
| Host outage longer than `disconnectBudgetMs` (provider busy or runaway) | Fires `disconnect` expiry -> cuts `/gateway`, stops child, flushes `x`, sets `expiredAttempt`, pauses timers | Fly suspends VM at `idle_timeout_ms` | During outage: host offline. On return: `unavailable` (`lease-expired-unconfirmed`) until wake + `lockMember` + replay of `x` -> `collect()` -> `retiring` | Model spend stops at `disconnectBudgetMs`; VM billing stops at `idle_timeout_ms`; zero work lost; no dual writers. |
| VM freezes (`Path S-Freeze`) before `disconnectBudgetMs`, then host returns and wakes VM | Detects `deltaBoot - deltaMono > 15 s`, repairs lockdown, grants `wakeReconnectGraceMs = 60 s` | Resumes running | `lockMember` + `runner attach` succeeds within 60 s -> `watchdog.phase = "active"`, sends `grantSeq + 1` | Work resumes cleanly; proves why `lease-expired-unconfirmed` must never admit a replacement. |
| VM reboots (`Path S-Reboot`) on suspend/wake while provider was running | `member-runner` restarts, sees open `started` in `out.jsonl`, appends `x` (`lost: true, tailComplete: false`) | Resumes running | `lockMember` + `runner attach` replays `lost` exit -> `exited` (`outputTailIncomplete: true`) -> `collect()` -> `retiring` | Work collected; incomplete tail honestly marked. |
| Host returns, Sprite API unreachable or returns 5xx | Unknown to host (may be expired and suspended) | Unknown to host | `unavailable` / `unavailable` / `live`; `watchdog.phase = "lease-expired-unconfirmed"`; holds session slot | No replacement admitted; retries with backoff; owner may wait or inspect. |
| Host crashes during launch right after `startMember` | Boot floor `grantSeq = 0` fires at `disconnectBudgetMs` -> stops child -> flushes `x` -> pauses timers | Fly suspends VM at `idle_timeout_ms` | Recovery attaches or sweeps after host return; collects and retires | Unattached post-launch Sprite never bills forever. |
| Guest `runner` crashes between `SIGTERM` and writing `x` | `D/in.json` already holds `expiredAttempt`; on restart `RunnerStore` appends `lost: true` `x` and keeps `expiredAttempt` | Running until idle suspend | Replays `lost` exit; any stale `relaunch` refused | Relaunch stays forbidden across mid-expiry crashes. |
| Delayed `relaunch` or stale `wd` frame arrives after expiry or boot change | `RunnerStore` consumes `n`, refuses spawn (publishes `failed: "watchdog"` if `relaunch`), sends `wda(accepted: false)` | Unchanged | Host sees refusal/replay and transitions to confirmed exit | Stale frames cannot resurrect an expired attempt. |
| External deletion during outage (org API confirms 404) | Gone | Deleted | `absent()` records `savedWork = { state: "lost", reason: "missing" }`, sets `stopped`, marks ledger `deleted` | Confirmed absence releases slot and permits replacement. |
| Three collection refusals after watchdog exit | Exited; workspace preserved on Sprite | Host calls `pause()` -> cold stop | `stopped` / `live` in ledger; automatic collection paused; work never discarded | Zero billing while cold; owner can fix or call `retire-sprite`. |
| Unexpected suspend while host link was healthy | Link drops; wake follows Path S-Freeze or S-Reboot | Suspended unexpectedly | Emits `sprite-unexpected-suspend` + `sprites-hold` alert; latches idle breaker (`hold` by default); recovers existing Sprite without discarding work | Fail-closed containment; prevents fleet-wide disruption. |
| Pre-upgrade v2 Sprite alive during host upgrade | Serves strict v2 protocol | `auto_idle: false` | Client speaks strict v2 (`watchdog.phase = "unsupported"`); no `wd` frames sent | Zero disruption to in-flight upgrades. |

## Seeded simulator and red mutant verification contract

Per repository rules in `AGENTS.md`, every durable state change requires a seeded simulator with named invariants and one red mutant per invariant that the simulator must catch. All test commands run on the enrolled cloud runner via `npm run check` or `python3 scripts/cloud-check.py -- ...`.

### 1. Extend `tests/sprite-runner-sim.test.ts` (guest store, link v3, and watchdog)

Extend the existing seeded simulator (`SPRITE_RUNNER_SEED`) to generate interleaved link disconnects, short flaps, host outages, silent providers, `CLOCK_BOOTTIME` freeze jumps, `boot_id` reboots, torn `out.jsonl` lines, mid-expiry crashes, stale `wd` grants, late `relaunch` frames, drain timeouts, and legacy v2 handshakes. Add six named invariants and six mandatory red mutants:

| Invariant | Fault injected by red mutant | Expected failure |
| --- | --- | --- |
| `grant-binding` | Mutant skips `guestBoot` or `epoch`/`instance` validation in `RunnerStore.accept` for `k: "wd"`. | Simulator rejects accepted stale grant. |
| `monotonic-grant-seq` | Mutant accepts `grantSeq <= currentGrantSeq`. | Simulator rejects replayed or out-of-order grant. |
| `no-relaunch-after-expiry` | Mutant clears `expiredAttempt` on reopen or allows `relaunch` when `expiredAttempt === attempt`. | Simulator catches illegal `started` record after expiry. |
| `wake-grace-window` | Mutant omits the `wakeReconnectGraceMs` floor after a `CLOCK_BOOTTIME` jump. | Simulator catches immediate expiry of a waking recoverable session. |
| `truthful-drain` | Mutant writes `tailComplete: true` after forced `SIGKILL` or failed drain. | Simulator catches fabricated tail completeness. |
| `v3-no-downgrade` | Mutant lets a `linkVersion: 3` client fall back to v2 on `code: "version"`. | Simulator catches silent protocol downgrade. |

### 2. Add `tests/sprite-cost-containment-sim.test.ts` (host, substrate, and `ConformanceTracer`)

Build a deterministic seeded simulator (`SPRITE_COST_SEED`) exercising `SpriteLedger`, `SpriteLaunches`, `SpriteSweep`, `SpriteWorkerRecovery`, `SpriteMemberWork`, `SpriteBudget`, `TeamStepper` admission guards, a fake `SpritesApi` supporting `auto_idle: "suspend"`, `idle_timeout_ms`, Path S-Freeze, Path S-Reboot, API outages, and external 404 deletions, wired to `MemoryTraceSink` and the `"sprite-substrate"` conformance checker (alongside Item 4's `"sprite-ownership"` checker on `session.id`). Enforce seven named invariants with one red mutant each:

| Invariant | Fault injected by red mutant | Expected failure |
| --- | --- | --- |
| `no-time-based-replacement` | Mutant admits a replacement member when `watchdog.phase === "lease-expired-unconfirmed"`. | Both simulator assertion and `ConformanceTracer` fail with `ForbiddenTransition`. |
| `no-auto-discard-on-suspend` | Mutant calls `lose()` or `ledger.markDeleted()` when `getSprite` returns suspended status or after three collect refusals. | Simulator and `ConformanceTracer` fail with `IllegalTransition`. |
| `slot-retained-while-unconfirmed` | Mutant excludes `lease-expired-unconfirmed` members from `admissionSessions` / `sessionSlotCount`. | Simulator catches `maxSessions` slot leak. |
| `lockdown-before-wake-collect` | Mutant skips `lockMember` before `collectManifest` on a Sprite waking from suspended state. | Simulator and `ConformanceTracer` fail with `MissingObservation`. |
| `idle-config-fail-closed` | Mutant accepts a launch when `getSprite` readback returns `auto_idle: "warm"` instead of `"suspend"`. | Simulator catches unverified substrate policy. |
| `budget-ordering` | Mutant accepts `idleTimeoutMinutes` shorter than `disconnectMinutes + stopGrace + drainGrace + 60 s`. | Schema validation fails to reject misordered budgets. |
| `sweep-preserves-suspended` | Mutant retires an uncollected live member Sprite whose status is suspended during `SpriteSweep.sweep()`. | Simulator catches premature retirement of uncollected work. |

### 3. Live verification on enrolled host

- **Phase 0**: Run `node scripts/sprites-idle-spike.mjs` manually on an enrolled host with dedicated prefix and archive the Q1 through Q6 receipt outside tracked source.
- **Phase 1 and Phase 2**: Extend `scripts/sprites-smoke.mjs` with a `watchdog-v3` check (verifying `helloV3`/`welcomeV3`, `wd`/`wda` ack, forced disconnect expiry, truthful `out.jsonl` exit record, and `relaunch` refusal) and an optional `INFINITE_SMOKE_IDLE=1` check for `auto_idle: "suspend"` wake-and-collect.

## Cross-specification touchpoints

- **Independent trace conformance (`docs/superpowers/specs/2026-12-29-trace-conformance-checking-design.md`)**: Uses the shared `ConformanceTracer` (`NOOP_TRACER` / `MemoryTraceSink`, `if (tracer.enabled)`) and emits the 14 watchdog and substrate-idle step kinds under the reserved `MachineTag` `"sprite-substrate"` (`entity = spriteName`), alongside Item 4's closed-vocabulary `"sprite-ownership"` checker (`entity = session.id`).
- **Deferred authority fencing (`docs/superpowers/specs/2026-12-29-deferred-authority-fencing-design.md`)**: Active host halts stop `wd` grant renewals so halted Sprites self-contain even across network partitions, and `retire-sprite` participates in the host's authority check.
- **Live change hints and outbox (`docs/superpowers/specs/2026-12-29-live-change-hints-and-outbox-design.md`)**: Watchdog phase changes (`lease-expired-unconfirmed`, `expired-confirmed`) and idle circuit-breaker alerts emit post-commit refresh hints while `SpriteSweep` and `SpriteBudget` retain their authoritative periodic timers.
- **Witnessed audit checkpoints (`docs/superpowers/specs/2026-12-29-witnessed-audit-checkpoints-design.md`)**: Owner `retire-sprite` (`discardUncollectedWork: true`) and manual clearing of `sprites-idle-breaker.sealed` emit `AuditChain.appendInTx` actions `sprite.retire.discard` and `sprite.idle-breaker.cleared` once Item 7c lands.
