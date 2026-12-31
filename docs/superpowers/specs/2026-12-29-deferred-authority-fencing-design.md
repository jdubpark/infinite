# Captured authority generations and deferred-operation fencing

Date: 2026-12-29. Status: design for review. Baseline: origin/main (0ac5a92b). Companion research: docs/research/buzz-communication-stack.md.

## 1. Problem statement and baseline gaps

Infinite enforces host-side authority across permission delegation (`packages/host/src/permission-delegation.ts`), halt controls (`packages/host/src/halt/service.ts`), project context snapshots (`packages/host/src/project-context.ts`), repository enrollment (`packages/host/src/repo-enrollment.ts`), Slack intake audience guards (`packages/host/src/intake-audience.ts`), and MCP connector admission (`packages/host/src/mcp-requests.ts`). Static inspection of `origin/main` (`0ac5a92b`) shows five structural gaps across deferred operations, live streams, and host-mediated context sharing:

1. **Content-addressed digests allow revoke and identical regrant to revive stale work.**
   - `slackAudienceIdentity(config)` (`packages/host/src/intake-audience.ts`) hashes `{ teamId, ownerUserId, groupId, workspaces, channelIds }`. Removing a project or channel from `organizationScope` and restoring the identical configuration produces the same SHA-256 `slackAudienceId`, which revives previously queued or finished `IntakeRecord` entries.
   - `McpRequestService.authorize()` (`packages/host/src/mcp-requests.ts`) compares `digest(current)` with `digest(record.external.scope)`. Removing a project from `connector.projectIds` and adding it back produces the same digest and revives queued external records.
   - `PermissionDelegationService.coverageFrom()` (`packages/host/src/permission-delegation.ts`) differentiates re-delegations only through the ISO millisecond timestamp `entry.at`. A revoke and identical re-delegate within the same millisecond, across a backward NTP step, or under a fixed test clock can reproduce the exact `authorityHash`.
   - `RepoEnrollmentService` (`packages/host/src/repo-enrollment.ts`) tracks a per-project `revision`, while `DELETE /api/projects/:id/mirror` (`packages/host/src/server.ts`) calls `mirroredProjects.forget(projectId)` without advancing a durable enrollment generation. Calling `POST /api/projects/resolve` later invokes `enrollment.restore(project.id)` and restores the earlier `revision`.
   - `ProjectContexts.setLinks()` (`packages/host/src/project-context.ts`) increments a file-level `linksVersion`, while `ContextSource` records only `{ projectId, version, relationship }`. Removing a directional link `A -> B` and adding an identical link `A -> B` leaves the target project context `version` and `relationship` unchanged.
2. **Halt epochs are unordered UUIDs and cover only permission review.** `HaltService` (`packages/host/src/halt/service.ts`, `packages/host/src/halt/record.ts`) writes random UUIDs into `halt-epochs.sealed` (`{ version: 1, host, projects }`). Only `HostPermissionPipeline.inForce()` consumes `halt.epoch(projectId)`. Random UUIDs do not support monotonic `retiredThrough` sweeps, and deferred intake deliveries, `LiveFeed` streams, MCP requests, and team launches do not capture halt generations.
3. **Teardown fencing is HTTP-only and permission-only.** `permissionWriteFence` (`packages/host/src/permission-write-fence.ts`, wired on `/api` in `packages/host/src/server.ts`) awaits `teams.permissionAuthorityChanged()` and `permissionDelivery.fenceRetired()` before Express calls `res.json()`. It provides no fair read-permit and write-drain quiescence barrier for `HaltService.engage()`, `RepoEnrollmentService`, `MirroredProjects.forget()`, `ProjectContexts.setLinks()`, Slack audience changes, or live stream teardown. `packages/host/src/server.ts` guards enrollment and file transfers with ad-hoc in-memory sets (`projectConfigChanges`, `projectFileChanges`, `startsInFlight`) that cannot drain in-flight deferred sinks.
4. **Host-mediated context has no provenance tracking or compare-before-sink check.** `Manager.createRecorded()` (`packages/host/src/manager.ts`), `TeamLauncher.planSprite()` (`packages/host/src/team-launcher.ts`), and `CmuxSessions.create()` (`packages/host/src/cmux/index.ts`) call `projectContexts.snapshot(projectId)` at creation. `Manager.resumeOnce()` verifies `projectId` and `projectRoot`, while neither session continuations nor automatic outbound sinks (intake Slack posts, Linear comments, MCP results, cross-project mission Blackboard reads, feed projections) record structured provenance or detect drift between authorization checks and sink execution.
5. **Live streams and asynchronous consumers lack uniform missed-invalidation reconciliation.** `LiveFeed` (`packages/host/src/live.ts`) ticks every 750 ms across `sessions`, `teams`, and `session/<id>` without binding listeners to durable authority generations. SSE streams in `packages/host/src/server.ts` check `stillAuthenticated()` only when writing frames, and `packages/host/src/remote-access.ts` polls `authorized()` once per second.

`MemoryStoreService` (`packages/host/src/memory/store.ts`) already proves the monotonic-epoch and read-fence pattern locally in SQLite via `memory_epochs (serving_epoch, grant_epoch, source_epoch)`, `binding_epoch`, and `revalidateResponse(actor, fence)`. This specification generalizes that discipline across every host authority boundary.

## 2. Reference mechanisms from Block Buzz and Infinite generalization

Block Buzz (`ec6cdf1e2d32d63215cdcd57dd18696476e08d03`) separates live-session quiescence, deferred-work generation capture, disconnect fencing, and information-flow sink snapshots into distinct mechanisms. Infinite keeps its single-host enforcement model and adapts each mechanism to its `.sealed` + SQLite storage architecture and `KeyedQueue` lock hierarchy (`docs/adr/0016-wave3-per-entity-orchestration-queues.md`).

### Buzz layers and Infinite counterparts

| Concern | Block Buzz (`ec6cdf1e2d32`) | Infinite baseline (`0ac5a92b`) | Proposed Infinite primitive |
| --- | --- | --- | --- |
| Live-effect quiescence barrier | [`SessionAdmissionGate`](https://github.com/block/buzz/blob/ec6cdf1e2d32d63215cdcd57dd18696476e08d03/crates/buzz-relay/src/nip_fi_gate.rs#L1-L217): Tokio fair `RwLock<SessionPhase>` + `CancellationToken`. `acquire_effect()` checks cancel and deadline under the read guard; `expire()` sends terminal notice, cancels immediately, takes the write guard until pre-expiry read guards drop, then tears down. | `permissionWriteFence` (`packages/host/src/permission-write-fence.ts`) settles `teams.permissionAuthorityChanged()` and `permissionDelivery.fenceRetired()` in Express `res.json()`. Ad-hoc `startsInFlight` and `projectConfigChanges` sets in `server.ts`. | `EffectGate`: fair FIFO read-permit (`EffectPermit`) and write-drain barrier per canonical authority scope, wired through `authorityWriteFence` and direct service calls without violating `KeyedQueue` lock order. |
| Captured generation on deferred work | Virtual-issuer [`grant_generation`](https://github.com/block/buzz/blob/ec6cdf1e2d32d63215cdcd57dd18696476e08d03/crates/buzz-relay/src/nip_fi_core.rs#L367-L560) allocated from `nextval('nip_fi_virtual_grant_generation')` ([`nip_fi_virtual.rs`](https://github.com/block/buzz/blob/ec6cdf1e2d32d63215cdcd57dd18696476e08d03/crates/buzz-db/src/store/nip_fi_virtual.rs#L99-L127)) and checked via `is_grant_withdrawn()` in [`scheduled_send.rs`](https://github.com/block/buzz/blob/ec6cdf1e2d32d63215cdcd57dd18696476e08d03/crates/buzz-db/src/store/scheduled_send.rs#L741-L757) and [`mark_schedule_sent_in_transaction`](https://github.com/block/buzz/blob/ec6cdf1e2d32d63215cdcd57dd18696476e08d03/crates/buzz-db/src/store/scheduled_send.rs#L1222-L1245). | `authorityHash` + `haltEpoch` in `HostPermissionPipeline`; content digests in `intake-audience.ts` and `mcp-requests.ts`; `memory_epochs` in `memory/store.ts`. | `AuthorityLedger` and immutable `AuthorityStamp` carrying strictly monotonic positive integer generations for enrollment, `ProjectContext` nodes and links, `organizationScope` audience, MCP connectors, permission delegations, device auth, and halts. |
| Missed-invalidation fencing and reconciliation | JWT [`nip_fi_disconnects`](https://github.com/block/buzz/blob/ec6cdf1e2d32d63215cdcd57dd18696476e08d03/crates/buzz-db/src/store/scheduled_send.rs#L698-L739) and [`NipFiDisconnect.tla`](https://github.com/block/buzz/blob/ec6cdf1e2d32d63215cdcd57dd18696476e08d03/docs/spec/NipFiDisconnect.tla#L1-L84): live use and scheduled release always check durable `Current(s) = s.generation`, and `PeerScan` closes stale sockets by exact generation or `g <= through`. | Per-write `stillAuthenticated()` in `server.ts`, 1 s interval in `remote-access.ts`, no unified sweep for queued intake or live feeds after restart. | Direct durable `verifyStamp()` on every effect (zero positive TTL cache) plus startup and periodic `AuthorityReconciler` sweeps sharing the exact `verifyStamp()` predicate. |
| Compare-before-sink flow check | [`ifc-core::FlowState`](https://github.com/block/buzz/blob/ec6cdf1e2d32d63215cdcd57dd18696476e08d03/crates/ifc-core/src/lib.rs#L220-L315): non-cloneable monotonic label state, permanent `unresolved_input` latch, inert `snapshot()` for change detection before sink execution. | `ProjectContexts.snapshot()` records `contextSources` at session start; `Manager.resumeOnce()` checks only `projectId` and `projectRoot`. | `ProvenanceFlowState`, `ProvenanceSnapshot`, and `compareBeforeSink()` for host-mediated context and automatic cross-project, intake, connector, and Blackboard egress. |

### Why Buzz's two layers remain distinct in Infinite

1. **`EffectGate` coordinates in-flight concurrency inside one process.** Holding a read lock (`EffectPermit`) works only while an operation executes for a bounded window (milliseconds to a few seconds). It does not persist deferred authority across restarts, whereas a queued intake mission, a pending Slack message retry, a scheduled team member launch, or a resumed session lives for minutes or days.
2. **`AuthorityStamp` enforces deferred validity across restarts and regrants.** Checking a durable generation at admission does not stop an already-admitted PTY write, Slack POST, or `LiveFeed` frame from completing after a revocation handler begins teardown. Combining both layers drains pre-fence bounded effects before teardown completes, rejects post-fence admissions immediately, and keeps work admitted under a retired generation retired even after an identical regrant.

## 3. Monotonic authority generations (`AuthorityStamp` and `AuthorityLedger`)

### 3.1 Scope taxonomy and monotonicity rules

Every authority boundary in Infinite maps to a canonical scope key `(kind, scopeId)` with a durable, strictly monotonic positive integer `generation` (`1, 2, 3, ...`), a boolean `active` flag, a `retiredThrough` watermark, and a SHA-256 `bindingDigest`.

| Scope kind (`AuthorityScopeKind`) | `scopeId` format | Authoritative durable source | Events that advance `generation` |
| --- | --- | --- | --- |
| `host-halt` | `"host"` | `stateDir/halt-epochs.sealed` (v2 `hostGen`) | Every host-wide `HaltService.engage()` or `HaltService.release()` that changes halt state. |
| `project-halt` | `<projectId>` | `stateDir/halt-epochs.sealed` (v2 `projectGens[projectId]`) | Every project-scoped `HaltService.engage()` or `HaltService.release()` that changes halt state for `projectId`. |
| `enrollment` | `<projectId>` | `stateDir/repo-enrollments.sealed` (v2 `generations[projectId]`) | `RepoEnrollmentService.enroll()`, `setAutonomy()`, `MirroredProjects.forget()` (sets `active = false`, advances `generation` and `retiredThrough`), `MirroredProjects.resolve()` re-attachment, `ProjectGroupService` owner move (`ownerMoveMark`), or detected checkout path/remote drift. |
| `context-self` | `<projectId>` | `stateDir/contexts/<projectId>.sealed` (`contextGen`) | `ProjectContexts.setContext()`, company epoch change, project identity pin change, or enrollment retirement. |
| `context-link` | `<sourceProjectId>-><targetProjectId>` | `stateDir/context-links/<sourceProjectId>.sealed` (`links[].linkGen` and `retiredLinks[targetId]`) | Adding a link, modifying its `relationship`, removing a link (moves to `retiredLinks` with incremented generation and `active = false`), or re-adding an identical link (allocates `max(retiredLinks[targetId], current) + 1`). |
| `context-graph` | `<sourceProjectId>` | `stateDir/context-links/<sourceProjectId>.sealed` (`graphGen`) | Any `ProjectContexts.setLinks()` change for `sourceProjectId`, or any change to its company or project identity epoch. |
| `delegation` | `<projectId>` | `stateDir/permission-delegations/state.sealed` (`generations[projectId]`) | `PermissionDelegationService.delegate()`, `delegateAll()`, `coverProject()`, `optOut()`, `revoke()`, or `ownerMoveMark` change. Revoking and opt-out set `active = false` and increment `generation`; subsequent identical re-delegation increments `generation` again. |
| `audience-slack` | `"slack"` | `stateDir/authority-epochs.sealed` | Any change in `slackAudienceIdentity(config)` digest, Slack disablement, or `createIntakeAudienceGuard().workspacesAllowed()` transition from `true` to `false`. |
| `connector` | `<connectorId>` | `stateDir/authority-epochs.sealed` | Any change in canonicalized `McpConnector.projectIds`, connector removal, or group scope digest change for an enrolled connector. |
| `device-auth` | `<deviceId>` | `stateDir/authority-epochs.sealed` | Device token rotation, role change (`owner`/`controller`/`viewer`), or device removal from `config.tokens` (or remote v2 device registry). |

**Hard monotonicity invariant:** A scope's `generation` never decreases and never resets to `0` or `1` after deletion, unenrollment, mirror forget, link removal, or revocation. Every state transition that removes authority sets `active = false`, sets `retiredThrough = newGen`, and persists the tombstone counter permanently. Re-granting identical configuration later allocates `newGen = previousGen + 1` with `active = true`.

### 3.2 Handling offline configuration edits

`audience-slack`, `connector`, and `device-auth` originate from host configuration files rather than API mutations. `AuthorityCoordinator.reconcileConfigOnStartup()` evaluates the canonical `bindingDigest` of each configured scope before opening listeners or starting intake, team, or live services:

- If a previously active scope is now absent or fails verification, the coordinator marks it `active = false`, increments `generation`, and sets `retiredThrough = generation` in `authority-epochs.sealed`.
- If an existing scope's `bindingDigest` differs from the stored digest, the coordinator increments `generation`, updates `bindingDigest`, and sets `retiredThrough = generation - 1`.
- If a previously retired scope (`active === false`) reappears with the exact same `bindingDigest` it held before retirement, the coordinator sets `active = true` and allocates `generation = previousGeneration + 1`, so work admitted before the retirement stays permanently retired.
- Explicit scope boundary: if the owner edits a configuration file while the host is stopped, removes a project, and edits it back to the original content before starting the host again, the host never observed the intermediate state and cannot invent a revocation event that never ran. Any live reload, API mutation, or restart that observes the removed state permanently advances the generation.

### 3.3 `AuthorityStamp` TypeScript contract

New module: `packages/host/src/authority/types.ts`.

```ts
export type AuthorityScopeKind =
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

export interface ScopeKey {
  kind: AuthorityScopeKind;
  scopeId: string;
}

export interface ScopeGenerationRef extends ScopeKey {
  generation: number;
  bindingDigest: string;
}

export interface AuthorityStamp {
  version: 1;
  capturedAt: string;
  hostHaltGen: number;
  hostHaltUuid: string;
  scopes: readonly ScopeGenerationRef[];
  stampDigest: string;
}

export type StampCheckResult =
  | { ok: true; verifiedAt: string }
  | {
      ok: false;
      code:
        | "authority-retired"
        | "authority-unavailable"
        | "authority-draining"
        | "halt-active"
        | "authority-rollback-detected";
      scope?: ScopeKey;
      capturedGeneration?: number;
      currentGeneration?: number;
      active?: boolean;
      retryable: boolean;
      reason: string;
    };
```

Canonicalization and comparison rules:

1. `scopes` is sorted deterministically by `(kind, scopeId)` using UTF-16 code-unit order and rejects duplicate `(kind, scopeId)` entries.
2. `stampDigest` is `sha256(canonicalJson({ version: 1, hostHaltGen, hostHaltUuid, scopes }))`. `capturedAt` is excluded from `stampDigest` and never participates in equality checks.
3. `verifyStamp(stamp, options)`:
   - Rejects malformed stamps or mismatched `stampDigest` as `authority-retired` (non-retryable).
   - Reads live `HaltService` state. If `halt.sealed` or `halt-epochs.sealed` is unreadable, returns `authority-unavailable` (`retryable: true`).
   - Unless `options.allowHalted === true` (used exclusively for read-only views and halt teardown itself), rejects an active host halt or active project halt on any stamped project with `halt-active` (`retryable: false` for deferred work whose halt epoch changed; `retryable: true` only for fresh admissions waiting on halt release).
   - Verifies exact equality `current.hostGen === stamp.hostHaltGen && current.hostUuid === stamp.hostHaltUuid`.
   - For every `ref` in `stamp.scopes`, resolves the live authoritative record for `(ref.kind, ref.scopeId)`. If the backing `.sealed` file or binding verifier is unreadable, returns `authority-unavailable` (`retryable: true`). If `rollbackDetected` is latched on that scope, returns `authority-rollback-detected` (`retryable: false`).
   - Verifies `current.active === true && current.generation === ref.generation && current.bindingDigest === ref.bindingDigest`. Any mismatch returns `authority-retired` (`retryable: false`).
   - For every `projectId` appearing in any `enrollment`, `context-self`, `context-link`, `context-graph`, or `delegation` entry of `stamp.scopes`, verifies that a matching `project-halt` entry for that `projectId` is present in `stamp.scopes`. A stamp missing its project halt generation fails closed with `authority-retired`.

### 3.4 Integrating `delegationGen` and `haltGen` into `HostPermissionPipeline`

`PermissionDelegationService.coverageFrom()` (`packages/host/src/permission-delegation.ts`) changes its `authorityHash` formula to bind `delegationGen`, `path`, and `moveMark` instead of relying on millisecond timestamp `entry.at`:

```ts
authorityHash: digest({
  version: 2,
  pinnedPolicyVersion: entry.policyVersion,
  policyVersionInForce: this.policyVersion,
  interruptClasses: classes,
  direction: entry.direction ?? null,
  delegationGen: entry.delegationGen,
  path: entry.path,
  moveMark: entry.moveMark,
})
```

`HaltService.epoch(projectId)` (`packages/host/src/halt/service.ts`) returns:

```ts
`${epochs.hostGen}:${epochs.host}:${epochs.projectGens[projectId] ?? 0}:${epochs.projects[projectId] ?? ""}`
```

`HostPermissionPipeline.inForce()` continues folding `coverage.authorityHash`, `this.core.binding()`, and `halt.epoch(projectId)` into the pipeline `authorityHash`. Because `delegationGen` increments on every revoke, opt-out, delegate, and move-mark change, two identical delegations issued in the same millisecond produce distinct `authorityHash` values and distinct `decisionId` and `reuseKey` hashes.

### 3.5 Alignment with `MemoryStoreService`

`MemoryStoreService` (`packages/host/src/memory/store.ts`) already enforces monotonic integer epochs (`binding_epoch`, `serving_epoch`, `grant_epoch`, `source_epoch`) and validates them inside `revalidateResponse(actor, fence)`. `AuthorityCoordinator` exposes `workspaceBindingEpoch(workspaceId)` derived from the sum/tuple of current `enrollment` generations of all projects in `workspaceId` plus its `ProjectGroupService` `ownerMoveMark`. When any project in a workspace is forgotten, re-enrolled, or moved, `resolveWorkspaceBinding(workspaceId)` advances `bindingEpoch`, which invalidates active `MemoryReadFence` tokens and paginated cursors automatically without altering `memory_epochs` SQLite tables.

## 4. Quiescence barrier (`EffectGate`) and `KeyedQueue` lock ordering

New module: `packages/host/src/authority/effect-gate.ts`.

### 4.1 Fair read-permit and write-drain state machine

`EffectGate` generalizes Buzz's `SessionAdmissionGate` (`nip_fi_gate.rs`) to host authority scopes. Every scope key has a `GateSlot`:

```ts
interface GateWaiter {
  kind: "read" | "write";
  resolve: () => void;
}

interface GateSlot {
  key: string;                 // `${kind}:${scopeId}`
  activeReaders: number;
  writerActive: boolean;
  draining: boolean;
  waiters: GateWaiter[];       // strict FIFO queue
  activePermits: Set<AbortController>;
}
```

Canonical lock acquisition order across scopes prevents multi-scope AB-BA deadlocks:

```
1. host-halt:host
2. audience-slack:slack
3. connector:<connectorId>        (lexicographic by scopeId)
4. device-auth:<deviceId>         (lexicographic by scopeId)
5. project-halt:<projectId>       (lexicographic by scopeId)
6. enrollment:<projectId>         (lexicographic by scopeId)
7. delegation:<projectId>         (lexicographic by scopeId)
8. context-graph:<projectId>      (lexicographic by scopeId)
9. context-self:<projectId>       (lexicographic by scopeId)
10. context-link:<src>-><dst>     (lexicographic by scopeId)
```

#### Reader path: `acquireEffect(stamp, options)`

```ts
export interface EffectPermit {
  readonly id: string;
  readonly stamp: AuthorityStamp;
  readonly signal: AbortSignal;
  readonly deadlineMs?: number;
  assertLive(): void;     // throws AuthorityFenceError if signal aborted or now >= deadlineMs
  release(): void;        // idempotent; drops all read permits in reverse order
}
```

Steps executed by `acquireEffect(stamp, options)`:

1. Derive the canonical sorted list of scope keys from `stamp` (always including `host-halt:host` plus all entries in `stamp.scopes`).
2. **Fast fail-closed pre-check (no lock wait):** If any target slot has `slot.draining === true` or `options.deadlineMs !== undefined && clock() >= options.deadlineMs`, return `{ ok: false, code: "authority-draining" | "effect-expired" }` immediately without entering the waiter queue.
3. Acquire fair read slots in canonical order: a reader enters immediately only when `!slot.writerActive && !slot.draining && slot.waiters.length === 0`. Otherwise it pushes `{ kind: "read", resolve }` to `slot.waiters`. If a writer enters `draining = true` while a reader is queued, the writer wakes queued readers immediately after setting `draining = true` so they fail closed instead of blocking.
4. **Authoritative check under the read permits:** Check `slot.draining === false` on every acquired slot, check `deadlineMs` (`now < deadlineMs`; equality is expired), and run `authority.verifyStamp(stamp, options)`.
5. If any check fails, release all acquired read slots in reverse order and return the `StampCheckResult` failure.
6. Register a fresh `AbortController` in each slot's `activePermits` set and return `EffectPermit`.
7. Callers MUST hold `EffectPermit` only across a bounded side effect (commit, provider keystroke, IPC call, HTTP egress, SSE frame write, launch file write) and release it in a `finally` block. Callers MUST NEVER hold `EffectPermit` across unbounded model turns, human prompt waits, or retry backoffs.

#### Writer paths: two explicit modes

`EffectGate` provides two writer operations to match the two durability shapes in Infinite:

1. **`fenceAfterDurableCommit(scopes, options)`** (used by `HaltService.engage()`, `HaltService.release()`, `PermissionDelegationService.revoke()`, `PermissionDelegationService.optOut()`, `PermissionDelegationService.delegate()`, `ProjectContexts.setContext()`, `ProjectContexts.setLinks()`, and device revocation):
   - Precondition: the caller has already committed the new monotonic generation to its authoritative `.sealed` file (so a crash at any point after Step 0 preserves the revocation on disk).
   - Step 1 (synchronous, before lock wait): for every scope in canonical order, set `slot.draining = true`, abort every `AbortController` in `slot.activePermits`, and trigger any registered external fences (such as `permissionDelivery.fenceRetired()` and `teams.permissionAuthorityChanged()`).
   - Step 2 (bounded quiescence barrier): acquire the fair write lock on every scope in canonical order and wait until `slot.activeReaders === 0` or `drainTimeoutMs` (default `5_000` ms) expires.
   - Step 3: if all write locks are acquired within `drainTimeoutMs`, run synchronous/fast `teardown()` (for example: mark live stream handles retired, cancel in-memory retry timers, and clear cached authorization snapshots), clear `slot.draining = false`, release write locks, and return `{ fenced: true }`.
   - Step 4: if `drainTimeoutMs` expires while some `activeReaders > 0`, release any partially acquired write locks, leave `slot.draining = false` (the already-committed higher durable generation continues rejecting all post-fence `acquireEffect()` calls via `verifyStamp()`), run `teardown()` for already-quiesced resources, and return `{ fenced: false, authorityFence: "uncertain", remainingEffectIds }`. Teardown never hangs indefinitely.

2. **`withExclusiveBarrier(scopes, options)`** (used by `RepoEnrollmentService.enroll()`, `RepoEnrollmentService.setAutonomy()`, and `MirroredProjects.forget()` where in-flight bounded operations on a project must settle before mutating the project's enrollment):
   - Step 1: set `slot.draining = true` and abort active bounded permits in canonical scope order.
   - Step 2: acquire the fair write locks up to `drainTimeoutMs` (default `5_000` ms). If timeout expires before `activeReaders === 0`, clear `slot.draining = false`, release locks, and throw `TeamError(409, "project-busy", "An operation for this project is still settling. Retry after it finishes.")`.
   - Step 3: run `mutate()` (persisting the updated `.sealed` file with incremented `enrollmentGen`), run fast `teardown()`, clear `slot.draining = false`, and release write locks.

### 4.2 Generalizing `permissionWriteFence` into `authorityWriteFence`

`packages/host/src/permission-write-fence.ts` is extended (retaining `permissionWriteFence` as a thin wrapper for backward compatibility) to `authorityWriteFence(settle)` mounted on `/api` in `packages/host/src/server.ts`:

- Every mutating HTTP route (`method` not in `GET`, `HEAD`, `OPTIONS`) awaits `settle(res.locals.fencedScopes)` before sending `res.json()`.
- `settle()` runs both:
  1. Existing permission delivery settlement (`teams.permissionAuthorityChanged()` + `permissionDelivery.fenceRetired()`), which attaches `deliveryFence: "uncertain"` when unconfirmed.
  2. Any scope drain recorded during the route that timed out, which attaches `authorityFence: "uncertain"` and also sets `deliveryFence: "uncertain"` when a permission scope was affected so existing CLI checks continue to print the warning line.
- Read-only routes (`GET`, `HEAD`, `OPTIONS`) bypass the write fence as today.

### 4.3 `KeyedQueue` lock-ordering proof (zero re-entrant deadlock)

Infinite's orchestration services serialize per-entity mutations through `KeyedQueue` (`packages/host/src/keyed-queue.ts`, ADR-0016). To guarantee zero deadlock between `EffectGate` and `KeyedQueue`, every caller enforces three strict rules:

1. **Acyclic global lock order:**

```mermaid
flowchart TD
  A["HTTP route / HaltService.serial / RepoEnrollment.projectLocks"] --> B["EffectGate write-drain (canonical scope order, bounded 5s)"]
  B -->|"release EffectGate write lock before queue fan-out"| C["KeyedQueue hierarchy: routine -> project -> goal -> mission -> run -> team-project"]
  C -->|"leaf bounded effect only"| D["EffectGate read-permit (EffectPermit, fast-fail on draining)"]
  D --> E["EvidenceStore.write / writeSealed (synchronous leaf)"]
```

2. **No `KeyedQueue` call under `EffectPermit`:** An `EffectPermit` is strictly a leaf async lock around bounded side effects (PTY write, Slack API call, Linear API call, launch context write, SSE frame write). Code holding an `EffectPermit` MUST NOT call `enqueue()` on any `KeyedQueue`, MUST NOT call `HaltService.engage()` or `release()`, and MUST NOT call `EffectGate` write-drain.
3. **No `EffectGate` write-drain inside `KeyedQueue`:** Authority mutations (`HaltService.engage`, `PermissionDelegationService.revoke`, `RepoEnrollmentService.enroll`, `MirroredProjects.forget`, `ProjectContexts.setLinks`) run outside `GoalService`, `MissionService`, `RoutineService`, and `TeamService` queues. In `HaltService.engage()`:
   - `renewEpoch(target)` writes `halt-epochs.sealed` (incrementing `hostGen` or `projectGens[projectId]`).
   - `persist()` writes `halt.sealed`.
   - `effectGate.fenceAfterDurableCommit(haltScopes)` drains active leaf `EffectPermit` holders and releases the write lock.
   - Only after the write lock releases does `finishEngage()` invoke `routines.haltPause`, `goals.haltPause`, `missions.haltPause`, and `teams.haltPause` via `pauseWithPendingCreates()`.
   - Because any `KeyedQueue` task attempting `acquireEffect()` while `draining === true` fails fast in Step 2 without waiting on the write lock, and no `EffectPermit` holder ever awaits a `KeyedQueue` lock, no wait cycle can form.

## 5. Compare-before-sink `snapshot()` and host-mediated context provenance

New module: `packages/host/src/authority/provenance.ts`.

### 5.1 Honesty boundary and `PRODUCT.md` preservation

This mechanism governs **host-mediated context retrieval, session continuation metadata, and automatic cross-boundary sharing**. Two boundaries are explicit:

1. **Conversation history rule (`PRODUCT.md`):** Revoking a `ProjectContext` link, changing Slack `organizationScope`, or rotating enrollment stops future retrieval and stops automatic downstream sharing. Text already delivered into a conversation stays part of that conversation's recorded history and is never retroactively erased from session journals or provider transcripts.
2. **Non-goal (arbitrary process exfiltration):** A running coding agent executes shell tools and makes provider API calls inside its execution identity. OS account isolation (`infinite-agent`), Sprite boundaries, egress proxy rules, and GitHub credential proxy grants (`docs/security.md`) contain file reads and TLS exfiltration. Application-level provenance tracking does not contain arbitrary process exfiltration.

### 5.2 Structured provenance schema and non-cloneable `ProvenanceFlowState`

When host-mediated context enters a session, continuation, team member launch, mission coordinator prompt, or intake record, the host records structured provenance entries:

```ts
export type ContextSourceKind =
  | "project-context"
  | "project-context-link"
  | "memory-lesson"
  | "blackboard-entry"
  | "intake-thread"
  | "session-continuation"
  | "unknown";

export interface ContextProvenanceEntry {
  sourceKind: ContextSourceKind;
  projectId: string;
  enrollmentGen: number;
  contextGen: number;
  contentDigest: string;      // SHA-256 hex digest of exact delivered UTF-8 content
  linkId?: string;            // `${sourceProjectId}->${targetProjectId}` for project-context-link
  linkGen?: number;           // exact per-edge monotonic linkGen
  audienceGen?: number;       // Slack audienceGen for intake-thread
  sourceRef?: string;         // opaque source ID (sessionId, entryId, recordId, issueId)
  capturedAt: string;
}

export interface PersistedProvenanceState {
  version: 1;
  entries: ContextProvenanceEntry[];
  unresolvedInput: boolean;
  carriedRetiredLink: boolean;
  stateDigest: string;        // SHA-256 over canonicalJson({ version: 1, entries, unresolvedInput, carriedRetiredLink })
}

export interface ProvenanceSnapshot {
  readonly stateDigest: string;
  readonly entryCount: number;
  readonly unresolvedInput: boolean;
  readonly carriedRetiredLink: boolean;
  readonly capturedStamp: AuthorityStamp;
}
```

Modeled directly on [`ifc-core::FlowState`](https://github.com/block/buzz/blob/ec6cdf1e2d32d63215cdcd57dd18696476e08d03/crates/ifc-core/src/lib.rs#L220-L315):

- `ProvenanceFlowState` is **monotonic and non-cloneable** (no `.clone()`, `.clear()`, or `.remove()` methods exist on the class).
- `observe(entry)` appends a validated `ContextProvenanceEntry`, deduplicates identical `(sourceKind, projectId, enrollmentGen, contextGen, linkGen, contentDigest)` tuples, and recomputes `stateDigest`.
- `markUnknown()` permanently latches `unresolvedInput = true`. Legacy sessions, unparseable provenance records, or context from unverified bindings call `markUnknown()`.
- `snapshot(authority)` returns a frozen, inert `ProvenanceSnapshot` capturing `stateDigest`, `entryCount`, `unresolvedInput`, `carriedRetiredLink`, and the current `AuthorityStamp` for all referenced scopes.

### 5.3 `compareBeforeSink()` algorithm

Every automatic host-mediated egress sink executes `compareBeforeSink()` inside an `EffectPermit` immediately before writing to its target:

```ts
export interface SinkDestination {
  kind:
    | "session-launch"
    | "session-continuation"
    | "team-member-launch"
    | "blackboard-cross-project"
    | "intake-slack-egress"
    | "intake-linear-egress"
    | "mcp-connector-egress"
    | "feed-projection";
  targetProjectId?: string;
  targetGroupId?: string;
  audienceScope?: "slack" | "connector" | "owner-only";
  connectorId?: string;
  automatic: boolean;
}

export type SinkCheckResult =
  | { ok: true; verifiedAt: string; snapshotDigest: string }
  | {
      ok: false;
      code:
        | "provenance-unknown"
        | "provenance-drifted"
        | "destination-widens-audience"
        | "link-revoked"
        | "enrollment-retired"
        | "audience-retired"
        | "halt-active"
        | "authority-unavailable";
      retryable: boolean;
      reason: string;
    };
```

Decision order inside `compareBeforeSink(flow, preCheckSnapshot, destination, authority)`:

1. **Snapshot drift check (`ifc-core` `snapshot()` rule):** Compare `flow.currentDigest()` against `preCheckSnapshot.stateDigest`. If they differ, return `provenance-drifted` (`retryable: true` after re-evaluation). This catches any input that entered the session or builder between pre-check and sink execution.
2. **Authority stamp verification:** Run `authority.verifyStamp(preCheckSnapshot.capturedStamp)`. Map `authority-unavailable` to `authority-unavailable`, `halt-active` to `halt-active`, and any retired scope to `enrollment-retired`, `link-revoked`, or `audience-retired`.
3. **Unknown provenance check for automatic sharing:** If `destination.automatic === true` and `flow.unresolvedInput === true`, fail closed with `provenance-unknown` (`retryable: false`).
4. **Carried retired link check:** If `destination.automatic === true` and `flow.carriedRetiredLink === true`, fail closed with `link-revoked` (`retryable: false`) for every cross-project, intake, connector, Blackboard, or feed sink.
5. **Per-entry destination compatibility check:** For every `entry` in `flow.entries`:
   - Verify `entry.enrollmentGen` matches the live active enrollment generation of `entry.projectId`.
   - If `entry.sourceKind === "project-context-link"`, verify that `entry.linkId` is still active at exact `entry.linkGen`, and that `destination.targetProjectId` (when set) matches the link's consuming project (preserving `PRODUCT.md`'s rule that context links are directional and non-transitive).
   - If `destination.audienceScope === "slack"`, verify that `entry.projectId` belongs to the current verified `organizationScope.workspaces` and that `audience-slack` matches `entry.audienceGen` (when present) and `preCheckSnapshot.capturedStamp`.
   - If `destination.audienceScope === "connector"`, verify that `entry.projectId` belongs to the current `McpConnector.projectIds` and that `connector:<connectorId>` matches the stamped generation.
   - If `destination.kind === "blackboard-cross-project"`, verify that `entry.projectId === destination.targetProjectId` OR an active directional `ProjectContext` link (`entry.projectId -> destination.targetProjectId`) exists with matching enrollment and audience bindings (coordinating with `docs/superpowers/specs/2026-12-29-blackboard-reconciliation-design.md`).
   - If any entry references a project outside the destination's authorized audience, fail closed with `destination-widens-audience` (`retryable: false`).

### 5.4 Session creation and continuation behavior (`ProjectContexts`, `Manager`, `TeamLauncher`)

1. **`ProjectContexts.snapshotWithProvenance(projectId)` (`packages/host/src/project-context.ts`):**
   - Extends `snapshot(projectId)` to return `{ version, text, sources, linksVersion, root, provenanceEntries, authorityStamp }`.
   - For the project's own context, records `(sourceKind: "project-context", projectId, enrollmentGen, contextGen, contentDigest: sha256(own.text))`.
   - For each linked project, records `(sourceKind: "project-context-link", projectId: link.projectId, enrollmentGen: targetEnrollmentGen, contextGen: targetContextGen, linkId: "${projectId}->${link.projectId}", linkGen: link.linkGen, contentDigest: sha256(source.text))`.
2. **Session creation (`Manager.createRecorded`, `TeamLauncher.planSprite`, `TeamLauncher.launchMember`):**
   - Captures `ProvenanceSnapshot` when building launch context.
   - Immediately before `writeLaunchContext()` and `startWorker()`, acquires `EffectPermit` on the stamped scopes and calls `compareBeforeSink(flow, snapshot, { kind: "session-launch" | "team-member-launch", targetProjectId: projectId, automatic: Boolean(request.team) })`.
   - If a link was revoked or enrollment changed while preparing a checkout or Sprite golden image, launch aborts fail-closed before writing context into the checkout or Sprite.
   - Persists `authorityStamp` and `provenance` inside `sessions/<id>/meta.sealed`.
3. **Session continuation (`Manager.resumeOnce` and `packages/host/src/context-continuation.ts`):**
   - Loads parent `session.provenance` from `meta.sealed`. If the parent is a legacy session without `provenance`, initializes a new flow with `unresolvedInput = true`.
   - Verifies that `projectId`, `projectRoot`, and the project's own `enrollmentGen` still match live state (if the project was forgotten, moved, or replaced with another repository binding, refuses resume with `409 enrollment-retired`).
   - Copies every parent provenance entry into the resumed session's `ProvenanceFlowState` with `sourceKind: "session-continuation"` (retaining the original `projectId`, `enrollmentGen`, `contextGen`, `linkId`, `linkGen`, and `contentDigest`).
   - Re-checks any `project-context-link` entries carried from the parent:
     - If a previously delivered link was revoked, resume in the **same project** still succeeds (to uphold `PRODUCT.md`: already-delivered conversation history remains part of the conversation), `ProjectContexts.snapshot()` excludes the revoked link from any new context injection, and the resumed session sets `carriedRetiredLink = true`.
     - Because `carriedRetiredLink === true`, any subsequent **automatic** cross-project sharing, feed projection, or intake egress out of that resumed session fails closed in `compareBeforeSink()` with `link-revoked`.
   - `assertFreshNativeContext()` (`packages/host/src/context-continuation.ts`) continues rejecting native history-selection flags on fresh launches so conversations cannot bypass `Manager.resumeOnce()` provenance inheritance.

## 6. Deferred-consumer integration and missed-invalidation reconciliation

### 6.1 Consumer fencing matrix

| Consumer (`packages/host/src/`) | Captured `AuthorityStamp` scopes at admission | Bounded `EffectPermit` window | Behavior on `authority-retired` | Reconciliation on restart or missed hint |
| --- | --- | --- | --- | --- |
| `permission-pipeline.ts`, `permission-delivery.ts`, `permission-headless.ts` | `host-halt`, `project-halt`, `delegation`, `enrollment` | Commit 1 + `target.answer()` + Commit 2 (or headless hook reply) | Record `refusal` (never resend); return request to owner. | Startup + periodic reconciler retires pending deferrals and aborts in-flight `delivering` handles. |
| `team-launcher.ts`, `teams.ts` | `host-halt`, `project-halt`, `enrollment`, `context-self`, `context-graph`, `context-link[]` | `writeLaunchContext()` through `startWorker()` / `spriteLaunch()` | Cancel queued member launch; do not start worker; mark run held/blocked if enrollment retired. | Startup + `TeamService.tick()` revalidates queued launches before preparing worktrees. |
| `manager.ts`, `cmux/index.ts` | `host-halt`, `project-halt`, `enrollment`, `context-self`, `context-link[]` | `meta.sealed` write through `startWorker()` | Abort launch (`409`); no worker spawned. | `resumeOnce()` validates own `enrollmentGen` and inherits parent provenance. |
| `intake.ts`, `intake-slack.ts` | `host-halt`, `audience-slack`, `enrollment` (for every workspace in `organizationScope`) | `linear.createIssue()`, `linear.comment()`, `client.post()`, `missions.create()` | Permanently mark `IntakeRecord` held with `authority-retired` and cancel pending outbound messages/comments; never revive on re-enable. | Startup + periodic `AuthorityReconciler` sweeps `IntakeStore` records and cancels retry timers. |
| `mcp-requests.ts` | `host-halt`, `connector`, `enrollment` (for every checkout in `scope.selectedCheckouts`) | `store.create()`, `missions.answer()`/`steer()`/`pause()`/`resume()`/`cancel()` | Throw `McpRequestError("request-unavailable")` and freeze queued record. | Startup + periodic sweep retires queued external records whose `connector` or `enrollment` gen advanced. |
| `live.ts`, `server.ts` (`/api/events`), `remote-access.ts` (`events-open`) | `device-auth`, `host-halt`, plus `enrollment` for subscribed session projects | Per-listener `emit()` / `writeFrame()` | Terminate stream immediately with terminal event `close {"reason":"authority-revoked"}`. | Periodic `AuthorityReconciler` (15 s) + `EffectGate` teardown closes every stale stream. |
| `evidence/outbox.ts`, `team-outbox.ts` | Synchronous SQLite projectors (`configurations`, `outcomes`, `routing`, `verdicts`) remain local; async external effects capture `AuthorityStamp` in durable job rows | Individual external effect dispatch | Mark async job `retired` (terminal, never retried). | Startup + outbox worker checks `verifyStamp()` before every dispatch (coordinates with Item 5). |
| `evidence/blackboard.ts` (mission projection) | `host-halt`, `enrollment` (source + target), `context-link` or `audience-slack` | Query assembly and response emission | Omit unauthorized cross-project entries or emit `resync` (`visibility-changed`). | Visibility generation increments on authority change (coordinates with Item 2). |
| `memory/store.ts`, `memory/planner-context.ts` | Workspace `bindingEpoch` derived from `enrollment` gens + `ownerMoveMark` | `revalidateResponse(actor, fence)` before injecting planner lessons | Drop stale lessons (`retrievePlannerLessons` returns `[]`). | Existing `MemoryStoreService` epoch checks enforce on every read. |

### 6.2 Missed-invalidation reconciliation (`AuthorityReconciler`)

Modeled on [`NipFiDisconnect.tla`](https://github.com/block/buzz/blob/ec6cdf1e2d32d63215cdcd57dd18696476e08d03/docs/spec/NipFiDisconnect.tla#L45-L84), safety never depends on timely delivery of an in-memory event or bus hint:

1. **Zero positive authority caching:** `AuthorityCoordinator.verifyStamp()` always reads the current in-process authoritative state backed by the domain `.sealed` services (which update synchronously on commit and fail closed on `uncertain` or unreadable files). Dropping 100% of `WorkChangeBus` hints cannot admit a single stale side effect. This closes Buzz's `Fault = "cache"` and `Fault = "open"` classes.
2. **Startup reconciliation (runs before HTTP, remote, Slack, and scheduler startup):**
   - Loads every authoritative `.sealed` file (`halt.sealed`, `halt-epochs.sealed`, `permission-delegations/state.sealed`, `repo-enrollments.sealed`, `project-context-*.sealed`, `authority-epochs.sealed`).
   - Compares each scope's `.sealed` generation against `EvidenceStore.authority_scopes`:
     - If `.sealed` generation > SQLite generation (crash between `.sealed` commit and SQLite mirror), fast-forwards SQLite to match `.sealed`.
     - If SQLite generation > `.sealed` generation (`.sealed` file was rolled back to an older copy while SQLite kept a higher generation), latches `rollbackDetected = true` on that scope, refuses all admissions and deferred deliveries for that scope with `authority-rollback-detected`, writes an audit entry via `AuditChain.appendInTx` (Item 7c), and leaves `HaltService.engage()` fully operational so the owner can halt the host immediately.
     - If `EvidenceStore` is unavailable, serves generation checks directly from the `.sealed` files and keeps SQLite-backed modules closed as today.
   - Runs `reconcileConfigOnStartup()` to advance generations for any offline configuration change (`organizationScope`, `mcp.connectors`, `config.tokens`, removed `config.projects`).
   - Sweeps persisted queued `IntakeRecord` items and queued external outbox jobs and marks any record with a retired `AuthorityStamp` permanently `authority-retired`.
3. **Periodic and event-driven sweep (`RECONCILE_INTERVAL_MS = 15_000`):**
   - Triggered immediately on post-commit `WorkChangeBus` `authority.changed` hints and on a 15 s timer so dropped hints still converge within one sweep interval.
   - Calls the exact same `verifyStamp()` predicate used by inline `acquireEffect()` across all registered open handles (`LiveFeed` listeners, SSE connections, remote `events` streams, pending `IntakeSlackSurface` retry timers, open `HeadlessPermissionChannel` deferrals).
   - Retires only handles whose captured `generation` fails exact match (or satisfies `capturedGen <= retiredThrough` on scope-wide disable) and leaves handles admitted under a later regrant generation untouched. This upholds the `ScopedDisconnect` invariant from `NipFiDisconnect.tla`.

## 7. Storage schemas, migrations, and error contracts

### 7.1 `EvidenceStore` SQLite module (`authority-ledger`, version 1)

Obeys `packages/host/src/evidence/store.ts` (`checkedSql` statement restrictions) and `docs/security.md` C1 at-rest privacy rules: plain columns store only opaque UUIDs, enums, integers, SHA-256 hex digests, blind indexes, and timestamps; project IDs, paths, link targets, and relationship strings stay encrypted inside AES-256-GCM envelopes using `tx.seal(...)`.

Add two blind-index classes to `packages/host/src/evidence/crypto.ts`: `"authority-scope"` and `"provenance-entity"`.

```sql
CREATE TABLE IF NOT EXISTS authority_scopes (
  scope_key_hmac  TEXT PRIMARY KEY,
  scope_kind      TEXT NOT NULL CHECK (scope_kind IN (
                    'host-halt','project-halt','enrollment','context-self',
                    'context-link','context-graph','delegation',
                    'audience-slack','connector','device-auth'
                  )),
  generation      INTEGER NOT NULL CHECK (generation >= 1),
  retired_through INTEGER NOT NULL DEFAULT 0 CHECK (retired_through >= 0),
  active          INTEGER NOT NULL CHECK (active IN (0, 1)),
  binding_digest  TEXT NOT NULL,
  updated_at      TEXT NOT NULL,
  encrypted_meta  TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS authority_scopes_by_kind
  ON authority_scopes (scope_kind, updated_at);

CREATE TABLE IF NOT EXISTS authority_transitions (
  seq             INTEGER PRIMARY KEY AUTOINCREMENT,
  scope_key_hmac  TEXT NOT NULL,
  scope_kind      TEXT NOT NULL,
  from_generation INTEGER NOT NULL CHECK (from_generation >= 0),
  to_generation   INTEGER NOT NULL CHECK (to_generation > from_generation),
  action          TEXT NOT NULL CHECK (action IN (
                    'init','grant','update','revoke','retire','halt-engage',
                    'halt-release','config-drift','rollback-alarm'
                  )),
  at              TEXT NOT NULL,
  encrypted_detail TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS authority_transitions_by_scope
  ON authority_transitions (scope_key_hmac, seq);

CREATE TABLE IF NOT EXISTS context_provenance (
  entity_key_hmac TEXT NOT NULL,
  entity_kind     TEXT NOT NULL CHECK (entity_kind IN ('session','team-run','mission','intake')),
  entry_seq       INTEGER NOT NULL CHECK (entry_seq >= 1),
  source_kind     TEXT NOT NULL CHECK (source_kind IN (
                    'project-context','project-context-link','memory-lesson',
                    'blackboard-entry','intake-thread','session-continuation','unknown'
                  )),
  project_key     TEXT NOT NULL,
  enrollment_gen  INTEGER NOT NULL CHECK (enrollment_gen >= 0),
  context_gen     INTEGER NOT NULL CHECK (context_gen >= 0),
  link_gen        INTEGER,
  content_digest  TEXT NOT NULL,
  unresolved      INTEGER NOT NULL DEFAULT 0 CHECK (unresolved IN (0, 1)),
  captured_at     TEXT NOT NULL,
  encrypted_detail TEXT NOT NULL,
  PRIMARY KEY (entity_key_hmac, entry_seq)
);

CREATE INDEX IF NOT EXISTS context_provenance_by_project
  ON context_provenance (project_key, enrollment_gen);
```

Lifecycle hooks on `authorityLedgerModule: EvidenceModule`:

- `runIds(db)`: returns `[]` (`authority_scopes` and `authority_transitions` are host-lifetime monotonic counters and MUST NEVER be deleted by `evidence.sweep()`, because deleting a counter would allow generation reuse!).
- `deleteRun(tx, runId)`: deletes only `context_provenance` rows where `entity_kind = 'team-run'` and `entity_key_hmac = tx.index("provenance-entity", "team-run:" + runId)`. Never deletes `authority_scopes` or `authority_transitions`.
- `counts(db)`: reports `{ scopes, transitions, provenanceRows }`.

### 7.2 Authoritative `.sealed` file schemas and migrations

1. **`stateDir/halt-epochs.sealed` (upgrade v1 -> v2, scope `"halt-epochs"`):**
   ```ts
   type HaltEpochsV2 = {
     version: 2;
     host: string;                       // existing UUID retained
     hostGen: number;                    // strictly monotonic integer >= 1
     projects: Record<string, string>;   // existing UUID map retained
     projectGens: Record<string, number>;
     revision?: number;                  // Item 7c witness checkpoint monotonic revision
     chainRef?: {                        // Item 7c audit chain linkage
       instanceId: string;
       restoreEpoch: number;
       seq: number;
     };
   };
   ```
   Migration: `readHaltEpochs()` accepts both `version: 1` and `version: 2`. On v1 load, it upgrades in memory (`hostGen = 1`, `projectGens[id] = 1` for every key in `projects`) and writes v2 on startup reconciliation or next epoch renewal. Unreadable files stay fail-closed (`{ state: "unreadable" }`). This merged v2 shape satisfies both Item 3 monotonic generations and Item 7c witnessed checkpoints without a second format bump.

2. **`stateDir/permission-delegations/state.sealed` (scope `"permission-delegations"`):**
   Add optional top-level `generations?: Record<string, { generation: number; active: boolean; retiredThrough: number }>` and optional `entry.delegationGen?: number`. On load, missing `generations` initializes `generation = 1, active = true` for existing active `entries` and `generation = 1, active = false, retiredThrough = 1` for existing `optOuts` and `knownProjectIds` without entries. Every subsequent mutation writes full `generations` and `delegationGen`.

3. **`stateDir/repo-enrollments.sealed` (upgrade v1 -> v2, scope `"repo-enrollments"`):**
   Add `generations: Record<string, { generation: number; active: boolean; retiredThrough: number; pathDigest: string }>`. On v1 load, initializes `generation = Math.max(1, entry.revision), active = true, retiredThrough = 0` for each enrolled project. `MirroredProjects.forget(projectId)` calls `enrollment.retire(projectId)`, which sets `active = false`, increments `generation`, sets `retiredThrough = generation`, and persists atomically. Subsequent `MirroredProjects.resolve()` + `enrollment.restore(project.id)` allocates `generation + 1` and sets `active = true` rather than reusing the pre-forget generation.

4. **`stateDir/contexts/<projectId>.sealed` and `stateDir/context-links/<projectId>.sealed`:**
   - `storedContext` adds `contextGen: number` (defaulting to `Math.max(1, version)` on legacy read).
   - `storedLinks` adds `graphGen: number` (defaulting to `Math.max(1, version)`), per-link `linkGen: number` (defaulting to `1`), and `retiredLinks: Record<string, number>` mapping each previously linked `targetProjectId` to the highest `linkGen` ever allocated for that edge. Removing a link moves `targetProjectId -> linkGen + 1` into `retiredLinks`; re-adding the same target allocates `retiredLinks[targetProjectId] + 1`.

5. **`stateDir/authority-epochs.sealed` (new file, scope `"authority-epochs"`, mode `0600`):**
   ```ts
   type AuthorityEpochsFile = {
     version: 1;
     scopes: Record<string, {
       kind: "audience-slack" | "connector" | "device-auth";
       scopeId: string;
       generation: number;
       retiredThrough: number;
       active: boolean;
       bindingDigest: string;
       updatedAt: string;
     }>;
   };
   ```
   Missing file (`ENOENT`) initializes cleanly on first startup from current config with generation `1` per configured scope and writes atomically via `writeSealed`. Any parse, auth-tag, or I/O error fails closed (`authority-unavailable`).

6. **`sessions/<id>/meta.sealed` and `intake/records/<issueId>.sealed`:**
   - `Session` adds optional `authorityStamp?: AuthorityStamp` and `provenance?: PersistedProvenanceState`. Legacy sessions without `provenance` remain readable and resumable in their own project while latching `unresolvedInput = true` for automatic external sharing.
   - `IntakeRecord` adds optional `authorityStamp?: AuthorityStamp` and optional terminal `retiredReason?: string`. On upgrade from `0ac5a92b`, already-`started` records whose current `slackAudienceId` or external `scope` still validates receive a one-time stamped baseline at current generation on first load, while `queued` unstarted records re-validate under current generations before mission creation.

### 7.3 Error and response contracts

| HTTP status | Error `code` | `retryable` | Trigger | Caller action |
| --- | --- | --- | --- | --- |
| `409` | `authority-retired` | `false` | Captured `AuthorityStamp` generation no longer matches live active generation (revoke, regrant, unenroll, halt transition, link removal). | Permanently discard deferred operation; user or owner must create a fresh request under current authority. |
| `409` | `authority-draining` | `true` | Target scope is actively draining inside `EffectGate` write barrier. | Reload current authority state and re-admit if still authorized. |
| `503` | `authority-unavailable` | `true` | Required `.sealed` file, `EvidenceStore`, or workspace binding verifier is unreadable. | Fail closed; hold deferred effects until storage recovers. |
| `409` | `authority-rollback-detected` | `false` | SQLite `authority_scopes.generation` exceeds authoritative `.sealed` generation at startup. | Block affected scope until owner completes restore ceremony (Item 7c); `POST /api/halt` stays permitted. |
| `409` | `provenance-unknown` | `false` | Automatic sharing sink encountered `unresolvedInput === true` or legacy untracked session provenance. | Block automatic share; allow only explicit owner-initiated read/download. |
| `409` | `provenance-drifted` | `true` | `ProvenanceFlowState.currentDigest()` changed after `snapshot()` was captured before sink execution. | Re-run full `compareBeforeSink()` authorization against updated flow state. |
| `403` | `destination-widens-audience` | `false` | Destination includes projects, Slack channels, or connectors not authorized for all accumulated provenance entries. | Block egress permanently. |
| `409` | `link-revoked` | `false` | Contributing `ProjectContext` link was removed or replaced (including carried links in resumed sessions). | Block automatic cross-project/external egress; keep same-project conversation history intact. |
| `409` | `enrollment-retired` | `false` | Project enrollment changed, was forgotten, or failed repository binding verification. | Block launch, continuation, or egress until re-enrolled. |
| `200` + annotation | `deliveryFence: "uncertain"` / `authorityFence: "uncertain"` | n/a | Bounded `EffectGate` drain (5 s) timed out on a mutating HTTP route. | Surface warning to CLI/client; log remaining effect IDs; rely on durable generation to reject all post-fence work. |

## 8. Verification contract: seeded simulator and red mutants

Implement a deterministic seeded simulator at `tests/authority-fence-sim.test.ts` (run on the enrolled cloud runner via `python3 scripts/cloud-check.py -- node --import tsx --test tests/authority-fence-sim.test.ts`). The simulator prints its seed on every run (`SIM_SEED`, default random per run, reproducible via env var) and uses a deterministic virtual clock supporting zero-millisecond bursts and backward wall-clock jumps.

### 8.1 Required simulator scenarios

1. **Revoke and identical regrant across all five domains:** Admit deferred work under generation `g`, execute revoke/unenroll/link-remove/audience-remove (`g -> g + 1, active = false`), re-grant the exact same configuration within `0 ms` and after a `-60 s` clock jump (`g + 1 -> g + 2, active = true`), then attempt to execute both the old work (MUST fail `authority-retired`) and newly admitted work under `g + 2` (MUST succeed).
2. **Delayed delivery under halt, revocation, and link removal:** Enqueue permission delivery, intake Slack message, Linear comment, MCP reply, and team launch; delay dispatch across randomized revocations and halts; assert zero side effects commit under retired stamps.
3. **Quiescence barrier race and bounded timeout:** Start `N` bounded effects holding `EffectPermit`, trigger `fenceAfterDurableCommit()`, spawn post-fence admissions concurrently, and assert: (a) every post-fence admission rejects immediately, (b) teardown starts strictly after all pre-fence permits release, and (c) an intentionally hung permit triggers the 5 s timeout, returns `authorityFence: "uncertain"`, does not deadlock, and still blocks all post-fence admissions.
4. **`KeyedQueue` + `EffectGate` lock-order fuzzing:** Run randomized concurrent `HaltService.engage()`, `HaltService.release()`, `GoalService` -> `TeamService`, `MissionService` -> `TeamService`, `IntakeSlackSurface`, and `PermissionDelegationService` operations with injected async yields; assert all operations settle within a strict step bound with zero deadlocks.
5. **Compare-before-sink `snapshot()` drift and continuation provenance:**
   - Capture `ProvenanceSnapshot`, inject a new `observe()` entry before sink execution, and assert `compareBeforeSink()` returns `provenance-drifted`.
   - Create session in project `A` with link `A -> B`, revoke link `A -> B`, resume session in `A`, and assert: (a) resume succeeds and preserves recorded conversation history, (b) new `ProjectContexts.snapshot("A")` omits `B`, and (c) automatic egress from the resumed session to project `C`, Slack, or mission Blackboard fails closed with `link-revoked`.
   - Attempt automatic sharing from a legacy session without provenance and assert `provenance-unknown`.
6. **Crash-cut and restarted consumer recovery:** Inject crashes between `.sealed` write and SQLite mirror, between `halt-epochs.sealed` and `halt.sealed`, and roll back a `.sealed` file while keeping SQLite at a higher generation. Restart the coordinator and assert monotonic recovery in the first two cases, `authority-rollback-detected` fail-closed blocking in the rollback case, and uninterrupted `HaltService.engage()` availability in all cases.
7. **Dropped-hint reconciliation (`NipFiDisconnect.tla` parity):** Drop 100% of `WorkChangeBus` hints across open `LiveFeed` streams, queued `IntakeRecord` items, and active regrants. Assert zero frames or deliveries pass after revocation even before the sweep (`ImmediateRevocation`), and assert the periodic `AuthorityReconciler` closes every retired stream while keeping fresh regrant streams open (`ScopedDisconnect`).
8. **Unreadable authority storage:** Inject ciphertext tamper and `EIO` faults on each `.sealed` file and on `workspaceBindings`; assert fail-closed `authority-unavailable` on every gated path.

### 8.2 Named invariants and mandatory red mutants

Each invariant has one single-defect mutation tested in the simulator harness (`SIM_MUTANT=<id>`) that MUST cause the simulator to fail:

| Invariant ID | Formal property checked after every step | Mandatory red mutant (MUST fail simulator) |
| --- | --- | --- |
| `INV-1` | `NoReviveOnIdenticalRegrant`: Work admitted at `g1` never executes after `revoke -> identical regrant` at `g2 > g1`. | Compare `bindingDigest` only (or check `current.active && current.generation > 0`) instead of `current.generation === ref.generation`. |
| `INV-2` | `NoClockCollision`: Revoke + identical re-delegate within `0 ms` or backward clock step always yields a distinct `authorityHash`. | Omit `delegationGen` from `PermissionDelegationService.coverageFrom()` `authorityHash` input. |
| `INV-3` | `MonotonicAcrossRemoval`: Forgetting a mirrored project or removing a `ProjectContext` link never resets its next generation to `1`. | Delete the scope's generation entry on `MirroredProjects.forget()` or `setLinks()` link removal. |
| `INV-4` | `QuiescenceBeforeTeardown`: No teardown callback runs while any pre-fence `EffectPermit` remains unreleased (unless drain timed out explicitly). | Invoke `teardown()` immediately after setting `draining = true` without awaiting the fair write lock. |
| `INV-5` | `NoPostFenceSneak`: No `acquireEffect()` started after `draining = true` succeeds before drain finishes. | Skip the `slot.draining` check inside `acquireEffect()` before returning `EffectPermit`. |
| `INV-6` | `ImmediateRevocationWithoutHints`: With 100% of `WorkChangeBus` hints dropped, zero stale effects commit after durable revocation. | Cache positive `verifyStamp()` verdicts in memory and invalidate only upon receiving `WorkChangeBus` events. |
| `INV-7` | `ScopedSweepPreservesFresh`: `AuthorityReconciler` closes every retired handle (`capturedGen <= retiredThrough`) and zero handles admitted under a later regrant generation. | Close every open handle matching `scopeId` without checking `capturedGen !== currentGen`. |
| `INV-8` | `CompareBeforeSinkDetectsDrift`: Any `ProvenanceFlowState.observe()` between `snapshot()` and sink execution rejects with `provenance-drifted`. | Omit the `flow.currentDigest() === preCheckSnapshot.stateDigest` check in `compareBeforeSink()`. |
| `INV-9` | `UnknownProvenanceFailsClosed`: Automatic sharing sinks reject any flow with `unresolvedInput === true` or `carriedRetiredLink === true`. | Return `{ ok: true }` when `flow.unresolvedInput === true` for legacy sessions. |
| `INV-10` | `RollbackDetectionFailClosed`: A `.sealed` file with a generation lower than `EvidenceStore.authority_scopes` latches `authority-rollback-detected` and blocks the scope. | Overwrite SQLite `authority_scopes.generation` downward to match the `.sealed` file on startup. |

## 9. Cross-spec touchpoints and rollout sequence

### Interfaces shared with peer specifications

- **Item 1 (`docs/superpowers/specs/2026-12-29-atomic-permission-delivery-design.md`):** `InteractivePermissionDelivery` acquires an `EffectPermit` over `["host-halt:host", "project-halt:<projectId>", "delegation:<projectId>", "enrollment:<projectId>"]` that brackets Commit 1, `target.answer()`, and Commit 2. `authorityWriteFence` preserves `deliveryFence: "uncertain"` alongside `authorityFence: "uncertain"`.
- **Item 2 (`docs/superpowers/specs/2026-12-29-blackboard-reconciliation-design.md`):** Mission-level read-only Blackboard projections invoke `compareBeforeSink()` with `destination.kind = "blackboard-cross-project"`, and `missionPolicyDigest` plus Blackboard `visibilityGeneration` incorporate the relevant `enrollment`, `context-link`, `context-graph`, `audience-slack`, and `device-auth` generations.
- **Item 4 (`docs/superpowers/specs/2026-12-29-trace-conformance-checking-design.md`):** `AuthorityCoordinator`, `EffectGate`, and `compareBeforeSink()` accept an optional `ConformanceTracer` (`{ readonly enabled: boolean; record(machine, entity, kind, payload): void }`, defaulting to `NOOP_TRACER` with every call guarded by `if (tracer.enabled)`). All events use reserved machine tag `"authority-fence"` (`entity = scopeKey` or `effectId`) and emit `authority.advanced`, `effect.admitted`, `effect.rejected`, `gate.drain_started`, `gate.drain_settled`, `gate.drain_timeout`, `sink.checked`, and `reconcile.retired` without free-text secrets.
- **Item 5 (`docs/superpowers/specs/2026-12-29-live-change-hints-and-outbox-design.md`):** `AuthorityCoordinator` emits coalesced `authority.changed` hints on `WorkChangeBus` strictly after durable commit and outside `KeyedQueue`. `LiveFeed` v2 listeners capture `AuthorityStamp` at subscription time and re-verify before emitting frames; durable external outbox jobs persist `AuthorityStamp` at enqueue.
- **Item 6 (`docs/superpowers/specs/2026-12-29-push-generations-and-ci-signals-design.md`):** `PushStore` keeps installation-scoped `(deviceId, token, generation)` rows locally; CI signal ingestion stamps project `enrollment` and `host-halt` generations at ingest and resets failure streaks when `enrollment` generation advances.
- **Item 7a (`docs/superpowers/specs/2026-12-29-sprite-cost-containment-design.md`):** Active host halts stop `wd` watchdog grant renewals so halted Sprites self-contain across partitions, and owner `retire-sprite` flows follow authority generation checks.
- **Item 7b (`docs/superpowers/specs/2026-12-29-remote-v2-forward-secrecy-design.md`):** Device revocation advances `device-auth:<deviceId>` in `authority-epochs.sealed` and triggers `EffectGate.fenceAfterDurableCommit(["device-auth:<deviceId>"])` to close active remote channels immediately.
- **Item 7c (`docs/superpowers/specs/2026-12-29-witnessed-audit-checkpoints-design.md`):** `halt-epochs.sealed` shares the merged v2 schema (`hostGen`, `projectGens`, `revision`, `chainRef`) hashed into `AuditCheckpoint.haltEpochDigest`. `AuthorityCoordinator` calls the non-void `AuditChain.appendInTx(tx, { action, actor, object, detail })` hook inside `EvidenceStore` transactions (emitting `authority.rollback-detected` on startup mismatch), and `authority-rollback-detected` maps to Item 7c hold `authority-rollback`, which clears only through the owner-acknowledged restore ceremony.

### Phased implementation sequence

1. **Phase 1: Durable generation counters and `AuthorityCoordinator`.** Upgrade `halt-epochs.sealed` (v2), `permission-delegations/state.sealed`, `repo-enrollments.sealed` (v2), `project-context.ts`, and add `authority-epochs.sealed` plus the `authority-ledger` SQLite module. Wire `delegationGen` into `PermissionDelegationService.coverageFrom()` and `haltGen` into `HaltService.epoch()`.
2. **Phase 2: `EffectGate` and `authorityWriteFence`.** Implement fair read-permit and write-drain gating, wire `HaltService`, `PermissionDelegationService`, `RepoEnrollmentService`, `MirroredProjects`, `ProjectContexts`, `IntakeService`, `IntakeSlackSurface`, `McpRequestService`, and `LiveFeed`, and replace `permissionWriteFence` in `server.ts`.
3. **Phase 3: Host-mediated provenance and `compareBeforeSink()`.** Extend `ProjectContexts.snapshotWithProvenance()`, persist `ProvenanceFlowState` in `sessions/<id>/meta.sealed` and `context_provenance`, wire `Manager.resumeOnce()` continuation inheritance, and gate automatic cross-project, intake, connector, and Blackboard sinks.
4. **Phase 4: `AuthorityReconciler` and seeded simulator.** Wire startup rollback detection, offline config drift reconciliation, 15 s handle sweeps, and land `tests/authority-fence-sim.test.ts` with all ten passing invariants and ten verified failing red mutants on the enrolled cloud runner.
