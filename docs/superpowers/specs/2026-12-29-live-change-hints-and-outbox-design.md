# Nonblocking change hints, LiveFeed v2, durable external effects, and operation correlation

Date: 2026-12-29. Status: design for review. Baseline: origin/main (0ac5a92b). Companion research: docs/research/buzz-communication-stack.md.

## Summary and decisions

Infinite coordinates orchestration services, live client views, background projections, and external mutations through four distinct mechanisms that currently share polling loops or overloaded outbox assumptions. On `origin/main` (`0ac5a92b`), five host orchestration services run `500` to `1,000 ms` intervals, `LiveFeed` (`packages/host/src/live.ts`) polls every `750 ms` across three topics (`sessions`, `teams`, `session/<id>`), macOS view models sleep in `2,000 ms` polling loops without event streams, `TeamOutbox` caps `stored.outbox` at `2,000` evictable events, and remote mutation callers can retry after `delivery-unknown` without first reconciling authoritative host state.

This specification defines four coordinated contracts that cut redundant polling and close retry and outbox hazards while preserving every storage, lock-order, and honesty invariant in `PRODUCT.md`, `docs/adr/0002-remote-encrypted-channel-and-sync-contracts.md`, `docs/adr/0016-wave3-per-entity-orchestration-queues.md`, and `docs/adr/0017-host-eval-evidence-outcome-routing-invariants.md`.

1. **Three-tier durability separation (`teams/<runId>.sealed`, synchronous `EventOutbox` projectors, and `DurableEffectQueue`)**. `teams/<runId>.sealed` together with `stored.outbox` remains the single atomic commit point for run transitions. The host never dual-writes SQLite during a `.sealed` commit. `EventOutbox.registerProjector` stays strictly synchronous inside `EvidenceTx` for `configurations`, `outcomes`, `routing`, `verdicts`, and deterministic host-entry Blackboard mirroring. `LinearService` (`packages/host/src/linear.ts`) retains its independent `.sealed` delivery authority. Required external deliveries never route solely through the evictable `2,000`-event `stored.outbox`, where `ledger.gap` records only a dropped count. New required asynchronous external effects use a non-evictable `DurableEffectQueue` contract with bounded per-scope fairness, `Defer` and `Release` outcomes that do not burn attempts, and structured lag and outcome counters (`done`, `retry`, `deferred`, `released`, `failed`, `exhausted`, and `outbox_age_seconds`). Reconstructible projections such as `FeedProjector` refresh asynchronously from change hints while preserving the `2,000 ms` projection reuse rule on `GET /api/feed/status`, `GET /api/feed/search`, and cursor-paginated `GET /api/feed/timeline` (`packages/host/src/feed-routes.ts#L126-L130`).
2. **Nonblocking post-commit `WorkChangeBus`**. Host writers emit coalesced invalidation hints strictly after durable `.sealed` or `EvidenceStore` commits return. `WorkChangeBus.publish` executes in `O(1)` memory updates, schedules a detached microtask drain with bounded macrotask yields, and never awaits listeners inside `KeyedQueue` or `EvidenceStore.write`. This rule preserves the acyclic lock order (`routine:${id} -> project:${projectId} -> goalId`, `goalId -> teamId`, `missionId -> teamId`, `runId -> project:${projectId}`). Periodic reconciliation timers remain active for deadlines, detached workers, child process exits, `cmux` sessions, external APIs, and missed hints. Timer intervals change only after falsifiable benchmarks measure CPU, SQLite reads, and commit-to-frame latency.
3. **Versioned multi-topic `LiveFeed` v2 across host, remote, mobile, and macOS**. `LiveFeed` expands beyond `sessions`, `teams`, and `session/<id>` to serve `goals`, `missions`, `mission/<id>/progress`, and `blackboard/<runId>`. Project signals remain off the remote allowlist. Protocol version negotiation coordinates `GET /api/me` (`capabilities.liveEvents = 2`), `GET /api/events` (`packages/host/src/server.ts`), `packages/host/src/remote-access.ts`, `packages/remote/src/protocol.ts`, `packages/remote/src/index.ts`, `apps/mobile/src/api/client.ts`, `apps/mobile/src/api/useLive.ts`, and `apps/macos/Sources/InfiniteCore/RemoteClient.swift`. Clients replace scalar `Math.min` cursor aggregation with per-topic `LiveCursorMap` tokens, fall back to v1 against unpatched hosts without tripping `remote-access.ts` socket teardown, enforce subscribe-before-snapshot ordering, recheck device and authority generations on every frame delivery, and recover cleanly from `resync`, `buffer-limit`, and EOF events.
4. **Broker-style operation correlation and mandatory reconciliation**. Externally consequential mutations separate stable logical `operationId` values from per-WebSocket monotonic frame `RemoteRequest.id` counters. Clients freeze normalized request bytes and canonical digests in `PreparedOperation` before dispatch. Hosts persist `(scope, operationId) -> requestDigest`, replay recorded outcomes on matching retries, reject mismatched reuse with `409` (`code: "request-conflict"`), and attach `{ operationId, action, target, replayed }` correlation metadata to responses. Clients validate response identity against `PreparedOperation` and pair every `delivery-unknown` or indeterminate outcome with an authoritative reconciliation read before permitting replay.

## Baseline observations on `origin/main` (`0ac5a92b`)

Static inspection of `origin/main` (`0ac5a92b`) establishes seven concrete baseline facts that constrain this design.

First, `TeamService.save` (`packages/host/src/teams.ts#L283-L291`) commits `teams/<runId>.sealed` via `writeSealed` with `stored.outbox` embedded inside the sealed payload, then best-effort calls `this.flushOutbox(stored)` and `this.mirrorEntries(stored.run)`. When `EvidenceStore` is unavailable or busy across more than `MAX_OUTBOX_EVENTS = 2000` emitted events (`packages/host/src/run-events.ts#L5`), `TeamOutbox.emit` (`packages/host/src/team-outbox.ts#L98-L101`) shifts the oldest event off `stored.outbox` and increments `stored.ledgerGap.dropped`. When `EvidenceStore` recovers, `TeamOutbox.flushOutbox` (`packages/host/src/team-outbox.ts#L161-L165`) emits a single `ledger.gap` event containing `{ dropped: gap.dropped }` and `[gap.firstAt]` as its key part. That gap record preserves loss accounting for analytics projectors while discarding the dropped event payloads.

Second, `EventOutbox` (`packages/host/src/evidence/outbox.ts#L40-L227`) writes accepted events into `run_events` inside one `EvidenceStore.tryWrite` transaction and advances each registered `EventProjector` synchronously in its own `EvidenceTx` page (`DEFAULT_PAGE = 500`). `EventOutbox.advanceProjector` (`packages/host/src/evidence/outbox.ts#L186-L222`) rejects any `PromiseLike` return from `project(tx, event)` and permanently blocks a projector for the process lifetime on `"definition-changed"` or `"cursor-ahead"`. `packages/host/src/server.ts#L266-L281` registers `configurationProjector`, `routingProjector`, `verdictProjector`, and `outcomeProjector` on `EventOutbox`, and runs a `60,000 ms` fallback `advanceOutbox` timer (`packages/host/src/server.ts#L2044`).

Third, `LinearService` (`packages/host/src/linear.ts#L127-L175,L455-L600`) stores independent non-evictable `.sealed` files under `linear/<kind>-<id>.sealed` and runs a `500 ms` `pump()` timer (`packages/host/src/linear.ts#L386`). Each file persists deterministic issue creation UUIDs (`stored.create.id`), pre-send `attempted` flags, up to `256` undelivered comments (blocking the run at `packages/host/src/linear.ts#L198-L201` if exceeded instead of dropping evidence), up to `4,096` pruned `deliveredComments` keys, `retitleSent` records, and `labelVersion` state.

Fourth, `FeedSubsystem` (`packages/host/src/feed-routes.ts#L112-L132`) runs `await feed.sync(reuseProjection ? 2000 : 0)` synchronously on every `GET /api/feed/*` request except `GET /api/feed/spaces`. Only `/status`, `/search`, and `/timeline` with a defined `req.query.cursor` pass `maxAgeMs = 2000`. Initial `/timeline` loads, `/opportunities`, `/posts/:id`, `/profiles`, `/profiles/:id`, and `/notifications` pass `0` and invoke `FeedProjector.sync` (`packages/host/src/feed-projector.ts#L283-L359`), which calls `manager.list({ includeFullMessage: true })`, `readDecisionQueue`, `teams.list()`, `goals.list()`, `missions.list()`, and `blackboard.list()` across recent runs.

Fifth, fixed timers drive host orchestration and live streaming even when no local or external work changes:
- `TeamService.start` (`packages/host/src/teams.ts#L694`): `500 ms`
- `GoalService.start` (`packages/host/src/goals.ts#L558`): `500 ms`
- `MissionService.start` (`packages/host/src/missions.ts#L572`): `500 ms`
- `HandoffService.start` (`packages/host/src/handoffs.ts#L118`): `500 ms`
- `LinearService.start` (`packages/host/src/linear.ts#L386`): `500 ms`
- `RoutineService.start` (`packages/host/src/routines.ts#L276`): `1,000 ms`
- `LiveFeed` (`packages/host/src/live.ts#L46`): `750 ms` while at least one subscriber is connected

Note also that `MissionService.save` (`packages/host/src/missions.ts#L211-L213`) currently invokes `this.listeners` synchronously inside `save()` while holding the per-mission `KeyedQueue` slot. Extending that synchronous listener pattern across services would risk lock-order inversions and nested SQLite writes.

Sixth, `LiveFeed` (`packages/host/src/live.ts#L4`) supports only `"sessions" | "teams" | "session/${string}"`, and topic validation is duplicated independently across four files:
- `packages/host/src/server.ts#L1408-L1411` (`GET /api/events`)
- `packages/host/src/remote-access.ts#L188-L198` (`parseEventsCommand`)
- `packages/remote/src/index.ts#L302-L306` (`createRemoteClient.openEvents`)
- `apps/mobile/src/api/useLive.ts#L33,L40` (`subscribeShared`, which aggregates every consumer sharing a topic set into a single scalar `Math.min(...consumers.map(c => c.after()))`)

In `packages/host/src/remote-access.ts#L473-L502`, `receive()` calls `parseEventsCommand(value)` inside a `try ... catch { close(); }` block. Sending an unrecognized `events-open` field or topic to an unpatched `0ac5a92b` host throws inside `parseEventsCommand` and terminates the entire encrypted WebSocket channel rather than rejecting only the subscription request. Meanwhile, on macOS, `apps/macos/Sources/InfiniteCore/RemoteClient.swift#L180-L208` implements `openTerminal` and HTTP `request` multiplexing without `openEvents`, and `RemoteHandshake.accept` (`apps/macos/Sources/InfiniteCore/RemoteCipher.swift#L22-L35`) does not distinguish `0ac5a92b`'s plaintext `Refusal` frame (`packages/remote/src/protocol.ts#L24,L128-L131`) from a malformed `ServerHello`. `AppModel.swift#L262`, `TeamModel.swift#L328`, `MissionModel.swift#L239`, and `SessionModel.swift#L196` each poll every `2,000 ms` via `Task.sleep`.

Seventh, mutation idempotency and uncertain-delivery handling are fragmented across clients and host stores. `TeamService` (`packages/host/src/teams.ts#L530-L553`), `GoalService` (`packages/host/src/goals.ts#L219-L263`), and `MissionService` (`packages/host/src/missions.ts#L261-L361`) reject mismatched `requestId` reuse with `409` `code: "request-conflict"`, whereas `FeedEngine` and `FeedSpaces` (`packages/host/src/feed-engine.ts#L688`, `packages/host/src/feed-spaces.ts#L84`) return `409` `code: "request-id-conflict"`. Client transports return `code: "delivery-unknown"` on mid-flight disconnects or timeouts (`packages/host/src/remote-access.ts#L457`, `packages/remote/src/index.ts#L96`, `apps/macos/Sources/InfiniteCore/RemoteClient.swift#L147,L234,L241,L333`), yet `TeamModel.swift#L502-L505` and `MissionModel.swift#L368-L371` offer an immediate retry of the unconfirmed request without first reading the authoritative team or mission state, and client RPC wrappers do not verify that a `2xx` response correlates to the requested logical operation and target entity.

## System architecture and invariants

```mermaid
flowchart TD
  subgraph Writers["Authoritative host writers"]
    TS["TeamService (teams/<runId>.sealed + stored.outbox)"]
    GS["GoalService (goals/<goalId>.sealed)"]
    MS["MissionService (missions/<missionId>.sealed)"]
    ES["EvidenceStore (single-writer SQLite)"]
    LS["LinearService (linear/<kind>-<id>.sealed)"]
  end

  subgraph SyncProj["Synchronous EvidenceTx projectors"]
    EO["EventOutbox (run_events -> projector_cursors)"]
    PR["configurations / outcomes / routing / verdicts"]
    BB["Blackboard (entries + entry_changes)"]
  end

  subgraph AsyncEffects["Async effects and projections"]
    DEQ["DurableEffectQueue (durable_effects + EffectWorker)"]
    FP["ProjectionRefreshController (FeedProjector)"]
  end

  subgraph Live["Nonblocking hints and LiveFeed v2"]
    WCB["WorkChangeBus (post-commit coalesced microtask)"]
    LF["LiveFeed v2 (subscribe-before-snapshot + auth recheck)"]
    RA["GET /api/events + remote-access.ts"]
    CL["Phone (useLive v2) / Mac (RemoteClient + LiveCoordinator) / CLI"]
  end

  TS -->|"1. Atomic writeSealed"| EO
  EO -->|"2. Sync EvidenceTx"| PR
  TS -->|"2b. Reconstructible host mirror"| BB
  ES -->|"Same EvidenceTx enqueue"| DEQ
  TS -->|"Post-commit publish (no await)"| WCB
  GS -->|"Post-commit publish (no await)"| WCB
  MS -->|"Post-commit publish (no await)"| WCB
  BB -->|"Post-commit publish (no await)"| WCB
  WCB -->|"Wake"| LS
  WCB -->|"Wake"| DEQ
  WCB -->|"Wake"| FP
  WCB -->|"Dirty topic wake"| LF
  LF -->|"SSE update / resync / close"| RA
  RA -->|"Encrypted events-event / events-resync"| CL
```

### Preserved product and architecture invariants

1. **No direct agent-to-agent chat**: `WorkChangeBus` and `LiveFeed` v2 transport host state invalidations and host-filtered snapshots to host services and paired owner, controller, and viewer clients. Agent workers never subscribe to `WorkChangeBus` or `LiveFeed` (`PRODUCT.md`).
2. **No host-inferred completion or self-approved permissions**: Change hints, outbox outcomes, and operation correlation receipts record transport and persistence facts only. They never mark a Goal achieved, mark a Linear issue Done, or approve a provider permission (`PRODUCT.md`).
3. **Single atomic commit per authority**: `teams/<runId>.sealed` owns run state transitions; `goals/<goalId>.sealed` owns goal state; `missions/<missionId>.sealed` owns mission state; `linear/<kind>-<id>.sealed` owns Linear tracking state; `EvidenceStore` owns SQLite tables under `BEGIN IMMEDIATE`. No code path opens a two-phase commit across `.sealed` files and SQLite inside `TeamService.save`.
4. **Zero prose comments in production TypeScript**: Implementation files under `packages/host/src/` and `packages/remote/src/` must contain zero prose comments to pass `scripts/check-comments.mjs`; durable design rationale belongs in `docs/adr/`.

### Non-goals

- Replacing `EvidenceStore`'s synchronous `node:sqlite` writer with an external broker such as Redis or Postgres.
- Exposing project signals (`/api/projects/:id/signals`) over remote `LiveFeed` streams.
- Changing outer remote handshake cryptography (`infinite-remote-v2` X25519 forward secrecy is specified separately in `docs/superpowers/specs/2026-12-29-remote-v2-forward-secrecy-design.md`).
- Inferring dead Sprite worker ownership from wall-clock timers or missed heartbeats (`docs/superpowers/specs/2026-12-29-sprite-cost-containment-design.md`).

## Contract 1: Authoritative outbox, synchronous projectors, and non-evictable external effects

### Durability boundary classification

Every side effect or derived view triggered by host state transitions belongs to exactly one of four classes.

| Class | Authoritative commit point | Eviction rule under outage | Execution model | Concrete Infinite consumers |
| --- | --- | --- | --- | --- |
| Sealed run event stream | `teams/<runId>.sealed` (`stored.outbox`, max `2,000` items) | Oldest events evict into `stored.ledgerGap` (`ledger.gap` count event) | Flushed idempotently by `key_hmac` into `run_events` | `EventOutbox` input stream |
| Synchronous evidence projectors | `EvidenceStore` `BEGIN IMMEDIATE` (`run_events` + target table + `projector_cursors`) | Non-evictable once in `run_events`; `deleteRun` increments `projector_cursors.lost` | Synchronous `project(tx, event)` (`PromiseLike` forbidden); blocks on cursor or definition mismatch | `configurationProjector`, `outcomeProjector`, `routingProjector`, `verdictProjector` |
| Reconstructible state projections | Source `.sealed` records and `EvidenceStore` tables | Safe across `stored.outbox` eviction because full state reconstructs from authoritative records | Synchronous (`Blackboard.mirrorRun`) or debounced async worker with `Defer` and lag metrics (`FeedProjector`) | `Blackboard` host-entry mirror (`64` per pass), `FeedProjector`, `MissionProgressService` |
| Required external effects | Independent `.sealed` record (`linear/<kind>-<id>.sealed`, `run.publication`, `stored.deliveryAttempt`) or transactional `durable_effects` row | **Never evictable**; capacity exhaustion blocks new admissions or marks entity `blocked` with explicit reason | Async worker with lease margin, exponential jittered retry, `Defer`, `Release`, authority recheck, and reconciliation | `LinearService`, `TeamPublisher`, `RelayDelivery`, future outbound webhooks and notifications |

### Preserving `teams/<runId>.sealed`, `EventOutbox`, and `LinearService`

1. **`teams/<runId>.sealed` commit path**: `TeamService.save(stored)` (`packages/host/src/teams.ts#L283-L291`) continues to write `teams/<runId>.sealed` atomically via `writeSealed`, then invokes `this.flushOutbox(stored)`, `this.mirrorEntries(stored.run)`, and post-commit `this.changeBus?.publish(...)`. If `EvidenceStore` is locked or unavailable (`SQLITE_BUSY` after `250 ms` or disk error), `writeSealed` remains committed, `stored.outbox` retains pending events for later flush, and `entryBacklog` retains `run.id` for `drainEntries()`.
2. **Synchronous `EventOutbox` boundary**: `EventOutbox.registerProjector` (`packages/host/src/evidence/outbox.ts#L51-L78`) remains closed to asynchronous handlers, network I/O, child processes, and timers. Deterministic host-entry Blackboard mirroring (`packages/host/src/evidence/blackboard.ts#L453-L538`) continues to derive `hostEntrySources(run)` directly from the saved `TeamRun` record (mirroring up to `MIRROR_BATCH = 64` entries per save and writing `entry_changes` inside the same `EvidenceTx` when `changes === 1`, coordinated with `docs/superpowers/specs/2026-12-29-blackboard-reconciliation-design.md`). Because `hostEntrySources(run)` reads `TeamRun` state rather than `stored.outbox`, a `2,000`-event `stored.outbox` overflow never drops host Blackboard entries.
3. **`LinearService` independent authority**: `LinearService` (`packages/host/src/linear.ts`) never consumes `stored.outbox` or `run_events`. `GoalService` and `TeamService` continue to push authoritative snapshots into `linear.updateGoal` and `linear.updateTeam`, which persist `linear/<kind>-<id>.sealed` directly. To eliminate unnecessary `500 ms` idle latency when `LinearService.save(stored)` writes a new comment, retitle, label intent, or issue registration (`packages/host/src/linear.ts#L160-L166`), `LinearService` subscribes to its own post-save wake trigger (and `WorkChangeBus` `team` and `goal` hints) to schedule an immediate nonblocking `pump()` when `Date.now() >= this.retryUntil` and `!this.pumping`, while retaining its periodic timer for `retryUntil` expiry and `30 s` / `10 min` issue freshness checks.

### Non-evictable `DurableEffectQueue` contract

Modeled on Block Buzz's SQL-free `buzz-outbox` engine ([`crates/buzz-outbox/src/lib.rs#L1-L135`](https://github.com/block/buzz/blob/ec6cdf1e2d32d63215cdcd57dd18696476e08d03/crates/buzz-outbox/src/lib.rs#L1-L135), [`crates/buzz-outbox/src/policy.rs#L24-L148`](https://github.com/block/buzz/blob/ec6cdf1e2d32d63215cdcd57dd18696476e08d03/crates/buzz-outbox/src/policy.rs#L24-L148), and [`crates/buzz-outbox/src/worker.rs#L33-L400`](https://github.com/block/buzz/blob/ec6cdf1e2d32d63215cdcd57dd18696476e08d03/crates/buzz-outbox/src/worker.rs#L33-L400)), Infinite adds `packages/host/src/evidence/effect-outbox.ts` (`EvidenceModule` name `"effect-outbox"`, version `1`) for required asynchronous effects whose authoritative state lives in `EvidenceStore` or bridges from non-evictable `.sealed` intent slots.

#### Enqueue durability rule

A required external effect enters `durable_effects` through one of two non-evictable paths:
- **SQLite-authored state**: The caller invokes `effectOutbox.enqueueInTx(tx, item)` inside the exact `EvidenceTx` that commits the domain state transition.
- **Sealed-file-authored state**: The caller records a bounded, non-evictable intent entry inside the entity's `.sealed` record before `writeSealed`. If the entity's unconfirmed intent cap is full, the service refuses or blocks the entity under the same rule as `LinearService`'s `256`-comment block cap. Immediately after `writeSealed` and on host startup restore, a bridge call `effectOutbox.syncSealedIntents(intents)` idempotently upserts due rows into `durable_effects` by `(kind, dedup_key_hmac)` and clears the `.sealed` intent slot only after `durable_effects` records terminal completion (`done` or `failed`/`exhausted`) and the `.sealed` receipt is saved.

#### SQLite schema (`effect-outbox` module v1)

Plain columns hold only opaque identifiers, enums, integer millisecond timestamps, attempt counters, and HMAC blind indexes (`EvidenceStore` privacy contract in `docs/adr/0017-host-eval-evidence-outcome-routing-invariants.md`). Effect arguments and error strings live inside AES-256-GCM `encrypted_payload` envelopes sealed with `tx.seal("durable_effects", itemId, sealedPayload)`.

```sql
CREATE TABLE IF NOT EXISTS durable_effects (
  effect_id          TEXT PRIMARY KEY,
  kind               TEXT NOT NULL,
  scope_key          TEXT NOT NULL,
  dedup_key_hmac     TEXT NOT NULL,
  state              TEXT NOT NULL CHECK (state IN ('due', 'claimed', 'done', 'failed', 'exhausted')),
  attempt            INTEGER NOT NULL DEFAULT 0,
  max_attempts       INTEGER NOT NULL CHECK (max_attempts >= 1 AND max_attempts <= 32),
  created_at_ms      INTEGER NOT NULL,
  due_at_ms          INTEGER NOT NULL,
  lease_token        TEXT,
  lease_until_ms     INTEGER,
  finished_at_ms     INTEGER,
  authority_gen      INTEGER NOT NULL DEFAULT 0,
  encrypted_payload  TEXT NOT NULL,
  UNIQUE (kind, dedup_key_hmac)
);

CREATE INDEX IF NOT EXISTS durable_effects_due_by_kind_scope
  ON durable_effects (kind, state, due_at_ms, scope_key);

CREATE INDEX IF NOT EXISTS durable_effects_claimed_lease
  ON durable_effects (kind, state, lease_until_ms)
  WHERE state = 'claimed';

CREATE INDEX IF NOT EXISTS durable_effects_prune
  ON durable_effects (kind, state, finished_at_ms)
  WHERE state IN ('done', 'failed', 'exhausted');
```

#### TypeScript policy, handler, and telemetry interfaces

```ts
import type { AuthorityStamp } from "../authority-stamp.js";
import type { ConformanceTracer } from "../conformance/tracer.js";
import type { EvidenceTx } from "./types.js";

export const MIN_EFFECT_INTERVAL_MS = 100;
export const MIN_EFFECT_LEASE_MS = 5_000;
export const MAX_EFFECT_LEASE_MARGIN_MS = 5_000;
export const MIN_EFFECT_DEFER_MS = 1_000;
export const EFFECT_SCOPES_PER_TICK = 16;
export const EFFECT_SCANS_PER_TICK = 4;
export const EFFECT_MAX_DUE_SCAN_ROWS = 10_000;
export const EFFECT_MAX_SKIPPED_SCOPES = 256;

export type EffectTerminalCounterOutcome =
  | "done"
  | "retry"
  | "deferred"
  | "released"
  | "failed"
  | "exhausted";

export type EffectLeaseAbandonOutcome = "expired" | "lost";

export type EffectMetricOutcome = EffectTerminalCounterOutcome | EffectLeaseAbandonOutcome;

export type EffectHandlerOutcome =
  | { readonly kind: "done" }
  | { readonly kind: "retry"; readonly error: string; readonly afterMs?: number }
  | { readonly kind: "defer"; readonly afterMs: number }
  | { readonly kind: "fail"; readonly error: string };

export interface EffectPolicy {
  readonly kind: string;
  readonly batch: number;
  readonly leaseMs: number;
  readonly pollIntervalMs: number;
  readonly backoffBaseMs: number;
  readonly backoffMaxMs: number;
  readonly maxAttemptsDefault: number;
  readonly keepDone: boolean;
  readonly doneRetentionMs: number;
  readonly failedRetentionMs: number;
  readonly pruneIntervalMs: number;
  readonly dbBackoffMaxMs: number;
  readonly refusedSkipMs: number;
}

export interface NewDurableEffect<TPayload extends Record<string, unknown> = Record<string, unknown>> {
  readonly effectId?: string;
  readonly kind: string;
  readonly scopeKey: string;
  readonly dedupKey: string;
  readonly maxAttempts?: number;
  readonly dueAtMs?: number;
  readonly authority?: AuthorityStamp;
  readonly payload: TPayload;
}

export interface ClaimedDurableEffect<TPayload extends Record<string, unknown> = Record<string, unknown>> {
  readonly effectId: string;
  readonly kind: string;
  readonly scopeKey: string;
  readonly attempt: number;
  readonly maxAttempts: number;
  readonly createdAtMs: number;
  readonly claimedAtMs: number;
  readonly leaseToken: string;
  readonly leaseUntilMs: number;
  readonly deadlineMs: number;
  readonly authority?: AuthorityStamp;
  readonly payload: TPayload;
}

export interface EffectTickReport {
  readonly claimed: number;
  readonly done: number;
  readonly retried: number;
  readonly deferred: number;
  readonly released: number;
  readonly failed: number;
  readonly exhausted: number;
  readonly expired: number;
  readonly lost: number;
  readonly more: boolean;
}

export interface EffectTelemetrySnapshot {
  readonly itemsTotal: Readonly<Record<string, Readonly<Record<EffectMetricOutcome, number>>>>;
  readonly ageSeconds: Readonly<Record<string, {
    readonly count: number;
    readonly p50: number;
    readonly p95: number;
    readonly p99: number;
    readonly max: number;
  }>>;
}

export interface EffectHandler<TPayload extends Record<string, unknown> = Record<string, unknown>> {
  admitScope?(scopeKey: string): boolean;
  handle(item: ClaimedDurableEffect<TPayload>, signal: AbortSignal): Promise<EffectHandlerOutcome>;
}

export interface DurableEffectOutbox {
  enqueueInTx<TPayload extends Record<string, unknown>>(
    tx: EvidenceTx,
    item: NewDurableEffect<TPayload>,
  ): { readonly effectId: string; readonly inserted: boolean };
  registerWorker<TPayload extends Record<string, unknown>>(
    policy: EffectPolicy,
    handler: EffectHandler<TPayload>,
    options?: { readonly tracer?: ConformanceTracer },
  ): EffectWorkerHandle;
  telemetry(): EffectTelemetrySnapshot;
}

export interface EffectWorkerHandle {
  wake(): void;
  tick(): Promise<EffectTickReport>;
  close(): Promise<void>;
}
```

#### Worker execution, fairness, lease, and backoff semantics

1. **Per-scope fairness and refused-scope skipping**: Each `tick()` scans at most `EFFECT_MAX_DUE_SCAN_ROWS = 10,000` due rows (`state = 'due' AND due_at_ms <= nowMs`, plus expired `'claimed'` rows whose `lease_until_ms <= nowMs`), groups them by `scope_key`, orders scopes by their oldest `due_at_ms`, and selects up to `EFFECT_SCOPES_PER_TICK = 16` scopes outside `skippedScopes`. Each selected scope receives an equal share `max(1, floor(batch / scopes.length))` bounded by remaining `budget`. If `handler.admitScope(scopeKey)` returns `false` (for example, project halted or scope gate draining), the worker skips that `scope_key` for `max(refusedSkipMs, pollIntervalMs * 2)` (default `60,000 ms`, capped at `256` entries) and rescans up to `EFFECT_SCANS_PER_TICK = 4` times so one halted project's backlog never hides due items for other projects.
2. **Expired-claim accounting and `maxAttempts` rule**: Reclaiming a row whose `state = 'claimed'` and `lease_until_ms <= nowMs` increments `expired` telemetry first. If `attempt >= max_attempts`, the claim transition moves the row directly to `state = 'exhausted'` and increments `exhausted` without invoking `handler.handle`. Because a process crash or full-lease stall consumes one claim attempt (matching the warning in [`crates/buzz-outbox/src/lib.rs#L12-L16`](https://github.com/block/buzz/blob/ec6cdf1e2d32d63215cdcd57dd18696476e08d03/crates/buzz-outbox/src/lib.rs#L12-L16)), policies for at-least-once handlers must set `maxAttemptsDefault >= 2`; any single-attempt (`maxAttempts = 1`) effect must provide an authoritative reconciliation handler rather than assuming non-execution on lease expiry.
3. **Lease margin and pre-start release**: Every claim computes `leaseMarginMs = Math.min(MAX_EFFECT_LEASE_MARGIN_MS, Math.max(1, Math.floor(leaseMs / 10)))` and `deadlineMs = claimedAtMs + leaseMs - leaseMarginMs`. If the worker is shutting down or `Date.now() >= deadlineMs` before `handler.handle` starts, the worker finishes the claim as `Release` (`state = 'due'`, `due_at_ms = nowMs`, **without incrementing `attempt`**) and records `outcome = "released"`. While running, an `AbortController` aborts at `deadlineMs`. A handler that exceeds `deadlineMs` resolves to `{ kind: "retry", error: "handler-lease-timeout" }` while the worker still holds the lease, which prevents split-brain finishes (`Finished::Lost`). If `lease_token` no longer matches at finish time, the finish is rejected and counted as `"lost"`.
4. **`Defer` vs `Retry` vs `Fail`**:
   - `done`: transitions to `state = 'done'` (`finished_at_ms = nowMs`) when `keepDone` is `true` (retaining `dedup_key_hmac` until `doneRetentionMs` elapses), or deletes the row immediately when `keepDone` is `false`. Increments `outbox_items_total{kind, outcome="done"}`.
   - `defer`: transitions back to `state = 'due'` with `due_at_ms = nowMs + Math.max(afterMs, policy.pollIntervalMs, MIN_EFFECT_DEFER_MS)` and **leaves `attempt` unchanged**. Increments `outbox_items_total{kind, outcome="deferred"}`. `Defer` items do not set `report.more = true`, so deferred rows never cause hot-loop rescans.
   - `retry`: increments `attempt = attempt + 1`. If `attempt >= maxAttempts`, transitions to `state = 'exhausted'` (`finished_at_ms = nowMs`) and increments `outcome = "exhausted"`. Otherwise transitions to `state = 'due'` with `due_at_ms = nowMs + (afterMs ?? retryDelayMs(effectId, attempt))` and increments `outcome = "retry"`. `retryDelayMs` computes `delay = Math.min(backoffMaxMs, backoffBaseMs * 2 ** Math.min(31, Math.max(0, attempt - 1)))` and scales deterministically into `[delay / 2, delay]` using the lower 32 random hex bits of UUID `effectId` (`half + Math.floor(half * (low32 / 0xffffffff))`, as in [`crates/buzz-outbox/src/policy.rs#L117-L148`](https://github.com/block/buzz/blob/ec6cdf1e2d32d63215cdcd57dd18696476e08d03/crates/buzz-outbox/src/policy.rs#L117-L148)).
   - `fail`: transitions immediately to `state = 'failed'` (`finished_at_ms = nowMs`), retains the sealed diagnostic token until `failedRetentionMs`, and increments `outcome = "failed"`.
5. **Queue-age telemetry**: When each row is claimed, the worker computes `ageSeconds = Math.max(0, (claimedAtMs - createdAtMs) / 1000)` and records it in a bounded rolling histogram per `kind` (`outbox_age_seconds`), surfaced alongside `outbox_items_total` in `EvidenceStore.describe()` (`/api/evidence/status`).

### Reconstructible `FeedProjector` refresh and the `2,000 ms` reuse rule

`FeedProjector` (`packages/host/src/feed-projector.ts`) projects reconstructible host state into `FeedStore`. It does not require rows in `durable_effects`, yet it benefits directly from `WorkChangeBus` wakeups, `Defer` semantics, and lag/outcome telemetry (`kind = "feed.projection"`).

1. **Exact preservation of `packages/host/src/feed-routes.ts#L126-L130`**:
   - `GET /api/feed/spaces` continues to bypass `feed.sync`.
   - `GET /api/feed/status`, `GET /api/feed/search`, and `GET /api/feed/timeline` when `req.query.cursor !== undefined` continue to call `await feed.sync(2000)` and reuse any completed projection less than `2,000 ms` old (`performance.now() - this.lastSyncAt < 2000`).
   - All other `GET /api/feed/*` routes (`GET /api/feed/timeline` without `cursor`, `/opportunities`, `/posts/:id`, `/profiles`, `/profiles/:id`, `/notifications`) continue to call `await feed.sync(0)` so a read immediately after a mutation never observes stale feed state.
2. **Background hint-driven pre-projection (`ProjectionRefreshController`)**:
   - `FeedEngine` subscribes to `WorkChangeBus` topics `sessions`, `session`, `teams`, `team`, `goals`, `goal`, `missions`, `mission`, `blackboard`, and `decisions`.
   - Each matching batch records `dirtyWorkGeneration = batch.generation` and schedules a background coalesced `sync(0)` after a `75 ms` debounce whenever the feed store is available and not shutting down.
   - If `FeedStore` is temporarily unavailable or a halt/shutdown fence holds writes, the background refresh records `outcome = "deferred"` with `MIN_EFFECT_DEFER_MS = 1_000` backoff without burning failure budgets; successful background syncs record `outcome = "done"` and `outbox_age_seconds{kind="feed.projection"}` measured from the oldest unprojected `WorkChangeBus` dirty timestamp.
   - **Generation-fenced short-circuit on `feed.sync(0)`**: `FeedEngine` tracks `syncedWorkGeneration` alongside `lastSyncAt` and `cmuxEnabled`. When `feed.sync(0)` runs, if `!this.projection && this.syncedWorkGeneration === bus.generation && (!this.cmuxEnabled || performance.now() - this.lastSyncAt < 500)`, `feed.sync(0)` returns immediately without re-scanning every session directory, because no host entity, session, decision, or Blackboard entry has committed since the completed projection (and external `cmux` state is bounded to `500 ms`). Any post-commit `WorkChangeBus` publication increments `bus.generation` synchronously inside `publish()`. As a result, an immediate client `GET /api/feed/timeline` after a mutation always observes `syncedWorkGeneration < bus.generation` and runs `project()` synchronously before responding.

## Contract 2: Nonblocking post-commit `WorkChangeBus`

### Acyclic lock-order and transaction invariants

Per `docs/adr/0016-wave3-per-entity-orchestration-queues.md` and `packages/host/src/evidence/store.ts#L197-L199`, the host enforces five concurrency rules:

1. `RoutineService -> Project -> GoalService`: `routine:${id} -> project:${projectId} -> goalId`.
2. `GoalService -> TeamService`: `goalId -> teamId` (`TeamService` never acquires `GoalService` queues).
3. `MissionService -> TeamService`: `missionId -> teamId` (`TeamService` never awaits `MissionService` queues while holding `runId`).
4. `TeamService -> Project`: `runId -> project:${projectId}` (no `project:${projectId}` task acquires `runId`).
5. Non-reentrant `KeyedQueue` and non-nested `EvidenceStore.write`: awaiting `enqueue(k, ...)` inside `enqueue(k, ...)` deadlocks; calling `evidence.write(...)` inside an active `EvidenceTx` throws `EvidenceError("nested-write")`.

To keep all five invariants intact by construction, `WorkChangeBus` enforces three rules:
- **Post-commit call sites only**: Writers call `bus.publish(hint)` strictly after `writeSealed(...)` returns or after `evidence.write(...)` / `evidence.tryWrite(...)` returns (`this.activeTx === undefined`). Calling `bus.publish` inside an `EvidenceTx` callback is forbidden; an optional debug guard `assertNoActiveEvidenceTx()` throws in tests if violated.
- **Synchronous `void` return, zero `await`**: `bus.publish(hint)` mutates only the bus's internal `pending` map and monotonic `generation` integer, schedules a microtask if none is scheduled, and returns `void`. No caller ever `await`s `bus.publish`.
- **Migrate `MissionService.onChange` off synchronous in-`save()` execution**: `MissionService.save` (`packages/host/src/missions.ts#L211-L213`) replaces its synchronous `for (const listener of [...this.listeners]) listener(...)` loop inside `save()` with post-`writeSealed` `queueMicrotask` dispatch (or `WorkChangeBus` subscription) so `MissionService` listeners never execute on the synchronous `missionId` queue stack.

### TypeScript contract (`packages/host/src/work-change-bus.ts`)

Like Buzz's nonblocking `retain_topic_key` fallback ([`crates/buzz-pubsub/src/lib.rs#L257-L288`](https://github.com/block/buzz/blob/ec6cdf1e2d32d63215cdcd57dd18696476e08d03/crates/buzz-pubsub/src/lib.rs#L257-L288)), which updates a desired-state map and fires a lossless coalesced `notify_one()` rather than blocking a caller holding a lifecycle lock, `WorkChangeBus` coalesces bursty mutations by canonical entity key before waking subscribers.

```ts
export type WorkChangeHint =
  | { readonly kind: "sessions" }
  | { readonly kind: "session"; readonly sessionId: string; readonly projectId?: string; readonly seq?: number }
  | { readonly kind: "teams"; readonly projectId?: string }
  | {
      readonly kind: "team";
      readonly runId: string;
      readonly projectId: string;
      readonly revision: number;
      readonly status: string;
      readonly goalId?: string;
      readonly missionId?: string;
    }
  | { readonly kind: "goals"; readonly projectId?: string }
  | { readonly kind: "goal"; readonly goalId: string; readonly projectId: string; readonly revision: number; readonly status: string }
  | { readonly kind: "missions"; readonly groupId?: string }
  | { readonly kind: "mission"; readonly missionId: string; readonly groupId: string; readonly revision: number; readonly status: string }
  | { readonly kind: "blackboard"; readonly runId: string; readonly missionId?: string; readonly changeSeq?: number }
  | { readonly kind: "decisions" }
  | { readonly kind: "signals"; readonly projectId: string; readonly seq: number }
  | {
      readonly kind: "authority";
      readonly scope:
        | "host-halt"
        | "project-halt"
        | "enrollment"
        | "context-self"
        | "context-link"
        | "context-graph"
        | "delegation"
        | "audience-slack"
        | "connector"
        | "device-auth";
      readonly targetId?: string;
      readonly generation: number;
    };

export type WorkChangeKind = WorkChangeHint["kind"];

export interface CoalescedWorkChange {
  readonly key: string;
  readonly hint: WorkChangeHint;
  readonly firstAtMs: number;
  readonly latestAtMs: number;
  readonly count: number;
  readonly generation: number;
}

export interface WorkChangeBatch {
  readonly fromGeneration: number;
  readonly generation: number;
  readonly flushedAtMs: number;
  readonly changes: readonly CoalescedWorkChange[];
  readonly overflowed: boolean;
}

export type WorkChangeListener = (batch: WorkChangeBatch) => void;

export interface WorkChangeSubscriptionOptions {
  readonly kinds?: readonly WorkChangeKind[];
}

export class WorkChangeBus {
  private currentGeneration = 0;
  private flushedGeneration = 0;
  private scheduled = false;
  private closed = false;
  private overflowed = false;
  private readonly pending = new Map<string, CoalescedWorkChange>();
  private readonly listeners = new Set<{ kinds: ReadonlySet<WorkChangeKind> | undefined; fn: WorkChangeListener }>();

  get generation(): number {
    return this.currentGeneration;
  }

  publish(hint: WorkChangeHint, nowMs = Date.now()): void {
    if (this.closed) return;
    const nextGen = ++this.currentGeneration;
    const key = changeKey(hint);
    const prior = this.pending.get(key);
    if (!prior && this.pending.size >= 4096) {
      this.overflowed = true;
    } else {
      this.pending.set(key, {
        key,
        hint,
        firstAtMs: prior ? prior.firstAtMs : nowMs,
        latestAtMs: nowMs,
        count: prior ? prior.count + 1 : 1,
        generation: nextGen,
      });
    }
    if (!this.scheduled) {
      this.scheduled = true;
      queueMicrotask(() => this.drain(0));
    }
  }

  subscribe(listener: WorkChangeListener, options?: WorkChangeSubscriptionOptions): () => void {
    const entry = {
      kinds: options?.kinds ? new Set(options.kinds) : undefined,
      fn: listener,
    };
    this.listeners.add(entry);
    return () => {
      this.listeners.delete(entry);
    };
  }

  close(): void {
    this.closed = true;
    this.pending.clear();
    this.listeners.clear();
  }

  private drain(microtaskDepth: number): void {
    if (this.closed) {
      this.scheduled = false;
      return;
    }
    if (this.pending.size === 0 && !this.overflowed) {
      this.scheduled = false;
      return;
    }
    const fromGeneration = this.flushedGeneration + 1;
    const generation = this.currentGeneration;
    this.flushedGeneration = generation;
    const changes = [...this.pending.values()];
    const overflowed = this.overflowed;
    this.pending.clear();
    this.overflowed = false;
    const flushedAtMs = Date.now();

    for (const subscriber of [...this.listeners]) {
      const filtered = subscriber.kinds && !overflowed
        ? changes.filter(item => subscriber.kinds!.has(item.hint.kind))
        : changes;
      if (!overflowed && filtered.length === 0) continue;
      try {
        subscriber.fn({ fromGeneration, generation, flushedAtMs, changes: filtered, overflowed });
      } catch {
      }
    }

    if (this.pending.size > 0 || this.overflowed) {
      if (microtaskDepth + 1 >= 8) {
        setImmediate(() => this.drain(0));
      } else {
        queueMicrotask(() => this.drain(microtaskDepth + 1));
      }
      return;
    }
    this.scheduled = false;
  }
}

function changeKey(hint: WorkChangeHint): string {
  switch (hint.kind) {
    case "sessions":
    case "decisions":
      return hint.kind;
    case "teams":
    case "goals":
      return `${hint.kind}:${hint.projectId ?? "*"}`;
    case "missions":
      return `missions:${hint.groupId ?? "*"}`;
    case "session":
      return `session:${hint.sessionId}`;
    case "team":
      return `team:${hint.runId}`;
    case "goal":
      return `goal:${hint.goalId}`;
    case "mission":
      return `mission:${hint.missionId}`;
    case "blackboard":
      return `blackboard:${hint.runId}`;
    case "signals":
      return `signals:${hint.projectId}`;
    case "authority":
      return `authority:${hint.scope}:${hint.targetId ?? "*"}`;
  }
}
```

### Publisher and subscriber wiring table

| Publisher | Exact post-commit hook site | Emitted `WorkChangeHint` |
| --- | --- | --- |
| `TeamService.save` & `removeRun` | `packages/host/src/teams.ts#L288` after `writeSealed` (when `wrote === true`), and after `.sealed` unlink in `TeamRetention` | `team` (with `goalId`, `missionId`), `teams`, and `decisions` when `run.decisions` or `permissionDecisions` changed |
| `GoalService.save` | `packages/host/src/goals.ts#L131` after `writeSealed` | `goal`, `goals` |
| `MissionService.save` | `packages/host/src/missions.ts#L209` after `writeSealed` | `mission`, `missions`, and `decisions` when `mission.decisions` changed |
| `Blackboard` writes | `packages/host/src/evidence/blackboard.ts` after `store.write` / `store.tryWrite` commits on `insert`, `insertMember`, `withdraw`, `settleSupersedes`, `deleteRun` | `blackboard` (`runId`, `missionId`, `changeSeq`) |
| `Manager` / session state & prompts | After session `meta.sealed` save, worker `input-result`, archive/delete, and `SessionPermissionRequests.observe` transitions | `session`, `sessions`, `decisions` |
| `SignalService.record` / `recordScan` | After `EvidenceStore` signal transaction commits (`packages/host/src/signals/service.ts`) | `signals` (`projectId`, `seq`) (host-internal only) |
| `HaltService`, `PermissionDelegationService`, `RepoEnrollment`, `ProjectContext` | After `.sealed` or config authority mutation commits (per `docs/superpowers/specs/2026-12-29-deferred-authority-fencing-design.md`) | `authority` (`scope`, `targetId`, `generation`) |

Subscribers react exclusively by scheduling bounded asynchronous work on their own queues:
- `GoalService` subscribes to `team` (where `hint.goalId` matches a tracked goal) and `signals` (for standing goals watching `hint.projectId`) and schedules a `25 ms` debounced `enqueue(goalId, () => this.step(stored))` instead of waiting for the full `500 ms` sweep.
- `MissionService` subscribes to `team` (where `hint.missionId` matches a tracked mission) and schedules a `25 ms` debounced `enqueue(missionId, () => this.step(stored))`.
- `RoutineService` subscribes to `signals` and schedules a `50 ms` debounced per-routine wake check while still honoring `wakeMinGapMinutes` and `routineProjectBusy`.
- `LinearService` subscribes to `team` and `goal` and wakes `pump()` when due records exist and `Date.now() >= retryUntil`.
- `LiveFeed` v2 subscribes to all public topics (`sessions`, `session`, `teams`, `team`, `goals`, `goal`, `missions`, `mission`, `blackboard`, `authority`), marks only affected topic keys dirty, and flushes dirty topics after a `25 ms` coalesce window.

### Retained reconciliation timers and falsifiable benchmark gate

`WorkChangeBus` accelerates in-process state propagation; it never replaces authoritative state reads or periodic reconciliation timers. Timers remain mandatory for four physical reasons:
1. **Wall-clock expirations**: `goal.deadlineAt`, `mission.deadlineAt`, `stallMinutes`, `followUp.dueAt`, `blockedHours` expiry, and `retryUntil` rate-limit windows fire purely from elapsed time without a preceding write.
2. **Cross-process and external execution**: Detached session worker PTY activity, OS child process exits, external `cmux` sessions, Fly Sprite execution, GitHub remote refs, and Linear issue edits happen outside the host Node.js process.
3. **Overflow and fault recovery**: If `pending.size >= 4096` sets `overflowed = true` or a transient `EvidenceStore` busy error delays a read, the next periodic sweep reconciles every entity from durable state.

**Timer tuning gate**: Phase 1 ships `WorkChangeBus` while keeping existing orchestration timer intervals (`500 ms` on `teams`, `goals`, `missions`, `handoffs`, `linear`; `1,000 ms` on `routines`) and changing `LiveFeed` so that `goals`, `missions`, `teams`, and `blackboard/<runId>` read only on initial subscribe, dirty hints, and a `5,000 ms` safety reconciliation sweep, while `sessions` and `session/<id>` retain a `750 ms` poll floor whenever live worker or `cmux` sessions exist (stepping down to `5,000 ms` when zero sessions have `status === "running"` or `"starting"` and `cmux` is disabled).

No orchestration service timer (`teams`, `goals`, `missions`, `routines`, `handoffs`) may widen beyond its `0ac5a92b` baseline until a benchmark run on an enrolled cloud runner (`python3 scripts/cloud-check.py -- node scripts/bench-live-bus.mjs`) records all four measurements before and after:
1. **Idle host CPU and event-loop wakeups**: User + system CPU milliseconds per minute (`process.cpuUsage()`) and active timer wakeups over a `120 s` steady-state fixture with `20` settled team runs, `5` standing goals, `2` settled missions, and `2` open `LiveFeed` v2 connections (`7` topics each). Target: at least `60%` reduction in `LiveFeed` snapshot reads and `FeedProjector` syncs during idle windows.
2. **SQLite and filesystem read volume**: `EvidenceStore` `SELECT` invocations per minute and `manager.list()` filesystem reads per minute under both idle steady state and an active `4`-member simulated team run.
3. **Commit-to-SSE wake latency**: p50, p95, and p99 elapsed milliseconds from `TeamService.save`, `GoalService.save`, `MissionService.save`, and `Blackboard.insertMember` completion to `GET /api/events` frame write (`res.write`). Target: p95 at or below `80 ms` (compared to the `375 ms` mean and `750 ms` tail of `0ac5a92b`'s `750 ms` polling loop).
4. **Dropped-hint convergence**: Under `50%` random hint drop and `100%` bus blackout in the seeded simulator, `100%` of due transitions still settle within at most one reconciliation interval with zero invariant violations.

## Contract 3: Versioned multi-topic `LiveFeed` v2 across host, remote, mobile, and macOS

### Topic catalog and remote allowlist boundary

`LiveFeed` v2 centralizes topic parsing and validation in `@infinite/remote/protocol` (`parseLiveTopicV1`, `parseLiveTopicV2`) so `server.ts`, `remote-access.ts`, `packages/remote/src/index.ts`, `apps/mobile`, and `apps/macos` share one authoritative definition.

| Topic | Protocol min version | Allowed roles | Cursor format in `LiveCursorMap` | Update payload (`data`) | Incremental vs snapshot behavior |
| --- | --- | --- | --- | --- | --- |
| `"sessions"` | v1 | `owner`, `controller`, `viewer` | Optional version token (`[A-Za-z0-9_-]{1,128}`) | `{ sessions: SessionRow[], version?: string }` | Full list snapshot on digest change (plus `60 s` keep-fresh resend) |
| `"teams"` | v1 | `owner`, `controller`, `viewer` | None | `{ teams: TeamView[] }` | Snapshot on `team`/`teams` hint; falls back to `resync` (`refetch` in v1) when payload exceeds `128 KiB` |
| `` `session/${uuid}` `` | v1 | `owner`, `controller`, `viewer` | Nonnegative safe integer `seq` | `{ state: SessionDetail, events: { events: LogEvent[], cursor: number, more: boolean } }` | Incremental events `seq > cursor` paired with current `SessionDetail` |
| `"goals"` | v2 | `owner`, `controller`, `viewer` | None | `{ goals: ProductGoalView[] }` | Snapshot on `goal`/`goals` hint or `5 s` reconciliation |
| `"missions"` | v2 | `owner`, `controller`, `viewer` | None | `{ missions: Mission[] }` | Snapshot on `mission`/`missions` hint or `5 s` reconciliation |
| `` `mission/${uuid}/progress` `` | v2 | `owner`, `controller`, `viewer` | `mp1.<gen>.<missionId>.<inst>.<seq>` string (`MissionProgressService`) | `MissionProgressPage` (bounded at `64 KiB` in `packages/host/src/mission-progress.ts#L19`) | Incremental `observations` since cursor; emits `events-resync` when `page.resync.required === true` |
| `` `blackboard/${uuid}` `` | v2 | `owner`, `controller`, `viewer` | Nonnegative integer `headChangeSeq` or `je1.<journalEpoch>.<headChangeSeq>` watermark | `BlackboardLiveWatermark` (`{ runId, journalEpoch, headChangeSeq, visibilityGeneration, deleted?: true }`) | Viewer-safe wakeup watermark (zero entry bodies on shared fan-out); clients call `POST /api/teams/:id/entries/sync` (`spec-blackboard`) with their viewer-bound `checkpoint`, and `events-resync` fires on epoch, visibility, retention, or deletion resets |

**Explicit remote exclusion**: `signals` (`/api/projects/:id/signals`) is intentionally excluded from `LiveTopicV2` and `remote-access.ts`. Project signal payloads remain host-local triggers and direct-HTTP owner/viewer reads until a dedicated remote scoping contract authorizes them.

### Wire schemas across HTTP SSE and `@infinite/remote`

#### 1. Capability advertisement on `GET /api/me` (`packages/host/src/server.ts#L741-L751`)

Unpatched `0ac5a92b` hosts tear down the entire remote WebSocket if a client sends an unrecognized `events-open` shape (`packages/host/src/remote-access.ts#L188-L198,L502`). Clients therefore discover v2 support from `GET /api/me` before sending v2 `events-open` frames:

```ts
export interface MeCapabilitiesV2 {
  readonly liveEvents?: 2;
  readonly operationCorrelation?: 1;
}
```

#### 2. Shared protocol types (`packages/remote/src/protocol.ts`)

`LiveFeed` v2 extends inner event stream commands without changing outer `REMOTE_VERSION = 1` handshake frames (`ClientHello`, `ServerHello`, `Refusal` at `packages/remote/src/protocol.ts#L22-L24`). When `infinite-remote-v2` (`docs/superpowers/specs/2026-12-29-remote-v2-forward-secrecy-design.md`) negotiates outer transport v2, the inner `events-open` and `events-close` payloads omit `token` because device identity binds to the outer handshake; on outer transport v1, `token` remains required and verified per frame.

```ts
export type LiveTopicV1 = "sessions" | "teams" | `session/${string}`;

export type LiveTopicV2 =
  | LiveTopicV1
  | "goals"
  | "missions"
  | `mission/${string}/progress`
  | `blackboard/${string}`;

export type LiveTopicCursor = number | string;
export type LiveCursorMap = Readonly<Record<string, LiveTopicCursor>>;

export type LiveResyncReason =
  | "initial"
  | "lagged"
  | "payload-too-large"
  | "policy-changed"
  | "visibility-changed"
  | "retention-gap"
  | "host-restarted"
  | "entity-deleted"
  | "invalid-cursor";

export type RemoteEventsOpenV1 = {
  type: "events-open";
  id: string;
  token: string;
  topics: LiveTopicV1[];
  after: number;
};

export type RemoteEventsOpenV2 = {
  type: "events-open";
  id: string;
  token: string;
  version: 2;
  topics: LiveTopicV2[];
  cursors?: LiveCursorMap;
};

export type RemoteEventsCommand =
  | RemoteEventsOpenV1
  | RemoteEventsOpenV2
  | { type: "events-close"; id: string; token: string; streamId: string };

export type RemoteEventsEvent =
  | { type: "events-event"; streamId: string; topic: string; data: unknown; cursor?: LiveTopicCursor }
  | { type: "events-resync"; streamId: string; topic: string; reason: LiveResyncReason; cursor?: LiveTopicCursor }
  | { type: "events-closed"; streamId: string; code: number; reason?: string };

const CURSOR_TOKEN = /^[A-Za-z0-9._:-]{1,256}$/;

export function isLiveTopicV1(value: string): value is LiveTopicV1 {
  if (value === "sessions" || value === "teams") return true;
  return value.startsWith("session/") && UUID.test(value.slice("session/".length));
}

export function isLiveTopicV2(value: string): value is LiveTopicV2 {
  if (isLiveTopicV1(value) || value === "goals" || value === "missions") return true;
  if (value.startsWith("blackboard/")) return UUID.test(value.slice("blackboard/".length));
  if (value.startsWith("mission/") && value.endsWith("/progress")) {
    const id = value.slice("mission/".length, -"/progress".length);
    return UUID.test(id);
  }
  return false;
}

export function canonicalLiveTopic<T extends LiveTopicV2>(topic: T): T {
  return topic.toLowerCase() as T;
}

export function isValidLiveCursor(topic: LiveTopicV2, cursor: unknown): cursor is LiveTopicCursor {
  if (topic.startsWith("session/")) {
    return typeof cursor === "number" && Number.isSafeInteger(cursor) && cursor >= 0;
  }
  if (topic.startsWith("mission/")) {
    return typeof cursor === "string" && CURSOR_TOKEN.test(cursor);
  }
  if (topic.startsWith("blackboard/")) {
    return (typeof cursor === "number" && Number.isSafeInteger(cursor) && cursor >= 0)
      || (typeof cursor === "string" && CURSOR_TOKEN.test(cursor));
  }
  if (topic === "sessions") {
    return typeof cursor === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(cursor);
  }
  return false;
}
```

#### 3. HTTP SSE endpoint `GET /api/events` (`packages/host/src/server.ts#L1407-L1464`)

- **Query schema**:
  - `v`: optional `"1"` or `"2"` (defaults to `"1"` when `cursors` is absent and all topics satisfy `isLiveTopicV1`, or `"2"` when `v=2` is supplied; supplying a v2-only topic or `cursors` with `v=1` returns `400` `{ code: "invalid-events-query" }`).
  - `topics`: comma-separated list of `1` to `16` unique canonicalized topics (`isLiveTopicV1` for `v=1`, `isLiveTopicV2` for `v=2`).
  - `after`: optional nonnegative safe integer (v1 compatibility; seeds `session/*` topics not present in `cursors`).
  - `cursors`: optional base64url-encoded UTF-8 JSON object (`max 4,096` chars) mapping a subset of requested `topics` to valid `LiveTopicCursor` values (`isValidLiveCursor`).
- **SSE frame formats**:
  - Initial comment: `: connected\n\n`
  - Heartbeat every `15,000 ms`: `: heartbeat\n\n`
  - Data update (`v=1` and `v=2`): `event: update\ndata: {"topic":"...","data":...,"cursor":...}\n\n` (omitting `cursor` when `v=1`)
  - Resync control frame:
    - When `v=1`: `event: update\ndata: {"topic":"refetch","data":{"topic":"..."}}\n\n` (preserving exact `0ac5a92b` compatibility)
    - When `v=2`: `event: resync\ndata: {"topic":"...","reason":"payload-too-large","cursor":...}\n\n`
  - Terminal stream close: `event: close\ndata: {"reason":"buffer-limit" | "auth-revoked" | "shutting-down"}\n\n`

#### 4. Non-destructive error handling in `packages/host/src/remote-access.ts`

In `packages/host/src/remote-access.ts#L188-L198,L259-L327`:
- Decryption failures, malformed JSON envelopes, token mismatches, and non-monotonic frame IDs (`Number(request.id) <= lastId`) continue to close the peer WebSocket immediately.
- Once a valid `events-open` envelope passes authentication and replay checks (`id`, `token`), semantic validation errors (unsupported `version`, unknown topic, invalid `cursors` entry) return a normal request rejection `reply({ type: "response", id: command.id, status: 400, body: { code: "invalid-events-subscription", error: "..." } })` without closing the peer WebSocket or disrupting concurrent terminals and requests.
- `remote-access.ts` forwards `event: resync` SSE frames as `{ type: "events-resync", streamId: command.id, topic, reason, ...(cursor !== undefined ? { cursor } : {}) }` and preserves `reason` on `{ type: "events-closed", streamId, code, reason }`.

#### 5. Client SDK updates (`packages/remote/src/index.ts`)

`RemoteEventsOptions` adds v2 fields while remaining source-compatible with v1 callers:

```ts
export interface RemoteEventsOptions {
  version?: 1 | 2;
  topics: string[];
  after?: number;
  cursors?: LiveCursorMap;
  onEvent(event: { topic: string; data: unknown; cursor?: LiveTopicCursor }): void;
  onResync?(event: { topic: string; reason: LiveResyncReason; cursor?: LiveTopicCursor }): void;
  onClose(event: { code: number; reason?: string; error?: RemoteError }): void;
}
```

`notifyEventsClosed` (`packages/remote/src/index.ts#L90-L94,L192-L194`) forwards optional `response.reason` (validated as a string up to `160` chars) into `onClose({ code, reason, error })` so clients distinguish `"buffer-limit"` (`1013`) from `"auth-revoked"` and socket drops (`1006`).

### Subscribe-before-snapshot, per-delivery authorization recheck, and overflow recovery

1. **Subscribe-before-snapshot (`dirtyDuringCut` latch)**: Modeled on Buzz's `NIP-AR` live-before-snapshot cut (`crates/buzz-relay/src/handlers/artifact_sync.rs#L1-L80`), `LiveFeed.subscribe` registers the listener in `this.listeners` with a monotonic `subscriptionGeneration`, records its requested per-topic `cursors`, and attaches its `WorkChangeBus` dirty flags **before** starting the initial snapshot read for that listener. Any `WorkChangeBus` batch arriving while an async snapshot or event-page read (`source.sessions()`, `source.session()`, `source.events()`, `source.missionProgress()`, `source.blackboard()`) is in flight sets `listener.dirtyDuringCut.add(topic)`. When the in-flight read finishes and emits, any topic in `dirtyDuringCut` immediately schedules one follow-up read on the next `25 ms` tick so zero state transitions between subscription registration and snapshot completion can be slept through.
2. **Per-delivery authentication and `AuthorityStamp` recheck**:
   - On every frame write in `server.ts#L1447` (`writeFrame`) and `remote-access.ts#L251` (`reply`), the host re-runs `stillAuthenticated()` / `authorized()` and checks that the device token still exists in `config.tokens` with the same `id` and `role`. Device removal or role downgrade immediately closes the stream without delivering the pending frame.
   - Coordinated with `docs/superpowers/specs/2026-12-29-deferred-authority-fencing-design.md`, each listener also records the `AuthorityStamp` active at subscription admission and rechecks current host/project/workspace authority before serializing each topic update. When an `authority` hint or per-delivery check detects a policy or Search Mode visibility generation change on `blackboard/<runId>` (or deletion of a watched `session/<id>`, `mission/<id>/progress`, or `blackboard/<runId>`), `LiveFeed` clears its cached digest for that listener-topic and emits `resync` (`reason: "policy-changed"`, `"visibility-changed"`, or `"entity-deleted"`) before emitting any subsequent frames.
3. **Oversized payload, buffer-overflow, and EOF recovery**:
   - **Single update > `MAX_EVENTS_EVENT_BYTES` (`128 KiB`)**: `LiveFeed` never drops the stream. In v2, it emits `event: resync` with `reason: "payload-too-large"` for that topic and suppresses duplicate `payload-too-large` frames for that topic for `15,000 ms` unless the underlying digest changes again. The client handles `onResync` by running its full HTTP `load()` (which can use `4 MiB` `MAX_RESPONSE_BYTES` or `/api/teams?view=list` and paginated endpoints).
   - **Stream backpressure > `MAX_EVENTS_BUFFERED_BYTES` (`256 KiB`)**: `server.ts` writes `event: close\ndata: {"reason":"buffer-limit"}\n\n` (if buffer room remains, otherwise destroys the HTTP response) and `remote-access.ts` stops only that `streamId` with `events-closed` (`code: 1013`, `reason: "Remote event stream buffer limit exceeded"`). The outer WebSocket and other streams stay intact.
   - **Client recovery**: On `events-closed` (`1000`, `1006`, `1013`) or `45,000 ms` without an event or `: heartbeat`, the client marks the stream down, triggers an immediate authoritative `load()`, switches to fallback polling while disconnected, and reconnects with exponential jittered backoff (`500 ms` to `10,000 ms`) carrying the latest committed per-topic cursors.

### Mobile client upgrade (`apps/mobile/src/api/client.ts` and `apps/mobile/src/api/useLive.ts`)

1. **Per-topic `LiveCursorMap` replacing scalar `Math.min`**:
   - `LiveOptions<T>` in `apps/mobile/src/api/useLive.ts#L105-L115` adds `cursors?: () => LiveCursorMap` and `onResync?: (topic: string, reason: LiveResyncReason) => void`. It retains `after?: () => number` as a legacy wrapper that populates `{ [sessionTopic]: after() }` when `topics` contains a single `session/<id>` topic.
   - `aggregateTopicCursors(topics, consumers)` computes a `LiveCursorMap` per topic:
     - For integer cursors (`session/<id>`): if every consumer watching `topic` supplies a nonnegative integer, set `cursors[topic] = Math.min(...values)`; if any consumer watching `topic` supplies `undefined` or `0`, set `cursors[topic] = 0`.
     - For opaque string tokens (`mission/<id>/progress`, `blackboard/<runId>`): if every consumer watching `topic` supplies the identical non-empty token, set `cursors[topic] = token`; otherwise omit `cursors[topic]` so the host emits an initial snapshot/`resync` that brings the newly mounted consumer current without corrupting existing consumers.
2. **Connection-scoped topic multiplexing under `MAX_EVENTS_STREAMS = 4`**:
   - Instead of opening one SSE stream per distinct `topics.sort().join(",")` tuple (`apps/mobile/src/api/useLive.ts#L33`), `ConnectionLiveMultiplexer` groups active `useLive` consumers per `(connectionKey, token)` into at most `2` shared streams of up to `16` topics each. This cap reserves two free stream slots below `MAX_EVENTS_STREAMS = 4` for screen transitions.
   - Mount and unmount topic changes coalesce over a `40 ms` timer before rotating the shared stream generation (`current.generation++`). That coalescing window stops mount bursts (such as `Inbox` + `useSwarm` + `useTeamBoard` in `apps/mobile/src/features/swarm/useTeamBoard.ts#L14-L37`) from opening redundant streams or exceeding the 4-stream device cap.
   - `useTeamBoard.ts` upgrades its 5,000 ms `posts` `usePoll` (`apps/mobile/src/features/swarm/useTeamBoard.ts#L26-L36`) to `useLiveFeed` over `["teams", "blackboard/" + id]` and removes blind 5 s Blackboard polling on v2 hosts.
3. **Host v1 compatibility fallback**:
   - `client.ts` caches `liveEventsVersion: 1 | 2` per connection from `/api/me` (`me.capabilities?.liveEvents === 2 ? 2 : 1`).
   - When `liveEventsVersion === 1` (or if `/api/me` has not loaded yet), the multiplexer splits requested topics into `v1Topics = topics.filter(isLiveTopicV1)` and `v2OnlyTopics = topics.filter(t => !isLiveTopicV1(t))`. It opens a v1 `events-open` stream only when `v1Topics.length > 0` (passing `after` as the minimum numeric cursor across `session/*` topics) and drives consumers of `v2OnlyTopics` (`goals`, `missions`, `mission/<id>/progress`, `blackboard/<runId>`) through `useLive`'s existing `scheduleFallback` HTTP polling timer. It never sends a v2 `events-open` frame to a v1 host.

### macOS client upgrade (`apps/macos/Sources/InfiniteCore` and `InfiniteDesktop`)

1. **`RemoteHandshake` explicit `Refusal` detection (`apps/macos/Sources/InfiniteCore/RemoteCipher.swift#L22-L35`)**:
   - Before checking `welcome["type"].string == "welcome"`, check `if welcome.object.count == 2, welcome["type"].string == "refused", welcome["version"].int == 1` and throw `DesktopError("This machine does not recognize this device key. Pair this device again.", code: "device-refused", status: 401)` so macOS matches TypeScript `isRefusal` (`packages/remote/src/protocol.ts#L128-L131`) instead of reporting a generic handshake corruption error.
2. **`RemoteClient` event streams (`apps/macos/Sources/InfiniteCore/RemoteClient.swift`)**:
   - Add `eventStreams: [String: @Sendable (JSON) -> Void]`, `earlyLiveEvents: [String: [JSON]]`, and `openingEventStreams: Set<String>` to `OpenChannel` (mirroring `streams`, `earlyEvents`, and `openingStreams` for terminals at `#L23-L25`).
   - Extend `received(_:channelID:)` (`#L180-L208`) to route `"events-event"`, `"events-resync"`, and `"events-closed"` by `streamId`. The receiver buffers up to `32` early frames while `openingEventStreams.contains(stream)` and removes the handler on `"events-closed"`.
   - Extend `disconnect(_:)` (`#L312-L343`) to synthesize `["type": "events-closed", "streamId": id, "code": 1006]` for every open `eventStreams` entry before clearing the dictionary.
   - Add public actor methods on `RemoteClient`:
     - `openEvents(version: Int = 2, topics: [String], after: Int = 0, cursors: [String: JSON] = [:], handler: @escaping @Sendable (JSON) -> Void) async throws -> String`
     - `closeEvents(_ streamID: String) async`
3. **`DesktopLiveCoordinator` and polling step-down (`apps/macos/Sources/InfiniteDesktop`)**:
   - Add a `@MainActor final class DesktopLiveCoordinator` owned by `AppModel` (`apps/macos/Sources/InfiniteDesktop/AppModel.swift#L252-L267`).
   - While `displayVisible` is `true`, `DesktopLiveCoordinator` computes the active topic set from visible routes (`sessions`, `teams`, `goals`, `missions`, plus visible `session/<id>`, `mission/<id>/progress`, and `blackboard/<runId>`), respects `me["capabilities"]["liveEvents"].int >= 2` (filtering to v1 topics against v1 hosts), and coalesces subscription changes over `50 ms`.
   - Incoming `"events-event"` frames update `AppModel` (`sessions`, `teams`, `goals`, `missions`), notify mounted `TeamModel` and `MissionModel` instances directly, and wake `SessionModel.pollChat` immediately when `session/<id>` advances. Incoming `"events-resync"` frames trigger `runPoll(pollGeneration, mode: .forced)` for the affected model.
   - While `DesktopLiveCoordinator.isLive` holds for a model's topic, `AppModel`, `TeamModel`, `MissionModel`, and `SessionModel` widen their background `Task.sleep` loop from `2_000_000_000 ns` (`2 s`) to `15_000_000_000 ns` (`15 s` reconciliation + resource sampling). Each model drops back to `2 s` immediately whenever the stream closes or enters backoff.

## Contract 4: Broker-style operation correlation and mandatory reconciliation

### Separation of transport frame ID and logical `operationId`

Infinite separates two orthogonal identifiers that must never be conflated:
1. **Per-connection transport frame ID (`RemoteRequest.id`)**: Monotonic decimal integer string (`"1"`, `"2"`, ...) scoped to one encrypted `CipherChannel` instance (`packages/remote/src/index.ts#L211-L214`, `packages/host/src/remote-access.ts#L486`). It multiplexes concurrent responses on one socket and prevents ciphertext command replay on that socket. It resets to `"1"` on reconnect.
2. **Logical `operationId` (`UUID`)**: Caller-generated stable UUID (`[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}`, lowercased canonical form) identifying one user or host intent across disconnects, process restarts, and post-reconciliation replays. During rollout, `operationId` aliases the body's `requestId` field (and optional `X-Infinite-Operation-Id` header on endpoints whose legacy body lacked `requestId`); if both `X-Infinite-Operation-Id` and `body.requestId` are present and differ after lowercase canonicalization, the host rejects immediately with `400` `{ code: "invalid-operation-id" }` before executing any handler.

### Client-side `PreparedOperation` and response identity validation

Modeled on Block Buzz's consume-and-freeze `BrokerRequest::prepare() -> PreparedRequest` ([`crates/buzz-sdk/src/broker/mod.rs#L156-L318`](https://github.com/block/buzz/blob/ec6cdf1e2d32d63215cdcd57dd18696476e08d03/crates/buzz-sdk/src/broker/mod.rs#L156-L318)), strict wire envelope reader ([`crates/buzz-sdk/src/broker/wire.rs#L24-L106`](https://github.com/block/buzz/blob/ec6cdf1e2d32d63215cdcd57dd18696476e08d03/crates/buzz-sdk/src/broker/wire.rs#L24-L106)), and parsed-identity correlation ([`crates/buzz-sdk/src/broker/correlate.rs#L18-L91`](https://github.com/block/buzz/blob/ec6cdf1e2d32d63215cdcd57dd18696476e08d03/crates/buzz-sdk/src/broker/correlate.rs#L18-L91)), `@infinite/remote` exports a shared `prepareOperation` and `validateOperationResponse` module (`packages/remote/src/operation.ts`) mirrored in Swift (`apps/macos/Sources/InfiniteCore/PreparedOperation.swift`).

```ts
export type OperationTargetKind =
  | "session"
  | "team"
  | "goal"
  | "mission"
  | "project"
  | "project-group"
  | "feed-post"
  | "feed-opportunity"
  | "feed-space"
  | "permission"
  | "halt"
  | "fuse"
  | "device-push";

export interface OperationTarget {
  readonly kind: OperationTargetKind;
  readonly id: string;
  readonly subresourceId?: string;
}

export interface OperationCorrelation {
  readonly operationId: string;
  readonly action: string;
  readonly target: OperationTarget;
  readonly replayed: boolean;
}

export interface PreparedOperation {
  readonly operationId: string;
  readonly action: string;
  readonly method: "POST" | "PUT" | "DELETE";
  readonly path: string;
  readonly target: OperationTarget;
  readonly requestDigest: string;
  readonly frozenBodyJson: string;
}

export type OperationDisposition<T> =
  | { readonly status: "succeeded"; readonly data: T; readonly correlation: OperationCorrelation }
  | { readonly status: "failed"; readonly httpStatus: number; readonly code: string; readonly message: string }
  | { readonly status: "indeterminate"; readonly code: "delivery-unknown" | "outcome-unknown" | "malformed-correlation"; readonly message: string };
```

#### Normalization and digest rules

1. **Single normalization door**: `prepareOperation` validates `operationId` (canonical lowercase UUID), normalizes `target.id` and `target.subresourceId` (lowercasing UUIDs while preserving case-sensitive slugs like `componentId`), strips `undefined` object keys (omission is the sole representation of optional absence; unexpected `null` in non-nullable fields fails validation before dispatch), sorts keys deterministically via `canonicalJson`, computes `requestDigest = sha256("infinite:op:v1\0" + canonicalJson({ action, method, path, target, body }))`, and freezes `frozenBodyJson`. Every attempt for that logical operation transmits `frozenBodyJson` verbatim without re-reading mutable UI fields.
2. **Closed status/code pairing table**:
   - `failed` (safe proof that zero new domain side effects committed): HTTP `400`, `401`, `403`, `404`, `409` (`request-conflict`, `stale-team-revision`, `stale-decision`, `stale-opportunity`, `stale-target`, `control-busy`, `control-lost`, `prompt-open`), `413` (`request-too-large`), `422`, and `429` (`busy` pre-admission rejection before `forward()`).
   - `indeterminate` (no proof either way; reconciliation mandatory): transport timeout, socket close (`disconnected`, `delivery-unknown`), HTTP `502` (`delivery-unknown`), HTTP `503` when returned mid-operation (`outcome-unknown`), HTTP `504`, HTTP `413` (`response-too-large`, because the host executed the request and only the response exceeded `4 MiB` at `packages/host/src/remote-access.ts#L451`!), or any `2xx` response failing `validateOperationResponse`.
3. **Response identity correlation (`validateOperationResponse`)**:
   - When the host includes `correlation` (or `X-Infinite-Correlation` / top-level entity envelope), the client checks `canonicalId(correlation.operationId) === prepared.operationId`, `correlation.action === prepared.action`, `correlation.target.kind === prepared.target.kind`, and `canonicalId(correlation.target.id) === canonicalId(prepared.target.id)`.
   - Against a legacy `0ac5a92b` host (`me.capabilities?.operationCorrelation !== 1`), if the `2xx` body echoes an entity `id` or receipt `requestId`, the validator checks parsed identity equality (`canonicalId(body.id) === canonicalId(prepared.target.id)` for `team`, `goal`, `mission`, `session`; `canonicalId(body.requestId) === prepared.operationId` for `AnswerReceipt` / `Receipt`). A mismatch converts the outcome to `{ status: "indeterminate", code: "malformed-correlation" }` rather than trusting a mismatched payload.

### Host-side `OperationReceiptStore` and unified `409 request-conflict`

1. **Subject derived solely from authenticated context and route**: Request bodies carry no actor, role, or scope override. The host derives `(deviceId, role, target)` from the authenticated token and URL parameters (`packages/host/src/remote-access.ts`, `packages/host/src/server.ts`), as in Buzz's broker rule ([`crates/buzz-sdk/src/broker/mod.rs#L35-L41,L98-L101`](https://github.com/block/buzz/blob/ec6cdf1e2d32d63215cdcd57dd18696476e08d03/crates/buzz-sdk/src/broker/mod.rs#L98-L101)).
2. **Atomic receipt persistence with domain state**:
   - **`.sealed`-backed services (`TeamService`, `GoalService`, `MissionService`, `RoutineService`, `PermissionDelegationService`, `RepoEnrollment`, `HaltService`)**: Persist `receipts[operationId] = { digest: requestDigest, action, revision, at }` inside the same `.sealed` write that commits the mutation (extending existing `stored.receipts[requestId]` maps backward-compatibly: string values from pre-migration `.sealed` files continue to match legacy digest comparisons, while newly written entries store `{ digest, action, revision, at }` bounded to the `256` most recent operations per entity with FIFO pruning of settled entries older than `7 days`).
   - **`EvidenceStore`-backed services (`FeedStore`, `PermissionOwnerControls`, `SignalService`, session archive/withdrawals)**: Persist receipts in an `EvidenceStore` table `operation_receipts` inside the same `EvidenceTx`:
     ```sql
     CREATE TABLE IF NOT EXISTS operation_receipts (
       scope_hmac         TEXT NOT NULL,
       operation_id       TEXT NOT NULL,
       request_digest     TEXT NOT NULL,
       action             TEXT NOT NULL,
       created_at_ms      INTEGER NOT NULL,
       encrypted_response TEXT NOT NULL,
       PRIMARY KEY (scope_hmac, operation_id)
     );
     CREATE INDEX IF NOT EXISTS operation_receipts_created_at
       ON operation_receipts (created_at_ms);
     ```
     `sweepEvidence` prunes rows older than `7 days`.
3. **Conflict status unification**: Every mismatched `(scope, operationId)` reuse across host routes returns HTTP `409` with `{ code: "request-conflict", operationId, error: "..." }`. `FeedEngine` and `FeedSpaces` (`packages/host/src/feed-engine.ts#L688`, `packages/host/src/feed-spaces.ts#L84`) migrate from `"request-id-conflict"` to `"request-conflict"`; mobile (`apps/mobile/src/features/feed/parts.tsx#L171`) and CLI error handlers accept both `"request-conflict"` and `"request-id-conflict"` during the compatibility window.
4. **Authoritative operation status lookup (`GET /api/operations/:targetKind/:targetId/:operationId`)**:
   - Allowed over `remote-access.ts` (`GET`, roles `["owner", "controller"]`).
   - Reads `.sealed` `stored.receipts` or `operation_receipts` (and for `session` targets, scans session `input-intent` / `input-result` events for `requestId === operationId`) and returns:
     ```ts
     export type OperationLookupResponse =
       | {
           readonly found: true;
           readonly operationId: string;
           readonly digestMatches: boolean;
           readonly state: "applied" | "intent-pending" | "uncertain";
           readonly action: string;
           readonly target: OperationTarget;
           readonly entityRevision?: number;
           readonly recordedAt: string;
         }
       | {
           readonly found: false;
           readonly operationId: string;
           readonly target: OperationTarget;
           readonly currentEntityRevision?: number;
           readonly entityExists: boolean;
         };
     ```

### Mandatory reconciliation-before-retry state machine

No client or host outbound caller may blindly resend an externally consequential mutation after an `indeterminate` (`delivery-unknown`) result. Every caller executes the four-state machine `Prepared -> InFlight -> Reconciling -> Settled | Replayable | Superseded`.

```mermaid
stateDiagram-v2
  [*] --> Prepared: prepareOperation() freezes bytes + digest
  Prepared --> InFlight: dispatch(frozenBodyJson)
  InFlight --> Settled: 2xx correlated response
  InFlight --> FailedNoEffect: Confirmed pre-effect refusal (400/401/403/404/409/422)
  InFlight --> Reconciling: delivery-unknown / timeout / 502 / 413 response-too-large / malformed correlation
  Reconciling --> Settled: Reconciliation read finds matching receipt (applied)
  Reconciling --> Replayable: Receipt absent AND entity revision / prompt precondition unchanged
  Reconciling --> Superseded: Receipt absent AND revision advanced / prompt closed / digest mismatch
  Reconciling --> HeldUncertain: Reconciliation read offline or state == intent-pending / uncertain
  Replayable --> InFlight: Explicit or policy-approved replay of exact frozenBodyJson
  HeldUncertain --> Reconciling: Connectivity restored or user taps Reconcile
```

#### Concrete reconciliation pairings across Infinite boundaries

| Boundary | Externally consequential mutation | Authoritative reconciliation read on `indeterminate` | Replay vs settle rule |
| --- | --- | --- | --- |
| Mobile & macOS team, goal, and mission controls (`TeamModel.swift#L490-L523`, `MissionModel.swift#L357-L389`, mobile `api()`) | `create`, `steer`, `pause`, `resume`, `continue`, `cancel`, `answer`, `extend`, `outcome` | `GET /api/operations/<kind>/<id>/<operationId>` + `GET /api/<kind>s/<id>` (fallback on v1 hosts: check `revision`, `steering`, `decisions`, `status` on `GET /api/<kind>s/<id>`) | If `found && digestMatches && state === "applied"`, mark succeeded and clear composer. If `!found` and `currentEntityRevision === expectedRevision`, enable one-click replay of `PreparedOperation`. If `currentEntityRevision !== expectedRevision`, refresh UI and retire operation as `Superseded`. |
| Session prompt and input (`server.ts#L1716-L1765`, `feed-routes.ts#L74-L109`, `SessionModelDrafting.swift#L182`) | `POST /api/sessions/:id/input`, `/answer`, `/key`, `/raw`, `/stop` | `GET /api/sessions/:id/events?after=<preSendSeq>&types=input-intent,input-result` + `GET /api/sessions/:id` | If `input-result` shows `delivered`, settle succeeded. If `input-intent` exists without `delivered` (or `state === "uncertain"`), hold in `HeldUncertain` and **forbid automatic resend**. Replay only when zero `input-intent` exists for `operationId` and `attention` prompt/state matches. |
| Feed mutations (`feed-routes.ts#L162-L175`, mobile Feed composer) | `POST /api/feed/posts`, `/engage`, `/decisions/:postId/answer`, `/opportunities/:id/action` | `GET /api/operations/feed-post/<id>/<operationId>` (or `GET /api/feed/posts/:id` / `/opportunities`) | Replay exact `PreparedOperation` (`FeedStore.runIdempotent` replays cached response when completed, or resumes cleanly if unreserved). |
| Host -> GitHub head publication & delivery (`packages/host/src/team-publisher.ts#L60-L128`, `relay-delivery.ts#L120-L149`) | `publishTeamHead` Git push, pull request creation, merge | Persist `run.publicationIntent = { operationId, repository, branch, commit, startedAt }` in `teams/<runId>.sealed` **before** `publishTeamHead` (matching `RelayDelivery.beginPublication`); on timeout or transport error, run `git ls-remote` / GitHub ref & PR read (`inspect`) | If remote `refs/heads/<branch>` already points to `commit`, record `run.publication` without re-pushing. If remote ref points to the expected prior commit, retry push. If remote ref diverged to an unknown commit, record divergence or block for reconciliation per `deliveryAttempt` rules. |
| Host -> Linear GraphQL (`packages/host/src/linear.ts#L455-L600`) | `issueCreate`, `commentCreate`, `issueUpdate` (retitle), `issueAddLabel` / `issueRemoveLabel` | Keep pre-committed `create.id` and `comment.id` reads (`initialize` `#L509`, `deliver` `#L578`); extend `applyLabel` (`#L531-L558`) to persist `labelAttemptedVersion = version` before mutation and inspect `issue { labels { nodes { id name } } }` on retry | If the target label state is already reflected on the Linear issue, settle `stored.label` without re-issuing the mutation. |

## Cross-specification touchpoints

This specification coordinates directly with the seven companion specifications in the `2026-12-29` wave:

| Companion specification | Shared seam and division of ownership |
| --- | --- |
| `docs/superpowers/specs/2026-12-29-atomic-permission-delivery-design.md` (Item 1) | `InteractivePermissionDelivery` executes Commit 1 (`intent`) and Commit 2 (`receipt` / `refusal` / `uncertain`) synchronously in `EvidenceStore`, then calls `WorkChangeBus.publish({ kind: "decisions" })` after each SQLite commit returns. Unresolved `intent` and `uncertain` rows map to `HeldUncertain` in `OperationLookupResponse` and never auto-resend. |
| `docs/superpowers/specs/2026-12-29-blackboard-reconciliation-design.md` (Item 2) | Item 2 defines the `entry_changes` table (`BLACKBOARD_VERSION = 3`), centralized `entry-visibility.ts` helper, `blackboard.syncRun()` for `FeedProjector`, and `POST /api/teams/:id/entries/sync` with viewer-bound `checkpoint` tokens. This spec's `WorkChangeBus` publishes `{ kind: "blackboard", runId, missionId, changeSeq }` after each Blackboard commit, and `LiveFeed` v2 emits viewer-safe `BlackboardLiveWatermark` wakeups and `events-resync` frames on `blackboard/<runId>` so clients reconcile via `/entries/sync` without sharing viewer-filtered entry payloads across listeners. |
| `docs/superpowers/specs/2026-12-29-deferred-authority-fencing-design.md` (Item 3) | Item 3 defines `AuthorityStamp` monotonic generations across 10 scope kinds and leaf-lock `EffectGate` (`EffectPermit`) quiescence barriers outside `KeyedQueue`. `DurableEffectQueue` stores `authority_gen` at enqueue and acquires an `EffectPermit` + validates `AuthorityStamp` before running handlers (`Defer` while `draining === true`; terminal `Fail("authority-superseded")` on revoked generation). `LiveFeed` v2 rechecks `AuthorityStamp` (including `device-auth`) before every frame write and reacts to `WorkChangeBus` `authority` hints while retaining periodic sweeps for dropped hints. |
| `docs/superpowers/specs/2026-12-29-trace-conformance-checking-design.md` (Item 4) | Adopts Item 4's `ConformanceTracer` (`{ readonly enabled: boolean; record(machine, entity, kind, payload): void }`). Production defaults to `NOOP_TRACER` and every call site uses `if (tracer.enabled) tracer.record(...)`. `DurableEffectQueue` records under `machine = "durable-effects"` (`entity = effectId`), `OperationReceiptStore` and client/host reconcilers record under `machine = "operation-correlation"` (`entity = operationId`), and `TeamPublisher` (`publicationIntent` -> push -> remote ref inspection) feeds Item 4's `"git-delivery"` (`entity = runId`) checker. |
| `docs/superpowers/specs/2026-12-29-push-generations-and-ci-signals-design.md` (Item 6) | Item 6's atomic `SignalService.recordAll(..., { within })` CI signal commits publish host-internal `{ kind: "signals", projectId, seq }` hints on `WorkChangeBus` after transaction commit to wake standing goals and routines promptly while keeping project signals off the remote `LiveFeed` allowlist. Outbound CI bridge reporting follows `DurableEffectQueue` retry and dedup discipline. |
| `docs/superpowers/specs/2026-12-29-sprite-cost-containment-design.md` (Item 7a) | Item 7a's remote Sprite lifecycle reinforces why `TeamService` retains periodic reconciliation sweeps alongside `WorkChangeBus` and never treats missed live hints or elapsed wall-clock timers as dead-worker ownership proof. |
| `docs/superpowers/specs/2026-12-29-remote-v2-forward-secrecy-design.md` (Item 7b) | Item 7b upgrades the outer WebSocket handshake (`REMOTE_VERSION = 2` with X25519 + Ed25519) and drops `token` from inner ciphertext frames. Inner `events-open` (`version: 2`, `topics`, `cursors`), `events-resync`, and `PreparedOperation` correlation work identically inside both outer v1 and outer v2 channels, and both specs share explicit `Refusal` handling in `RemoteCipher.swift`. |
| `docs/superpowers/specs/2026-12-29-witnessed-audit-checkpoints-design.md` (Item 7c) | Both specs extend `GET /api/me` additively (`capabilities.liveEvents = 2`, `capabilities.operationCorrelation = 1`, and Item 7c's witnessed `audit` (`MeAudit`) object) without breaking older clients. |

## Compatibility and rollout plan

Rollout proceeds in four backward-compatible phases so older mobile, macOS, and CLI clients interoperate with updated hosts and updated clients interoperate with unpatched `0ac5a92b` hosts.

1. **Phase 1: Host `WorkChangeBus`, `DurableEffectQueue`, and `OperationReceiptStore` (host-internal + additive HTTP)**.
   - Land `WorkChangeBus`, migrate `MissionService.save` listeners off the synchronous `missionId` queue stack, wire post-commit hints from `TeamService`, `GoalService`, `MissionService`, `Blackboard`, `Manager`, `SignalService`, and `LinearService`, and wire `ProjectionRefreshController` into `FeedEngine` while preserving `feed-routes.ts#L126-L130`.
   - Land `effect-outbox` (`durable_effects` table + `EffectWorker` + `/api/evidence/status` lag/outcome telemetry) and `operation_receipts` + unified `409 request-conflict` + `GET /api/operations/:targetKind/:targetId/:operationId` + `capabilities.operationCorrelation = 1` on `/api/me` + `TeamPublisher` pre-push `publicationIntent` and `LinearService` `labelAttemptedVersion`.
   - Run the cloud-runner benchmark (`scripts/bench-live-bus.mjs`) and verify latency and read reductions before changing any reconciliation interval.
2. **Phase 2: Host and `@infinite/remote` `LiveFeed` v2 dual-version support**.
   - Upgrade `packages/remote/src/protocol.ts`, `packages/remote/src/index.ts`, `packages/host/src/live.ts`, `packages/host/src/server.ts` (`GET /api/events` `v=1|2`), and `packages/host/src/remote-access.ts` (including non-destructive `400` responses for semantic `events-open` errors and `capabilities.liveEvents = 2` on `/api/me`).
   - Existing v1 phone and CLI clients continue sending `v=1` (`topics` subset + integer `after`) and continue receiving `{"topic":"refetch"}` frames unchanged.
3. **Phase 3: Mobile `useLive` v2, macOS `RemoteClient` live events, and client reconciliation-before-retry**.
   - Upgrade `apps/mobile/src/api/client.ts` and `apps/mobile/src/api/useLive.ts` to per-topic `LiveCursorMap`, connection-level topic multiplexing, `/api/me`-gated v1 fallback, and `PreparedOperation` + mandatory reconciliation before retry.
   - Upgrade `apps/macos/Sources/InfiniteCore/RemoteCipher.swift` (`Refusal` `device-refused`), `RemoteClient.swift` (`openEvents` / `closeEvents` + `earlyLiveEvents`), `DesktopLiveCoordinator`, and `TeamModel.swift` / `MissionModel.swift` reconciliation-before-retry (replacing blind retry on `delivery-unknown`).
4. **Phase 4: Measured timer relaxation**.
   - Only after Phase 1 and Phase 3 benchmarks pass on the cloud runner, widen internal host safety reconciliation intervals for purely host-authored entities where measured evidence justifies it. Keep worker, process, and deadline checks within their SLA bounds.

## Verification contract

Every test, typecheck, lint, simulator, and benchmark run for this specification must execute on an enrolled owner-operated cloud runner via `npm run check` or `python3 scripts/cloud-check.py -- COMMAND ARG...` (plus `npm run lint -w @infinite/mobile` and `npm run typecheck -w @infinite/mobile` for mobile changes; Swift desktop compilation checks run on an owner-operated macOS runner or are reported explicitly as blocked if unavailable).

Because `DurableEffectQueue` (`durable_effects`), `TeamPublisher` (`publicationIntent`), and `OperationReceiptStore` (`operation_receipts` and `.sealed` `stored.receipts`) introduce durable state that survives host restarts, `AGENTS.md` requires seeded fault-injection simulators. Each simulator prints its seed, checks named invariants after every step, and proves one failing red mutant per invariant.

### Seeded simulators and named invariants

1. **`tests/durable-effects-sim.test.ts` (seeded crash, lease, fairness, and deferral simulator)**:
   - Drives random sequences of `enqueueInTx`, sealed-intent bridge syncs, concurrent scope backlogs (`> 16` scopes with halted/refused scopes), `done` / `retry` / `defer` / `fail` handler outcomes, handler timeouts past `deadlineMs`, SQLite `SQLITE_BUSY` failures, `AuthorityStamp` revocations, and mid-lease host restarts.
   - **Invariant `DE-1` (Non-eviction and at-least-once delivery)**: Every committed `durable_effects` row and every committed `.sealed` external intent reaches a terminal state (`done`, `failed`, or `exhausted`) without silent drop, even while `stored.outbox` overflows `2,000` events and emits `ledger.gap`.
     - *Red mutant `M-DE-1`*: Route required effect enqueue through `TeamOutbox.emit` (`MAX_OUTBOX_EVENTS = 2000`) during a simulated `EvidenceStore` outage of `2,100` events; simulator must fail with missing external effect delivery.
   - **Invariant `DE-2` (`Defer` and pre-start `Release` preserve attempt budget)**: Any number of `Defer` outcomes or shutdown/late-claim `Release` transitions leaves `attempt` unchanged and never causes `exhausted`.
     - *Red mutant `M-DE-2`*: Increment `attempt` on `Defer`; simulator must catch premature `exhausted` transition on an item with `maxAttempts = 2` deferred twice.
   - **Invariant `DE-3` (Fairness under refused scopes)**: A halted or refused scope with `5,000` due items never starves due items in healthy scopes beyond one tick (`refusedSkipMs` + rescan).
     - *Red mutant `M-DE-3`*: Disable `skippedScopes` filtering in `dueScopes`; simulator must fail liveness bound on healthy scope items.
   - **Invariant `DE-4` (Lease margin split-brain prevention and telemetry conservation)**: No two claims execute handlers concurrently for the same `effectId`, and `claimed === done + retried + deferred + released + failed + exhausted + lost` holds on every settled tick with monotonic `outbox_age_seconds >= 0`.
     - *Red mutant `M-DE-4`*: Omit `lease_token` equality check in `finish`; simulator must detect a stale timed-out handler overwriting a newer claim's state.

2. **`tests/live-feed-v2-sim.test.ts` (seeded subscribe-before-snapshot, multiplexing, and revocation simulator)**:
   - Simulates interleaved mutations on `sessions`, `teams`, `goals`, `missions`, `mission/<id>/progress`, and `blackboard/<runId>`, concurrent subscriber joins/leaves, `WorkChangeBus` queue overflows (`> 4,096` keys), `> 128 KiB` payloads, `> 256 KiB` slow-reader backpressure, device key revocations, and `AuthorityStamp` changes.
   - **Invariant `LF-1` (Zero missed transitions across subscribe-before-snapshot cut)**: Every connected subscriber's materialized view converges to the exact authoritative snapshot after in-flight writes during subscription startup settle.
     - *Red mutant `M-LF-1`*: Register listener in `LiveFeed.listeners` *after* `await Promise.all(jobs)` instead of before; simulator must catch a missed mutation committed during the initial snapshot read.
   - **Invariant `LF-2` (Zero post-revocation frame leakage)**: Once a device key is removed from `config.tokens` or `AuthorityStamp` revokes topic visibility, zero subsequent `events-event` frames containing post-revocation state reach that subscriber.
     - *Red mutant `M-LF-2`*: Check `stillAuthenticated()` only at `GET /api/events` open instead of inside `writeFrame` / `reply`; simulator must fail when a revoked token receives a subsequent update frame.
   - **Invariant `LF-3` (Per-topic cursor isolation in mobile multiplexer)**: Adding or removing a consumer watching `session/B` at cursor `0` never rewinds `session/A` from cursor `500` or corrupts `mission/M/progress` string cursor `mp1...`, and total open streams per connection never exceed `MAX_EVENTS_STREAMS = 4`.
     - *Red mutant `M-LF-3`*: Aggregate cursors with scalar `Math.min` across all consumers on the shared stream; simulator must fail on `NaN` / rewound cursor regression.
   - **Invariant `LF-4` (Lock-order and reentrancy safety of `WorkChangeBus`)**: No `WorkChangeBus.publish` call invokes a listener synchronously on the publisher's call stack or while `EvidenceStore.activeTx` is defined.
     - *Red mutant `M-LF-4`*: Invoke subscriber callbacks synchronously inside `publish()`; simulator with a subscriber calling `evidence.write` or cross-service `enqueue` must fail with `nested-write` or lock-order violation.

3. **`tests/operation-correlation-sim.test.ts` (seeded disconnect, replay, conflict, and reconciliation simulator)**:
   - Injects faults before dispatch, during `remote-access.ts` `forward()`, after host commit before response frame write (`502 delivery-unknown`, `413 response-too-large`, WebSocket drop), swapped/misrouted response envelopes, and concurrent third-party `revision` advances.
   - **Invariant `OC-1` (Idempotent replay vs `409 request-conflict`)**: Replaying a `PreparedOperation` with identical `operationId` and `frozenBodyJson` executes the domain mutation at most once and returns `replayed: true` on subsequent deliveries; reusing `operationId` with any altered parameter or target returns `409` `code: "request-conflict"` with zero state mutation.
     - *Red mutant `M-OC-1`*: Key receipts on `operationId` without comparing `requestDigest`; simulator must fail when a mutated body under an existing `operationId` silently returns the earlier response instead of `409 request-conflict`.
   - **Invariant `OC-2` (Response correlation fail-closed)**: A `2xx` response whose `operationId`, `action`, or canonical `target.id` disagrees with `PreparedOperation` never transitions the client to `succeeded`; it transitions to `Reconciling` (`malformed-correlation`).
     - *Red mutant `M-OC-2`*: Skip `validateOperationResponse` target ID check; simulator injecting a swapped response ID must fail by accepting foreign entity state as operation confirmation.
   - **Invariant `OC-3` (No blind retry without reconciliation)**: Following any `indeterminate` outcome (`delivery-unknown`, timeout, `413 response-too-large`), zero replay requests are transmitted before an authoritative reconciliation read completes, and zero replays occur if reconciliation observes either `"applied"`, `"intent-pending"`, `"uncertain"`, or an advanced entity `revision`.
     - *Red mutant `M-OC-3`*: Allow immediate resend on `delivery-unknown` without reading `/api/operations/...` or entity state first; simulator trace conformance checker must fail with `ForbiddenTransition` (`InFlight -> InFlight` bypassing `Reconciling`).

### Focused integration tests

- **`tests/remote-events-v2.test.ts`**: End-to-end encrypted WebSocket tests across `createRemoteClient` and `connectRemoteAccess` covering:
  - v1 client against v2 host (`events-open` without `version`), which receives `topic: "refetch"` on `> 128 KiB` team snapshots.
  - v2 client against v1-simulated host (`capabilities.liveEvents` absent on `/api/me`), which falls back to a v1 stream for `sessions`/`teams` plus HTTP polling for `goals`/`missions`/`blackboard/<id>` with **zero** WebSocket disconnects.
  - Semantic error on v2 host (`events-open` with unknown `version: 99` or disallowed `signals` topic) returning HTTP `400` response frame while keeping an active `openTerminal` stream on the same `RemoteClient` open and functional.
  - `buffer-limit` (`> 256 KiB` unread frames) closing only the stalled `streamId` with `events-closed` (`code: 1013`, `reason`) and recovering via client `load()` + stream reopen.
- **`tests/feed-projection-reuse.test.ts`**: Verifies `GET /api/feed/status`, `/search`, and cursor `/timeline` honor the `2,000 ms` reuse window (`packages/host/src/feed-routes.ts#L126-L130`), while `POST /api/teams` or `Blackboard.insertMember` immediately increments `WorkChangeBus.generation` so an immediate `GET /api/feed/timeline` (no cursor) projects and returns the new post on the first read.
- **`tests/publisher-and-linear-reconciliation.test.ts`**: Verifies `TeamPublisher` crash recovery with persisted `publicationIntent` (confirming via `git ls-remote` without duplicate push when the ref already landed) and `LinearService` crash recovery across `issueCreate`, `commentCreate`, `retitle`, and `labelAttemptedVersion` while `stored.outbox` overflows `2,000` events.
