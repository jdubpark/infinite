# Atomic permission delivery transitions

Date: 2026-12-29. Status: design for review. Baseline: origin/main (0ac5a92b). Companion research: docs/research/buzz-communication-stack.md.

## Summary and product invariants

`InteractivePermissionDelivery` in `packages/host/src/permission-delivery.ts` replaces four separate, partially error-swallowed SQLite writes around `await target.answer()` with two synchronous, atomic `EvidenceStore.write` transactions managed by `EvidenceDeliveryStore`. Commit 1 records the delivery intent across `permission_delivery_requests`, `permission_deliveries`, and the optional `AuditChainPort` before any keystroke leaves the host. Commit 2 records the terminal state (`receipt`, `refusal`, or `uncertain`) across the same tables after `await target.answer()` returns, and clears the in-memory `this.unknown` latch only after Commit 2 commits. Pre-intent refusals and stale checks, together with post-refusal stale transitions, also execute as single atomic `EvidenceStore.write` transactions so the delivery ledger and permission journal agree at every quiescent point.

This specification preserves every `PRODUCT.md` honesty rule and every host guardrail established in `docs/superpowers/specs/2026-11-14-host-permission-agent-design.md` and `docs/adr/0020-host-orchestration-permissions-judges-invariants.md`:

1. **No host-inferred consent or completion.** The host never infers task completion from an idle terminal and never treats an unanswered permission dialog as consent (`PRODUCT.md#L73`).
2. **Host rules never allow.** Host rules classify interrupt classes, check structural qualification, enforce assignment locks, replay eligible verdicts under matching authority, or raise fresh reviews to the strong tier. Only a recorded model verdict under an active owner workspace delegation (or legacy pinned run policy where still applicable) can produce `allow`.
3. **All five owner interrupt classes remain non-delegable.** Requests matching `production`, `credentials`, `money`, `destructive-outside-workspace`, or `global-settings` (including workspace trust prompts and persistent-only approvals) route directly to the owner with zero model turns, zero replay, and zero Commit 1 or `target.answer()` calls.
4. **One-shot, non-steering, cross-family bounds remain intact.** The permission agent never decides its own turns, never sends model text to agents (requesters receive only fixed `requesterNotice(code)` strings), grants only current one-shot choices, and delivers a destructive request inside the session root only when the allow verdict came from a strong profile of a vendor family different from the requester (`permission-delivery.ts#L211-L214`).
5. **Actual receipts only.** The host reports `delivery: "receipt"` or `delivery: "refusal"` only after Commit 2 commits that record to SQLite. Any crash or Commit 2 failure after Commit 1 leaves the durable state at `intent`, retains the in-memory `this.unknown` fence in the live process, degrades the reported outcome to `delivery: "uncertain"`, and forbids automatic resend.

## Verified baseline on 0ac5a92b

Static inspection of `origin/main` at commit `0ac5a92b` establishes four baseline facts governing `PermissionDeliveryLedger`, `PermissionJournal`, `EvidenceStore`, and `HeadlessPermissionChannel`.

### Shared EvidenceStore instance

In `packages/host/src/server.ts`, `createApp` opens one host-wide `EvidenceStore` instance on `<stateDir>/evidence/evidence.sqlite3` (`server.ts#L284`). All three permission persistence modules register on that single `EvidenceStore`:

1. `permissionJournalModule` (`name: "permission-journal"`, `version: 2`, `readVersion: 1`) registers at `server.ts#L329-L333` and backs `PermissionJournal` (`packages/host/src/evidence/permission-journal.ts#L204-L255`).
2. `permissionPipelineModule` (`name: "permission-pipeline"`, `version: 1`, `readVersion: 1`) registers through `openPermissionPipelineState(evidence)` at `server.ts#L354` and backs `PermissionPipelineState` (`packages/host/src/permission-pipeline.ts#L45-L125`).
3. `permissionDeliveryModule` (`name: "permission-delivery"`, `version: 1`, `readVersion: 1`) registers at `server.ts#L370-L374` and backs `EvidenceDeliveryLedger` (`packages/host/src/permission-delivery.ts#L16-L49`).

Integration fixtures in `tests/helpers/permission-agent.ts#L34-L58` and `tests/permission-decision-review.test.ts#L246-L282` wire the same three modules onto a single `EvidenceStore`. Because `permission_delivery_requests` and `permission_deliveries` already reside in one SQLite database opened with `PRAGMA journal_mode=WAL` and `PRAGMA synchronous=FULL` (`packages/host/src/evidence/store.ts#L384-L391`), atomic cross-table commits require no external two-phase commit across separate files.

### Single-writer non-nested transaction rule in EvidenceStore

`EvidenceStore` (`packages/host/src/evidence/store.ts#L206-L264`) enforces strict single-writer transaction discipline on its writable `DatabaseSync` handle:

1. **No nested writes.** `EvidenceStore.write(fn)` checks `this.activeTx` on entry and throws `new EvidenceError("nested-write", "An evidence write cannot start inside another write.")` if a write callback is already active (`store.ts#L208-L210`).
2. **Synchronous callbacks only.** `EvidenceStore.write(fn)` executes `BEGIN IMMEDIATE`, invokes `fn(tx)`, rejects any Promise or thenable return value with `TypeError("An evidence write callback must be synchronous")`, verifies that the transaction remains open, and runs `COMMIT` or `ROLLBACK` (`store.ts#L236-L250`). Asynchronous RPCs such as `await target.answer(...)` cannot execute inside `store.write`.
3. **No manual transaction control statements.** `checkedSql` (`store.ts#L483-L527`) scans every SQL statement passed to `tx.run`, `tx.exec`, `db.get`, or `db.all` and refuses `BEGIN`, `COMMIT`, `END`, `ROLLBACK`, `SAVEPOINT`, `RELEASE`, `ATTACH`, `DETACH`, `VACUUM`, and `PRAGMA` with `EvidenceError("invalid-statement", ...)`. Callers cannot emulate nested writes with `SAVEPOINT`.
4. **`tryWrite` shares the same non-nested guard.** `EvidenceStore.tryWrite(fn)` (`store.ts#L256-L264`) calls `this.write(fn)` inside a `try/catch`, logs `warnOnce` on failure, and returns `false`. Calling `tryWrite` from inside an active `write` callback triggers `nested-write`, logs a warning, and returns `false` without executing `fn`.

On `0ac5a92b`, `EvidenceDeliveryLedger.set` (`permission-delivery.ts#L41-L48`) and `PermissionJournal.appendDelivery` (`permission-journal.ts#L284-L308`) each open their own top-level `this.store.write(...)` transaction and expose no `EvidenceTx` methods. Wrapping the existing methods in an outer `store.write` would fail immediately with `EvidenceError("nested-write")`.

### Observed divergence defects in InteractivePermissionDelivery

Because `InteractivePermissionDelivery.deliver` (`packages/host/src/permission-delivery.ts#L192-L255`) calls `ledger.set` and `pipeline.recordDelivery` as separate top-level writes and swallows journal errors in `record()`, four concrete divergence paths exist on `0ac5a92b`:

1. **Split Commit 1 (`permission-delivery.ts#L221-L228`).** `ledger.set(request.id, { sessionId, decisionId, state: "intent" })` commits in transaction 1a, and `pipeline.recordDelivery(decisionId, "intent")` commits in transaction 1b. A crash between 1a and 1b leaves `permission_delivery_requests.state = 'intent'` with zero `permission_deliveries` rows for `decisionId`. If 1a commits and 1b throws (`SQLITE_BUSY` or `SQLITE_FULL`), the `catch` block overwrites `permission_delivery_requests` to `state = 'refusal'` in transaction 1c with no corresponding journal row.
2. **Split Commit 2 and premature `this.unknown.delete` (`permission-delivery.ts#L197-L199,L236-L240`).** After `await target.answer(...)` settles, `ledger.set(request.id, { sessionId, decisionId, state: kind })` commits in transaction 2a (`stored = true`). Next, `record(kind)` runs `pipeline.recordDelivery(decisionId, kind)` in transaction 2b inside `try { ... } catch {}` and discards any failure. Line 240 then executes `if (stored) this.unknown.delete(request.id)` based solely on transaction 2a:
   - **Confirmed refusal (`answered === "refused"`):** Transaction 2a writes `state = 'refusal'` to the ledger and clears `this.unknown`, while a failed transaction 2b (or crash between 2a and 2b) leaves `permission_deliveries` ending at `'intent'`. Because `InteractivePermissionDelivery.run()` (`permission-delivery.ts#L168`) blocks redelivery only when `prior.state` is `'intent'`, `'uncertain'`, or `'receipt'`, a subsequent retry after host restart, `this.finished` cache eviction at 2,048 entries, or `RETRY_NOT_HANDLED_MS` (30 s) when `after` returned `{ ok: false, stale: false }` re-enters `deliver()` and appends a second `'intent'` behind an unresolved `'intent'` in the journal.
   - **Confirmed receipt (`answered === "delivered"`):** Transaction 2a writes `state = 'receipt'` to the ledger and `deliver()` returns `delivery: "receipt"` (which `TeamPermissionAgent.recordAgentResult` persists into `teams/<runId>.sealed` at `packages/host/src/team-permission-agent.ts#L341`), while a failed transaction 2b or crash before 2b leaves `permission_deliveries` ending at `'intent'`. `HostPermissionPipeline.relayPublicationClear` (`packages/host/src/permission-pipeline.ts#L236-L242`) checks `deliveries.at(-1)?.kind === "receipt"` on `PermissionJournal`, so relay publication fails closed forever for a cleanly delivered allow, and `infinite permissions log` misreports the settled request as stuck in flight.
   - **Uncertain delivery (`answered === "uncertain"`):** Transaction 2a writes `state = 'uncertain'` while `permission_deliveries` stops at `'intent'`. The owner log and the delivery ledger then disagree on whether the attempt settled.
   - **Failed ledger Commit 2 with delivered answer (`stored === false`):** When `answered === "delivered"` and transaction 2a itself throws, `this.unknown` stays latched, yet lines 242 to 245 still return `{ handled: true, result: "allowed" | "rejected", decisionId, delivery: "receipt" }` and report a durable receipt that SQLite never stored.
3. **Journal-only pre-intent writes (`permission-delivery.ts#L200-L219`).** When pre-send checks detect a stale dialog, inapplicable authority, a destructive request on a light allow, or a missing one-shot option, `deliver()` calls `record("stale" | "refusal", reason)` without writing `permission_delivery_requests` and swallows journal write errors.
4. **Journal-only post-refusal stale write (`permission-delivery.ts#L249`).** When `answered === "refused"` and `after = await this.check(target)` reports `after.stale === true`, `deliver()` appends `'stale'` to `permission_deliveries` (swallowing errors) while leaving `permission_delivery_requests.state` at `'refusal'`.

### Headless permission channel interaction

`HeadlessPermissionChannel` (`packages/host/src/permission-headless.ts`) and `HeadlessChannelWorker` (`packages/host/src/permission-headless-worker.ts`) serve non-interactive Claude Code hook calls (`PreToolUse` `op: "class"`, `PermissionRequest` `op: "decide"`, `op: "delivery"`, and `op: "resume"`) over the `0o600` Unix socket `permission-channel.sock`.

On `0ac5a92b`, headless delivery differs structurally from interactive terminal delivery:

1. **Pull response versus pushed keystrokes.** Interactive delivery initiates an outbound RPC (`manager.answerSessionPermission` or `manager.answerAgentPermission`) that claims a terminal control lease and writes arrow keys and `\r` to a PTY or Sprite (`packages/host/src/worker.ts#L780-L1085`). Headless delivery answers an inbound socket request from a blocked hook process waiting on one tool invocation (`requestId = headless:<sessionId>:<callId>`). `HeadlessPermissionChannel` does not use `InteractivePermissionDelivery` or `permission_delivery_requests`.
2. **Fail-closed synchronous intent write before socket reply.** In `HeadlessPermissionChannel.handle()` (`permission-headless.ts#L428-L437`), `pipeline.recordDelivery(outcome.decisionId, "intent", ...)` runs synchronously before the server writes `{ result: "allow" | "deny" }` to the socket and is not wrapped in an error-swallowing `catch`. If `recordDelivery` throws, the socket handler (`permission-headless.ts#L288-L291`) catches the rejection and writes `{ error: "refused" }`, which `HeadlessChannelWorker` (`permission-headless-worker.ts#L193,L247`) converts into `{ decision: "deny", reason: requesterNotice("unavailable") }`. A headless hook never receives `allow` without a committed journal `intent`.
3. **Relay receipt acknowledgments and deferred owner calls.** When `teams.relayDelivery.requiresReceipt(session)` is true (`server.ts#L389`, `packages/host/src/relay-delivery.ts#L116-L120`), `HeadlessPermissionChannel` sets `acknowledge: true` on `{ result: "allow" }`. `HeadlessChannelWorker` (`permission-headless-worker.ts#L251`) verifies `!this.stale(run)` and sends `op: "delivery", kind: "receipt"` so `pipeline.relayPublicationClear()` observes `["intent", "receipt"]`. If the provider run exited while `class` or `decide` was awaited, `HeadlessChannelWorker.late()` (`permission-headless-worker.ts#L118,L194,L248`) sends `op: "delivery", kind: "refusal"`. Deferred owner-class calls (`PreToolUse` returning `defer`) enforce at-most-once execution through the worker's `this.consumed` set and `deferredCallOpen` (`permission-headless.ts#L494-L509`, `permission-headless-worker.ts#L162-L189`), and report `intent`, `receipt`, `stale`, or `refusal` via `op: "delivery"`.

To preserve full compatibility with `HeadlessPermissionChannel` while closing the audit atomicity seam for headless calls, `PermissionPipeline.recordDelivery` remains on `PermissionPipeline` and executes `PermissionJournal.appendDeliveryInTx` plus optional `AuditChainPort.appendInTx` (`actor: "host:permission-headless"`) inside one `EvidenceStore.write` transaction. Interactive delivery moves off `pipeline.recordDelivery` onto `EvidenceDeliveryStore`, which commits ledger, journal, and audit rows together in Commit 1 and Commit 2.

## Extraction from Block Buzz

In Block Buzz ([`crates/buzz-relay/src/api/git/land.rs#L151-L309`](https://github.com/block/buzz/blob/ec6cdf1e2d32d63215cdcd57dd18696476e08d03/crates/buzz-relay/src/api/git/land.rs#L151-L309)), `land()` executes the governed repository ref compare-and-swap (`git_land::swap`), the optional `kind:30618` ref-state event (`commit_notice`), and the hash-chained audit receipt (`AuditService::log_in_transaction_before` in [`crates/buzz-audit/src/service.rs#L84-L162`](https://github.com/block/buzz/blob/ec6cdf1e2d32d63215cdcd57dd18696476e08d03/crates/buzz-audit/src/service.rs#L84-L162)) inside a single Postgres transaction. Two rules from `land.rs` and [`crates/buzz-conformance/src/git_land.rs`](https://github.com/block/buzz/blob/ec6cdf1e2d32d63215cdcd57dd18696476e08d03/crates/buzz-conformance/src/git_land.rs) transfer directly to Infinite:

1. **Domain state, journal receipt, and audit hash-chain entry share one database commit.** If any insert fails, the entire transaction rolls back so storage never holds a state transition without its receipt or an audit entry for a rolled-back state (`buzz-audit/src/service.rs#L352-L390`).
2. **A receipt exists only after `COMMIT` returns.** In [`land.rs#L301-L304,L956-L970,L1052`](https://github.com/block/buzz/blob/ec6cdf1e2d32d63215cdcd57dd18696476e08d03/crates/buzz-relay/src/api/git/land.rs#L956-L970), `tx.commit().await` maps any commit failure through `outcome_unknown(e, &verdict)`, and `trace.receipts()` fires strictly after `tx.commit()` succeeds.

Infinite adapts this single-commit pattern into a **two-commit bracket** because `git_land::swap` is an in-database row update, whereas `await target.answer(...)` is an external IPC call over a worker socket (`manager.ts#L687-L765`) that types keys into a live PTY or Sprite terminal. Because `EvidenceStore.write` is synchronous and holds the host's sole SQLite write transaction, `await target.answer(...)` must execute outside SQLite between two atomic commits: Commit 1 makes the intent durable before dispatch, and Commit 2 settles the terminal outcome after dispatch.

## Two-commit delivery state machine

### State diagram and allowed ledger transitions

```mermaid
stateDiagram-v2
  [*] --> PreCheck: "handle(target)"
  PreCheck --> FencedRecovery: "unknown.has(id) or prior in {intent, uncertain, receipt}"
  PreCheck --> Decide: "prior in {none, refusal, stale}"
  Decide --> EarlyExit: "not-served | held | owner | undeliverable"
  Decide --> PreIntentGuard: "allow | reject"
  PreIntentGuard --> PreIntentSettled: "Commit PreIntent (refusal | stale)"
  PreIntentGuard --> Commit1Intent: "live ok, applicable, strong-if-destructive, one-shot option"
  Commit1Intent --> PreIntentRefused: "Commit 1 failed (zero keys sent)"
  Commit1Intent --> GuardedSend: "Commit 1 committed (ledger=intent, journal=intent, audit)"
  GuardedSend --> Commit2Settle: "unknown.add + delivering.set + await target.answer()"
  Commit2Settle --> DurableReceipt: "answered=delivered & Commit 2 committed (unknown.delete)"
  Commit2Settle --> DurableRefusal: "answered=refused & Commit 2 committed (unknown.delete)"
  Commit2Settle --> DurableUncertain: "answered=uncertain & Commit 2 committed (unknown.delete)"
  Commit2Settle --> LatchedIntent: "Commit 2 failed (disk keeps intent, unknown retained)"
  DurableRefusal --> PostRefusalStale: "after.stale -> Commit RefusalToStale"
  DurableRefusal --> RetryEligible: "after.ok (undeliverable) or !after.stale (handled=false)"
```

`EvidenceDeliveryStore` enforces a strict compare-and-set transition matrix on `permission_delivery_requests.state` per `request_id`:

| Current `permission_delivery_requests.state` | Allowed next operation | New `state` | `attempt` change | Replay fence status in `run()` |
| --- | --- | --- | --- | --- |
| Absent (`undefined`) | `recordPreIntent` | `refusal` or `stale` | Set to `1` | Retry permitted if `handled: false` or after restart |
| Absent (`undefined`) | `commitIntent` (Commit 1) | `intent` | Set to `1` | Fenced permanently until Commit 2 records `refusal` |
| `refusal` or `stale` | `recordPreIntent` | `refusal` or `stale` | `attempt + 1` | Retry permitted if `handled: false` or after restart |
| `refusal` or `stale` | `commitIntent` (Commit 1) | `intent` | `attempt + 1` | Fenced permanently until Commit 2 records `refusal` |
| `intent` | `commitTerminal` (Commit 2 for the same `decisionId` and `attempt` only) | `receipt`, `refusal`, or `uncertain` | Unchanged | `receipt` and `uncertain` stay fenced; `refusal` lifts fence |
| `refusal` | `markRefusalStale` (for the same `decisionId` and `attempt` only) | `stale` | Unchanged | Terminal for closed prompt (`handled: true, result: "stale"`) |
| `intent` | Any new `commitIntent` or `recordPreIntent` | Refused (no write) | Unchanged | Fenced (`delivery: "uncertain"`) |
| `receipt` or `uncertain` | Any write | Refused (no write) | Unchanged | Permanently terminal and fenced |

### Step-by-step execution protocol

For each `InteractivePermissionDelivery.handle(target)` invocation that does not join `this.inFlight` or return a fresh entry from `this.finished`:

1. **Readiness and prior-record fence (`run`).**
   - Verify `pipeline` and `deliveryStore` are active (`not-wired` emits `perm.refused-before-intent` with `kind: "none", reason: "not-wired"`) and `pipeline.serves(request.requester.projectId).served` is `true` (`not-ready` or `not-covered` emits `perm.refused-before-intent` with `kind: "none", reason: "not-ready" | "not-served"`).
   - Check `const wasUnknown = this.unknown.has(request.id)`. Read `prior = deliveryStore.get(request.id)`:
     - If `deliveryStore.get` throws and `wasUnknown` is `false`, emit `perm.refused-before-intent` (`kind: "none", reason: "ledger-unreadable"`) and return `{ handled: false, reason: "The delivery record cannot be read." }` (zero keys sent).
     - If `deliveryStore.get` throws and `wasUnknown` is `true`, set `prior = undefined` and continue into the fenced recovery branch below so an in-process unconfirmed send never loops on `RETRY_NOT_HANDLED_MS`.
   - Emit `perm.prior` (`{ state: prior?.state ?? null, unknown: wasUnknown }`) when `tracer.enabled` is `true`.
   - If `wasUnknown` is `true` or `prior?.state` is `"intent"`, `"uncertain"`, or `"receipt"`:
     - Run `live = await this.check(target)` and emit `perm.check` (`phase: "before"`).
     - Compute `result = live.ok ? "undeliverable" : "stale"`.
     - Emit `perm.recovered` (`{ prior: wasUnknown && !prior ? "unknown" : prior!.state, live: live.ok, result }`).
     - Return `{ handled: true, result, ...(prior?.decisionId ? { decisionId: prior.decisionId } : {}), delivery: "uncertain" }`. Neither `pipeline.decide` nor `target.answer` runs.

2. **Pre-decision liveness check and pipeline decision (`run`).**
   - Run `before = await this.check(target)` and emit `perm.check` (`phase: "before"`). If `!before.ok`, emit `perm.refused-before-intent` (`kind: "none", reason: before.stale ? "before-stale" : "before-not-ok"`) and return `before.stale ? { handled: true, result: "stale" } : { handled: false, reason: before.reason }`.
   - Mark `this.setHolder(target, "agent")` and await `outcome = await pipeline.decide(request, ...)` (if `decide` throws, emit `perm.refused-before-intent` with `kind: "none", reason: "decide-failed"` and return `{ handled: false, reason: "The permission agent could not decide the request." }`).
   - Emit `perm.decision` (`{ decisionId, outcome: outcome.kind, authorityHash: recordedAuthority, strongTier, interruptClass }`).
   - Handle non-delivery outcomes (`not-served`, `held`, `owner`, `undeliverable`) by emitting `perm.refused-before-intent` (`kind: "none"`, `reason: outcome.kind`) with zero writes to `EvidenceDeliveryStore` and zero calls to `target.answer()`. Pass `allow` and `reject` to `deliver()`.

3. **Pre-intent live checks, `AuditGate` hold check, and optional `EffectGate` permit (`deliver`).**
   - Run `live = await this.check(target)` and emit `perm.check` (`phase: "live"`).
     - If `!live.ok && live.stale`: call `deliveryStore.recordPreIntent({ requestId: request.id, sessionId, decisionId, kind: "stale", detail: live.reason, choice, rejectCode })`, emit `perm.refused-before-intent` (`{ decisionId, kind: "stale", reason: "live-stale" }`), and return `{ handled: true, result: "stale", decisionId, ...rejectCode }`.
     - If `!live.ok && !live.stale`: call `deliveryStore.recordPreIntent({ ..., kind: "refusal", detail: live.reason, ... })`, emit `perm.refused-before-intent` (`{ decisionId, kind: "refusal", reason: "live-not-ok" }`), and return `{ handled: false, reason: live.reason }`.
   - If `options.auditGate` (from Item 7c `AuditGate`) is wired and `options.auditGate.allows("permission-reuse") === false`, call `deliveryStore.recordPreIntent({ ..., kind: "refusal", detail: "An audit hold withholds delegated permission delivery." })`, emit `perm.applicable` (`applicable: false`) and `perm.refused-before-intent` (`reason: "audit-held"`), and return `{ handled: false, reason: "An audit hold withholds delegated permission delivery." }` so the open dialog routes to the owner.
   - If `options.acquirePermit` (from Item 3 `EffectGate`) is wired, acquire a synchronous leaf read permit for `request.requester.projectId`. If the scope is currently draining for a revocation or halt (`permit === undefined`), call `deliveryStore.recordPreIntent({ ..., kind: "refusal", detail: "The decision no longer applies to this request." })`, emit `perm.applicable` (`applicable: false`) and `perm.refused-before-intent` (`reason: "not-applicable"`), and return `{ handled: false, reason: "The decision no longer applies to this request." }`. Hold the acquired permit in a `try / finally` across Commit 1, `await target.answer()`, and Commit 2.
   - Check `applicable = pipeline.applicable(decisionId, request)` and emit `perm.applicable` (`{ decisionId, authorityHash: currentAuthority, applicable }`). If `!applicable`, record pre-intent `"refusal"`, emit `perm.refused-before-intent` (`reason: "not-applicable"`), and return `{ handled: false, reason: "The decision no longer applies to this request." }`.
   - If `action.choice === "accept" && request.destructive && !action.strongTier`, record pre-intent `"refusal"` (`"A request with the destructive flag is delivered only on a strong verdict."`), emit `perm.refused-before-intent` (`reason: "destructive-light-tier"`), and return `{ handled: true, result: "undeliverable", decisionId, delivery: "refusal" }`.
   - Select `option = choice === "accept" ? live.accept : live.reject`. If `option === undefined`, record pre-intent `"refusal"`, emit `perm.refused-before-intent` (`reason: "missing-one-shot-option"`), and return `{ handled: true, result: "undeliverable", decisionId, delivery: "refusal", ...rejectCode }`.

4. **Commit 1: Atomic intent transaction (`deliver`).**
   - Call `deliveryStore.commitIntent({ requestId: request.id, sessionId, decisionId, choice, rejectCode })`, which runs one `EvidenceStore.write(tx => ...)`:
     1. Read any existing row in `permission_delivery_requests` for `request.id`. If `existing.state` is `"intent"`, `"receipt"`, or `"uncertain"`, return `{ status: "fenced", prior: existing }` without modifying any table.
     2. Compute `attempt = (existing?.attempt ?? 0) + 1` and `at = new Date(now()).toISOString()`.
     3. Upsert `permission_delivery_requests` (`request_id, session_id, decision_id, state='intent', attempt, at, updated_at=at`).
     4. Call `journal.appendDeliveryInTx(tx, { decisionId, requestId: request.id, attempt, at, kind: "intent" })`, which verifies inside `tx` that `permission_decisions` contains `decisionId`.
     5. If `audit` is configured, call `audit.appendInTx(tx, { action: "permission.delivery.intent", actor: "host:permission-delivery", objectId: decisionId, detail })`.
     6. Return `{ status: "committed", attempt, at, audited: Boolean(audit) }`.
   - If `commitIntent` returns `{ status: "fenced", prior }`, run `after = await this.check(target)`, emit `perm.recovered`, and return `after.ok ? "undeliverable" : "stale"` with `delivery: "uncertain"`.
   - If `commitIntent` throws:
     - Emit `perm.commit1-failed` (`{ decisionId, cause }`).
     - Attempt a best-effort `deliveryStore.recordPreIntent({ requestId: request.id, sessionId, decisionId, kind: "refusal", detail: "The delivery intent could not be recorded.", choice, rejectCode })` inside `try / catch`. If `commitIntent` rolled back cleanly, this either records a clean `"refusal"` across ledger, journal, and audit or rolls back cleanly on persistent store outage. If `commitIntent` experienced a rare post-WAL commit notification error where `'intent'` actually landed on disk, `recordPreIntent` sees `existing.state === 'intent'` and refuses to overwrite it; `'intent'` remains intact in both tables and fences future restarts.
     - Do **not** call `target.answer()`. Do **not** add `request.id` to `this.unknown`. Return `{ handled: true, result: "undeliverable", decisionId, delivery: "refusal", ...rejectCode }`.
   - Once `commitIntent` returns `{ status: "committed", attempt, audited }`, emit `perm.commit1` (`{ decisionId, authorityHash: currentAuthority, ledger: "intent", journal: "intent", audit: audited }`).

5. **Guarded provider delivery (`deliver`).**
   - Synchronously, with zero `await` points after Commit 1:
     - `this.unknown.add(request.id);`
     - `const current = () => { try { return pipeline.applicable(decisionId, request) && this.options.auditGate?.allows("permission-reuse") !== false; } catch { return false; } };`
     - `this.delivering.set(request.id, { decisionId, target });`
   - Emit `perm.send` (`{ decisionId, authorityHash: currentAuthority, choice }`).
   - Execute `answered = await target.answer(option, decisionId, action.choice === "reject" ? action.notice : undefined, current)` inside `try / catch / finally`:
     - Any uncaught rejection from `target.answer` maps to `answered = "uncertain"`.
     - `finally` deletes `request.id` from `this.delivering`.
   - Emit `perm.answer` (`{ decisionId, answered, refusedBeforeSend: answered === "refused" }`).
   - How live fencing cooperates during `await target.answer`:
     - `Manager.answerSessionPermission` (`packages/host/src/manager.ts#L694-L699`) and `Manager.answerAgentPermission` (`manager.ts#L748-L754`) claim the worker control lease, re-read worker state, and invoke `current()` before issuing `workerCall`. If `current()` returns `false`, `Manager` throws `ContentError`, which satisfies `refusedBeforeSend(error)` (`packages/host/src/team-permissions.ts#L135-L139`) and resolves `target.answer` to `"refused"` with zero keys sent.
     - Inside `packages/host/src/worker.ts` (`#L780-L821` and `#L1005-L1046`), every target, prompt-hash, evidence-hash, control-lease, and invalidation check prior to `append("input-intent", ...)` throws `Refusal(code)` (`code` in `ANSWER_REFUSALS`), which also satisfies `refusedBeforeSend(error)` and resolves `target.answer` to `"refused"` with zero keys written to the PTY or Sprite.
     - Once `worker.ts` appends `input-intent`, any subsequent `beforeWrite()` failure, timeout, or socket drop is caught inside `worker.ts` (`#L929,L1083`) or `manager.ts` (`#L708,L761`) and returned as `{ state: "uncertain" }` (or `{ result: "still-open" | "changed" }`), which resolves `target.answer` to `"uncertain"`.
     - Concurrently, `permissionWriteFence` (`packages/host/src/permission-write-fence.ts#L5-L20`, mounted on `/api` at `server.ts#L483`) intercepts every non-GET/HEAD/OPTIONS HTTP response and awaits `settlePermissionAuthority()` (`server.ts#L377-L382`), which calls `permissionDelivery.fenceRetired()`. For any entry in `this.delivering` whose `pipeline.applicable(decisionId, target.request)` is now `false`, `fenceRetired()` awaits `target.fence()` (`invalidateSessionPermission` or `invalidateTeamPermission` over the worker socket). If invalidation cannot confirm before keys were sent, `permissionWriteFence` annotates the HTTP JSON response with `{ deliveryFence: "uncertain" }`.

6. **Commit 2: Atomic terminal settlement (`deliver`).**
   - Map `terminalKind`: `"delivered" -> "receipt"`, `"refused" -> "refusal"`, `"uncertain" -> "uncertain"`.
   - Call `deliveryStore.commitTerminal({ requestId: request.id, sessionId, decisionId, attempt, kind: terminalKind, choice, rejectCode })`, which runs one `EvidenceStore.write(tx => ...)`:
     1. Update `permission_delivery_requests`:
        `UPDATE permission_delivery_requests SET state = ?, updated_at = ? WHERE request_id = ? AND decision_id = ? AND state = 'intent' AND attempt = ?`
        Assert `changes === 1` (throwing `EvidenceError("invalid-statement", ...)` on mismatch so a duplicate or out-of-order settle rolls back).
     2. Call `journal.appendDeliveryInTx(tx, { decisionId, requestId: request.id, attempt, at, kind: terminalKind })`.
     3. If `audit` is configured, call `audit.appendInTx(tx, { action: `permission.delivery.${terminalKind}`, actor: "host:permission-delivery", objectId: decisionId, detail })`.
   - **When Commit 2 succeeds (`stored = true`):**
     - Emit `perm.commit2` (`{ decisionId, ledger: terminalKind, journal: terminalKind, audit: Boolean(audit) }`).
     - Execute `this.unknown.delete(request.id)`.
     - Emit `perm.unknown-cleared` (`{ decisionId }`).
   - **When Commit 2 throws (`stored = false`):**
     - SQLite rolls back Commit 2. Disk retains Commit 1's atomic `intent` row in `permission_delivery_requests`, `permission_deliveries`, and `audit_chain`.
     - Retain `request.id` in `this.unknown` (`this.unknown.delete` is skipped).
     - Classify `cause` from the error (`"busy" | "full" | "io" | "other"`) and emit `perm.commit2-failed` (`{ decisionId, attempted: terminalKind, cause }`).
     - Run `after = await this.check(target)` and emit `perm.check` (`phase: "after"`).
     - Return `after.ok ? { handled: true, result: "undeliverable", decisionId, delivery: "uncertain", ...rejectCode } : { handled: true, result: "stale", decisionId, delivery: "uncertain", ...rejectCode }`. Even when `answered === "delivered"` or `answered === "refused"`, a failed Commit 2 never reports `delivery: "receipt"` or `delivery: "refusal"` and never returns `{ handled: false }`.

7. **Post-settlement return and atomic post-refusal stale update (`deliver`).**
   - When `stored === true` and `answered === "delivered"`:
     - Return `action.choice === "accept" ? { handled: true, result: "allowed", decisionId, delivery: "receipt" } : { handled: true, result: "rejected", decisionId, code: action.code, delivery: "receipt" }`.
   - Run `after = await this.check(target)` and emit `perm.check` (`phase: "after"`).
   - When `stored === true` and `answered === "refused"`:
     - If `after.ok`, return `{ handled: true, result: "undeliverable", decisionId, delivery: "refusal", ...rejectCode }`.
     - If `after.stale`, call `const marked = deliveryStore.markRefusalStale({ requestId: request.id, decisionId, attempt, detail: after.reason, choice, rejectCode })`. That transaction atomically updates `permission_delivery_requests` from `state = 'refusal'` to `state = 'stale'` (for matching `request_id, decision_id, attempt`), appends `kind: "stale"` to `permission_deliveries`, and appends `permission.delivery.stale` to `audit_chain`. When `marked` is `true`, emit `perm.stale-recorded` (`{ decisionId }`). If `markRefusalStale` fails (`marked === false`), both tables remain in lockstep at `'refusal'`. Return `{ handled: true, result: "stale", decisionId, delivery: "refusal", ...rejectCode }`.
     - If `!after.ok && !after.stale`, return `{ handled: false, reason: after.reason }`. Because Commit 2 durably recorded `state = "refusal"` in both tables and cleared `this.unknown`, the host may safely retry after `RETRY_NOT_HANDLED_MS` once the transient block (such as human input control) ends.
   - When `stored === true` and `answered === "uncertain"`:
     - Return `after.ok ? { handled: true, result: "undeliverable", decisionId, delivery: "uncertain", ...rejectCode } : { handled: true, result: "stale", decisionId, delivery: "uncertain", ...rejectCode }`.

## Crash-cut and fault recovery matrix

The table below enumerates every crash boundary and SQLite fault across the delivery lifecycle for a given `request.id`.

| Boundary | Fault point | Keys sent to PTY / Sprite | SQLite ledger `state` | SQLite journal `deliveries` tail | `audit_chain` tail (when enabled) | In-memory `unknown` (if no crash) | Behavior on next `handle(target)` (in-process or post-restart) |
| --- | --- | --- | --- | --- | --- | --- | --- |
| **C0a** | Crash before `pipeline.decide()` or during pre-intent `check()` before `recordPreIntent` | Zero | Absent (or prior `refusal` / `stale`) | Absent (or prior `refusal` / `stale`) | Unchanged | Cleared on restart | Re-evaluates cleanly from live dialog evidence; safe because zero keys were sent. |
| **C0b** | Crash after `recordPreIntent("refusal" \| "stale")` commits | Zero | `refusal` or `stale` | `refusal` or `stale` | `permission.delivery.refusal` or `.stale` | `false` | Ledger and journal match. If dialog remains open with transient block cleared, safe fresh evaluation may proceed (`refusal` / `stale` is unfenced). |
| **C1-err** | Commit 1 throws (`SQLITE_BUSY`, `SQLITE_FULL`, `unavailable`) and rolls back | Zero | Absent (or `refusal` if fallback succeeded) | Absent (or `refusal` if fallback succeeded) | Matching ledger | `false` | `target.answer()` skipped; returns `undeliverable` (`holder = "owner"`). Ledger and journal agree. |
| **C1-ambig** | Commit 1 throws post-WAL error after SQLite persisted Commit 1; fallback `recordPreIntent` sees `intent` or fails | Zero | `intent` | `intent` | `permission.delivery.intent` | `false` (disk holds `intent`) | `target.answer()` skipped. Disk `state = 'intent'` permanently fences `request.id` on future reads (`delivery: "uncertain"`). |
| **C2** | Process crash after Commit 1 commits, before `target.answer()` IPC starts | Zero | `intent` | `intent` | `permission.delivery.intent` | Reset on restart | Restart reads `prior.state === "intent"`, emits `perm.recovered`, sends zero keys, routes open dialog to owner (`undeliverable`, `delivery: "uncertain"`). |
| **C3a** | Process crash during `target.answer()` before worker `append("input-intent")` | Zero | `intent` | `intent` | `permission.delivery.intent` | Reset on restart | Restart reads `prior.state === "intent"`, fences redelivery permanently (`undeliverable` if dialog open, `stale` if closed, `delivery: "uncertain"`). |
| **C3b** | Process crash during `target.answer()` after worker `append("input-intent")` or partial PTY write | Possible (`>= 0` keys) | `intent` | `intent` | `permission.delivery.intent` | Reset on restart | Restart reads `prior.state === "intent"`, never resends keys, reports `delivery: "uncertain"`, routes open dialog to owner (`undeliverable`) or closed dialog to `stale`, blocks `relayPublicationClear`. |
| **C4a** | Process crash after `target.answer()` returns `"delivered"`, before Commit 2 commits | All keys sent, dialog closed | `intent` | `intent` | `permission.delivery.intent` | Reset on restart | Restart reads `prior.state === "intent"`, checks dialog (`!live.ok`), returns `{ handled: true, result: "stale", decisionId, delivery: "uncertain" }`, sends zero keys, blocks `relayPublicationClear` because receipt was unconfirmed. |
| **C4b** | Process crash after `target.answer()` returns `"refused"` (`refusedBeforeSend`), before Commit 2 commits | Zero | `intent` | `intent` | `permission.delivery.intent` | Reset on restart | Because Commit 2 never recorded `"refusal"`, restart sees `prior.state === "intent"` and conservatively fences `request.id` (`undeliverable` to owner if open). The host forgoes automatic retry rather than guessing without a durable refusal receipt. |
| **C4c** | Process crash after `target.answer()` returns `"uncertain"`, before Commit 2 commits | Unknown | `intent` | `intent` | `permission.delivery.intent` | Reset on restart | Restart reads `prior.state === "intent"` and fences redelivery identically to `"uncertain"`. |
| **C5a** | Commit 2 SQLite failure (`SQLITE_BUSY`, `ENOSPC`, `EIO`) after `answered === "delivered"` (process stays up) | All keys sent, dialog closed | `intent` | `intent` | `permission.delivery.intent` | `true` (retained) | Returns `{ result: "stale", delivery: "uncertain" }` (never false `"receipt"`). Both `this.unknown` in memory and `state = "intent"` on disk block redelivery in-process and across restart. |
| **C5b** | Commit 2 SQLite failure (`SQLITE_BUSY`, `ENOSPC`, `EIO`) after `answered === "refused"` (process stays up) | Zero | `intent` | `intent` | `permission.delivery.intent` | `true` (retained) | Returns `delivery: "uncertain"` (`undeliverable` if dialog open). Both `this.unknown` and disk `state = "intent"` block retry so journal and ledger never split. |
| **C5c** | Commit 2 SQLite failure (`SQLITE_BUSY`, `ENOSPC`, `EIO`) after `answered === "uncertain"` (process stays up) | Unknown | `intent` | `intent` | `permission.delivery.intent` | `true` (retained) | Returns `delivery: "uncertain"`. Fenced in memory (`this.unknown`) and on disk (`state = "intent"`). |
| **C6** | Process crash after Commit 2 commits (`receipt`, `refusal`, or `uncertain`) | Matches `answered` | `receipt`, `refusal`, or `uncertain` | Matching `receipt`, `refusal`, or `uncertain` | Matching `permission.delivery.<kind>` | Cleared before crash | `receipt` and `uncertain` remain fenced after restart. Confirmed `refusal` permits safe retry if the same prompt remains open. |

### Safety proofs from the recovery matrix

1. **Unresolved `intent` never becomes automatically repeatable.** Across every cut where Commit 1 committed and Commit 2 did not commit (C1-ambig, C2, C3a, C3b, C4a, C4b, C4c, C5a, C5b, C5c), `permission_delivery_requests.state` equals `'intent'`, `permission_deliveries` ends at `'intent'`, and (when the process remains alive in C5a through C5c) `this.unknown.has(request.id)` equals `true`. In `InteractivePermissionDelivery.run()`, both `this.unknown.has(request.id)` and `prior.state === "intent"` divert execution into the fenced recovery branch before `pipeline.decide()` and `deliver()`, and `EvidenceDeliveryStore.commitIntent` enforces a second CAS refusal inside SQLite whenever `existing.state` is `'intent'`, `'uncertain'`, or `'receipt'`.
2. **Only a durably committed `refusedBeforeSend` unlocks retry.** For `request.id` to enter `target.answer()` a second time after entering Commit 1 once, `permission_delivery_requests.state` must transition out of `'intent'` into `'refusal'` (or `'stale'`). `commitTerminal` writes `'refusal'` only when `target.answer()` returns `"refused"`, which `SessionPermissionRequests.answer` (`permission-session-requests.ts#L377`) and `teamPermissionTarget.answer` (`team-permission-adapter.ts#L188`) return exclusively when `refusedBeforeSend(error)` holds (a host `ContentError` prior to `workerCall`, or a worker `Refusal` thrown prior to `append("input-intent")` and prior to any `pty.write`). Furthermore, `this.unknown.delete(request.id)` executes only after `commitTerminal` commits `'refusal'` to both `permission_delivery_requests` and `permission_deliveries`.

## SQL schemas, TypeScript interfaces, and migration

### SQL DDL and schema migrations

#### Module 1: `permission-delivery` (version 1 to version 2)

`permissionDeliveryModule` in `packages/host/src/permission-delivery.ts` bumps `version` from `1` to `2` while keeping `readVersion: 1` (all version 1 columns retain their names, types, and semantics):

```sql
-- Fresh installation (from < 1):
CREATE TABLE IF NOT EXISTS permission_delivery_requests (
  request_id  TEXT PRIMARY KEY,
  session_id  TEXT NOT NULL,
  decision_id TEXT NOT NULL,
  state       TEXT NOT NULL,
  attempt     INTEGER NOT NULL DEFAULT 1,
  at          TEXT NOT NULL,
  updated_at  TEXT NOT NULL DEFAULT ''
);

CREATE INDEX IF NOT EXISTS permission_delivery_requests_decision
  ON permission_delivery_requests(decision_id);

-- Upgrade migration (from === 1 to 2):
ALTER TABLE permission_delivery_requests ADD COLUMN attempt INTEGER NOT NULL DEFAULT 1;
ALTER TABLE permission_delivery_requests ADD COLUMN updated_at TEXT NOT NULL DEFAULT '';
UPDATE permission_delivery_requests SET updated_at = at WHERE updated_at = '';
CREATE INDEX IF NOT EXISTS permission_delivery_requests_decision
  ON permission_delivery_requests(decision_id);
```

Existing version 1 rows receive `attempt = 1` and `updated_at = at`. Existing rows with `state` equal to `'intent'`, `'uncertain'`, or `'receipt'` remain fenced immediately after migration; existing `'refusal'` rows advance to `attempt = 2` if retried.

#### Module 2: `permission-journal` (version 2 to version 3)

`permissionJournalModule` in `packages/host/src/evidence/permission-journal.ts` bumps `version` from `2` to `3` while keeping `readVersion: 1`:

```sql
-- Upgrade migration (from < 3, after existing v1 and v2 migrations):
ALTER TABLE permission_deliveries ADD COLUMN request_id TEXT;
ALTER TABLE permission_deliveries ADD COLUMN attempt INTEGER;
CREATE INDEX IF NOT EXISTS permission_deliveries_request
  ON permission_deliveries(request_id, seq);
```

`request_id` and `attempt` are nullable so historical version 1 and version 2 rows, as well as headless channel calls to `pipeline.recordDelivery(decisionId, kind, detail)` that have no interactive ledger row, remain valid without synthetic placeholders. When `PermissionJournal.deliveries(decisionId)` and `PermissionJournal.log()` hydrate rows, `requestId` and `attempt` are attached as optional properties only when non-null (`...(row.request_id === null ? {} : { requestId: row.request_id }), ...(row.attempt === null ? {} : { attempt: row.attempt })`). Existing shape assertions on legacy and headless entries continue to pass unchanged.

### Cross-spec TypeScript contracts

#### 1. Audit chain and audit gate hooks (`AuditChainPort` and `PermissionAuditGatePort`, coordinated with Item 7c)

To avoid coupling Item 1's rollout order to Item 7c (`docs/superpowers/specs/2026-12-29-witnessed-audit-checkpoints-design.md`), `packages/host/src/permission-delivery.ts` defines structural ports satisfied by Item 7c's `permissionAuditPort(auditChain)` wrapper and `AuditGate`:

```ts
import type { EvidenceTx } from "./evidence/types.js";
import type { RejectCode } from "./permission-policy.js";

export type PermissionAuditAction =
  | "permission.delivery.intent"
  | "permission.delivery.receipt"
  | "permission.delivery.refusal"
  | "permission.delivery.uncertain"
  | "permission.delivery.stale";

export interface PermissionAuditDetail {
  decisionId: string;
  channel: "interactive" | "headless";
  kind: "intent" | "receipt" | "refusal" | "uncertain" | "stale";
  requestId?: string;
  sessionId?: string;
  attempt?: number;
  choice?: "accept" | "reject";
  rejectCode?: RejectCode;
}

export interface PermissionAuditAppendInput {
  action: PermissionAuditAction;
  actor: "host:permission-delivery" | "host:permission-headless";
  objectId: string; // mapped by permissionAuditPort to { kind: "permission-decision", id: decisionId }
  detail: PermissionAuditDetail;
}

export interface PermissionAuditAppendReceipt {
  seq: number;
  hash: string;
  prevHash: string | null;
  createdAt: string;
}

export interface AuditChainPort {
  appendInTx(tx: EvidenceTx, entry: PermissionAuditAppendInput): PermissionAuditAppendReceipt;
}

export interface PermissionAuditGatePort {
  allows(capability: "permission-reuse"): boolean;
}
```

`AuditChain.appendInTx` stamps microsecond UTC `createdAt` inside the transaction and throws on any constraint or hash error so the outer `EvidenceStore.write` rolls back as a unit. `PermissionAuditDetail` contains only opaque identifiers, positive attempt integers, and closed-alphabet enums. Raw shell commands, filesystem paths, prompt titles, model notes, and free-form error strings never enter `detail`, which keeps `EvidenceStore`'s plaintext-metadata privacy boundary intact (`docs/security.md#L208-L218`).

#### 2. Trace conformance seam (`ConformanceTracer`, coordinated with Item 4)

`packages/host/src/permission-delivery.ts` consumes the shared zero-overhead `ConformanceTracer` interface specified in `docs/superpowers/specs/2026-12-29-trace-conformance-checking-design.md`:

```ts
import type { InterruptClass } from "./permission-policy.js";
import type { PermissionOutcome } from "./permission-agent-types.js";

export interface ConformanceTracer {
  readonly enabled: boolean;
  record(machine: string, entity: string, kind: string, payload: Record<string, unknown>): void;
}

export const NOOP_TRACER: ConformanceTracer = {
  enabled: false,
  record() {},
};

export type RunEarlyExitReason =
  | "not-wired"
  | "not-ready"
  | "not-served"
  | "ledger-unreadable"
  | "before-stale"
  | "before-not-ok"
  | "decide-failed"
  | "owner"
  | "held"
  | "undeliverable";

export type DeliverPreIntentReason =
  | "live-stale"
  | "live-not-ok"
  | "audit-held"
  | "not-applicable"
  | "destructive-light-tier"
  | "missing-one-shot-option";

export type PreIntentRefusalReason = RunEarlyExitReason | DeliverPreIntentReason;

export type DeliverySqlFaultCause = "busy" | "full" | "io" | "other";

export interface PermissionDeliveryTracePayloads {
  "perm.prior": { state: DeliveryLedgerState | null; unknown: boolean };
  "perm.check": { phase: "before" | "live" | "after"; ok: boolean; stale: boolean };
  "perm.decision": {
    decisionId: string | null;
    outcome: PermissionOutcome["kind"];
    authorityHash: string | null;
    strongTier?: boolean;
    interruptClass?: InterruptClass;
  };
  "perm.applicable": { decisionId: string; authorityHash: string | null; applicable: boolean };
  "perm.refused-before-intent": {
    decisionId: string | null;
    kind: "refusal" | "stale" | "none";
    reason: PreIntentRefusalReason;
  };
  "perm.commit1": {
    decisionId: string;
    authorityHash: string | null;
    ledger: "intent";
    journal: "intent";
    audit: boolean;
  };
  "perm.commit1-failed": { decisionId: string; cause: DeliverySqlFaultCause };
  "perm.send": { decisionId: string; authorityHash: string | null; choice: "accept" | "reject" };
  "perm.answer": {
    decisionId: string;
    answered: "delivered" | "refused" | "uncertain";
    refusedBeforeSend: boolean;
  };
  "perm.commit2": {
    decisionId: string;
    ledger: "receipt" | "refusal" | "uncertain";
    journal: "receipt" | "refusal" | "uncertain";
    audit: boolean;
  };
  "perm.commit2-failed": {
    decisionId: string;
    attempted: "receipt" | "refusal" | "uncertain";
    cause: DeliverySqlFaultCause;
  };
  "perm.unknown-cleared": { decisionId: string };
  "perm.stale-recorded": { decisionId: string };
  "perm.recovered": {
    prior: DeliveryLedgerState | "unknown";
    live: boolean;
    result: "undeliverable" | "stale";
  };
}
```

Every emit site in `InteractivePermissionDelivery` has the literal form `if (this.tracer.enabled) this.tracer.record("permission-delivery", request.id, kind, payload)` so a disabled `NOOP_TRACER` allocates nothing and performs zero extra lookups (including `pipeline.authorityOf?.(decisionId)`). `perm.commit1` fires strictly after Commit 1's `EvidenceStore.write` returns; `perm.commit2` and `perm.unknown-cleared` fire strictly after Commit 2's `EvidenceStore.write` returns.

#### 3. Quiescence permit and post-commit hint hooks (`PermissionEffectPermit` and `notifyChanged`, coordinated with Items 3 and 5)

To compose cleanly with `EffectGate` in `docs/superpowers/specs/2026-12-29-deferred-authority-fencing-design.md` and `WorkChangeBus` in `docs/superpowers/specs/2026-12-29-live-change-hints-and-outbox-design.md`, `InteractivePermissionDelivery` accepts an optional synchronous leaf permit hook and an optional nonblocking post-commit change callback:

```ts
export interface PermissionEffectPermit {
  release(): void;
}

export type AcquirePermissionPermit = (projectId: string) => PermissionEffectPermit | undefined;
export type NotifyPermissionChanged = () => void;
```

When `acquirePermit` is omitted (before Item 3 lands), `InteractivePermissionDelivery` relies on `pipeline.applicable()` plus `permissionWriteFence` (`fenceRetired()`). When `acquirePermit` is provided, `deliver()` acquires the permit immediately before the `pipeline.applicable()` check and releases it in `finally` after Commit 2 settles. `EffectGate.fenceAfterDurableCommit` then waits for in-flight Commit 1, `target.answer()`, and Commit 2 sequences to drain and rejects post-revocation admissions before Commit 1. When `notifyChanged` is provided (wired to `workChangeBus.publish({ kind: "decisions" })`), `deliver()` calls it synchronously with `void` strictly after Commit 1 and after Commit 2 return from `EvidenceStore.write`.

### Core persistence and service interfaces

#### `PermissionJournal.appendDeliveryInTx` (`packages/host/src/evidence/permission-journal.ts`)

`PermissionJournal` extracts its validation and SQL insert into a synchronous `EvidenceTx` method and delegates `appendDelivery` to `this.store.write`:

```ts
export type AppendPermissionDeliveryInput = {
  decisionId: string;
  at: string;
  kind: PermissionDelivery["kind"];
  detail?: string;
  requestId?: string;
  attempt?: number;
};

export class PermissionJournal {
  readonly evidenceStore: EvidenceStore; // exposed for same-store verification

  appendDeliveryInTx(tx: EvidenceTx, input: AppendPermissionDeliveryInput): number {
    // Validates input keys ["decisionId", "at", "kind", "detail", "requestId", "attempt"],
    // asserts decisionId exists in permission_decisions, allocates seq = nextSequence(tx),
    // inserts into permission_deliveries (seq, decision_id, request_id, attempt, at, kind, detail),
    // and returns seq.
  }

  appendDelivery(input: AppendPermissionDeliveryInput): void {
    // Validates input before opening the transaction, then runs:
    // this.store.write(tx => { this.appendDeliveryInTx(tx, input); });
  }
}
```

#### `HostPermissionPipeline.recordDelivery` and `authorityOf` (`packages/host/src/permission-pipeline.ts`)

`HostPermissionPipelineOptions` accepts optional `store?: EvidenceStore` and `audit?: AuditChainPort`. When `store` and `audit` are provided, `recordDelivery(decisionId, kind, detail)` executes `journal.appendDeliveryInTx` and `audit.appendInTx` (`actor: "host:permission-headless"`, `channel: "headless"`) in one `store.write(tx => ...)` call so `HeadlessPermissionChannel` gains atomic journal-plus-audit writes without breaking existing callers. `HostPermissionPipeline` also implements `authorityOf(decisionId: string): { recorded: string | null; current: string | null }`:

```ts
authorityOf(decisionId: string): { recorded: string | null; current: string | null } {
  try {
    const row = this.state.decision(decisionId);
    if (!row) return { recorded: null, current: null };
    const current = this.coverage(row.projectId);
    return {
      recorded: row.authorityHash,
      current: current.served ? current.coverage.authorityHash : null,
    };
  } catch {
    return { recorded: null, current: null };
  }
}
```

#### `PermissionDeliveryStore` and `EvidenceDeliveryStore` (`packages/host/src/permission-delivery.ts`)

```ts
export interface DeliveryLedgerRecord {
  decisionId: string;
  state: DeliveryLedgerState;
  attempt: number;
}

export type CommitIntentResult =
  | { status: "committed"; attempt: number; journalSeq: number; audited: boolean }
  | { status: "fenced"; prior: DeliveryLedgerRecord };

export interface PermissionDeliveryStore {
  get(requestId: string): DeliveryLedgerRecord | undefined;
  recordPreIntent(input: {
    requestId: string;
    sessionId: string;
    decisionId: string;
    kind: "refusal" | "stale";
    detail: string;
    choice: "accept" | "reject";
    rejectCode?: RejectCode;
  }): boolean;
  commitIntent(input: {
    requestId: string;
    sessionId: string;
    decisionId: string;
    choice: "accept" | "reject";
    rejectCode?: RejectCode;
  }): CommitIntentResult;
  commitTerminal(input: {
    requestId: string;
    sessionId: string;
    decisionId: string;
    attempt: number;
    kind: "receipt" | "refusal" | "uncertain";
    detail?: string;
    choice: "accept" | "reject";
    rejectCode?: RejectCode;
  }): { journalSeq: number; audited: boolean };
  markRefusalStale(input: {
    requestId: string;
    decisionId: string;
    attempt: number;
    detail: string;
    choice: "accept" | "reject";
    rejectCode?: RejectCode;
  }): boolean;
}
```

`EvidenceDeliveryStore` implements `PermissionDeliveryStore` over one shared `EvidenceStore`:

1. Its constructor takes `{ store: EvidenceStore; journal: PermissionJournal; audit?: AuditChainPort; now?: () => number }`, verifies `store.status().modules["permission-delivery"] === "ready"` and `store.status().modules["permission-journal"] === "ready"`, and asserts `journal.evidenceStore === store` so split-database misconfiguration fails immediately at startup with `TypeError`.
2. `commitIntent` and `commitTerminal` call `this.store.write(tx => ...)` directly so errors propagate to `InteractivePermissionDelivery` for exact fault handling (`perm.commit1-failed` and `perm.commit2-failed`).
3. `recordPreIntent` and `markRefusalStale` run single `this.store.write(tx => ...)` transactions inside a local `try / catch` (refusing in SQL if `existing.state` is `'intent'`, `'receipt'`, or `'uncertain'` for `recordPreIntent`, or if `state !== 'refusal'` for `markRefusalStale`). They return `true` on commit and `false` on rollback so both tables either advance together or remain untouched together.
4. `EvidenceDeliveryLedger` and `PermissionDeliveryLedger` remain exported for existing unit tests (`tests/permission-delivery.test.ts` and `tests/team-permission-agent.test.ts`). `InteractivePermissionDelivery` accepts `{ pipeline, store?: PermissionDeliveryStore, ledger?: PermissionDeliveryLedger, tracer?: ConformanceTracer, auditGate?: PermissionAuditGatePort, acquirePermit?: AcquirePermissionPermit, now?: () => number }`. When `store` is omitted and `ledger` is supplied in isolated unit tests with `fakePipeline`, an internal `legacyLedgerStoreAdapter(ledger, pipeline)` adapts `ledger` + `pipeline.recordDelivery` to `PermissionDeliveryStore`.
5. In `packages/host/src/server.ts#L370-L375` and `tests/helpers/permission-agent.ts#L58`, `InteractivePermissionDelivery` is wired exclusively with `EvidenceDeliveryStore`:

```ts
let permissionDeliveryStore: EvidenceDeliveryStore | undefined;
if (permissionJournal) {
  try {
    evidence.register(permissionDeliveryModule);
    permissionDeliveryStore = new EvidenceDeliveryStore({
      store: evidence,
      journal: permissionJournal,
      ...(auditChain ? { audit: permissionAuditPort(auditChain) } : {}),
    });
  } catch {
    permissionDeliveryStore = undefined;
  }
}
const permissionDelivery = new InteractivePermissionDelivery({
  pipeline: () => permissionAgent.pipeline,
  store: permissionDeliveryStore,
  ...(auditGate ? { auditGate } : {}),
});
```

## Seeded crash simulator and red-mutant contract

Every durable state transition in this design requires a deterministic seeded simulator executed on an enrolled cloud runner via `python3 scripts/cloud-check.py -- node --import tsx --test tests/permission-delivery-sim.test.ts` (and included in `npm run check`).

### Simulator harness (`tests/permission-delivery-sim.test.ts`)

The simulator follows the seed convention in `tests/outcome-projector-sim.test.ts#L19-L25`. `tests/permission-delivery-sim.test.ts` reads `PERM_DELIVERY_SIM_SEED` (single seed), `PERM_DELIVERY_SIM_SEEDS` (default `50`), and `PERM_DELIVERY_SIM_BASE` (default `1`), and prints the active seed on every assertion failure.

Each seed drives a real SQLite `EvidenceStore` on a temporary directory (`permissionJournalModule` v3, `permissionPipelineModule` v1, `permissionDeliveryModule` v2, plus an in-transaction `TestAuditChain` implementing `AuditChainPort`) alongside a `MemoryTraceSink` implementing `ConformanceTracer` and a simulated PTY worker with an exact keystroke counter (`keysWrittenPerRequest: Map<string, number>`). Across 60 to 120 generated steps per seed, the generator interleaves:

1. **Request shapes:** routine allow (`light`), raised allow (`strong`), destructive allow (`light` vs `strong`), effect and evidence rejects, repeated rejects triggering assignment lock, persistent-only prompts, trust prompts, and concrete requests for each of the five interrupt classes (`production`, `credentials`, `money`, `destructive-outside-workspace`, `global-settings`).
2. **Authority transitions:** workspace delegation grant, direction text update, owner regrouping, project halt engage and release (advancing `haltEpoch`), `AuditGate` hold activation, and concurrent owner mutation requests passing through `permissionWriteFence`.
3. **Target outcomes:** pre-decision dialog close (`stale`), transient human control lease (`!ok && !stale`), `refusedBeforeSend` before worker `input-intent` (`zeroKeysSent = true`), mid-keystroke worker drop (`answered = "uncertain"`, `keysWritten = 1`), full delivery (`answered = "delivered"`, `keysWritten = 2`), and post-refusal dialog close (`after.stale = true`).
4. **Injected faults and crash cuts:** deterministic fault hooks inside `EvidenceStore.write` and around `target.answer()` inject crash cuts `C0a`, `C0b`, `C1-err`, `C1-ambig`, `C2`, `C3a`, `C3b`, `C4a`, `C4b`, `C4c`, `C5a`, `C5b`, `C5c`, and `C6`. On a crash cut, the harness closes the SQLite handle abruptly without clearing `inFlight` or `unknown`, reopens a fresh `EvidenceStore` and `InteractivePermissionDelivery`, and emits `host.crash`, `host.restart`, and `perm.observed` from raw SQLite queries. The generator also injects `SQLITE_BUSY`, `SQLITE_FULL`, and `EIO` throws on Commit 1 and Commit 2 without process exit, plus `this.finished` cache eviction bursts.

### Named invariants checked after every step

After every operation, fault, and restart, the simulator checks eight invariants directly against SQLite, worker keystroke counts, and the independent trace replay checker (`checkPermissionDeliveryTrace` from Item 4):

- **I1 (Ledger-journal lockstep):** For every row `(request_id, decision_id, state, attempt)` in `permission_delivery_requests`, `permission_deliveries` contains at least one row for `(request_id, attempt)` whose highest-`seq` row has `decision_id === decisionId` and `kind === state`. Conversely, every row in `permission_deliveries` with `request_id IS NOT NULL` has a matching `permission_delivery_requests` row with `attempt >= row.attempt`. In every `perm.observed` step, `ledger === (journal.at(-1) ?? null)`.
- **I2 (Audit chain lockstep):** Every row in `permission_deliveries` corresponds 1:1 in commit order with a contiguous `TestAuditChain` entry `permission.delivery.<kind>` carrying matching `(decisionId, requestId, attempt, kind)`. Rolled-back Commit 1 and Commit 2 faults leave zero orphan rows in `permission_delivery_requests`, `permission_deliveries`, or `TestAuditChain`.
- **I3 (At-most-once unrefused send):** For every `request_id`, `workerDispatchCount(request_id) <= 1 + confirmedRefusalCommits(request_id)`, and actual PTY keystroke batches (`keysWritten > 0`) never exceed `1` across the entire lifetime of `request_id`, across arbitrary crash cuts, Commit 2 failures, cache evictions, and restarts.
- **I4 (Durable intent precedes dispatch):** At the moment `target.answer()` executes on disk-backed storage, a separate read-only SQLite connection to `evidence.sqlite3` observes `permission_delivery_requests.state === 'intent'` and the latest `permission_deliveries.kind === 'intent'` for `(request.id, decisionId, attempt)`.
- **I5 (Unknown latch discipline):** While `target.answer()` is in flight, and after any Commit 2 throw until process exit, `service.unknown.has(request.id)` is `true`. `service.unknown.has(request.id)` returns `false` after `deliver()` only when Commit 1 did not commit or Commit 2 committed.
- **I6 (Honest receipt reporting and relay publication gate):** `handle()` returns `delivery: "receipt"` if and only if Commit 2 committed `state = 'receipt'` and `kind = 'receipt'` to SQLite. `pipeline.relayPublicationClear(projectId, taskId)` returns `true` if and only if every recorded decision of `taskId` has `verdict === 'allow'`, current authority, and durable `['intent', 'receipt']` in both journal and ledger.
- **I7 (Live authority and write-fence safety):** If project authority is revoked or halted before `worker.ts` appends `input-intent`, `keysWritten` equals `0` (`answered === "refused"`), or else `permissionDelivery.fenceRetired()` returns `false` so `permissionWriteFence` stamps `deliveryFence: "uncertain"` on the owner mutation response.
- **I8 (Product honesty and interrupt-class preservation):** Requests matching any of the five interrupt classes, persistent-only dialogs, workspace trust prompts, unserved projects, or destructive requests paired with a light allow verdict record zero `perm.commit1` steps, zero `perm.send` steps, and zero PTY keystrokes.

### Mandatory red-mutant acceptance table

The simulator test suite includes a mutation-verification harness (`runWithDeliveryMutant(mutantId)`) that runs the seed corpus against eight isolated behavioral mutants. The test harness injects each mutant strictly by wrapping `PermissionDeliveryStore`, `EvidenceStore`, `PermissionPipeline`, and trace streams, and adds zero test-only seams to production modules. Every mutant below must fail both its target invariant and `checkPermissionDeliveryTrace` within the default 50-seed corpus:

| Mutant ID | Target invariant | Concrete fault injected in mutant mode | Expected failure caught by simulator and conformance checker |
| --- | --- | --- | --- |
| `M1-split-commit2-journal-drop` | `I1` | Commit `permission_delivery_requests` in one transaction and swallow a simulated error before `appendDeliveryInTx` in Commit 2 (reproducing `0ac5a92b` `permission-delivery.ts#L198,L238-L240`). | Fails `I1` (`ledger !== journal.at(-1)`) and fails `checkPermissionDeliveryTrace` with `StateMismatch` on `perm.observed`. |
| `M2-audit-outside-tx` | `I2` | Skip `audit.appendInTx` inside Commit 2 when `answered === "refused"` or run audit append in a separate transaction that fails independently. | Fails `I2` (journal-to-audit count and sequence mismatch). |
| `M3-replay-unresolved-intent` | `I3` | Omit `"intent"` from `run()`'s prior-state fence and disable `commitIntent`'s SQLite CAS refusal on `existing.state === "intent"`. | Crash cut `C3b` or `C4a` followed by restart dispatches `target.answer()` twice (`keysWritten === 2`) and fails `I3` and `DuplicateDispatch`. |
| `M4-send-before-commit1` | `I4` | Invoke `target.answer()` before `commitIntent` writes to SQLite. | Read-only SQLite probe inside `target.answer()` sees missing `'intent'` row and fails `I4` and `IllegalTransition` (`perm.send` before `perm.commit1`). |
| `M5-clear-unknown-on-failed-commit2` | `I5` | Call `this.unknown.delete(request.id)` unconditionally in `finally` even when `commitTerminal` throws `SQLITE_FULL`, paired with transient read failure on `store.get`. | Fails `I5` immediately and fails `checkPermissionDeliveryTrace` (`perm.unknown-cleared` without `perm.commit2`). |
| `M6-claim-receipt-when-commit2-fails` | `I6` | Return `{ handled: true, result: "allowed", decisionId, delivery: "receipt" }` when `answered === "delivered"` and `commitTerminal` throws (reproducing `0ac5a92b` `permission-delivery.ts#L242-L245`). | Fails `I6` (caller observes `delivery: "receipt"` while SQLite holds `state = 'intent'` and `relayPublicationClear` is `false`). |
| `M7-skip-live-applicable-recheck` | `I7` | Pass `current = () => true` into `target.answer()` and return `true` from `fenceRetired()` without calling `target.fence()`. | Authority revocation during in-flight delivery writes keys under retired authority without `deliveryFence: "uncertain"` and fails `I7` and `AuthorityStale`. |
| `M8-allow-destructive-on-light-tier` | `I8` | Mutate the test harness's `PermissionRequest` / trace stream so a destructive request bypassed onto a light-tier allow reaches `commitIntent` and `target.answer()`. | Destructive request allowed by light tier reaches `commitIntent` and `target.answer()` and fails `I8` and `ForbiddenTransition`. |

## Files touched in implementation and adjacent follow-ups

Implementation of this specification modifies five repository files and adds one simulator test file:

- `packages/host/src/evidence/permission-journal.ts`: Bump `permissionJournalModule` to version 3, add `request_id` and `attempt` columns to `permission_deliveries`, expose `evidenceStore`, and extract `appendDeliveryInTx(tx, input)`.
- `packages/host/src/permission-delivery.ts`: Bump `permissionDeliveryModule` to version 2, add `attempt` and `updated_at` columns to `permission_delivery_requests`, implement `EvidenceDeliveryStore`, `AuditChainPort`, `ConformanceTracer` (`NOOP_TRACER`), and the two-commit state machine in `InteractivePermissionDelivery`.
- `packages/host/src/permission-pipeline.ts` and `packages/host/src/permission-agent-types.ts`: Add `authorityOf(decisionId)` to `PermissionPipeline`, and make `HostPermissionPipeline.recordDelivery` commit journal and optional `AuditChainPort.appendInTx` atomically for headless channel callers.
- `packages/host/src/server.ts` and `tests/helpers/permission-agent.ts`: Wire `EvidenceDeliveryStore` on the shared `EvidenceStore` and `PermissionJournal`.
- `tests/permission-delivery-sim.test.ts` and `tests/permission-delivery.test.ts`: Add the 50-seed crash simulator, conformance trace assertions, and red-mutant harness `M1` through `M8`.

Adjacent work intentionally left outside this specification: `HostPermissionPipeline.record()` (`packages/host/src/permission-pipeline.ts#L455-L471`) currently writes `this.journal.appendDecision(decision)` and `this.state.remember(...)` in two consecutive transactions and fails closed to `undeliverable` if `state.remember` throws because `applicable()` requires the `permission_pipeline_decisions` row. Combining `appendDecisionInTx` and `state.rememberInTx` into a single transaction is a separate cleanup that does not affect delivery receipt atomicity.
